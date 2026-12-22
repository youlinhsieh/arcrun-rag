package collector

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestIngestedSinceCountsOnlyRecent(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "r")
	_ = os.MkdirAll(root, 0o755)
	url := "https://x.example"
	mp := ManifestPathFor(filepath.Join(base, "manifest.json"), url, root)
	m := &Manifest{Entries: map[string]*ManifestEntry{}}
	now := time.Now()
	m.Entries["a"] = &ManifestEntry{IngestedHash: "h", IngestedAt: now.Add(-10 * time.Minute).Unix()}
	m.Entries["b"] = &ManifestEntry{IngestedHash: "h", IngestedAt: now.Add(-2 * time.Hour).Unix()}
	m.Entries["c"] = &ManifestEntry{IngestedAt: now.Unix()} // 沒送成功（無 IngestedHash）不算
	if err := m.Save(mp); err != nil {
		t.Fatal(err)
	}
	if got := IngestedSince(filepath.Join(base, "manifest.json"), url, []string{root}, now.Add(-time.Hour)); got != 1 {
		t.Fatalf("近一小時應只有 1 份，得到 %d", got)
	}
}

// #428（leo 12-22 實機：改了已同步的檔看起來完全沒反應）：最近送上的檔新的在前、內容改過還沒重送的不列。
func TestIngestedRecentNewestFirst(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "r")
	_ = os.MkdirAll(root, 0o755)
	url := "https://x.example"
	mp := ManifestPathFor(filepath.Join(base, "manifest.json"), url, root)
	m := &Manifest{Entries: map[string]*ManifestEntry{}}
	now := time.Now()
	m.Entries["舊.md"] = &ManifestEntry{ContentHash: "h1", IngestedHash: "h1", IngestedAt: now.Add(-3 * time.Hour).Unix()}
	m.Entries["食譜-味噌湯.md"] = &ManifestEntry{ContentHash: "h2", IngestedHash: "h2", IngestedAt: now.Unix(), LastTookSec: 4}
	m.Entries["改了還沒送.md"] = &ManifestEntry{ContentHash: "new", IngestedHash: "old", IngestedAt: now.Unix()}
	if err := m.Save(mp); err != nil {
		t.Fatal(err)
	}
	n, rec := IngestedRecent(filepath.Join(base, "manifest.json"), url, []string{root}, now.Add(-time.Hour), 5)
	if n != 2 {
		t.Errorf("近一小時份數照舊算（含改過還沒重送的）：%d", n)
	}
	if len(rec) != 2 || filepath.Base(rec[0].Path) != "食譜-味噌湯.md" || rec[0].TookSec != 4 || filepath.Base(rec[1].Path) != "舊.md" {
		t.Fatalf("最近送上要新的在前、不列改了還沒送的：%+v", rec)
	}
}
