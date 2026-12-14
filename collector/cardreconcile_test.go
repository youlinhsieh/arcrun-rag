package collector

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 架一份「已被當成停工、本機卡齊全」的檔。
func reconFixture(t *testing.T) (*DirectConfig, string, *Manifest, string) {
	t.Helper()
	root := t.TempDir()
	rel := "報告/NRI-期中報告.pdf"
	cardRel := cardRelFor(root, "NRI-期中報告")
	if err := os.MkdirAll(filepath.Dir(filepath.Join(root, filepath.FromSlash(cardRel))), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(cardRel)), []byte("# NRI\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// 登記「這份原稿的卡」——與真實流程同一個入口，不手捏 wiki manifest。
	node, base := docNodeAndPath(root, rel)
	wm := loadWikiManifest(root)
	wm.Docs = append(wm.Docs, wikiDoc{Node: nodeKeyOf(node), Path: base, Cards: []string{cardRel}})
	if err := saveWikiManifest(root, wm); err != nil {
		t.Fatal(err)
	}
	m := &Manifest{Entries: map[string]*ManifestEntry{rel: {
		ContentHash: "h1", FailCount: MaxFailBeforeSkip + stallExtraTries, LastError: "「送出一份筆記」等了 165 秒，知識庫回得太慢",
	}}}
	return &DirectConfig{CypherURL: "https://x.workers.dev", APIKey: "k"}, root, m, rel
}

func TestReconcile_AllCardsInCloud_NotAStall(t *testing.T) {
	cfg, root, m, rel := reconFixture(t)
	orig := probeCloudPage
	probeCloudPage = func(*DirectConfig, string, string, string) (bool, bool, error) { return true, true, nil }
	t.Cleanup(func() { probeCloudPage = orig })

	if !stalledEntry(m.Entries[rel]) {
		t.Fatal("前提：這份檔應該被當成停工")
	}
	rr := reconcileStalledCards(cfg, root, m, false, time.Now())
	if rr == nil || rr.Complete != 1 {
		t.Fatalf("雲端全到要判完成：%+v", rr)
	}
	e := m.Entries[rel]
	if stalledEntry(e) || e.LastError != "" || e.IngestedHash != "h1" {
		t.Fatalf("全到要蓋章並清掉失敗病歷：%+v", e)
	}
	if g := StalledGroupsMin("h", map[string]*Manifest{root: m}, 1); len(g) != 0 {
		t.Fatalf("全到＝不報：%+v", g)
	}
}

func TestReconcile_MissingCard_NamedAndRequeuedOnce(t *testing.T) {
	cfg, root, m, rel := reconFixture(t)
	orig := probeCloudPage
	probeCloudPage = func(*DirectConfig, string, string, string) (bool, bool, error) { return false, true, nil }
	t.Cleanup(func() { probeCloudPage = orig })

	now := time.Now()
	rr := reconcileStalledCards(cfg, root, m, false, now)
	if rr == nil || rr.Missing != 1 {
		t.Fatalf("缺卡要記：%+v", rr)
	}
	e := m.Entries[rel]
	if len(e.ReconMissing) != 1 || e.ReconMissing[0] != "NRI-期中報告" {
		t.Fatalf("要說缺哪張：%v", e.ReconMissing)
	}
	if !m.ShouldRetry(rel, now.Unix(), false) {
		t.Fatal("缺卡要排進佇列續送")
	}
	// 再撞失敗回到停工：同一天內不准再拔一次（防重送迴圈）；仍在停工清單、並帶著缺哪張
	e.FailCount = MaxFailBeforeSkip + stallExtraTries
	e.ReconCheckedAt = 0
	if rr := reconcileStalledCards(cfg, root, m, false, now.Add(time.Hour)); rr == nil || e.FailCount != MaxFailBeforeSkip+stallExtraTries {
		t.Fatalf("一天內不重排續送：fail=%d rr=%+v", e.FailCount, rr)
	}
	gs := StalledGroupsMin("h", map[string]*Manifest{root: m}, 1)
	if len(gs) != 1 || !gs[0].Files[0].Reconciled || len(gs[0].Files[0].Missing) != 1 {
		t.Fatalf("停工組要帶對帳結果：%+v", gs)
	}
	if n := ReconNote(gs[0].Files); n == "" || !strings.Contains(n, "NRI-期中報告") {
		t.Fatalf("回報文字要說缺哪張：%q", n)
	}
}

func TestReconcile_CloudUnreachable_ChangesNothing(t *testing.T) {
	cfg, root, m, rel := reconFixture(t)
	orig := probeCloudPage
	probeCloudPage = func(*DirectConfig, string, string, string) (bool, bool, error) {
		return false, false, os.ErrDeadlineExceeded
	}
	t.Cleanup(func() { probeCloudPage = orig })
	before := *m.Entries[rel]
	reconcileStalledCards(cfg, root, m, false, time.Now())
	after := *m.Entries[rel]
	if after.IngestedHash != before.IngestedHash || after.FailCount != before.FailCount ||
		after.LastError != before.LastError || after.ReconCheckedAt != 0 || len(after.ReconMissing) != 0 {
		t.Fatalf("問不到＝不知道，什麼都不能改：%+v", after)
	}
}

// 對雲端的那一發：要帶頁名＋來源，且「全是已下架」算不在、「total 缺席」算不知道（不是不在）。
func TestCloudPagePresent_QueryAndVerdict(t *testing.T) {
	var got url.Values
	body := `{"success":true,"total":1,"entries":[{"metadata_json":"{\"status\":\"active\"}"}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.URL.Query()
		w.Write([]byte(body))
	}))
	defer srv.Close()
	cfg := &DirectConfig{CypherURL: srv.URL, APIKey: "k"}

	present, ok, err := cloudPagePresent(cfg, "libx", "報告/a+b.pdf", "a+b")
	if !present || !ok || err != nil {
		t.Fatalf("現役 block 要判在：%v %v %v", present, ok, err)
	}
	if got.Get("page_name") != "a+b" || got.Get("source") != "kb://報告/a+b.pdf#0" || got.Get("library") != "libx" {
		t.Fatalf("查詢條件不對：%v", got)
	}

	body = `{"success":true,"total":1,"entries":[{"metadata_json":"{\"status\":\"deprecated\"}"}]}`
	if present, ok, _ := cloudPagePresent(cfg, "libx", "a.pdf", "a"); present || !ok {
		t.Fatalf("全是已下架＝不在（但查成了）：%v %v", present, ok)
	}
	body = `{"success":true}`
	if present, ok, _ := cloudPagePresent(cfg, "libx", "a.pdf", "a"); present || ok {
		t.Fatalf("total 缺席＝不知道，不准當成不在：%v %v", present, ok)
	}
}
