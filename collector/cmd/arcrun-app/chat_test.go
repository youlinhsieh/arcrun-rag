package main

// chat_test.go — 首頁跨帳號問答的驗收（inkstone/arcrun-rag#297）
//
// 假實例的端點路徑與回應欄位照 Arcrun `cypher-executor/src/routes/portal-data.ts`
// 的 /portal/data/ask、/portal/data/links、/portal/data/links/issue 抄（不是憑印象）。
import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	collector "arcrun-rag/collector"
)

type fakeChat struct {
	session   string
	asks      int32
	issues    int32
	saves     int32
	linked    []map[string]any
	askStatus int
	lastAsk   map[string]any
	server    *httptest.Server
}

func newFakeChat(t *testing.T, session string) *fakeChat {
	t.Helper()
	f := &fakeChat{session: session, askStatus: 200}
	mux := http.NewServeMux()
	auth := func(w http.ResponseWriter, r *http.Request) bool {
		if r.Header.Get("Authorization") != "Bearer "+f.session {
			w.WriteHeader(401)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "未登入"})
			return false
		}
		return true
	}
	mux.HandleFunc("/portal/data/ask", func(w http.ResponseWriter, r *http.Request) {
		if !auth(w, r) {
			return
		}
		atomic.AddInt32(&f.asks, 1)
		_ = json.NewDecoder(r.Body).Decode(&f.lastAsk)
		if f.askStatus != 200 {
			w.WriteHeader(f.askStatus)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "AI 回答失敗：額度用完", "accounts": []any{}, "cards": []any{}})
			return
		}
		accounts := []map[string]any{{"id": "self", "label": "本帳號", "ok": true, "count": 1}}
		cards := []map[string]any{{"n": 1, "account": "本帳號", "library": "公司庫", "page_name": "請假規則", "excerpt": "特休…", "cited": true}}
		for _, l := range f.linked {
			accounts = append(accounts, map[string]any{"id": l["link_id"], "label": l["label"], "ok": true, "count": 1})
			cards = append(cards, map[string]any{"n": 2, "account": l["label"], "library": "筆記", "page_name": "出差", "excerpt": "…", "cited": false})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"answer": "特休是 7 天[1]", "model": "m", "cards": cards, "accounts": accounts})
	})
	mux.HandleFunc("/portal/data/links", func(w http.ResponseWriter, r *http.Request) {
		if !auth(w, r) {
			return
		}
		if r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(map[string]any{"linked": f.linked, "issued": []any{}, "max": 8})
			return
		}
		var in struct{ Code, Label string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		atomic.AddInt32(&f.saves, 1)
		f.linked = append(f.linked, map[string]any{"link_id": "L" + in.Label, "label": in.Label, "base_url": in.Code})
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	})
	mux.HandleFunc("/portal/data/links/issue", func(w http.ResponseWriter, r *http.Request) {
		if !auth(w, r) {
			return
		}
		atomic.AddInt32(&f.issues, 1)
		// 假碼：直接用自己的網址，讓 A 的假 save 能存成 base_url 對得上
		_ = json.NewEncoder(w).Encode(map[string]any{"code": f.server.URL, "key_id": "k"})
	})
	f.server = httptest.NewServer(mux)
	t.Cleanup(f.server.Close)
	return f
}

func sessAcc(name, url, sess string) accountCfg {
	return accountCfg{InstanceName: name, CypherURL: url, KbdbKey: sess}
}

func TestAsk_SingleAccountSendsOneAskAndMapsCards(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "sa")
	cfg := &directConfig{Accounts: []accountCfg{sessAcc("公司", a.server.URL, "sa")}}
	r := askCore(cfg, "特休幾天？", []ChatTurn{{Role: "user", Content: "hi"}})
	if r.Error != "" || r.Answer == "" {
		t.Fatalf("應有答案: %+v", r)
	}
	if a.asks != 1 || a.issues != 0 || a.saves != 0 {
		t.Fatalf("單帳號只該 ask 一次: asks=%d issues=%d saves=%d", a.asks, a.issues, a.saves)
	}
	if len(r.Cards) != 1 || r.Cards[0].Account != "公司" || r.Cards[0].PageName != "請假規則" || !r.Cards[0].Cited {
		t.Fatalf("出處不對（本帳號要換成帳號名）: %+v", r.Cards)
	}
	if h, _ := a.lastAsk["history"].([]any); len(h) != 1 {
		t.Fatalf("history 沒帶: %+v", a.lastAsk)
	}
}

func TestAsk_AutoLinksOtherAccountOnceThenNeverAgain(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "sa")
	b := newFakeChat(t, "sb")
	cfg := &directConfig{Accounts: []accountCfg{sessAcc("A", a.server.URL, "sa"), sessAcc("B", b.server.URL, "sb")}}
	// 假 code 是 B 的網址；A 存成 base_url
	r1 := askCore(cfg, "問", nil)
	if r1.Error != "" || a.asks != 1 {
		t.Fatalf("第一次: %+v asks=%d", r1, a.asks)
	}
	if b.issues != 1 || a.saves != 1 || b.asks != 0 {
		t.Fatalf("第一次要連一次且不直接問 B: issues=%d saves=%d bAsks=%d", b.issues, a.saves, b.asks)
	}
	// A 的 base_url 存的是 code（假碼＝B 的網址）⇒ hasLink 以來源比對
	askCore(cfg, "再問", nil)
	if b.issues != 1 || a.saves != 1 || a.asks != 2 {
		t.Fatalf("第二次不該重連: issues=%d saves=%d asks=%d", b.issues, a.saves, a.asks)
	}
	// 畫面拿到兩個帳號的出處，且 AccIdx 對得上
	if len(r1.Accounts) != 2 || r1.Accounts[1].AccIdx != 1 || !r1.Accounts[1].OK {
		t.Fatalf("帳號列: %+v", r1.Accounts)
	}
}

func TestAsk_AccountWithoutKeyIsFlaggedNotFatal(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "sa")
	b := newFakeChat(t, "sb")
	cfg := &directConfig{Accounts: []accountCfg{sessAcc("A", a.server.URL, "sa"), {InstanceName: "B", CypherURL: b.server.URL}}}
	r := askCore(cfg, "問", nil)
	if r.Error != "" || r.Answer == "" {
		t.Fatalf("沒憑證的帳號不該讓整個失敗: %+v", r)
	}
	var found bool
	for _, x := range r.Accounts {
		if x.AccIdx == 1 && x.Reason == "needs_reconnect" && !x.OK && strings.Contains(x.Detail, "B") {
			found = true
		}
	}
	if !found || b.issues != 0 {
		t.Fatalf("要標出 B 需要重新連線: %+v issues=%d", r.Accounts, b.issues)
	}
}

func TestAsk_PrimaryWithoutKeyAsksToReconnect(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "sa")
	cfg := &directConfig{Accounts: []accountCfg{{InstanceName: "A", CypherURL: a.server.URL}}}
	r := askCore(cfg, "問", nil)
	if !r.NeedsReconnect || !strings.Contains(r.Error, "重新連線") || strings.Contains(r.Error, "密碼") || a.asks != 0 {
		t.Fatalf("%+v asks=%d", r, a.asks)
	}
}

func TestAsk_BackendErrorBecomesPlainMessage(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "sa")
	a.askStatus = 502
	cfg := &directConfig{Accounts: []accountCfg{sessAcc("A", a.server.URL, "sa")}}
	r := askCore(cfg, "問", nil)
	if r.Answer != "" || !strings.Contains(r.Error, "額度用完") {
		t.Fatalf("要拿到後端白話錯誤: %+v", r)
	}
}

func TestAsk_EmptyQuestionAndNoAccount(t *testing.T) {
	if r := askCore(&directConfig{}, "  ", nil); r.Error == "" {
		t.Fatal("空問題要有提示")
	}
	if r := askCore(&directConfig{}, "x", nil); r.Error == "" {
		t.Fatal("沒帳號要有提示")
	}
}

// 驗收 1（#402）：主帳號 config 裡只有 kbdb_key、沒有 portal_session，問答與跨帳號互連照常；
// 帶出去的 Bearer 就是那把 kbdb_key，沒有任何密碼框。
func TestAsk_OnlySyncKeyIsEnough(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "dk1.a")
	b := newFakeChat(t, "dk1.b")
	cfg := &directConfig{Accounts: []accountCfg{
		{InstanceName: "A", CypherURL: a.server.URL, KbdbKey: "dk1.a"},
		{InstanceName: "B", CypherURL: b.server.URL, KbdbKey: "dk1.b"}}}
	r := askCore(cfg, "問", nil)
	if r.Error != "" || r.NeedsReconnect || r.Answer == "" || a.asks != 1 || b.issues != 1 || a.saves != 1 {
		t.Fatalf("只有 kbdb_key 問答與互連該照常：%+v asks=%d issues=%d saves=%d", r, a.asks, b.issues, a.saves)
	}
}

// 驗收 2（#402）：雲端說這把憑證失效（401）⇒「需要重新連線」，不是「email 或密碼錯誤」／登入已過期。
func TestAsk_RejectedKeySaysReconnectNotPassword(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "dk1.new")
	cfg := &directConfig{Accounts: []accountCfg{{InstanceName: "A", CypherURL: a.server.URL, KbdbKey: "dk1.revoked"}}}
	r := askCore(cfg, "問", nil)
	if !r.NeedsReconnect || !strings.Contains(r.Error, "重新連線") {
		t.Fatalf("該請重新連線：%+v", r)
	}
	for _, bad := range []string{"密碼", "過期", "email"} {
		if strings.Contains(r.Error, bad) {
			t.Fatalf("不該提 %q：%s", bad, r.Error)
		}
	}
}

// 在假雲端前面掛一支 /portal/daemon/key（舊租戶金鑰換 dk1，#402；形狀見 collector.ExchangeLegacyKey）。
func withKeyExchange(f *fakeChat, status int, body string) {
	collector.ForgetKeyExchangeSupport() // 測試伺服器的埠會被重用，別讓前一個測試記下的「沒有端點」擋住這個
	inner := f.server.Config.Handler
	f.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/portal/daemon/key" {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
			return
		}
		inner.ServeHTTP(w, r)
	})
}

// 驗收（#402 補充）：舊租戶金鑰 → 背景換 dk1，問答照常、零個重新連線鈕、新憑證存回 config。
func TestAsk_LegacyTenantKeyIsExchangedSilently(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "dk1.new.sig")
	withKeyExchange(a, 200, `{"kbdb_key":"dk1.new.sig","scope":"tenant"}`)
	acc := accountCfg{InstanceName: "A", Email: "leo@x.io", CypherURL: a.server.URL, Namespace: "ns", KbdbKey: "LEGACY-TENANT-KEY"}
	if err := saveCfg(&directConfig{Accounts: []accountCfg{acc}}); err != nil {
		t.Fatal(err)
	}
	cfg, _ := loadCfg()
	r := askCore(cfg, "問", nil)
	if r.NeedsReconnect || r.Error != "" || r.Answer == "" || a.asks != 1 {
		t.Fatalf("該背景換好並照常問答：%+v asks=%d", r, a.asks)
	}
	if c, _ := loadCfg(); c.Accounts[0].KbdbKey != "dk1.new.sig" {
		t.Fatalf("換到的 dk1 要存回 config：%q", c.Accounts[0].KbdbKey)
	}
}

// 帳號停用（account_inactive）才是唯一請重新連線的情況；暫時換不到不准叫人重連。
func TestAsk_InactiveAsksReconnect_TransientDoesNot(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "dk1.new.sig")
	withKeyExchange(a, 401, `{"code":"reconnect_required","reason":"account_inactive"}`)
	cfg := &directConfig{Accounts: []accountCfg{{InstanceName: "A", Email: "leo@x.io", CypherURL: a.server.URL, Namespace: "ns", KbdbKey: "LEGACY"}}}
	if r := askCore(cfg, "問", nil); !r.NeedsReconnect || a.asks != 0 {
		t.Fatalf("停用該請重新連線：%+v", r)
	}
	b := newFakeChat(t, "dk1.new.sig")
	withKeyExchange(b, 503, `{"code":"auth_store_propagating"}`)
	cfg = &directConfig{Accounts: []accountCfg{{InstanceName: "B", Email: "leo@x.io", CypherURL: b.server.URL, Namespace: "ns", KbdbKey: "LEGACY"}}}
	r := askCore(cfg, "問", nil)
	if r.NeedsReconnect || r.Error == "" || strings.Contains(r.Error, "重新連線一次") || b.asks != 0 {
		t.Fatalf("暫時錯誤不准叫人重連，也不該去打 Portal：%+v", r)
	}
}

// 驗收（inkstone/arcrun-rag#421）：手上是舊的整台租戶金鑰、雲端沒有換發端點（舊地端版 onprem.7）、
// Portal 又回 401 ⇒ 按「重新連線」重新登入拿到的還是同一種金鑰，再打一次還是 401。
// 所以不准叫人按那顆鈕，改說「伺服器版本太舊，請管理員更新」。
func TestAsk_LegacyKeyOnOldServerSaysServerTooOldNotReconnect(t *testing.T) {
	tempHome(t)
	a := newFakeChat(t, "dk1.only-this-works") // 這台只認 dk1；舊租戶金鑰一律 401
	withKeyExchange(a, 404, `{"error":"not found"}`)
	cfg := &directConfig{Accounts: []accountCfg{{InstanceName: "mis@kencnc.com", Email: "mis@kencnc.com", CypherURL: a.server.URL, Namespace: "ns", KbdbKey: "TENANT-WIDE-KEY"}}}
	r := askCore(cfg, "問", nil)
	if r.NeedsReconnect {
		t.Fatalf("不准叫人按沒用的重新連線：%+v", r)
	}
	if !strings.Contains(r.Error, "版本太舊") || !strings.Contains(r.Error, "管理員") {
		t.Fatalf("該說伺服器版本太舊、請管理員更新：%q", r.Error)
	}
	if strings.Contains(r.Error, "重新連線一次") {
		t.Fatalf("不准出現「重新連線一次」：%q", r.Error)
	}
}

// 同一個情境下 App 清單（兩條路都 401）與首頁卡片、嵌入 Portal 也一樣不叫人重連。
func TestApps_LegacyKeyOnOldServerSaysServerTooOld(t *testing.T) {
	tempHome(t)
	fi := &fakeInstance{sessionToken: "dk1.only-this-works", apiKey: "other-tenant"}
	srv := fi.server(t)
	defer srv.Close()
	collector.ForgetKeyExchangeSupport()
	writeCfgWithAccount(t, srv.URL, accountCfg{InstanceName: "公司", Email: "a@b.c", APIKey: "ns-test", KbdbKey: "TENANT-WIDE-KEY"})
	got := (&App{}).ListApps(0)
	if !strings.Contains(got.Error, "版本太舊") || strings.Contains(got.Error, "重新連線一次") {
		t.Fatalf("App 清單 401 該說伺服器太舊：%+v", got)
	}
}
