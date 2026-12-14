package collector

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// inkstone/arcrun-rag#296 重開：已上雲、有卡的舊檔，由原檔直接切段補上——
// 不受卡的字數上限、冪等、改版補尾巴、表格／關鍵資料夾／雙胞胎不碰、下架會刪。
func TestBackfillSourcePassagesFromFile(t *testing.T) {
	root := t.TempDir()
	long := "# 報告\n\n"
	for i := 0; i < 300; i++ {
		long += "第" + string(rune('A'+i%26)) + "章：這是一段很長的敘述內容，用來確認後段的內容也會進到段落，而不是只有前面幾頁。\n\n"
	}
	write := func(rel, s string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("大報告.md", long)
	write("表.csv", "a,b\n1,2\n")
	write("關鍵/x.md", "# X\n\n內容。\n")
	write("雙.md", "# 雙\n\n內容。\n")

	var calls []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/rag_ingest_passages/trigger") {
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			calls = append(calls, m)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	}))
	defer srv.Close()
	cfg := &DirectConfig{
		CypherURL: srv.URL, Namespace: "demo", APIKey: "demo", Library: "kb",
		Extractor: "workers-ai", CloudVersion: printedPageFixRelease, CriticalFolders: []string{"關鍵"},
	}
	ent := func(h string) *ManifestEntry { return &ManifestEntry{ContentHash: h, IngestedHash: h} }
	m := &Manifest{Entries: map[string]*ManifestEntry{
		"大報告.md": ent("h1"), "表.csv": ent("h2"), "關鍵/x.md": ent("h3"),
		"雙.md": {ContentHash: "h4", IngestedHash: "h4", TwinPath: "別處.md"},
	}}

	now := time.Now()
	if r := backfillSourcePassages(cfg, root, m, true, now); r == nil || r.Scanned != 1 || len(calls) != 0 {
		t.Fatalf("乾跑只該數到 1 份且不送：%+v calls=%d", r, len(calls))
	}
	r := backfillSourcePassages(cfg, root, m, false, now)
	if r == nil || r.Done != 1 || r.Err != "" {
		t.Fatalf("應補 1 份：%+v", r)
	}
	e := m.Entries["大報告.md"]
	total := 0
	for _, c := range calls {
		if c["path"] != "大報告.md" || c["source_hash"] != "h1" {
			t.Fatalf("送錯：%+v", c)
		}
		total += len(c["passages"].([]any))
	}
	if total < 10 || e.SrcPassageCount != total || e.SrcPassageHash != "h1" {
		t.Fatalf("段數／記帳不對：total=%d %+v", total, e)
	}
	if e.PassageMode || e.NoCloudCard {
		t.Fatalf("有卡的舊檔不該被改成新路模式：%+v", e)
	}
	if m.Entries["表.csv"].SrcPassageHash != "" || m.Entries["關鍵/x.md"].SrcPassageHash != "" || m.Entries["雙.md"].SrcPassageHash != "" {
		t.Fatal("表格／關鍵資料夾／雙胞胎不該補")
	}

	// 冪等：再跑一輪不重送
	calls = nil
	if r := backfillSourcePassages(cfg, root, m, false, now); r != nil || len(calls) != 0 {
		t.Fatalf("補過不該重送：%+v %d", r, len(calls))
	}

	// 改版（卡重萃後 IngestedHash 變了）⇒ 再補一次；縮短的尾巴要刪
	write("大報告.md", "# 報告\n\n只剩一小段。\n")
	e.ContentHash, e.IngestedHash = "h1b", "h1b"
	if r := backfillSourcePassages(cfg, root, m, false, now); r == nil || r.Done != 1 {
		t.Fatalf("改版應再補：%+v", r)
	}
	deleted := 0
	for _, c := range calls {
		deleted += len(c["delete_ids"].([]any))
	}
	if deleted != total-1 || e.SrcPassageCount != 1 {
		t.Fatalf("應刪尾巴 %d 段，got %d；count=%d", total-1, deleted, e.SrcPassageCount)
	}

	// 檔案改了但還沒重萃（ContentHash≠IngestedHash）⇒ 等重萃完再補
	e.ContentHash = "h1c"
	calls = nil
	if r := backfillSourcePassages(cfg, root, m, false, now); r != nil || len(calls) != 0 {
		t.Fatal("改到一半的檔不該補")
	}

	// 下架：待撤清單要記段數
	m.QueueTakedownOf("大報告.md", "大報告", e)
	if m.PendingPassageTrims["大報告.md"] != 1 {
		t.Fatalf("下架應記 1 段：%+v", m.PendingPassageTrims)
	}

	// 雲端太舊 ⇒ 不做；明寫 cards ⇒ 不做
	e.SrcPassageHash = ""
	e.ContentHash = e.IngestedHash
	cfg.CloudVersion = "1.4.100"
	if backfillSourcePassages(cfg, root, m, false, now) != nil {
		t.Fatal("舊雲端不補")
	}
	cfg.CloudVersion, cfg.NarrativeRoute = printedPageFixRelease, "cards"
	if backfillSourcePassages(cfg, root, m, false, now) != nil {
		t.Fatal("明寫 cards 不補")
	}
}
