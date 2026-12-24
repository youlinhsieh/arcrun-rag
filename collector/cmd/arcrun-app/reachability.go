package main

// reachability.go — 開視窗前先確認要去的 Portal 連得上（inkstone/arcrun-rag#418 第 8 則）。
//
// 🔴 2026-12-05 leo 的 Mac 實撞：Stage 設定檔第一個帳號是已不存在的本機測試實例
//    （127.0.0.1:8081），視窗直接 location.replace 過去 ⇒ 連線被拒、頁面不動，
//    畫面永遠停在「正在打開…」。一個連不上的帳號不能讓整個視窗卡死。
// 做法：hello 時先探一次目前帳號；連不上就照順序換下一個連得上的帳號；
//      全部都連不上才回「離線」畫面（自動重試，不要求重打密碼、不動設定檔）。

import (
	"net/http"
	"sync"
	"time"
)

// probeTimeout：探一個 Portal 最多等多久。只看「連不連得上」，不看內容。
const probeTimeout = 4 * time.Second

// portalReachable：回的是一張真的頁面才算（401／403 算，憑證問題交給 Portal 自己處理）。
// 連線層失敗（拒絕連線、DNS、逾時）、404、5xx 都不算——#507：404 也開過去，視窗就整片白。
func portalReachable(url string) bool {
	c := &http.Client{
		Timeout: probeTimeout,
		// 不跟轉址：轉址本身就證明伺服器在。
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := c.Get(url)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return portalPageOK(resp.StatusCode)
}

// pickReachableAccount 是純函式（可測）：從 cur 開始照順序找第一個連得上的帳號，
// 回傳它的編號；全部都連不上回 -1。各帳號同時探，總等待時間最多一個 probeTimeout。
func pickReachableAccount(cfg *directConfig, cur int, reachable func(string) bool) int {
	n := len(cfg.Accounts)
	if n == 0 {
		return -1
	}
	if cur < 0 || cur >= n {
		cur = 0
	}
	ok := make([]bool, n)
	var wg sync.WaitGroup
	for i, acc := range cfg.Accounts {
		wg.Add(1)
		go func(i int, url string) {
			defer wg.Done()
			ok[i] = reachable(url)
		}(i, portalBaseURL(shortHost(acc.CypherURL), acc.PortalURL))
	}
	wg.Wait()
	for k := 0; k < n; k++ {
		if i := (cur + k) % n; ok[i] {
			return i
		}
	}
	return -1
}
