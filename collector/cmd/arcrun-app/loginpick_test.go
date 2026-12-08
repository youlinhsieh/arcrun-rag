package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func acct(name, host, key string) accountCfg {
	return accountCfg{InstanceName: name, CypherURL: "https://" + host, KbdbKey: key, Email: name + "@x.com", APIKey: "ns" + name}
}

// leo 的 Mac 現場：預設帳號 stage 沒有金鑰，leo21c 有舊金鑰且換得到 ⇒ 要開 leo21c，不是預設的 stage。
func TestPickLoginAccountPrefersReadyOverDefault(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{
		acct("geek", "arcrun-cypher-executor.a.workers.dev", ""),
		acct("youlin", "arcrun-cypher-executor.b.workers.dev", ""),
		acct("leo21c", "arcrun-cypher-executor.c.workers.dev", "legacyKey"),
	}}
	prepared := 0
	i, rank, ranks := pickLoginAccount(cfg, 1, func(string) bool { return true }, func(i int) bool {
		prepared++
		cfg.Accounts[i].KbdbKey = "dk1.new" // 換發成功
		return false
	}, nil)
	if i != 2 || rank != rankBound || prepared != 1 {
		t.Fatalf("應開換到 dk1 的 leo21c，得到 i=%d rank=%d prepared=%d ranks=%v", i, rank, prepared, ranks)
	}
}

func TestPickLoginAccountNoKeyShowsReconnect(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{acct("youlin", "arcrun-cypher-executor.b.workers.dev", "")}}
	i, rank, _ := pickLoginAccount(cfg, 0, func(string) bool { return true }, nil, nil)
	if i != 0 || rank != rankNoKey {
		t.Fatalf("沒金鑰應是 rankNoKey，得到 %d %d", i, rank)
	}
	n := reconnectNotice(cfg.Accounts[0], rank)
	if !strings.Contains(n, "重新連線") || strings.Contains(n, "密碼錯誤") {
		t.Fatalf("提示不對：%s", n)
	}
}

func TestPickLoginAccountLegacyOldServerKeepsPortal(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{acct("leo21c", "arcrun-cypher-executor.c.workers.dev", "legacy")}}
	_, rank, _ := pickLoginAccount(cfg, 0, func(string) bool { return true }, func(int) bool { return false }, nil)
	if rank != rankLegacy {
		t.Fatalf("雲端不能換發時舊金鑰帳號仍開 Portal，得到 rank %d", rank)
	}
}

func TestPickLoginAccountInactiveAndUnreachable(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{
		acct("a", "arcrun-cypher-executor.a.workers.dev", "legacy"),
		acct("b", "arcrun-cypher-executor.b.workers.dev", "dk1.ok"),
	}}
	i, _, ranks := pickLoginAccount(cfg, 0, func(u string) bool { return strings.Contains(u, ".a.") }, func(int) bool { return true }, nil)
	if i != 0 || ranks[0] != rankInactive {
		t.Fatalf("唯一連得上的是停用帳號：i=%d ranks=%v", i, ranks)
	}
	if !strings.Contains(reconnectNotice(cfg.Accounts[0], rankInactive), "停用") {
		t.Fatal("停用要講停用")
	}
	if i, _, _ := pickLoginAccount(cfg, 0, func(string) bool { return false }, nil, nil); i != -1 {
		t.Fatalf("全連不上要 -1，得到 %d", i)
	}
}

// 端到端：模擬 Arcrun#580 的換發端點（GET /portal/daemon/key?email=，Bearer 舊租戶金鑰）。
func TestPrepareKeyExchangesAgainstEndpointShape(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", t.TempDir())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/portal/daemon/key" || r.URL.Query().Get("email") != "leo@x.com" || r.Header.Get("Authorization") != "Bearer legacyKey" {
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"code":"reconnect_required","reason":"key_invalid"}`))
			return
		}
		_, _ = w.Write([]byte(`{"success":true,"kbdb_key":"dk1.fresh","scope":"member"}`))
	}))
	defer srv.Close()
	cfg := &directConfig{Accounts: []accountCfg{{InstanceName: "x", CypherURL: srv.URL, KbdbKey: "legacyKey", Email: "leo@x.com", APIKey: "ns1"}}}
	inactive, transient := prepareKey(cfg, 0)
	if inactive || transient != "" || cfg.Accounts[0].KbdbKey != "dk1.fresh" {
		t.Fatalf("應換到 dk1：inactive=%v transient=%q key=%s", inactive, transient, cfg.Accounts[0].KbdbKey)
	}
}

// leo 12-08：整合頁在哪就開哪——leo21c 把另外兩個連進來，主帳號是 leo21c，不是第一個、不是預設。
func TestPickLoginAccountOpensIntegrationOwner(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{
		acct("geek", "arcrun-cypher-executor.a.workers.dev", "dk1.g"),
		acct("youlin", "arcrun-cypher-executor.b.workers.dev", "dk1.y"),
		acct("leo21c", "arcrun-cypher-executor.c.workers.dev", "dk1.l"),
	}}
	score := func(i int) int {
		if i == 2 {
			return 2
		}
		return 0
	}
	i, _, _ := pickLoginAccount(cfg, 1, func(string) bool { return true }, nil, score)
	if i != 2 {
		t.Fatalf("應開整合頁所在的 leo21c，得到 %d", i)
	}
	// 誰都沒連過別人：照原順序（預設帳號起算）
	if i, _, _ := pickLoginAccount(cfg, 1, func(string) bool { return true }, nil, func(int) int { return 0 }); i != 1 {
		t.Fatalf("判不出主帳號時照預設，得到 %d", i)
	}
}

// 真的讀 /portal/data/links：linkedMainScore 數出「連著小幫手也連的帳號」。
func TestLinkedMainScoreCountsLinkedAccounts(t *testing.T) {
	other := httptest.NewServer(http.NotFoundHandler())
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/portal/data/links" || r.Header.Get("Authorization") != "Bearer dk1.main" {
			w.WriteHeader(401)
			return
		}
		_, _ = w.Write([]byte(`{"linked":[{"base_url":"` + other.URL + `"}],"issued":[],"max":5}`))
	}))
	defer srv.Close()
	cfg := &directConfig{Accounts: []accountCfg{
		{InstanceName: "main", CypherURL: srv.URL, KbdbKey: "dk1.main"},
		{InstanceName: "other", CypherURL: other.URL, KbdbKey: "dk1.o"},
	}}
	if got := linkedMainScore(cfg, 0); got != 1 {
		t.Fatalf("主帳號應連著 1 個，得到 %d", got)
	}
	if got := linkedMainScore(cfg, 1); got != 0 {
		t.Fatalf("另一台沒有連結，得到 %d", got)
	}
}
