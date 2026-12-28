package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// #418 第 8 則：第一個帳號是已不存在的本機實例（127.0.0.1:8081）時，視窗不能卡在「正在打開…」。
func TestPickReachableAccount(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{
		{CypherURL: "http://127.0.0.1:8081"},
		{CypherURL: "https://arcrun-cypher-executor.b.workers.dev"},
		{CypherURL: "https://arcrun-cypher-executor.c.workers.dev"},
	}}
	only := func(sub ...string) func(string) bool {
		return func(u string) bool {
			for _, s := range sub {
				if strings.Contains(u, s) {
					return true
				}
			}
			return false
		}
	}
	if got := pickReachableAccount(cfg, 0, only(".b.", ".c.")); got != 1 {
		t.Errorf("第 0 個連不上應改開第 1 個，得到 %d", got)
	}
	if got := pickReachableAccount(cfg, 2, only(".b.", ".c.")); got != 2 {
		t.Errorf("目前帳號連得上就不要換，得到 %d", got)
	}
	if got := pickReachableAccount(cfg, 2, only(".b.")); got != 1 {
		t.Errorf("從目前帳號往後找、繞回開頭，得到 %d", got)
	}
	if got := pickReachableAccount(cfg, 0, only()); got != -1 {
		t.Errorf("全部連不上應回 -1，得到 %d", got)
	}
	if got := pickReachableAccount(&directConfig{}, 0, only(".b.")); got != -1 {
		t.Errorf("沒有帳號應回 -1，得到 %d", got)
	}
}

func TestPortalReachable(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized) // 憑證問題不算連不上
	}))
	defer srv.Close()
	if !portalReachable(srv.URL) {
		t.Error("有 HTTP 回應（401）應算連得上")
	}
	nf := httptest.NewServer(http.NotFoundHandler())
	defer nf.Close()
	if portalReachable(nf.URL) {
		t.Error("404 不是 Portal 頁面，不算連得上（#507）")
	}
	dead := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	u := dead.URL
	dead.Close()
	if portalReachable(u) {
		t.Error("連線被拒應算連不上")
	}
}
