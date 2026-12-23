// syncwait.go — 每份檔只送一次、等到有答案（inkstone/arcrun-rag#458，leo 2026-12-22）。
//
// 來由：地端引擎沒有任何同步等待上限（實測 320／1200 秒都沒被切）；舊版小幫手卻自己
// 90 秒就放手、再 180、360 秒加倍重送。客戶端放手時引擎不會取消上游，舊那發仍佔著模型，
// 新的又疊上去 ⇒ 模型被叫的次數比檔案份數多好幾倍、越疊越慢。
//
// 現在：
//  1. 一發送出去就等到有答案；沒有「N 秒就放手」。唯一的上限是 syncWaitCap（保險）。
//  2. 連線真的斷了（容器重啟、網路斷）靠 TCP keepalive 立刻或約 30 秒內發現，
//     以錯誤回來走一般失敗路徑（退避重送）——不靠時間猜。
//  3. 模型慢（一份超過 slowSyncSec 秒）⇒ 同時在途降到 1（fileLane.slow），不讓後面的在模型那排隊。
//  4. 雲端同步入口約 300 秒會把連線切掉（已知限制，雲端暫停處理）：在 cloudCutMinWait 之後被切，
//     照實講「知識庫回得太慢」，走一般失敗退避（1m→5m→15m→1h→6h、8 次停），不無限重送。
package collector

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"
)

// syncWaitCap＝一發萃取最多等多久（保險，只擋「真的不回來」）。
// 60 分鐘的理由：實測最慢 1200 秒（20 分），留 3 倍餘裕；超過 1 小時沒有一個字回來，
// 幾乎必然是對面掛了而 TCP 還沒發現（例如中間的防火牆靜默丟連線）。
// 數字不是實測得到的上限；沒驗到真 Lemonade／真 GPU 的長尾。
var syncWaitCap = 60 * time.Minute

// slowSyncSec＝一份檔超過幾秒才回，就算「模型慢」⇒ 並行降成 1。
// 60 秒＝舊版逾時（90 秒）之下、一般雲端 Workers AI（約 2～40 秒，filelane.go 檔頭）之上。
const slowSyncSec = 60

// slowRetryHold＝保險上限到了（我們放手）之後多久才重送同一份檔：前一發可能還佔著模型
// （引擎不會取消上游），立刻重送就是疊上去。這是假設，沒有辦法從小幫手端驗證上游何時結束。
const slowRetryHold = 10 * time.Minute

// cloudCutMinWait＝被切斷時至少已等了這麼久，才當成「雲端同步入口 300 秒上限」而不是一般斷線。
// 比 300 秒小一點，容納計時誤差。未驗到真實雲端行為（沙箱沒有雲端）。
var cloudCutMinWait = 240 * time.Second

// newSyncWaitClient：沒有整體逾時、TCP keepalive 開著的 client。
// 連線建立仍有逾時（10 秒），不影響「等答案」。
func newSyncWaitClient() *http.Client {
	d := &net.Dialer{
		Timeout: 10 * time.Second,
		KeepAliveConfig: net.KeepAliveConfig{
			Enable:   true,
			Idle:     10 * time.Second,
			Interval: 5 * time.Second,
			Count:    3, // 對面掛了：約 25 秒內 read 回錯誤
		},
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = d.DialContext
	tr.ResponseHeaderTimeout = 0
	tr.ExpectContinueTimeout = 0
	return &http.Client{Transport: tr} // Timeout＝0：不放手
}

// cloudCutErr＝在 cloudCutMinWait 之後被切斷／收到閘道逾時：雲端同步入口的上限，不是一般斷線。
// 訊息沿用既有說法（progress.go isCloudSlowText 認得「回得太慢」「等不到回應」）。
type cloudCutErr struct {
	waited time.Duration
	cause  error
}

func (e *cloudCutErr) Error() string {
	return fmt.Sprintf("知識庫回得太慢，等不到回應（等了 %d 秒被雲端切斷：%v）", int(e.waited.Seconds()), e.cause)
}
func (e *cloudCutErr) Unwrap() error { return e.cause }

// asCloudCut：這個錯誤是不是「等很久之後被切斷」。
func asCloudCut(err error) bool {
	var c *cloudCutErr
	return errors.As(err, &c)
}

// isGatewayTimeoutStatus：閘道／代理的逾時狀態碼。
func isGatewayTimeoutStatus(code int) bool {
	return code == http.StatusRequestTimeout || code == http.StatusBadGateway ||
		code == http.StatusGatewayTimeout || code == 524
}

// inflightExtract：同一份檔前一發還沒回來時，不送下一發（#458 ③）。
var inflightExtract sync.Map // key: url+"\x00"+path

// tryBeginExtract 回 false＝這份檔上一發還在途。成功時回要呼叫的 end。
func tryBeginExtract(url, relPath string) (end func(), ok bool) {
	key := url + "\x00" + relPath
	if _, loaded := inflightExtract.LoadOrStore(key, time.Now()); loaded {
		return nil, false
	}
	return func() { inflightExtract.Delete(key) }, true
}
