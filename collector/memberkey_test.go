package collector

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMemberACLSentence(t *testing.T) {
	if s := memberACLSentence(403, `{"error":"庫「a」不是你的","code":"library_not_yours"}`); !strings.Contains(s, "不是你的") {
		t.Fatalf("got %q", s)
	}
	if memberACLSentence(403, `{"code":"admin_only"}`) == "" || memberACLSentence(403, `{"code":"library_required"}`) == "" {
		t.Fatal("admin_only／library_required 要有人話")
	}
	if memberACLSentence(500, `{"code":"admin_only"}`) != "" || memberACLSentence(403, `not json`) != "" || memberACLSentence(403, `{"code":"x"}`) != "" {
		t.Fatal("認不出來要回空字串")
	}
}

// inkstone/arcrun-rag#402：舊租戶金鑰背景換 dk1，用戶看不到；只有帳號停用才算「要重連」。
func keyServer(t *testing.T, status int, body string, gotAuth *string, gotEmail *string) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/portal/daemon/key" {
			http.NotFound(w, r)
			return
		}
		if gotAuth != nil {
			*gotAuth = r.Header.Get("Authorization")
		}
		if gotEmail != nil {
			*gotEmail = r.URL.Query().Get("email")
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestExchangeLegacyKey(t *testing.T) {
	var auth, email string
	ok := keyServer(t, 200, `{"success":true,"kbdb_key":"dk1.bGVv.sig","scope":"tenant"}`, &auth, &email)
	ex := ExchangeLegacyKey(ok.URL, "co", "leo@x.io", "TENANTKEY")
	if ex.Key != "dk1.bGVv.sig" || auth != "Bearer TENANTKEY" || email != "leo@x.io" {
		t.Fatalf("換發失敗：%+v auth=%q email=%q", ex, auth, email)
	}
	if ex := ExchangeLegacyKey(keyServer(t, 401, `{"code":"account_inactive"}`, nil, nil).URL, "co", "a@b", "K"); !ex.Inactive || ex.Key != "" {
		t.Fatalf("停用要標 Inactive：%+v", ex)
	}
	if ex := ExchangeLegacyKey(keyServer(t, 503, `{}`, nil, nil).URL, "co", "a@b", "K"); ex.Err == nil || ex.Inactive {
		t.Fatalf("5xx 是暫時錯誤，不是請重連：%+v", ex)
	}
	if ex := ExchangeLegacyKey(httptest.NewServer(http.NotFoundHandler()).URL, "co", "a@b", "K"); !ex.Unsupported {
		t.Fatalf("舊雲端沒有端點＝照舊行為：%+v", ex)
	}
	if ex := ExchangeLegacyKey(keyServer(t, 401, `{"error":"session 無效或已過期"}`, nil, nil).URL, "co", "", "K"); !ex.Unsupported {
		t.Fatalf("沒有 email 又不是有效登入票，照舊行為：%+v", ex)
	}
}

func TestUpgradeLegacyKeysWritesConfig(t *testing.T) {
	srv := keyServer(t, 200, `{"kbdb_key":"dk1.bGVv.sig"}`, nil, nil)
	path := filepath.Join(t.TempDir(), "config.json")
	cfg := &DirectConfig{Accounts: []AccountConfig{
		{CypherURL: srv.URL, Namespace: "co", Email: "leo@x.io", KbdbKey: "TENANTKEY"},
		{CypherURL: srv.URL, Namespace: "ok", Email: "a@b", KbdbKey: "dk1.already.sig"},
	}}
	if !UpgradeLegacyKeys(cfg, path) || cfg.Accounts[0].KbdbKey != "dk1.bGVv.sig" || cfg.Accounts[1].KbdbKey != "dk1.already.sig" {
		t.Fatalf("該只換舊金鑰那個：%+v", cfg.Accounts)
	}
	if CypherKeyFor("co") != "dk1.bGVv.sig" {
		t.Fatal("換完要登記進打雲端用的登記簿")
	}
	if b, err := os.ReadFile(path); err != nil || !strings.Contains(string(b), "dk1.bGVv.sig") {
		t.Fatalf("要回寫 config：%v", err)
	}
}

// 總管第 15 則：舊金鑰有兩種——租戶金鑰（帶 ?email=）與舊 Portal 登入票（不帶 ?email=）；兩種都要換得到 dk1。
// 假伺服器照 Arcrun portal.ts 的 /portal/daemon/key 兩條路：帶 email＝只認租戶金鑰（否則 401 key_invalid）；不帶＝只認登入票。
func TestExchangeLegacyKeyBothKinds(t *testing.T) {
	var hits []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer := r.Header.Get("Authorization")
		hits = append(hits, r.URL.RawQuery+"|"+bearer)
		if r.URL.Query().Get("email") != "" {
			if bearer == "Bearer TENANT64" {
				_, _ = w.Write([]byte(`{"success":true,"kbdb_key":"dk1.tenant.sig","scope":"member"}`))
				return
			}
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"code":"reconnect_required","reason":"key_invalid"}`))
			return
		}
		if bearer == "Bearer OLDSESSION22" {
			_, _ = w.Write([]byte(`{"success":true,"kbdb_key":"dk1.session.sig","scope":"member"}`))
			return
		}
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"error":"session 無效或已過期"}`))
	}))
	defer srv.Close()
	ForgetKeyExchangeSupport()
	if ex := ExchangeLegacyKey(srv.URL, "ns", "leo@x.io", "TENANT64"); ex.Key != "dk1.tenant.sig" {
		t.Fatalf("租戶金鑰要換到 dk1：%+v", ex)
	}
	if ex := ExchangeLegacyKey(srv.URL, "ns", "leo@x.io", "OLDSESSION22"); ex.Key != "dk1.session.sig" {
		t.Fatalf("舊 Portal 登入票要換到 dk1（第二條路）：%+v hits=%v", ex, hits)
	}
	if ex := ExchangeLegacyKey(srv.URL, "ns", "", "OLDSESSION22"); ex.Key != "dk1.session.sig" {
		t.Fatalf("沒有 email 也能用登入票換：%+v", ex)
	}
	if ex := ExchangeLegacyKey(srv.URL, "ns", "leo@x.io", "GARBAGE"); ex.Key != "" || ex.Inactive || ex.Err != nil || !ex.Unsupported {
		t.Fatalf("兩種都不是：照舊行為，不當錯誤、不叫重連：%+v", ex)
	}
}
