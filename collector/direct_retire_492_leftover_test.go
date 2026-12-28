// direct_retire_492_leftover_test.go — arcrun-rag#492：真的同步一輪，再「移除並雲端也收回」，
// 收回報 done 之後，假雲端上不准還有這個庫的東西。
//
// 2026-12-23 寫的時候是紅的：每個檔都收掉了，但小幫手自己另外送上去的卡沒有人收——
// 資料夾總覽卡、子資料夾卡（兩條路都有）、目錄卡與概念卡（cards 路才有）。
package collector

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestRepro492_NothingLeftAfterRetire(t *testing.T) {
	for _, route := range []string{"passages", "cards"} {
		t.Run(route, func(t *testing.T) {
			reset := func() { resetD1Quota(); resetCloudChecks(); cloudRoutes.reset() }
			reset()
			defer reset()
			var mu sync.Mutex
			left := map[string]string{} // 鍵＝卡（頁名＋路徑）或段落 id，值＝庫｜頁名
			n := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				var m map[string]any
				_ = json.NewDecoder(r.Body).Decode(&m)
				s := func(k string) string { v, _ := m[k].(string); return v }
				list := func(k string) []any { v, _ := m[k].([]any); return v }
				what, card := s("library")+"｜"+s("page_name"), s("page_name")+"\n"+s("path")
				switch p := r.URL.Path; {
				case strings.HasSuffix(p, "/health"):
					_, _ = w.Write([]byte(healthyNew))
					return
				case strings.HasSuffix(p, "/portal/daemon/extract"):
					n++
					_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": fmt.Sprintf(
						`{"gloss":"段落%d","summary":"這是一段測試摘要文字內容","points":["這是一句判斷句"],"concepts":[{"name":"概念%d","gloss":"一句話","summary":"摘要內容一段話","points":["重點一句話"]}]}`, n, n)})
					return
				case strings.Contains(p, "rag_takedown_direct"):
					delete(left, card)
				case strings.Contains(p, "rag_ingest_passages"):
					for _, id := range list("delete_ids") {
						delete(left, fmt.Sprint(id))
					}
					for _, x := range list("passages") {
						left[fmt.Sprint(x.(map[string]any)["id"])] = what
					}
				case strings.Contains(p, "rag_ingest"):
					left[card] = what
				}
				_, _ = w.Write([]byte(`{"success":true,"data":{"success":true}}`))
			}))
			defer srv.Close()
			origFetch := fetchCloudVersion
			fetchCloudVersion = fetchBundleVersion
			defer func() { fetchCloudVersion = origFetch }()

			base := t.TempDir()
			root := filepath.Join(base, "slow-llm-test")
			_ = os.MkdirAll(filepath.Join(root, "子"), 0o755)
			for f, text := range map[string]string{"甲.md": "加班規定怎麼算", "子/乙.md": "請假規定怎麼算"} {
				if err := os.WriteFile(filepath.Join(root, f), []byte("# "+f+"\n\n這份講"+text+"。\n"), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			cfg := &DirectConfig{WatchFolders: []string{root}, Manifest: filepath.Join(base, "m.json"),
				CypherURL: srv.URL, Namespace: "demo", APIKey: "demo", NarrativeRoute: route,
				Extractor: "workers-ai", ExtractorExplicit: true, ForceSync: true, IngestWF: "rag_ingest",
				CardIngestWF: "rag_ingest_card", RemovedWF: "rag_takedown_direct", MaxRemoved: DefaultMaxRemovedRatio}
			for i := 0; i < 4; i++ {
				resetCloudChecks()
				RunDirectOnce(cfg, false)
			}
			mu.Lock()
			before := len(left)
			mu.Unlock()
			if before < 4 {
				t.Fatalf("前提：兩份檔加總覽卡、子資料夾卡都要先上雲，實得 %d：%v", before, left)
			}

			if _, exit, _, done := retireRootOnce(cfg, root, false); exit != 0 || !done {
				t.Fatalf("exit=%d done=%v", exit, done)
			}
			mu.Lock()
			defer mu.Unlock()
			for _, what := range left {
				t.Errorf("收回報完成，雲端還留著：%s", what)
			}
		})
	}
}