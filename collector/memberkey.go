// memberkey.go — 「這個庫不是你的」人話（inkstone/arcrun-rag#390）。
//
// memberACLSentence：雲端擋下寫入時（403 library_not_yours／library_required／admin_only）
// 換成使用者看得懂的一句話，不印 JSON 原文。
//
// 🔴 inkstone/arcrun-rag#402：#390 當時有一支 upgradeMemberKeys，用連線時存的 portal_session
// 向 `GET /portal/daemon/key` 把同仁的整台租戶金鑰換成綁本人的 dk1 憑證。portal_session
// 整條拿掉之後它沒有東西可帶，連同拿掉；舊的租戶金鑰帳號由雲端 Portal 端點回 401 reconnect_required，
// 小幫手畫面請用戶重新連線一次（連線精靈本來就發 dk1，Arcrun#580）。
//
// 🔴 同日 leo 補一條：同步鑰匙有效時不准叫用戶重新連線。所以換成 ExchangeLegacyKey／UpgradeLegacyKeys：
// 持有舊租戶金鑰的小幫手用同一把鑰匙＋email 背景換 dk1；只有雲端說帳號停用（account_inactive）才請重連。
package collector

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// daemonUserKeyPrefix＝綁本人的同步憑證（dk1）開頭。不是這個開頭的 kbdb_key 是舊的整台租戶金鑰。
const daemonUserKeyPrefix = "dk1."

// IsBoundKey：這把 kbdb_key 是不是綁本人的 dk1（Portal 端點只認這種，Arcrun#580）。
func IsBoundKey(k string) bool { return strings.HasPrefix(strings.TrimSpace(k), daemonUserKeyPrefix) }

var memberKeyHTTP = &http.Client{Timeout: 15 * time.Second}

// KeyExchange＝用舊租戶金鑰換 dk1 的結果。只有 Inactive 才代表「請用戶重新連線」。
type KeyExchange struct {
	Key         string // 換到的 dk1（成功時）
	Inactive    bool   // 雲端說帳號停用／被移出（401 account_inactive）⇒ 唯一合法的「請重連」
	Unsupported bool   // 雲端還沒有這支換發（404／405）⇒ 照舊行為，不當成錯誤
	Err         error  // 暫時錯誤（網路、5xx）⇒ 稍後再試，不叫用戶重連
}

// cypherURL → 記下「這台雲端沒有換發端點」的時間；10 分鐘內不重試（雲端升級後會自己恢復，不必重開小幫手）。
var exchangeUnsupported sync.Map

const exchangeUnsupportedTTL = 10 * time.Minute

// ForgetKeyExchangeSupport 清掉「沒有換發端點」的記憶（測試用）。
func ForgetKeyExchangeSupport() {
	exchangeUnsupported.Range(func(k, _ any) bool { exchangeUnsupported.Delete(k); return true })
}

// ExchangeLegacyKey（inkstone/arcrun-rag#402，雲端 inkstone/Arcrun#580）：持有舊的整台租戶金鑰的小幫手，
// 用同一把鑰匙加上連線時存的 email，向雲端換「綁本人」的 dk1。整個過程用戶看不到，不問密碼。
//
// 呼叫：`GET <cypher>/portal/daemon/key?email=<email>`，標頭 `X-Arcrun-API-Key: <租戶名>`、`Authorization: Bearer <舊金鑰>`。
// 回 200 `{kbdb_key, scope}`；401 `code=account_inactive` ＝帳號停用或被移出。
// ⚠️ 路徑與參數是照 Arcrun#580 留言 24 的方向（擴充既有 /portal/daemon/key）寫的假設，
//
//	以 Arcrun 工人貼回的端點形狀為準；改形狀只需要動這一支函式。
func ExchangeLegacyKey(cypherURL, tenant, email, legacyKey string) KeyExchange {
	base := strings.TrimSuffix(strings.TrimSpace(cypherURL), "/")
	tenant, email, legacyKey = strings.TrimSpace(tenant), strings.TrimSpace(email), strings.TrimSpace(legacyKey)
	if base == "" || legacyKey == "" {
		return KeyExchange{Unsupported: true}
	}
	if v, no := exchangeUnsupported.Load(base); no && time.Since(v.(time.Time)) < exchangeUnsupportedTTL {
		return KeyExchange{Unsupported: true}
	}
	// 舊金鑰有兩種（雲端 /portal/daemon/key 兩條路都認，Arcrun portal.ts）：
	//   ① 舊的整台租戶金鑰（64 碼 HMAC）：要帶 ?email=，雲端比對租戶金鑰並確認帳號啟用中
	//   ② 舊的 Portal 登入票（#390 時代存的 portal_session，leo21c 那把 22 碼很可能是這種）：不帶 ?email=，
	//      雲端當登入票認人。帶了 ?email= 反而會被當租戶金鑰比對而回 key_invalid。
	// 先試 ①（有 email 才試），對不上（key_invalid／舊雲端不認）再試 ②；任何一條換到 dk1 就算成功。
	if tenant != "" && email != "" {
		ex := exchangeOnce(base, tenant, email, legacyKey)
		if ex.Key != "" || ex.Inactive || ex.Err != nil || !ex.Unsupported {
			return ex
		}
		if _, no := exchangeUnsupported.Load(base); no {
			return ex // 雲端根本沒有這支端點（404／405），第二條也一樣沒有
		}
	}
	return exchangeOnce(base, "", "", legacyKey)
}

// exchangeOnce 打一次 GET /portal/daemon/key。email 空＝②（Bearer 當 Portal 登入票）。
func exchangeOnce(base, tenant, email, legacyKey string) KeyExchange {
	u := base + "/portal/daemon/key"
	if email != "" {
		u += "?email=" + url.QueryEscape(email)
	}
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return KeyExchange{Err: err}
	}
	if tenant != "" {
		req.Header.Set("X-Arcrun-API-Key", tenant)
	}
	req.Header.Set("Authorization", "Bearer "+legacyKey)
	resp, err := memberKeyHTTP.Do(req)
	if err != nil {
		return KeyExchange{Err: err}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	switch {
	case resp.StatusCode == http.StatusOK:
		var out struct {
			KbdbKey string `json:"kbdb_key"`
		}
		if json.Unmarshal(raw, &out) != nil || !IsBoundKey(out.KbdbKey) {
			// 200 卻沒有綁本人的憑證：這台雲端不是這個換法（例如別的端點剛好也回 200），照舊行為，不當成暫時錯誤
			return KeyExchange{Unsupported: true}
		}
		return KeyExchange{Key: out.KbdbKey}
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed:
		exchangeUnsupported.Store(base, time.Now())
		return KeyExchange{Unsupported: true}
	case resp.StatusCode == http.StatusUnauthorized:
		var out struct {
			Code   string `json:"code"`
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(raw, &out)
		if out.Reason == "account_inactive" || out.Code == "account_inactive" {
			return KeyExchange{Inactive: true}
		}
		// 其他 401（key_invalid、登入票過期、舊雲端不認這個換法）：不當成錯誤，照舊行為
		return KeyExchange{Unsupported: true}
	}
	return KeyExchange{Err: fmt.Errorf("知識庫回了 HTTP %d", resp.StatusCode)}
}

// UpgradeLegacyKeys：collector 啟動時，把每個帳號手上的舊租戶金鑰換成綁本人的 dk1 並回寫 config
// （換不到不擋啟動，下次啟動再試；停用的帳號也不擋——它的同步本來就會被雲端擋下並講人話）。
func UpgradeLegacyKeys(cfg *DirectConfig, configPath string) bool {
	changed := false
	for i := range cfg.Accounts {
		a := &cfg.Accounts[i]
		if strings.TrimSpace(a.KbdbKey) == "" || IsBoundKey(a.KbdbKey) {
			continue
		}
		tenant := strings.TrimSpace(a.APIKey)
		if tenant == "" {
			tenant = strings.TrimSpace(a.Namespace)
		}
		ex := ExchangeLegacyKey(a.CypherURL, tenant, a.Email, a.KbdbKey)
		if ex.Key == "" {
			continue
		}
		a.KbdbKey = ex.Key
		RegisterCypherKey(tenant, ex.Key)
		changed = true
	}
	if changed && configPath != "" {
		if err := saveDirectConfig(configPath, cfg); err != nil {
			fmt.Printf("⚠ 同步憑證已換成綁本人的，但寫回 config 失敗（本次執行仍有效）：%v\n", err)
		}
	}
	return changed
}

// memberACLSentence：雲端因庫歸屬／權限擋下寫入時的人話。認不出來回空字串（呼叫端走原本的錯誤字串）。
func memberACLSentence(status int, body string) string {
	if status != http.StatusForbidden {
		return ""
	}
	var out struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	if json.Unmarshal([]byte(strings.TrimSpace(body)), &out) != nil {
		return ""
	}
	switch out.Code {
	case "library_not_yours":
		if out.Error != "" {
			return out.Error // 雲端那句已經是人話（說明是誰送的、怎麼辦）
		}
		return "這個庫不是你的，你沒有寫入權限。要送自己的資料夾，請換一個資料夾名稱，或請管理員協助。"
	case "library_required":
		return "這個動作要指明送進哪個庫。請更新同步小幫手後再試。"
	case "admin_only":
		return "這個動作只有管理員能做，你的帳號沒有這個權限。"
	}
	return ""
}
