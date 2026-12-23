// localcloud.go — 連到地端（企業私有雲）時，不套用為雲端設的時間限制（inkstone/arcrun-rag#458）。
//
// leo 2026-12-24 00:46 定的產品規則：「只要遇到地端，就不 apply 雲端的時間限制」。
//
// 來由：雲端有一道約 300 秒的同步入口上限、Workers AI 也有逾時，小幫手為此在每一發
// 呼叫上設了時限（stallguard 的 writeBudget／registerBudget、directHTTP 300 秒、
// 讀圖 120 秒與一輪 5 分鐘、萃取保險 syncWaitCap 60 分鐘）。地端沒有那道上限，
// 模型慢（大前的 Lemonade 一份跑幾十分鐘都正常）只是慢，不是壞；這些時限留著，
// 就會把慢模型切成失敗、重送、再疊上去。
//
// 判斷方式（自動，不做開關、不要用戶設定）：用現成的實例資訊——`/health` 的
// `bundle_version`。地端版本號長這樣：`1.4.394-onprem.1`（含 `-onprem`）；雲端是 `1.4.481`。
// 同一份 `/health` 小幫手本來每輪就會讀（cloud_version.go），讀到時順手記下，不另造一套。
//
// **只被動記，不另外探測**：RunDirectOnce 每輪、每個帳號、在任何一份檔的萃取之前，本來就會讀一次
// `/health`（cloudVersionThrottled），讀到就順手記下；這裡不再多打一發 /health
// （「同一件事各打一次，被退避放大」是 cloud_version.go 檔頭 #121 的教訓）。
//
// 判斷不出來時走哪一邊：**走雲端那邊（照舊套時限）**——這一輪 /health 還沒讀到（剛開機、剛換帳號、
// 連不上）時就是這個狀況。雲端是多數、時限對雲端是保護；/health 連不上時，接下來的呼叫多半也不通，
// 套時限不會比不套更糟。讀到「是地端」就一直記著（到小幫手重開）；每輪重讀，版本號變了就跟著變。
//
// 不受影響（刻意保留）：探活用的短逾時（probeBudget，問「還活著嗎」不問模型）、
// 連線建立 10 秒（Dialer）、TCP keepalive（對面真的掛了約 25 秒內回錯誤）、
// 本機轉檔（pdfInitLimit）、本機 `claude -p`（claudeExtractTimeout）。
package collector

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// cloudLocality：origin（scheme://host）→ 是不是地端（只存 bool）。
var cloudLocality sync.Map

// isOnPremBundleVersion：地端版的版本號都帶 `-onprem`（例 1.4.394-onprem.1）。
func isOnPremBundleVersion(v string) bool {
	return strings.Contains(strings.ToLower(v), "-onprem")
}

func localityKey(u string) string {
	p, err := url.Parse(strings.TrimSpace(u))
	if err != nil || p.Host == "" {
		return strings.TrimSpace(u)
	}
	return strings.ToLower(p.Scheme + "://" + p.Host)
}

// noteCloudLocality：每輪讀 /health 時順手記（cloudVersionThrottled 呼叫）。
// 版本號是空的（沒讀到）不動既有的記錄。
func noteCloudLocality(cypherURL, bundleVersion string) {
	if bundleVersion == "" {
		return
	}
	cloudLocality.Store(localityKey(cypherURL), isOnPremBundleVersion(bundleVersion))
}

// cloudIsLocal：這個網址（知識庫網址或其底下任何路徑）指的是不是地端。沒記過＝雲端。
func cloudIsLocal(anyURL string) bool {
	v, ok := cloudLocality.Load(localityKey(anyURL))
	return ok && v.(bool)
}

// ctxForCloudCall：一發呼叫的 context。地端＝不設時限（只能被取消）；雲端＝照 budget。
func ctxForCloudCall(anyURL string, budget time.Duration) (context.Context, context.CancelFunc) {
	if cloudIsLocal(anyURL) {
		return context.WithCancel(context.Background())
	}
	return context.WithTimeout(context.Background(), budget)
}

// directHTTPLocal＝地端用的 direct client：沒有整體逾時，TCP keepalive 開著（對面掛了約 25 秒內回錯誤）。
var directHTTPLocal = newSyncWaitClient()

// directHTTPFor：direct 模式的 client。地端不套 300 秒的整體逾時。
func directHTTPFor(anyURL string) *http.Client {
	if cloudIsLocal(anyURL) {
		return directHTTPLocal
	}
	return directHTTP
}

// imageReadHTTPLocal＝地端讀圖用：沒有 120 秒整體逾時。
var imageReadHTTPLocal = newSyncWaitClient()

// imageReadClientFor：讀圖的 client。
func imageReadClientFor(anyURL string) *http.Client {
	if cloudIsLocal(anyURL) {
		return imageReadHTTPLocal
	}
	return imageReadHTTP
}
