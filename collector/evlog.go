package collector

// evlog.go — 把「一輪發生了什麼」逐件寫進 ~/.arcrun-rag/app.log（inkstone/arcrun-rag#458，stage 只加紀錄版）。
//
// 為什麼有這支：慢模型那輪（slow-llm-test）檔被記成「已同步」、雲端卻沒有卡，
// 沒有任何一份紀錄說得出是「雙胞胎秒記完成」還是「模型真的回了、卻解不出卡」，只能推論。
// leo：「在同一台電腦上推測這個推測那個，浪費時間，加上 logs 搞清楚發生什麼事。」
//
// 紅線（逐條對得上票上的要求）：
//   - 檔名可記，**內容、金鑰、權杖一律不記**：這支只收「事件描述」，從不收檔案內容；
//     錯誤文字（可能夾帶上游回傳）一律先過 evScrub（遮 Bearer／dk1／長雜湊／網址參數）。
//   - 檔有上限：超過 evLogMaxBytes 就把現檔改名 app.log.old（覆蓋舊的）重開，最多兩代。
//   - 只加紀錄：任何寫入失敗一律吞掉，絕不擋看守本體、不改任何等待／重送／退避行為。
//   - App 與 collector 是同一支 exe 的兩個行程，都用 O_APPEND 寫同一個 app.log（單次 Write 一整行）。

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"arcrun-rag/collector/channel"
)

// evLogMaxBytes＝app.log 輪替上限（超過即改名 .old 重開，最多留兩代）。
const evLogMaxBytes = 4 << 20

var (
	evMu sync.Mutex
	// evLogPathOverride 只給測試用：非空＝寫到這個檔；空＝預設路徑（測試行程裡預設不寫，免得污染開發機的家目錄）。
	evLogPathOverride string
)

// isTestBinary：`go test` 產出的行程名稱以 .test（Windows 為 .test.exe）結尾。
func isTestBinary() bool {
	a := strings.ToLower(filepath.Base(os.Args[0]))
	return strings.HasSuffix(a, ".test") || strings.HasSuffix(a, ".test.exe")
}

func evLogPath() string {
	if evLogPathOverride != "" {
		return evLogPathOverride
	}
	if isTestBinary() {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, channel.Current().DataDirName, "app.log")
}

var (
	evBearer = regexp.MustCompile(`(?i)(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	evKeyKV  = regexp.MustCompile(`(?i)((?:api[_-]?key|token|secret|password|passwd|authorization|credential)["']?\s*[:=]\s*["']?)[^\s"',;&]{4,}`)
	evURLQ   = regexp.MustCompile(`(?i)([?&](?:token|key|api_key|apikey|access_token|sig|signature|code)=)[^&\s]+`)
	evLong   = regexp.MustCompile(`[A-Za-z0-9_+=-]{40,}`) // 不含斜線：長路徑不是金鑰
	evDK     = regexp.MustCompile(`\b(?:dk1|sk|ak|pk)[-_.][A-Za-z0-9._-]{8,}`)
)

// evScrub 把一句話裡長得像金鑰／權杖的東西換掉。寧可多遮：log 的價值在「發生什麼」，不在那串字。
func evScrub(s string) string {
	s = evBearer.ReplaceAllString(s, "$1 ‹已遮›")
	s = evKeyKV.ReplaceAllString(s, "${1}‹已遮›")
	s = evURLQ.ReplaceAllString(s, "${1}‹已遮›")
	s = evDK.ReplaceAllString(s, "‹已遮›")
	s = evLong.ReplaceAllStringFunc(s, func(m string) string {
		// 只遮「英數混合」的長串（金鑰／雜湊的樣子）；純字母的長檔名、純數字的長號碼放過。
		hasDigit, hasAlpha := false, false
		for _, c := range m {
			switch {
			case c >= '0' && c <= '9':
				hasDigit = true
			case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'):
				hasAlpha = true
			}
		}
		if hasDigit && hasAlpha {
			return "‹已遮›"
		}
		return m
	})
	return s
}

// evOneLine 把多行壓成一行並截斷（log 一事一行；錯誤原文可能很長）。
func evOneLine(s string, max int) string {
	s = strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(s)
	r := []rune(s)
	if max > 0 && len(r) > max {
		return string(r[:max]) + "…"
	}
	return s
}

// evLog 寫一行到 app.log：`<RFC3339 時間>  [小幫手] <訊息>`。
func evLog(format string, args ...any) {
	path := evLogPath()
	if path == "" {
		return
	}
	line := fmt.Sprintf("%s  [小幫手] %s\n", time.Now().Format(time.RFC3339), evScrub(evOneLine(fmt.Sprintf(format, args...), 600)))
	evMu.Lock()
	defer evMu.Unlock()
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	if fi, err := os.Stat(path); err == nil && fi.Size()+int64(len(line)) > evLogMaxBytes {
		_ = os.Rename(path, path+".old") // 覆蓋既有 .old ＝最多兩代
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(line)
}

// evSec 把耗時記成「N.N 秒」。
func evSec(d time.Duration) string { return fmt.Sprintf("%.1f 秒", d.Seconds()) }

// evErr 把錯誤記成一句（nil＝「無」），已壓成一行。
func evErr(err error) string {
	if err == nil {
		return "無"
	}
	return evOneLine(err.Error(), 300)
}

// ── 掃描摘要只在「變了」才記（閒置輪每 5～60 秒掃一次，每輪都寫會把有用的行淹掉）──
var (
	evScanMu   sync.Mutex
	evScanLast = map[string]string{}
)

// evScanChanged：同一個資料夾的掃描摘要與上次相同 ⇒ false（不重複寫）。
func evScanChanged(root, sig string) bool {
	evScanMu.Lock()
	defer evScanMu.Unlock()
	if evScanLast[root] == sig {
		return false
	}
	evScanLast[root] = sig
	return true
}
