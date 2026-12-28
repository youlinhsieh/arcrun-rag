package collector

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// arcrun-rag#489：一份文件拆出的每張卡都上雲、失敗看得見、重送不產生重複卡、舊檔補送。

type conceptCloud struct {
	mu          sync.Mutex
	pages       map[string]string // page_name → 最後內容（模擬雲端以 page_name upsert）
	posts       map[string]int    // page_name → 收到幾次
	failConcept bool              // 為真時概念卡一律回 500
}

func newConceptCloud(t *testing.T, root string) (*DirectConfig, *conceptCloud) {
	t.Helper()
	cl := &conceptCloud{pages: map[string]string{}, posts: map[string]int{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/rag_ingest_card/trigger") {
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			pn, _ := m["page_name"].(string)
			if !strings.HasPrefix(pn, "資料夾") && !strings.HasPrefix(pn, "00-INDEX") {
				cl.mu.Lock()
				if cl.failConcept && strings.Contains(pn, "·概念") {
					cl.mu.Unlock()
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"success":false,"error":"boom"}`))
					return
				}
				cl.posts[pn]++
				cl.pages[pn], _ = m["card_content"].(string)
				cl.mu.Unlock()
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	}))
	t.Cleanup(srv.Close)
	cfg := &DirectConfig{
		WatchFolders: []string{root},
		Manifest:     filepath.Join(t.TempDir(), "m.json"),
		CypherURL:    srv.URL, Namespace: "demo", APIKey: "demo",
		Library: "kb", NarrativeRoute: "cards", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", MaxRemoved: DefaultMaxRemovedRatio,
	}
	return cfg, cl
}

func (c *conceptCloud) snapshot() map[string]int {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]int{}
	for k, v := range c.posts {
		out[k] = v
	}
	return out
}

// 概念卡沒送成 ⇒ 這份檔不算完成（failed、沒蓋章）；雲端恢復後整份重送成功，雲端每頁只有一張（不重複）。
func TestAllCardsUpload_ConceptFailureVisible_RetryNoDuplicates(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "報銷規則.md"), []byte("# 報銷規則\n\n內容"), 0o644); err != nil {
		t.Fatal(err)
	}
	defer extractCardStub(t, cardFixture("報銷規則", "財務"))()
	cfg, cl := newConceptCloud(t, root)
	cl.failConcept = true

	results, exit, _ := RunDirectOnce(cfg, false)
	if exit == 0 {
		t.Fatalf("概念卡沒送成，這一輪應該回報失敗：%+v", results)
	}
	_, fileResults := splitInventory(results)
	if len(fileResults) != 1 || fileResults[0].Status != "failed" {
		t.Fatalf("該檔應標 failed：%+v", fileResults)
	}
	absRoot, _ := filepath.Abs(root)
	m, _ := LoadManifest(cfg.manifestPathFor(absRoot), absRoot)
	if e := m.Entries["報銷規則.md"]; e == nil || e.IngestedHash != "" {
		t.Fatalf("有一張卡沒送成，不能蓋章：%+v", e)
	}

	// 雲端恢復 ⇒ 下一輪（強制同步，略過退避）整份重送
	cl.mu.Lock()
	cl.failConcept = false
	cl.mu.Unlock()
	cfg.ForceSync = true
	results, exit, _ = RunDirectOnce(cfg, false)
	if exit != 0 {
		t.Fatalf("重送應成功：%+v", results)
	}
	cl.mu.Lock()
	defer cl.mu.Unlock()
	if len(cl.pages) != 2 {
		t.Fatalf("雲端應恰好兩頁（文件卡＋概念卡），got %v", cl.posts)
	}
	for _, pn := range []string{"報銷規則", "報銷規則·概念"} {
		if _, ok := cl.pages[pn]; !ok {
			t.Fatalf("雲端少了 %s：%v", pn, cl.posts)
		}
	}
	m, _ = LoadManifest(cfg.manifestPathFor(absRoot), absRoot)
	if e := m.Entries["報銷規則.md"]; e == nil || e.IngestedHash == "" || e.ConceptRev != conceptRevision {
		t.Fatalf("全部送成後才蓋章：%+v", e)
	}
}

// 以前只上了文件卡的舊檔：不重新萃取，把本機的概念卡補送上雲一次，之後不再送。
func TestAllCardsUpload_LegacyDocGetsConceptCardsBackfilledOnce(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "報銷規則.md"), []byte("# 報銷規則\n\n內容"), 0o644); err != nil {
		t.Fatal(err)
	}
	extracts := 0
	defer extractStub(t, func(w http.ResponseWriter, r *http.Request) {
		extracts++
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardFixture("報銷規則", "財務")})
	})()
	cfg, cl := newConceptCloud(t, root)
	if _, exit, _ := RunDirectOnce(cfg, false); exit != 0 {
		t.Fatal("第一輪失敗")
	}
	if extracts != 1 {
		t.Fatalf("extracts=%d", extracts)
	}

	// 模擬改版前的狀態：已蓋章、概念卡從沒上過雲
	absRoot, _ := filepath.Abs(root)
	mp := cfg.manifestPathFor(absRoot)
	m, _ := LoadManifest(mp, absRoot)
	m.Entries["報銷規則.md"].ConceptRev = 0
	if err := m.Save(mp); err != nil {
		t.Fatal(err)
	}
	before := cl.snapshot()

	results, exit, _ := RunDirectOnce(cfg, false)
	if exit != 0 {
		t.Fatalf("補送輪失敗：%+v", results)
	}
	after := cl.snapshot()
	if extracts != 1 {
		t.Fatalf("補送不該再用 AI 萃取：%d", extracts)
	}
	if after["報銷規則·概念"] != before["報銷規則·概念"]+1 || after["報銷規則"] != before["報銷規則"]+1 {
		t.Fatalf("文件卡與概念卡各補送 1 次：%v → %v", before, after)
	}
	m, _ = LoadManifest(mp, absRoot)
	if m.Entries["報銷規則.md"].ConceptRev != conceptRevision {
		t.Fatalf("補完要蓋章：%+v", m.Entries["報銷規則.md"])
	}
	noticed := false
	for _, r := range results {
		if r.Type == "resync" && strings.Contains(r.Error, "概念卡") {
			noticed = true
		}
	}
	if !noticed {
		t.Fatalf("補送要交代一聲：%+v", results)
	}

	// 再一輪：不再送
	RunDirectOnce(cfg, false)
	again := cl.snapshot()
	for k, v := range after {
		if again[k] != v {
			t.Fatalf("補完後不該再送：%s %d → %d", k, v, again[k])
		}
	}
}
