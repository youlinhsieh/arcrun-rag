package main

// loginpick.go — 開視窗前挑「真的登得進去」的帳號（inkstone/arcrun-rag#402，正式版 0.18.137 緊急）。
//
// 🔴 2026-12-08 leo 的 Mac 實撞：三個帳號都是舊租戶金鑰（或根本沒有），預設帳號又是 stage，
//    視窗開在 Portal 登入頁；leo 填 leo21c 的密碼送到 stage ⇒「email 或密碼錯誤」。
// 做法：
//   · 連得上的帳號先各自試一次「舊金鑰換 dk1」（prepare），換到的就是備妥登入票的帳號
//   · 優先開備妥的帳號；沒有就開還有舊金鑰的（舊雲端的 Portal 登入頁仍認密碼）；最後才是完全沒金鑰／已停用的
//   · 沒金鑰／已停用的帳號不開 Portal 登入頁，改開預填網址與 email 的連線畫面，並用一句話講原因

import (
	"strings"
	"sync"

	collector "arcrun-rag/collector"
)

const (
	rankBound    = 0 // dk1：登入票已備妥
	rankLegacy   = 1 // 舊租戶金鑰、雲端沒有換發功能：Portal 登入頁（舊雲端）仍可用
	rankNoKey    = 2 // 沒有任何同步憑證：只能重新連線
	rankInactive = 3 // 雲端說帳號停用／被移出：只能重新連線
)

func rankName(r int) string {
	switch r {
	case rankBound:
		return "已備妥（dk1）"
	case rankLegacy:
		return "舊金鑰、雲端不能換發"
	case rankNoKey:
		return "沒有同步憑證"
	}
	return "帳號停用或被移出"
}

func accountRank(a accountCfg, inactive bool) int {
	switch {
	case inactive:
		return rankInactive
	case collector.IsBoundKey(a.KbdbKey):
		return rankBound
	case strings.TrimSpace(a.KbdbKey) != "":
		return rankLegacy
	}
	return rankNoKey
}

// pickLoginAccount 是（扣掉探測與換發）可測的純邏輯：
// 連得上的帳號依序呼叫 prepare（舊金鑰換 dk1；回 true＝雲端說帳號停用），再依 rank 挑最好的，同 rank 從 cur 起算。
// 回 (編號, 它的 rank, 全部 rank)；全部連不上回 -1。
//
// leo 12-08 裁定：開「整合頁所在的主帳號」——把其他帳號連進來的那一台（Portal 跨帳號互連 links 的擁有者），
// 不是清單第一個、也不是設定檔預設。mainScore(i)＝帳號 i 的連結清單裡有幾個是小幫手也連著的其他帳號；
// 分數最高（>0）的就是主帳號。判不出（沒有人連過別人、或查不到）退回：登入票備妥的 → 預設帳號起算的順序。
func pickLoginAccount(cfg *directConfig, cur int, reachable func(string) bool, prepare func(idx int) bool, mainScore func(idx int) int) (int, int, []int) {
	n := len(cfg.Accounts)
	ranks := make([]int, n)
	if n == 0 {
		return -1, 0, ranks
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
	best := -1
	score := make([]int, n)
	for k := 0; k < n; k++ {
		i := (cur + k) % n
		if !ok[i] {
			continue
		}
		inactive := false
		if k2 := strings.TrimSpace(cfg.Accounts[i].KbdbKey); k2 != "" && !collector.IsBoundKey(k2) && prepare != nil {
			inactive = prepare(i)
		}
		ranks[i] = accountRank(cfg.Accounts[i], inactive)
	}
	if mainScore != nil {
		var sw sync.WaitGroup
		for i := 0; i < n; i++ {
			if ok[i] && ranks[i] == rankBound {
				sw.Add(1)
				go func(i int) { defer sw.Done(); score[i] = mainScore(i) }(i)
			}
		}
		sw.Wait()
	}
	for k := 0; k < n; k++ {
		i := (cur + k) % n
		if !ok[i] {
			continue
		}
		if best < 0 || score[i] > score[best] || (score[i] == score[best] && ranks[i] < ranks[best]) {
			best = i
		}
	}
	if best < 0 {
		return -1, 0, ranks
	}
	return best, ranks[best], ranks
}

// linkedMainScore：帳號 acc 在雲端的連結清單裡，有幾個是小幫手也連著的其他帳號。查不到回 0。
func linkedMainScore(cfg *directConfig, i int) int {
	acc := cfg.Accounts[i]
	if !collector.IsBoundKey(acc.KbdbKey) {
		return 0
	}
	rows, e := listPrimaryLinks(apiBaseOf(acc), syncKey(acc))
	if e != nil {
		return 0
	}
	n := 0
	for j, other := range cfg.Accounts {
		if j != i && hasLink(rows, apiBaseOf(other)) {
			n++
		}
	}
	return n
}

// reconnectNotice：連線畫面上方那一句。不提密碼過期、不叫用戶去試別的。
func reconnectNotice(a accountCfg, rank int) string {
	name := accountName(a)
	if rank == rankInactive {
		return "「" + name + "」這個帳號已停用或被移出這個知識庫。請確認帳號無誤後重新連線一次（網址與 Email 已幫你填好）。"
	}
	return "「" + name + "」的連線憑證不見了或太舊。重新連線一次就好（網址與 Email 已幫你填好，只需輸入這個知識庫的密碼）。"
}

// seedSummary：app.log 用的一行——每個帳號有沒有寫登入票（只寫名字與結果，不寫憑證）。
// srcs[i]（可為 nil）＝沒有 dk1 的帳號借連結換票的結果（"連結換票（借「xx」）"或"沒寫（原因）"）。
func seedSummary(accs []accountCfg, srcs map[int]string) string {
	var parts []string
	for i, a := range accs {
		st := "沒寫（" + rankName(accountRank(a, false)) + "）"
		if collector.IsBoundKey(a.KbdbKey) {
			st = "已寫入"
		} else if v, ok := srcs[i]; ok {
			st = v
		}
		parts = append(parts, accountName(a)+"＝"+st)
	}
	return strings.Join(parts, "；")
}
