// 地端實跑驗收（inkstone/arcrun-rag#458、#499）：REAL_API／REAL_KEY／REAL_FILES 沒設就跳過。
// 預設設定（不寫 narrative_route）、從零送資料夾裡的檔，直到完成，log 看每一輪結果。
package collector

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReal_地端預設設定讀回內容卡(t *testing.T) {
	api := os.Getenv("REAL_API")
	if api == "" {
		t.Skip()
	}
	key, src := os.Getenv("REAL_KEY"), os.Getenv("REAL_FILES")
	root := t.TempDir()
	_ = filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		b, _ := os.ReadFile(p)
		return os.WriteFile(filepath.Join(root, filepath.Base(p)), b, 0o644)
	})
	RegisterCypherKey("main", key)
	cfg := &DirectConfig{
		WatchFolders: []string{root}, Manifest: filepath.Join(t.TempDir(), "m.json"),
		CypherURL: api, Namespace: "main", APIKey: "main", KbdbKey: key,
		Library: "kb", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", MaxRemoved: DefaultMaxRemovedRatio,
	}
	for round := 1; round <= 6; round++ {
		results, _, _ := RunDirectOnce(cfg, false)
		_, files := splitInventory(results)
		for _, r := range files {
			t.Logf("第 %d 輪 %s：%s %s", round, r.Path, r.Status, r.Error)
		}
		m, _ := LoadManifest(cfg.manifestPathFor(root), root)
		p := m.Progress()
		t.Logf("第 %d 輪：完成 %d／%d 處理中 %d 卡住 %d 失敗 %d", round, p.Done, p.Total, p.Pending, p.Stuck, p.Failing)
		if p.Done == p.Total && p.Total > 0 {
			break
		}
		time.Sleep(3 * time.Second)
	}
}
