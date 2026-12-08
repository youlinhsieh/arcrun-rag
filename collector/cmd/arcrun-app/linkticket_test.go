package main

// linkticket_test.go — 只靠舊 api_key 連上的帳號也直接登入（inkstone/arcrun-rag#402 第 29 則）。
// 假實例的端點路徑與回應欄位照 Arcrun `portal-data.ts` 的 GET /portal/data/links、
// POST /portal/data/links/:id/session（Arcrun#636）抄。

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

type fakeMain struct {
	srv      *httptest.Server
	key      string
	linkURL  string // 清單裡那條連結指向哪個網址（空＝沒有連結）
	sessResp string // /session 回的 JSON
	sessCode int
	lists    int32
	sessions int32
	lastAuth string
}

func newFakeMain(t *testing.T, key string) *fakeMain {
	t.Helper()
	f := &fakeMain{key: key, sessCode: 200}
	mux := http.NewServeMux()
	mux.HandleFunc("/portal/data/links", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+f.key {
			w.WriteHeader(401)
			return
		}
		atomic.AddInt32(&f.lists, 1)
		rows := []map[string]any{}
		if f.linkURL != "" {
			rows = append(rows, map[string]any{"link_id": "L1", "label": "來自 b", "base_url": f.linkURL})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"linked": rows, "issued": []any{}, "max": 8})
	})
	mux.HandleFunc("/portal/data/links/L1/session", func(w http.ResponseWriter, r *http.Request) {
		f.lastAuth = r.Header.Get("Authorization")
		if r.Method != http.MethodPost || f.lastAuth != "Bearer "+f.key {
			w.WriteHeader(401)
			return
		}
		atomic.AddInt32(&f.sessions, 1)
		w.WriteHeader(f.sessCode)
		_, _ = w.Write([]byte(f.sessResp))
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

// 設定檔：帳號 0＝只有 api_key 的舊帳號 B，帳號 1＝有 dk1 的主帳號 A，A 的連結清單裡有 B。
func legacyPair(t *testing.T) (*directConfig, *fakeMain, *httptest.Server) {
	t.Helper()
	forgetLinkTickets()
	b := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(b.Close)
	a := newFakeMain(t, "dk1.main")
	a.linkURL = b.URL
	a.sessResp = `{"token":"TICKET-B"}`
	cfg := &directConfig{Accounts: []accountCfg{
		{InstanceName: "B", CypherURL: b.URL, APIKey: "bbbbbbbb", Email: "b@x"},
		{InstanceName: "A", CypherURL: a.srv.URL, APIKey: "aaaaaaaa", KbdbKey: "dk1.main", Email: "a@x"},
	}}
	return cfg, a, b
}

func TestLinkTicket_NoKeyAccountBorrowsMainsLoginLink(t *testing.T) {
	cfg, a, _ := legacyPair(t)
	tok, via, why := linkTicketFor(cfg, 0)
	if tok != "TICKET-B" || via != "A" || why != "" {
		t.Fatalf("該借 A 的連結換到 B 的票：%q %q %q", tok, via, why)
	}
	if a.lastAuth != "Bearer dk1.main" {
		t.Fatalf("換票要用主帳號自己的 dk1，得到 %q", a.lastAuth)
	}
	// 10 分鐘內不重打雲端
	if tok2, _, _ := linkTicketFor(cfg, 0); tok2 != "TICKET-B" || a.sessions != 1 || a.lists != 1 {
		t.Fatalf("快取沒生效：sessions=%d lists=%d", a.sessions, a.lists)
	}
}

func TestLinkTicket_DoesNotWriteTicketToConfig(t *testing.T) {
	tempHome(t)
	cfg, _, _ := legacyPair(t)
	if tok, _, _ := linkTicketFor(cfg, 0); tok == "" {
		t.Fatal("該換到票")
	}
	if cfg.Accounts[0].KbdbKey != "" {
		t.Fatalf("票只放記憶體，不准寫成設定檔的憑證：%q", cfg.Accounts[0].KbdbKey)
	}
}

func TestLinkTicket_InviteStyleLinkIsNotWidened(t *testing.T) {
	cfg, a, _ := legacyPair(t)
	a.sessCode, a.sessResp = 200, `{"needs_reconnect":true,"detail":"x"}`
	tok, _, why := linkTicketFor(cfg, 0)
	if tok != "" || !strings.Contains(why, "帳密") {
		t.Fatalf("邀請碼那種連結換不到票，且要說原因：%q %q", tok, why)
	}
}

func TestLinkTicket_NoLinkOrNoMainGivesReason(t *testing.T) {
	cfg, a, _ := legacyPair(t)
	a.linkURL = ""
	if tok, _, why := linkTicketFor(cfg, 0); tok != "" || !strings.Contains(why, "沒有連過") {
		t.Fatalf("主帳號沒連過它：%q %q", tok, why)
	}
	forgetLinkTickets()
	cfg.Accounts[1].KbdbKey = ""
	if tok, _, why := linkTicketFor(cfg, 0); tok != "" || !strings.Contains(why, "沒有別的帳號") {
		t.Fatalf("沒有任何 dk1 可借：%q %q", tok, why)
	}
}

func TestLinkTicket_AccountWithDk1KeepsItsOwn(t *testing.T) {
	cfg, a, _ := legacyPair(t)
	tok, src, _ := accountTicket(cfg, 1)
	if tok != "dk1.main" || src != "dk1" || a.sessions != 0 {
		t.Fatalf("有 dk1 的帳號用自己的，不打換票：%q %q", tok, src)
	}
	tok, src, _ = accountTicket(cfg, 0)
	if tok != "TICKET-B" || !strings.Contains(src, "連結換票") {
		t.Fatalf("舊帳號走連結換票：%q %q", tok, src)
	}
}

func TestGetEmbedToken_ApiKeyOnlyAccountGetsLinkTicket(t *testing.T) {
	tempHome(t)
	cfg, _, _ := legacyPair(t)
	writeCfgFile(t, cfg)
	d := (&App{}).GetEmbedToken(0)
	if d.Token != "TICKET-B" || d.NeedsReconnect || d.Error != "" {
		t.Fatalf("開別帳號抽屜／切換不該要重新連線：%+v", d)
	}
	// 橋：account-token-request 帶 B 的 origin ⇒ 回 token，不是 needs_reconnect
	d1 := (&App{}).GetEmbedToken(1)
	if d1.Token != "dk1.main" {
		t.Fatalf("主帳號仍交 dk1：%+v", d1)
	}
}

func TestPortalSeedScripts_IncludesBorrowedTicketOnlyForItsOrigin(t *testing.T) {
	accs := []accountCfg{
		{InstanceName: "B", CypherURL: "https://b.example"},
		{InstanceName: "A", CypherURL: "https://a.example", KbdbKey: "dk1.main"},
	}
	js := portalSeedScripts(accs, map[int]string{0: "TICKET-B"})
	if len(js) != 2 {
		t.Fatalf("兩個帳號各一份：%d", len(js))
	}
	all := strings.Join(js, "\n")
	if !strings.Contains(all, "TICKET-B") || !strings.Contains(all, "dk1.main") {
		t.Fatalf("兩張票都要種：%s", all)
	}
	if got := portalSeedScripts(accs, nil); len(got) != 1 {
		t.Fatalf("沒借到票的舊帳號不種：%d", len(got))
	}
}

func TestSeedSummary_ShowsBorrowedTicketWithoutSecrets(t *testing.T) {
	accs := []accountCfg{{InstanceName: "B"}, {InstanceName: "A", KbdbKey: "dk1.main"}}
	s := seedSummary(accs, map[int]string{0: "連結換票（借「A」）"})
	if !strings.Contains(s, "B＝連結換票（借「A」）") || !strings.Contains(s, "A＝已寫入") || strings.Contains(s, "dk1.main") {
		t.Fatalf("log 一行：%s", s)
	}
}

// 聊天：左欄第一個是沒有 dk1 的舊帳號 ⇒ 問題改送有 dk1 的帳號，回傳索引仍是設定檔原本的。
func TestAsk_ApiKeyOnlyFirstAccountDoesNotBlockChat(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "dk1.sa")
	cfg := &directConfig{Accounts: []accountCfg{
		{InstanceName: "舊", CypherURL: "http://127.0.0.1:1", APIKey: "oldoldol"},
		sessAcc("公司", a.server.URL, "dk1.sa"),
	}}
	r := askCore(cfg, "特休幾天？", nil)
	if r.Error != "" || r.NeedsReconnect || r.Answer == "" || a.asks != 1 {
		t.Fatalf("不該被第一個舊帳號擋住：%+v asks=%d", r, a.asks)
	}
	if len(r.Cards) < 1 || r.Cards[0].AccIdx != 1 || r.Cards[0].Account != "公司" {
		t.Fatalf("本帳號的卡要指回原索引 1：%+v", r.Cards)
	}
	for _, x := range r.Accounts {
		if x.Label == "舊" && x.AccIdx != 0 {
			t.Fatalf("舊帳號的索引要是 0：%+v", x)
		}
	}
}

func writeCfgFile(t *testing.T, cfg *directConfig) {
	t.Helper()
	if err := saveCfg(cfg); err != nil {
		t.Fatal(err)
	}
}
