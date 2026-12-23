package collector

import "testing"

// #500／#487 第 98 則：段落是用不完整的圖頁文字切的，要被認出來，之後才補送。
func TestPassagesImagesPending500(t *testing.T) {
	m := &Manifest{Entries: map[string]*ManifestEntry{"a.pdf": {}}}
	e := m.Entries["a.pdf"]
	if e.PassagesImagesPending() {
		t.Fatal("沒有紀錄不算 pending")
	}
	m.MarkPassagesImages("a.pdf", 5, 10)
	if !e.PassagesImagesPending() {
		t.Fatal("5/10 頁要算還有頁沒讀")
	}
	m.MarkPassagesImages("a.pdf", 10, 10)
	if e.PassagesImagesPending() {
		t.Fatal("讀滿不算 pending")
	}
	m.MarkPassagesImages("a.pdf", 0, 0)
	if e.PassagesImagesPending() {
		t.Fatal("沒有圖頁不算 pending")
	}
	var nilE *ManifestEntry
	if nilE.PassagesImagesPending() {
		t.Fatal("nil 安全")
	}
}
