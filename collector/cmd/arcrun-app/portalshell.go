package main

// portalshell.go — 小幫手視窗＝直接載入該帳號 Portal 的 webview（inkstone/arcrun-rag#418，
// 爸爸意圖 inkstone/InkStoneCo#382）。
//
// 🔴 leo 12-05：「只是一個 webview，不需要維護兩套，雲改了小幫手就改了」。
//    畫面只有 Portal 一套：視窗不再有自己的帳號列、頁簽、統計列、聊天、知識卡頁，也不再 iframe 套 Portal。
//    本檔只管：視窗要載入哪個網址、哪些網頁有資格呼叫小幫手的橋。
//    小幫手與 Portal 交資料的形狀以 inkstone/Arcrun#619 第 3 則「小幫手 ↔ Portal 狀態約定 v1」為準
//    （helperstatus.go 快照、helperbridge.go 動作與注入）。

import (
	"net/url"
	"strings"
)

// embedQuery 是 Portal 認得「我在小幫手裡」的網址參數（沿用 inkstone/Arcrun#611 那一條）。
const embedQuery = "embed=helper"

// portalBaseURL 由帳號算出它的 Portal 網址（結尾帶 /portal/）。
// 與舊前端 libPortalURL 同一套規則：私有雲有存網頁網址就用它；雲端帳號把 API 子網域換成網頁子網域。
func portalBaseURL(host, portalURL string) string {
	if p := strings.TrimSpace(portalURL); p != "" {
		return strings.TrimRight(p, "/") + "/portal/"
	}
	h := strings.Replace(host, "arcrun-cypher-executor.", "arcrun-rag-ui.", 1)
	return "https://" + h + "/portal/"
}

// portalStartURL 是視窗要載入的網址：Portal 首頁＋ ?embed=helper。
func portalStartURL(host, portalURL string) string {
	return portalBaseURL(host, portalURL) + "?" + embedQuery
}

// originOf 取出網址的 origin（scheme://host[:port]）；解不開回空字串。
func originOf(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// portalOrigin 是帳號的 Portal origin（Portal 用自己的 location.origin 對應快照裡的那一筆）。
func portalOrigin(host, portalURL string) string {
	return originOf(portalBaseURL(host, portalURL))
}

// allowedPortalOrigins 列出所有已連帳號的 Portal origin（去重、保序）。
// 兩處用它：Wails 的 BindingsAllowedOrigins（只有這些網頁能呼叫小幫手的橋）、
// 注入腳本內的 origin 檢查（視窗被帶去別的網站就不交出橋）。
func allowedPortalOrigins(accounts []accountCfg) []string {
	seen := map[string]bool{}
	var out []string
	for _, a := range accounts {
		o := portalOrigin(shortHost(a.CypherURL), a.PortalURL)
		if o != "" && !seen[o] {
			seen[o] = true
			out = append(out, o)
		}
	}
	return out
}

// bindingOrigins 是 Wails 的 BindingsAllowedOrigins（第一道門，逗號分隔；內嵌連線畫面的來源 Wails 自己會加）。
// 雲端帳號的 Portal 在 *.*.workers.dev 或 *.arcrun.dev；私有雲（自訂網址／埠）依啟動當下已連的帳號列出。
// 之後新連的私有雲帳號要重開一次小幫手才會加進來——連線畫面會這樣告訴使用者。
// 真正擋人的是第二道（bridgeSecret 暗號＋注入腳本的 origin 完全比對），這一道只是縮小範圍。
func bindingOrigins(accounts []accountCfg) string {
	list := []string{"https://*.*.workers.dev", "https://*.arcrun.dev"}
	list = append(list, allowedPortalOrigins(accounts)...)
	return strings.Join(list, ",")
}

// originCoveredAtStartup 回答「這個 origin 在啟動時已經被第一道門放行了嗎」。
func originCoveredAtStartup(startup string, origin string) bool {
	for _, o := range strings.Split(startup, ",") {
		o = strings.TrimSpace(o)
		if o == origin {
			return true
		}
		if strings.HasPrefix(o, "https://*.*.workers.dev") && strings.HasPrefix(origin, "https://") && strings.HasSuffix(origin, ".workers.dev") && strings.Count(strings.TrimPrefix(origin, "https://"), ".") == 3 {
			return true
		}
		if o == "https://*.arcrun.dev" && strings.HasPrefix(origin, "https://") && strings.HasSuffix(origin, ".arcrun.dev") && strings.Count(strings.TrimPrefix(origin, "https://"), ".") == 2 {
			return true
		}
	}
	return false
}

// portalSessionSeedJS（#418 第 10 則）：小幫手視窗是「頂層」載入 Portal（不是 iframe），
// Portal 在頂層時讀 localStorage 的 arcrun_portal_session 當登入票（Arcrun#619 假設 5：由小幫手預先寫好）。
// Portal 端點認 dk1（Arcrun#580），所以把這個帳號的同步憑證寫進去、重載一次，開出來就是已登入的 Portal，
// 不出現登入頁、不要求重打密碼（leo 11-28）。
//   · 只在網址的 origin＝這個帳號的 Portal origin 時寫（別的網站拿不到憑證）
//   · 已經是同一把就什麼都不做
//   · 每個分頁工作階段最多重載一次（sessionStorage 記號）：憑證若被雲端拒絕，Portal 會清掉它並回登入頁，
//     這時不再寫、不再重載，避免無限迴圈
func portalSessionSeedJS(origin, token string) string {
	return "(function(){try{" +
		"if(location.origin!==" + jsExpr(origin) + ")return;" +
		"var k='arcrun_portal_session',t=" + jsExpr(token) + ";" +
		"if(localStorage.getItem(k)===t)return;" +
		"if(sessionStorage.getItem('__arcrunSeeded'))return;" +
		"sessionStorage.setItem('__arcrunSeeded','1');" +
		"localStorage.setItem(k,t);location.reload();" +
		"}catch(e){}})();"
}

// portalSeedScripts：每個用同步憑證（dk1）連著的帳號各一份登入票腳本（各自只在自己的 origin 生效）。
// 舊式租戶金鑰（非 dk1）不寫——那不是 Portal 認得的登入票。
//
// extra＝沒有 dk1 的帳號借別的帳號連結換到的登入票（linkticket.go，只在記憶體；索引對應 accs）。
func portalSeedScripts(accs []accountCfg, extra map[int]string) []string {
	var out []string
	for i, acc := range accs {
		k := syncKey(acc)
		if !strings.HasPrefix(k, "dk1.") {
			k = extra[i]
		}
		if k != "" {
			out = append(out, portalSessionSeedJS(portalOrigin(shortHost(acc.CypherURL), acc.PortalURL), k))
		}
	}
	return out
}
