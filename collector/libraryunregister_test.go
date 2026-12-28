package collector

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// inkstone/Arcrun#778：收回做完後請雲端拿掉庫登記；端點不在（舊引擎）、連不上、被拒都不能讓收回出錯。
func TestUnregisterLibrary_AllOutcomesAreSentencesNeverBlock(t *testing.T) {
	cases := []struct {
		name   string
		status int
		want   string
	}{
		{"成功", 200, "已把庫"},
		{"還有卡雲端不刪", 409, "還有卡"},
		{"舊引擎沒有端點(404)", 404, "還沒有「刪庫登記」的端點"},
		{"舊引擎沒有端點(405)", 405, "還沒有「刪庫登記」的端點"},
		{"雲端壞了", 502, "不影響收回"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var gotMethod, gotPath, gotKey string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				gotMethod, gotPath, gotKey = r.Method, r.URL.EscapedPath(), r.Header.Get("X-Arcrun-API-Key")
				mu.Unlock()
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(`{"error":"x"}`))
			}))
			defer srv.Close()
			cfg := &DirectConfig{CypherURL: srv.URL, APIKey: "ns-key"}
			got := cfg.unregisterLibrary("slow llm_test")
			if !strings.Contains(got, tc.want) {
				t.Fatalf("期望含「%s」，得到：%s", tc.want, got)
			}
			mu.Lock()
			defer mu.Unlock()
			if gotMethod != http.MethodDelete || gotPath != "/portal/daemon/libraries/slow%20llm_test" || gotKey != "ns-key" {
				t.Fatalf("送出的請求不對：%s %s key=%q", gotMethod, gotPath, gotKey)
			}
		})
	}
	// 連不上：只回一句話，不 panic、不卡住
	cfg := &DirectConfig{CypherURL: "http://127.0.0.1:1", APIKey: "k"}
	if got := cfg.unregisterLibrary("x"); !strings.Contains(got, "不影響收回") {
		t.Fatalf("連不上要說不影響收回：%s", got)
	}
}
