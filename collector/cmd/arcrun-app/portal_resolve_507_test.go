package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// 大前的樣子（inkstone/arcrun-rag#507）：網頁一台、API 另一台；API 那台沒有 /portal/。
func daqianShape(t *testing.T) (ui, api *httptest.Server) {
	t.Helper()
	api = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r) // 白底 404 Not Found 就是這個
	}))
	t.Cleanup(api.Close)
	ui = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/portal/":
			w.Header().Set("content-type", "text/html")
			_, _ = w.Write([]byte("<!doctype html><title>Portal</title>"))
		case "/portal/daemon/config":
			_ = json.NewEncoder(w).Encode(daemonConfigResp{Success: true, Config: daemonConfig{CypherURL: api.URL, Namespace: "main", Email: "w@corp.test"}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ui.Close)
	return ui, api
}

func TestPortalReachableRejects404(t *testing.T) {
	_, api := daqianShape(t)
	if portalReachable(api.URL + "/portal/") {
		t.Fatal("/portal/ 回 404 不能算打得開（原本照樣開過去，視窗整片白）")
	}
}

// 填網頁位址連一次：存下網頁位址，開出來的是 Portal，不是 API 加 /portal/。
func TestConnectTypedWebAddressStoresPortal(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	ui, api := daqianShape(t)
	if err := (&App{}).Connect(ui.URL, "w@corp.test", "pw"); err != nil {
		t.Fatal(err)
	}
	cfg, _ := loadCfg()
	if len(cfg.Accounts) != 1 || cfg.Accounts[0].CypherURL != api.URL || cfg.Accounts[0].PortalURL != ui.URL {
		t.Fatalf("要存 API=%s、網頁=%s，得到 %+v", api.URL, ui.URL, cfg.Accounts)
	}
	got := computeStartTarget(cfg, false, -1, 0, "").URL
	if !strings.HasPrefix(got, ui.URL+"/portal/") {
		t.Fatalf("視窗該開網頁位址，得到 %s", got)
	}
}

// 候選位址：API 是 :8443、網頁在同主機標準埠（大前）；只填 API 位址也找得到。
func TestResolvePortalFromAPIAddressOnly(t *testing.T) {
	probe := func(o string) bool { return o == "https://arcrunrag.kencnc.com" }
	p, ok := resolvePortalURL("https://arcrunrag.kencnc.com:8443", "https://arcrunrag.kencnc.com:8443", "", probe)
	if !ok || p != "https://arcrunrag.kencnc.com" {
		t.Fatalf("得到 %q %v", p, ok)
	}
	if p, ok := resolvePortalURL("https://arcrun-cypher-executor.a.workers.dev", "", "", func(o string) bool { return o == "https://arcrun-rag-ui.a.workers.dev" }); !ok || p != "" {
		t.Fatalf("雲端帳號預設規則打得開就不存：%q %v", p, ok)
	}
	if _, ok := resolvePortalURL("https://x.corp:8443", "", "", func(string) bool { return false }); ok {
		t.Fatal("都打不開要回 ok=false，不存壞位址")
	}
}

// 已經存錯的舊設定（portal_url 空）：更新後打開自動找回，資料夾與帳號還在。
func TestHealKeepsFoldersAndAccount(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	old := `{"accounts":[{"instance_name":"大前","email":"w@corp.test","cypher_url":"https://arcrunrag.kencnc.com:8443","namespace":"main","kbdb_key":"dk1.x","watch_folders":["D:\\NAS"]}]}`
	_ = os.MkdirAll(appDir(), 0o755)
	_ = os.WriteFile(configPath(), []byte(old), 0o600)
	reach := func(u string) bool { return !strings.Contains(u, ":8443") }
	probe := func(o string) bool { return o == "https://arcrunrag.kencnc.com" }
	if n := healPortalURLsWith(reach, probe); n != 1 {
		t.Fatalf("該修 1 個，得到 %d", n)
	}
	b, _ := os.ReadFile(configPath())
	for _, want := range []string{`"portal_url": "https://arcrunrag.kencnc.com"`, `D:\\NAS`, `dk1.x`, `"cypher_url": "https://arcrunrag.kencnc.com:8443"`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("修完設定檔少了 %s：\n%s", want, b)
		}
	}
	cfg, _ := loadCfg()
	if u := computeStartTarget(cfg, false, -1, 0, "").URL; !strings.HasPrefix(u, "https://arcrunrag.kencnc.com/portal/") {
		t.Errorf("修完該開網頁位址，得到 %s", u)
	}
	if n := healPortalURLsWith(func(string) bool { return true }, probe); n != 0 {
		t.Errorf("打得開的不動，得到 %d", n)
	}
}
