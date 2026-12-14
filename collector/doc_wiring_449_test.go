package collector

import (
	"os"
	"testing"
)

// inkstone/arcrun-rag#449：.doc 不再標「讀不了」——登記在 officetext（唯一一份），這裡只驗接線。
func TestDocIsConvertibleAndScanned(t *testing.T) {
	if !CanConvert("a.doc") || !allowedExt[".doc"] || docLikeExt[".doc"] {
		t.Fatal(".doc 應在 allowedExt 且有抽取器，不再屬於 docLikeExt")
	}
	if !docLikeExt[".xls"] || !docLikeExt[".ppt"] {
		t.Fatal(".xls/.ppt 仍應被點名為讀不了")
	}
}

func TestConvertToText_Doc(t *testing.T) {
	data, err := os.ReadFile("officetext/testdata/報價單.doc")
	if err != nil {
		t.Fatal(err)
	}
	txt, err := ConvertToText("報價單.doc", data)
	if err != nil || txt == "" {
		t.Fatalf("ConvertToText(.doc) = %q, %v", txt, err)
	}
}

// scan 不再把 .doc 標「讀不了」：真的 .doc 進事件、不進 Skipped。
func TestScanTreatsDocAsReadable(t *testing.T) {
	root := t.TempDir()
	data, _ := os.ReadFile("officetext/testdata/報價單.doc")
	writeFile(t, root, "報價單.doc", string(data), baseTime)
	m := &Manifest{Entries: map[string]*ManifestEntry{}}
	p, err := Scan(root, m, ScanOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Skipped) != 0 {
		t.Errorf(".doc 不該再被點名讀不了：%+v", p.Skipped)
	}
	found := false
	for _, ev := range p.Events {
		if ev.Type == "added" && ev.Path == "報價單.doc" {
			found = true
		}
	}
	if !found {
		t.Errorf("報價單.doc 應產生 added 事件：%+v", p.Events)
	}
}
