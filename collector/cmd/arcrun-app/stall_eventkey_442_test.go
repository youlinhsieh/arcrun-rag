package main

import (
	"strings"
	"testing"

	"arcrun-rag/collector"
)

// #442：同一份檔，症狀從 cloud_slow 換成 cloud_write，事件鍵不變（不另開新票）；
// 且與使用者在檔案旁按「回報」的鍵相同（併成同一張票）。
func TestStallEventKey_KnowledgeBasePlusFile(t *testing.T) {
	files := []collector.StalledFile{{Root: "/Users/u/報告", Rel: "國際/NRI-期中報告_vF.pdf"}}
	slow := stallGroupWithAcct{StalledGroup: collector.StalledGroup{Host: "kb.leo21c.workers.dev", Key: "cloud_slow", Files: files}}
	write := stallGroupWithAcct{StalledGroup: collector.StalledGroup{Host: "kb.leo21c.workers.dev", Key: "cloud_write", Files: files}}
	if a, b := stallEventKey(slow), stallEventKey(write); a != b {
		t.Fatalf("症狀換字不該換鍵：%s ≠ %s", a, b)
	}
	if k, f := stallEventKey(slow), fileEventKey("kb.leo21c.workers.dev", "/Users/u/報告", "國際/NRI-期中報告_vF.pdf", "雲端沒有把這一份寫進"); k != f {
		t.Fatalf("通報與檔案旁的回報要同一個鍵：%s ≠ %s", k, f)
	}
	other := slow
	other.Files = []collector.StalledFile{{Root: "/Users/u/報告", Rel: "國際/別份.pdf"}}
	if stallEventKey(other) == stallEventKey(slow) {
		t.Fatal("換一份檔要換鍵")
	}
	if k := stallEventKey(slow); len(k) > eventKeyMax || strings.Contains(k, "cloud_") {
		t.Fatalf("鍵不該含原因、不該超長：%s", k)
	}
	// 沒有檔案資訊（舊資料）才退回知識庫＋原因
	legacy := stallGroupWithAcct{StalledGroup: collector.StalledGroup{Host: "kb.leo21c.workers.dev", Key: "cloud_slow"}}
	if !strings.Contains(stallEventKey(legacy), ":stall:") {
		t.Fatalf("沒有檔案資訊要退回舊鍵：%s", stallEventKey(legacy))
	}
}

func TestStallReportText_HasReconNote(t *testing.T) {
	g := stallGroupWithAcct{StalledGroup: collector.StalledGroup{Host: "h", Key: "cloud_slow", Label: "知識庫回應太慢", Count: 1,
		Files: []collector.StalledFile{{Rel: "a.pdf", Reconciled: true, Missing: []string{"a"}}}}, AccountName: "leo21c"}
	if txt := stallReportText(g); !strings.Contains(txt, "雲端缺這幾張卡：a") {
		t.Fatalf("回報要說缺哪張卡：%s", txt)
	}
}
