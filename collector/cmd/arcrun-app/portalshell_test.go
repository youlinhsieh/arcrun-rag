package main

import (
	"strings"
	"testing"
)

// 視窗載入的網址規則與舊前端 libPortalURL 同一套（inkstone/arcrun-rag#418：不重新發明）。
func TestPortalStartURL(t *testing.T) {
	cases := []struct{ host, portal, want string }{
		{"arcrun-cypher-executor.leo21c.workers.dev", "", "https://arcrun-rag-ui.leo21c.workers.dev/portal/?embed=helper"},
		{"10.0.0.5:8081", "http://10.0.0.5:8080/", "http://10.0.0.5:8080/portal/?embed=helper"},
		{"rag.corp.example", "", "https://rag.corp.example/portal/?embed=helper"},
	}
	for _, c := range cases {
		if got := portalStartURL(c.host, c.portal); got != c.want {
			t.Errorf("portalStartURL(%q,%q)=%q want %q", c.host, c.portal, got, c.want)
		}
	}
}

func TestPortalOrigin(t *testing.T) {
	if got := portalOrigin("arcrun-cypher-executor.a.workers.dev", ""); got != "https://arcrun-rag-ui.a.workers.dev" {
		t.Errorf("got %q", got)
	}
	if got := portalOrigin("x", "http://10.0.0.5:8080/some/"); got != "http://10.0.0.5:8080" {
		t.Errorf("got %q", got)
	}
}

func TestAllowedPortalOriginsDedupesAndKeepsOrder(t *testing.T) {
	acc := []accountCfg{
		{CypherURL: "https://arcrun-cypher-executor.a.workers.dev"},
		{CypherURL: "https://arcrun-cypher-executor.b.workers.dev"},
		{CypherURL: "https://arcrun-cypher-executor.a.workers.dev"},
	}
	got := allowedPortalOrigins(acc)
	want := []string{"https://arcrun-rag-ui.a.workers.dev", "https://arcrun-rag-ui.b.workers.dev"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("got %v want %v", got, want)
	}
}

func TestBindingOriginsCoverCloudAndListPrivateExactly(t *testing.T) {
	private := accountCfg{CypherURL: "http://10.0.0.5:8081", PortalURL: "http://10.0.0.5:8080"}
	got := bindingOrigins([]accountCfg{private})
	for _, must := range []string{"https://*.*.workers.dev", "https://*.arcrun.dev", "http://10.0.0.5:8080"} {
		if !strings.Contains(got, must) {
			t.Errorf("bindingOrigins 缺 %q：%s", must, got)
		}
	}
	// 啟動後新連的帳號：雲端網址已涵蓋、私有雲自訂網址沒涵蓋（要重開一次）
	if !originCoveredAtStartup(got, "https://arcrun-rag-ui.new.workers.dev") {
		t.Error("雲端新帳號應被萬用字元涵蓋")
	}
	if !originCoveredAtStartup(got, "https://rag.arcrun.dev") {
		t.Error("*.arcrun.dev 應被涵蓋")
	}
	if originCoveredAtStartup(got, "http://192.168.1.9:8080") {
		t.Error("新的私有雲自訂網址不該被涵蓋（要重開才加得進第一道門）")
	}
	if originCoveredAtStartup(got, "https://evil.example.com") {
		t.Error("無關網址不該被涵蓋")
	}
	if originCoveredAtStartup(got, "https://a.b.c.workers.dev") {
		t.Error("多層子網域不該被 *.*.workers.dev 涵蓋")
	}
}

func TestComputeStartTarget(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{
		{CypherURL: "https://arcrun-cypher-executor.a.workers.dev", Email: "a@x", InstanceName: "公司"},
		{CypherURL: "https://arcrun-cypher-executor.b.workers.dev"},
	}}
	// 沒有帳號 → 連線畫面（新增）
	if got := computeStartTarget(&directConfig{}, false, -1, 0, "https://d"); got.Screen != "connect" || got.Idx != -1 || got.Default != "https://d" {
		t.Errorf("沒帳號應顯示新增連線：%+v", got)
	}
	// 有帳號 → 直接去目前帳號的 Portal
	if got := computeStartTarget(cfg, false, -1, 1, ""); got.URL != "https://arcrun-rag-ui.b.workers.dev/portal/?embed=helper" || got.Idx != 1 {
		t.Errorf("應載入第二個帳號的 Portal：%+v", got)
	}
	// 目前帳號編號超出範圍 → 退回第一個，不是空白頁
	if got := computeStartTarget(cfg, false, -1, 9, ""); got.URL == "" || got.Idx != 0 {
		t.Errorf("超出範圍應退回第一個帳號：%+v", got)
	}
	// 要求重新連線 → 連線畫面並預填該帳號（只問密碼）
	got := computeStartTarget(cfg, true, 0, 0, "")
	if got.Screen != "connect" || got.Email != "a@x" || got.Name != "公司" || !strings.Contains(got.ReconnectTo, "arcrun-rag-ui.a.workers.dev") {
		t.Errorf("重新連線預填不對：%+v", got)
	}
}
