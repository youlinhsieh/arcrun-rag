package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// inkstone/arcrun-rag#389：伺服器把自己的對外網址存成 127.0.0.1（大前試裝 7b／7f），小幫手不能跟著連到「同仁自己的電腦」。
func TestFixLoopbackURL(t *testing.T) {
	cases := []struct{ got, reached, want string }{
		{"http://127.0.0.1:8081", "http://172.18.0.2:8081", "http://172.18.0.2:8081"},
		{"http://localhost:8081", "http://corp-kb.lan:8080", "http://corp-kb.lan:8081"}, // 埠沿用伺服器說的，主機換成連得通的
		{"http://0.0.0.0:8081/", "http://10.1.2.3:8081", "http://10.1.2.3:8081"},
		{"http://192.168.1.20:8081", "http://192.168.1.20:8081", "http://192.168.1.20:8081"}, // 本來就對：不動
		{"http://127.0.0.1:8081", "http://127.0.0.1:8080", "http://127.0.0.1:8081"},          // 同一台機器上試：不動
		{"https://arcrun-cypher-executor.x.workers.dev", "https://arcrun-cypher-executor.x.workers.dev", "https://arcrun-cypher-executor.x.workers.dev"},
		{"", "http://10.1.2.3:8081", ""},
	}
	for _, c := range cases {
		if got := fixLoopbackURL(c.got, c.reached); got != c.want {
			t.Errorf("fixLoopbackURL(%q,%q)=%q 想要 %q", c.got, c.reached, got, c.want)
		}
	}
}

// 網頁的 /config.js 寫 127.0.0.1：discoverAPIBase 要換成我們打進來的主機。
func TestDiscoverAPIBaseLoopbackFixed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`window.ARCRUN_CONFIG = { apiBase: "http://127.0.0.1:8081" };`))
	}))
	defer srv.Close()
	// 打進來的是 localhost 名稱以外的主機名（用 127.0.0.2 代表「另一個位址」不行——都是回送）。
	// 這裡驗「兩邊都是回送時不動」；換主機的行為由 TestFixLoopbackURL 覆蓋。
	got := discoverAPIBase(srv.URL)
	if !strings.HasPrefix(got, "http://127.0.0.1:8081") {
		t.Fatalf("同機試用不該被改：%q", got)
	}
}

// config.js 兩種寫法都要認得（雲端版 `apiBase: "…"`；JSON 寫法 `"apiBase":"…"`）。
func TestDiscoverAPIBaseKeyStyles(t *testing.T) {
	for _, body := range []string{`window.ARCRUN_CONFIG = { apiBase: "http://127.0.0.1:8081" };`, `window.ARCRUN_CONFIG = {"apiBase":"http://127.0.0.1:8081","daemonIndex":"x"};`} {
		b := body
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(b)) }))
		if got := discoverAPIBase(srv.URL); got != "http://127.0.0.1:8081" {
			t.Errorf("%q → %q", b, got)
		}
		srv.Close()
	}
}

func TestPairingKeepsAuthenticatedHTTPSOrigin(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/portal/daemon/config" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"config":{"cypher_url":"http://127.0.0.1:8081","namespace":"onprem"}}`))
	}))
	defer srv.Close()
	old := http.DefaultTransport
	http.DefaultTransport = srv.Client().Transport
	defer func() { http.DefaultTransport = old }()
	cfg, err := fetchConfigByLogin(srv.URL, "test@example.test", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Config.CypherURL != srv.URL {
		t.Fatalf("paired URL = %s, want %s", cfg.Config.CypherURL, srv.URL)
	}
}

func TestUpgradeRepairsExistingAccountWithoutRePairing(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusUnauthorized) }))
	defer srv.Close()
	tr := srv.Client().Transport.(*http.Transport).Clone()
	defer tr.CloseIdleConnections()
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
	}
	old := http.DefaultTransport
	http.DefaultTransport = tr
	defer func() { http.DefaultTransport = old }()
	a := map[string]any{"cypher_url": "http://example.com:8443", "watch_folders": []string{"existing-folder"}, "future_field": "keep"}
	if err := writeRawCfg(map[string]any{"accounts": []any{a}, "manifest": "test"}); err != nil {
		t.Fatal(err)
	}
	repairSavedEndpoints()
	cfg, err := loadCfg()
	if err != nil {
		t.Fatal(err)
	}
	got := cfg.Accounts[0]
	if got.CypherURL != "https://example.com:8443" || len(got.WatchFolders) != 1 || got.WatchFolders[0] != "existing-folder" || cfg.raw["accounts"].([]any)[0].(map[string]any)["future_field"] != "keep" {
		t.Fatal("saved endpoint or folder migration failed")
	}
}
