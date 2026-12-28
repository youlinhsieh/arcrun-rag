package main

// apps.go — 桌面小幫手的 App 啟動器後端（inkstone/arcrun-rag#137）
//
// ─────────────────────────────────────────────────────────────────────────────
// 這個檔案在解什麼
// ─────────────────────────────────────────────────────────────────────────────
// leo 2026-08-24：「所有的 App 需要有一個類似 Android/iOS 的九宮格啟動界面，
// 每個 App 有一個 icon，**這會運行在 portal 及 daemon**。」
//
// 桌面這半沒有自己的 KBDB，也**不准**在本機另存一份 App 清單
// （上游 `inkstone/Arcrun#82` 已定「安裝態只有一份真相源」＝實例的 `{tenant}:app:{id}`）。
// ⇒ 本檔做的事只有一件：**去使用者連的那個實例問**，把答案原樣交給畫面。
// 沒有任何預設清單、沒有快取到磁碟、沒有第二份 schema。
//
// ─────────────────────────────────────────────────────────────────────────────
// 只有一把憑證（inkstone/arcrun-rag#402，leo 2026-11-28：「同一個軟體卻有兩套登入」）
// ─────────────────────────────────────────────────────────────────────────────
// 小幫手連線時從實例拿到一把不會過期的同步憑證（`config.json` 的 `kbdb_key`，綁本人的 dk1）。
// 雲端 Portal 端點（`/portal/data/*`）直接認它（Arcrun#580），所以九宮格、App 詳情、動作、問答、
// 知識卡、跨帳號互連**全部用這一把**。
//
// 🔴 2026-08-24 #137 當時同步帶的只是租戶名、不是真憑證，所以借了網頁 Portal 的登入票
//    （portal_session，7 天到期，過期就叫用戶輸入密碼）。#334 另造 kbdb_key 之後兩套並存，
//    問答與 App 繼續用會過期的那把。現在整條拿掉：**沒有密碼框、沒有「登入已過期」**。
//    唯一要用戶動手的情況＝這把憑證本身失效（帳號停用／被移出／憑證太舊）⇒ 畫面請他「重新連線」
//    （連線精靈，密碼只在那一刻用來換憑證，不存檔）。
//
// 清單另有一條舊路 `/apps`（X-Arcrun-API-Key，只有清單）：憑證太舊、Portal 端點不認時，
// 清單照樣看得到，詳情與動作才提示重新連線。兩條路帶的是同一把憑證。
//
// ─────────────────────────────────────────────────────────────────────────────
// 不做輪詢
// ─────────────────────────────────────────────────────────────────────────────
// 畫面每秒打一次 `GetState()`，但**本檔的任何函式都不掛在那條線上**——
// App 清單只在「打開啟動器」與「按重新整理」時才去問實例一次。
// 把網路請求塞進每秒的 tick 等於自己造一個輪詢器，那是明令禁止的形狀。
import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	collector "arcrun-rag/collector"
)

// appHTTPTimeout：App 動作背後是一整條工作流（可能打 LLM），比單純讀清單久得多。
// 清單／詳情用短的，動作用長的——不讓「讀清單」被一條慢工作流的預算拖著。
const (
	appReadTimeout = 20 * time.Second
)

// ── 內部：HTTP 小工具 ─────────────────────────────────────────────────────

// apiBaseOf 回傳這個帳號的 API base（cypher origin）。
// 連線精靈存進來的 CypherURL 已經是 API 位址（normalizePortalURL 換算過），
// 這裡只做去尾斜線，**不重新發明第二套換算**。
func apiBaseOf(a accountCfg) string {
	return strings.TrimRight(strings.TrimSpace(a.CypherURL), "/")
}

// accountAt 取第 idx 個帳號；越界回錯（前端傳來的索引可能落後於剛改過的設定）。
func accountAt(cfg *directConfig, idx int) (accountCfg, error) {
	if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) {
		return accountCfg{}, errors.New("找不到這個知識庫")
	}
	return cfg.Accounts[idx], nil
}

// appDo 送一個請求並讀回 body。回傳 (status, body, err)；err 只代表「連不上」，
// HTTP 4xx/5xx 一律當成「連得上但被拒絕」由呼叫端判讀——
// 把兩者混成一個 error 就分不出「網路斷了」與「密碼過期了」。
func appDo(req *http.Request, timeout time.Duration) (int, []byte, error) {
	res, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return 0, nil, errors.New("連不上這個知識庫——請確認網路正常")
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20)) // App 自帶畫面可能不小，但給上限
	return res.StatusCode, b, nil
}

// appErrMessage 從實例回的 JSON 撈 error 欄位；撈不到就用狀態碼講人話。
func appErrMessage(status int, body []byte) string {
	var e struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &e) == nil && strings.TrimSpace(e.Error) != "" {
		return e.Error
	}
	switch status {
	case http.StatusNotFound:
		return "這個知識庫還沒有 App 功能（實例版本較舊，更新後就會出現）"
	case http.StatusUnauthorized:
		return "這個知識庫需要重新連線一次"
	case http.StatusForbidden:
		return "這個知識庫不允許這個動作"
	}
	return fmt.Sprintf("知識庫回了 HTTP %d", status)
}

// ── 同步憑證（小幫手唯一的鑰匙）─────────────────────────────────────────

// syncKey：這個帳號連線時拿到的憑證（kbdb_key）；空字串＝舊版連的帳號，要重新連線一次。
func syncKey(a accountCfg) string { return strings.TrimSpace(a.KbdbKey) }

// reconnectMsg：憑證沒有或被雲端認定失效時，畫面上唯一的話。不提密碼、不提過期。
func reconnectMsg(name string) string {
	return "「" + name + "」需要重新連線一次（這台電腦的連線憑證已失效或太舊）"
}

// prepareKey（inkstone/arcrun-rag#402，leo：同步鑰匙有效時不准叫用戶重新連線）：
// 帳號手上若是舊的整台租戶金鑰（不是 dk1），先用它加上 email 背景向雲端換綁本人的 dk1，換到就存起來，
// 用戶看不到。回傳：
//
//	reconnect  ＝雲端說帳號停用／被移出（account_inactive）——唯一合法的「請重新連線」
//	transient  ＝暫時換不到（網路、雲端忙）的白話句，**不是**請重連；呼叫端直接講這句、別去打 Portal
//
// 兩個都空＝照常用 cfg.Accounts[idx].KbdbKey（已是 dk1、或這台雲端沒有換發功能而照舊行為）。
func prepareKey(cfg *directConfig, idx int) (reconnect bool, transient string) {
	if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) {
		return false, ""
	}
	a := &cfg.Accounts[idx]
	if syncKey(*a) == "" || collector.IsBoundKey(a.KbdbKey) {
		return false, ""
	}
	tenant := strings.TrimSpace(a.APIKey)
	if tenant == "" {
		tenant = strings.TrimSpace(a.Namespace)
	}
	ex := collector.ExchangeLegacyKey(a.CypherURL, tenant, a.Email, a.KbdbKey)
	switch {
	case ex.Key != "":
		a.KbdbKey = ex.Key
		collector.RegisterCypherKey(tenant, ex.Key)
		if err := updateCfg("同步憑證換成綁本人的", func(c *directConfig) (bool, error) {
			if idx < len(c.Accounts) && c.Accounts[idx].CypherURL == a.CypherURL {
				c.Accounts[idx].KbdbKey = ex.Key
				return true, nil
			}
			return false, nil
		}); err != nil {
			appLog("同步憑證已換成綁本人的，但寫回設定檔失敗（本次仍有效）：%v", err)
		}
		return false, ""
	case ex.Inactive:
		return true, ""
	case ex.Err != nil:
		return false, "「" + accountName(*a) + "」暫時連不上，請稍後再試（不需要重新連線）"
	}
	return false, ""
}

// UIEmbedToken＝嵌入 Portal 時要交給它的那一把憑證（inkstone/arcrun-rag#137 方向 A）。
type UIEmbedToken struct {
	Token string `json:"token"`
	// NeedsReconnect＝這台電腦對這個知識庫的連線憑證沒有或已失效（帳號停用／被移出／太舊）。
	// 畫面請用戶「重新連線」，不是壞掉的登入頁。
	NeedsReconnect bool   `json:"needsReconnect"`
	Error          string `json:"error"`
}

// GetEmbedToken 把這個帳號的同步憑證（dk1）交給嵌在視窗裡的 Portal。
//
// 🔴 為什麼只留這一支：App 區的畫面與動作轉發已經拿掉（不留第二套畫面），
//
//	Portal 是唯一一份；它在 iframe 裡用這把憑證以本人身分運作（Arcrun#580 起 Portal 端點認 dk1，
//	Arcrun#611 讓 Portal 在 `?embed=helper` 時收這把）。憑證只經 postMessage 交給那個 Portal 的 origin，
//	不寫進頁面網址、不落任何檔。
//	沒有／失效 ⇒ NeedsReconnect，沿用連線精靈，沒有密碼框。
func (a *App) GetEmbedToken(accIdx int) UIEmbedToken {
	out := UIEmbedToken{}
	cfg, _ := loadCfg()
	acc, err := accountAt(cfg, accIdx)
	if err != nil {
		out.Error = err.Error()
		return out
	}
	if rc, tr := prepareKey(cfg, accIdx); rc {
		out.NeedsReconnect, out.Error = true, reconnectMsg(accountName(acc))
		return out
	} else if tr != "" {
		out.Error = tr
		return out
	}
	acc, _ = accountAt(cfg, accIdx)
	// #402 第 29 則：自己沒有 dk1（只靠舊 api_key、或舊金鑰換不到）⇒ 借連著它的帳號換一張 Portal 登入票。
	if !collector.IsBoundKey(syncKey(acc)) {
		if t, via, _ := linkTicketFor(cfg, accIdx); t != "" {
			appLog("帳號 %d（%s）：沒有 dk1，借「%s」的連結換到登入票", accIdx, accountName(acc), via)
			out.Token = t
			return out
		}
	}
	if syncKey(acc) == "" {
		out.NeedsReconnect, out.Error = true, reconnectMsg(accountName(acc))
		return out
	}
	out.Token = syncKey(acc)
	return out
}
