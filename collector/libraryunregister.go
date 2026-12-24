// libraryunregister.go — 收回做完後，請雲端把這個庫在 Portal 的登記也拿掉（inkstone/Arcrun#778）。
//
// 病：按了「移除並雲端也收回」，卡都收光了，Portal 的庫目錄還留著一個空的子庫名。
// 解：卡收光（帳本空了）之後，打一發 DELETE /portal/daemon/libraries/<庫名>。
// 雲端自己會再數一次庫裡的卡，沒收光就回 409 不刪，所以這裡不會誤刪有卡的庫。
//
// 🔴 這一發是「順手清登記」，不是收回本身：
//   - 雲端引擎還沒有這個端點（例如大前的地端引擎 1.4.394-onprem.1，回 404／405）⇒
//     照舊算收回完成，只在 app.log 寫明「庫名會留在 Portal，換新版引擎才會消失」；
//   - 連不上、逾時、5xx ⇒ 同樣不影響收回結果，寫一行 log。
//     ⇒ 這一發的任何結果都不能讓收回卡住或報錯。
package collector

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// unregisterLibrary 回一句給 app.log 的人話；不回錯誤，因為任何結果都不該影響收回。
func (c *DirectConfig) unregisterLibrary(library string) string {
	if strings.TrimSpace(c.CypherURL) == "" || strings.TrimSpace(library) == "" {
		return "沒有雲端網址或庫名，略過刪庫登記"
	}
	u := strings.TrimRight(c.CypherURL, "/") + "/portal/daemon/libraries/" + url.PathEscape(library)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, u, nil)
	if err != nil {
		return "刪庫登記沒送出：" + err.Error()
	}
	SetCypherAuth(req, c.APIKey)
	resp, err := directHTTPFor(u).Do(req)
	if err != nil {
		return "刪庫登記沒送到雲端（不影響收回，庫名可能還留在 Portal）：" + err.Error()
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	text := strings.TrimSpace(string(body))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return "雲端已把庫「" + library + "」的登記一併移除"
	case resp.StatusCode == http.StatusConflict:
		return "雲端說庫「" + library + "」裡還有卡，沒有刪登記（HTTP 409）：" + text
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed:
		return "這台雲端引擎還沒有「刪庫登記」的端點（HTTP " + http.StatusText(resp.StatusCode) + "）：卡已收乾淨，庫名會留在 Portal，換新版引擎後才會消失"
	default:
		return "刪庫登記失敗（HTTP " + resp.Status + "，不影響收回）：" + text
	}
}
