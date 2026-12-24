package main

// portal_resolve.go — 找出「真的打得開的 Portal 網址」（inkstone/arcrun-rag#507）。
//
// 🔴 2026-12-24 大前實撞：視窗整片白、只有「404 Not Found」。
//    私有雲的網頁（:443）與 API（:8443）是不同位址；設定檔裡沒有存網頁位址時，
//    portalBaseURL 直接拿 API 位址加 /portal/ ⇒ API 那一台回 404。
//    原本 portalReachable 把 404 也算「連得上」，所以照樣開過去。
// 做法：
//   · 候選位址（存的、用戶填的、CF 規則換算的、API 本身、API 去掉埠）逐一問 /portal/，
//     回應不是 404／5xx 的第一個就是 Portal。
//   · 連線時（Connect）與開視窗時（healPortalURLs）都用它；找到就存進 portal_url，資料夾與帳號不動。

import (
	"net/http"
	neturl "net/url"
	"strings"
	"sync"
)

// portalPageOK：這個 /portal/ 回的是一張真的頁面。404、5xx 都不是（代理有開、後面沒有 Portal）。
// 401／403 算是（Portal 自己會處理登入）。
func portalPageOK(status int) bool {
	return status < 400 || status == http.StatusUnauthorized || status == http.StatusForbidden
}

// portalCandidates 列出可能的 Portal origin（去重、保序，越前面越優先）。
func portalCandidates(cypherURL, typed, saved string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(o string) {
		if o != "" && !seen[o] {
			seen[o] = true
			out = append(out, o)
		}
	}
	add(originOf(saved))
	add(originOf(typed))
	add(originOf(portalBaseURL(shortHost(cypherURL), "")))
	add(originOf(cypherURL))
	if u, err := neturl.Parse(strings.TrimSpace(cypherURL)); err == nil && u.Hostname() != "" {
		host := u.Hostname()
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		add("https://" + host) // 網頁走標準埠、API 走別的埠（例：:443 與 :8443）
		if u.Scheme == "http" {
			add("http://" + host)
		}
		add(originOf(portalBaseURL(host, "")))
	}
	return out
}

// firstPortalOrigin 同時問所有候選，回傳順序上第一個打得開的；都不行回 ""。
func firstPortalOrigin(cands []string, probe func(origin string) bool) string {
	ok := make([]bool, len(cands))
	var wg sync.WaitGroup
	for i, c := range cands {
		wg.Add(1)
		go func(i int, c string) { defer wg.Done(); ok[i] = probe(c) }(i, c)
	}
	wg.Wait()
	for i, c := range cands {
		if ok[i] {
			return c
		}
	}
	return ""
}

// probePortalOrigin：真的去問 origin/portal/。
func probePortalOrigin(origin string) bool {
	c := &http.Client{Timeout: probeTimeout}
	resp, err := c.Get(strings.TrimRight(origin, "/") + "/portal/")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return portalPageOK(resp.StatusCode)
}

// resolvePortalURL 回傳要存進 portal_url 的值：
//   - 照 portalBaseURL 的預設規則就打得開 ⇒ ""（不存，雲端帳號維持原樣）
//   - 別的位址打得開 ⇒ 那個 origin
//   - 都打不開 ⇒ ""，ok=false（呼叫端要老實講，不存一個會變 404 的位址）
func resolvePortalURL(cypherURL, typed, saved string, probe func(string) bool) (portal string, ok bool) {
	found := firstPortalOrigin(portalCandidates(cypherURL, typed, saved), probe)
	if found == "" {
		return "", false
	}
	if found == originOf(portalBaseURL(shortHost(cypherURL), "")) {
		return "", true
	}
	return found, true
}

// healPortalURLs：開視窗前，把「存了但打不開」的帳號自動找回正確的 Portal 位址（資料夾、帳號都不動）。
// 回傳有幾個帳號被修好。只在預設位址打不開時才多問，平常一帳號一次請求。
func healPortalURLs() int { return healPortalURLsWith(portalReachable, probePortalOrigin) }

func healPortalURLsWith(reach func(string) bool, probe func(string) bool) int {
	cfg, err := loadCfg()
	if err != nil || cfg == nil || len(cfg.Accounts) == 0 {
		return 0
	}
	raws, _ := cfg.raw["accounts"].([]any)
	if len(raws) != len(cfg.Accounts) {
		return 0
	}
	fixed := make([]string, len(cfg.Accounts))
	var wg sync.WaitGroup
	for i, acc := range cfg.Accounts {
		wg.Add(1)
		go func(i int, acc accountCfg) {
			defer wg.Done()
			if reach(portalBaseURL(shortHost(acc.CypherURL), acc.PortalURL)) {
				return
			}
			if p, ok := resolvePortalURL(acc.CypherURL, "", acc.PortalURL, probe); ok && p != "" && p != originOf(acc.PortalURL) {
				fixed[i] = p
			}
		}(i, acc)
	}
	wg.Wait()
	n := 0
	for i, p := range fixed {
		if p == "" {
			continue
		}
		if m, ok := raws[i].(map[string]any); ok {
			m["portal_url"] = p
			n++
			appLog("帳號 %d（%s）原本的網頁位址打不開，自動改用 %s", i, accountName(cfg.Accounts[i]), p)
		}
	}
	if n > 0 {
		if err := writeRawCfg(cfg.raw); err != nil {
			appLog("網頁位址修復未能儲存：%v", err)
			return 0
		}
	}
	return n
}
