package main

// linkticket.go — 只靠舊 api_key 連上的帳號，也直接登入（inkstone/arcrun-rag#402 第 29 則，leo 12-08）。
//
// 現有機制盤點（本檔只接線，不另造第二套）：
//
//	① 綁本人的 dk1（kbdb_key，連線精靈發）          ——雲端 /portal/* 直接認它當 Portal 登入票（Arcrun#580）
//	② ExchangeLegacyKey                              ——手上有「整台租戶金鑰」或「舊 Portal 登入票」才換得到 dk1；
//	                                                    只有 8 碼租戶名（api_key＝namespace）的帳號沒有任何祕密可證明身分，換不到
//	③ loginpick 的 rankNoKey                         ——沒有任何同步憑證 ⇒ 不發登入票
//	④ Arcrun#636 的連結換票                           ——主帳號 Portal「＋」帳密連線時存的連結金鑰：
//	                                                    `GET /portal/data/links`（列連結）＋`POST /portal/data/links/:id/session`（換對方的 Portal 登入票，
//	                                                    權限＝發金鑰那個人本來的 Portal 權限，不多不少）
//	⑤ account-token 橋（helperbridge.go）             ——Portal 向小幫手要某個已連帳號的票
//
// 做法：帳號 B 沒有 dk1 時，借「手上有 dk1、且在雲端連結清單裡有 B」的帳號 A，用 A 的 dk1 向 A 的雲端換 B 的登入票（④）。
//
// 🔴 安全：
//   · 票只放在記憶體（10 分鐘），不寫設定檔、不進 log；只交給 B 自己的 Portal origin（橋與種票腳本都比對 origin）。
//   · 只有 A 的雲端認得 A 的 dk1 時才換得到；邀請碼那種唯讀連結雲端會回 403 link_not_login ⇒ 照舊行為（請重新連線），不放寬。
//   · 沒有任何帳號有 dk1、或 A 沒連過 B ⇒ 換不到，老實回原因；不發明新的鑰匙種類，不叫雲端接受租戶名當憑證。

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	collector "arcrun-rag/collector"
)

const (
	linkTicketTTL     = 10 * time.Minute
	linkTicketFailTTL = 2 * time.Minute
)

type cachedTicket struct {
	token string
	via   string // 借用的帳號名（只給 log）
	why   string // 換不到時的原因（token 空＝這是「換不到」的短暫記憶，避免每次載入頁面都打雲端）
	exp   time.Time
}

var (
	linkTicketMu    sync.Mutex
	linkTicketCache = map[string]cachedTicket{}
)

func forgetLinkTickets() {
	linkTicketMu.Lock()
	linkTicketCache = map[string]cachedTicket{}
	linkTicketMu.Unlock()
}

// linkTicketFor 替帳號 idx（沒有 dk1）向「連著它的帳號」換一張 Portal 登入票。
// 回 (票, 借用的帳號名, 換不到的原因)；票空＝換不到，原因是給 app.log 的一句話（不含憑證）。
func linkTicketFor(cfg *directConfig, idx int) (token, via, why string) {
	if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) {
		return "", "", "找不到這個帳號"
	}
	target := cfg.Accounts[idx]
	tbase := apiBaseOf(target)
	if tbase == "" {
		return "", "", "沒有網址"
	}
	linkTicketMu.Lock()
	if c, ok := linkTicketCache[tbase]; ok && time.Now().Before(c.exp) {
		linkTicketMu.Unlock()
		return c.token, c.via, c.why
	}
	linkTicketMu.Unlock()

	tried := false
	why = "沒有別的帳號有同步憑證可以借"
	for j, other := range cfg.Accounts {
		if j == idx || !collector.IsBoundKey(other.KbdbKey) || sameOrigin(apiBaseOf(other), tbase) {
			continue
		}
		tried = true
		rows, lerr := listPrimaryLinks(apiBaseOf(other), syncKey(other))
		if lerr != nil {
			why = "「" + accountName(other) + "」的連結清單讀不到：" + lerr.msg
			continue
		}
		linkID := ""
		for _, r := range rows {
			if sameOrigin(r.BaseURL, tbase) {
				linkID = r.LinkID
				break
			}
		}
		if linkID == "" {
			why = "「" + accountName(other) + "」沒有連過這個帳號"
			continue
		}
		status, raw, err := chatBearer(apiBaseOf(other), http.MethodPost, "/portal/data/links/"+url.PathEscape(linkID)+"/session", syncKey(other), nil, appReadTimeout)
		if err != nil {
			why = "向「" + accountName(other) + "」換票連不上：" + err.Error()
			continue
		}
		var body struct {
			Token          string `json:"token"`
			NeedsReconnect bool   `json:"needs_reconnect"`
		}
		_ = json.Unmarshal(raw, &body)
		switch {
		case status == http.StatusOK && body.Token != "":
			linkTicketMu.Lock()
			linkTicketCache[tbase] = cachedTicket{token: body.Token, via: accountName(other), exp: time.Now().Add(linkTicketTTL)}
			linkTicketMu.Unlock()
			return body.Token, accountName(other), ""
		case body.NeedsReconnect:
			why = "「" + accountName(other) + "」連這個帳號的連結不是帳密連的（或已被切斷），換不了登入票"
		default:
			why = "「" + accountName(other) + "」換票被拒（HTTP " + strconv.Itoa(status) + "）"
		}
	}
	_ = tried
	linkTicketMu.Lock()
	linkTicketCache[tbase] = cachedTicket{why: why, exp: time.Now().Add(linkTicketFailTTL)}
	linkTicketMu.Unlock()
	return "", "", why
}

// accountTicket：這個帳號開 Portal 要用的登入票。
// 自己有 dk1 ⇒ 就是 dk1；否則借連著它的帳號換一張。src 給 app.log 用；換不到時 why 說原因（不含憑證）。
func accountTicket(cfg *directConfig, idx int) (token, src, why string) {
	if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) {
		return "", "", "找不到這個帳號"
	}
	if k := syncKey(cfg.Accounts[idx]); collector.IsBoundKey(k) {
		return k, "dk1", ""
	}
	t, via, why := linkTicketFor(cfg, idx)
	if t != "" {
		return t, "連結換票（借「" + via + "」）", ""
	}
	return "", "", why
}
