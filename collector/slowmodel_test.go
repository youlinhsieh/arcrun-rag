package collector

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// inkstone/arcrun-rag#458 驗收：leo 12-17
//
//	① 模型跑多久我們都能處理完，不會因為慢就失敗。
//	② 跑得慢的時候，客戶看得到時間花在哪、是誰在拖。

func TestSlowScaledTimeout(t *testing.T) {
	base := 90 * time.Second
	cases := []struct {
		tries int
		want  time.Duration
	}{
		{0, 90 * time.Second},
		{1, 180 * time.Second},
		{2, 360 * time.Second},
		{4, 1440 * time.Second},
		{5, maxSlowWait}, // 2880s 超過上限 ⇒ 封頂
		{50, maxSlowWait},
	}
	for _, c := range cases {
		if got := slowScaledTimeout(base, c.tries); got != c.want {
			t.Errorf("slowScaledTimeout(90s,%d)=%v want %v", c.tries, got, c.want)
		}
	}
}

// leo 12-17：只給數字、不寫句子。記號不准帶任何中文字（中文字＝會被當成給人看的文案）。
func TestSlowModelErr_只有記號和數字(t *testing.T) {
	got := slowModelErr(95)
	if got != "slow_model waited=95s" {
		t.Errorf("slowModelErr=%q", got)
	}
	for _, r := range got {
		if r > 0x2E80 {
			t.Fatalf("記號不准有中文：%q", got)
		}
	}
	if ClassifyFailure(got) != FailCloudSlow {
		t.Errorf("慢要歸 FailCloudSlow，got %q", ClassifyFailure(got))
	}
}

// 慢不是失敗：MarkSlow 不加失敗次數、清掉舊版記成失敗的逾時、下一輪就再試、畫面算「排隊／處理中」。
func TestMarkSlow_慢不算失敗也不算額度(t *testing.T) {
	m := newRetryTestManifest("a.pdf")
	e := m.Entries["a.pdf"]
	// 舊版病歷：逾時被記滿 8 次（大前 12-14 就是這個樣子）
	e.FailCount = MaxFailBeforeSkip
	e.LastError = "本地萃取失敗：「請雲端讀一份文件」等了 90 秒，知識庫「arcrunrag.kencnc.com:8443」回得太慢；這一輪先跳過，其他資料夾照常同步，稍後會自動恢復。"
	e.NextRetry = 1 << 40
	if p := m.Progress(); p.Stuck != 1 {
		t.Fatalf("前提：舊病歷應是卡住，got %+v", p)
	}

	if !m.MarkSlow("a.pdf", 1000, 95) {
		t.Fatal("MarkSlow 回 false")
	}
	if e.FailCount != 0 {
		t.Errorf("慢不算失敗：FailCount=%d want 0", e.FailCount)
	}
	if e.SlowTries != 1 || e.LastTookSec != 95 {
		t.Errorf("SlowTries=%d LastTookSec=%d", e.SlowTries, e.LastTookSec)
	}
	if e.LastError != slowModelErr(95) {
		t.Errorf("記號不對：%q", e.LastError)
	}
	if strings.Contains(e.LastError, "會自動恢復") {
		t.Errorf("不准出現額度／斷路器的識別字：%q", e.LastError)
	}
	if !m.ShouldRetry("a.pdf", 1001, false) {
		t.Error("慢的檔下一輪就要接著整理")
	}
	p := m.Progress()
	if p.Stuck != 0 || p.Failing != 0 || p.Pending != 1 {
		t.Errorf("慢的檔應算處理中（Pending），不是卡住或失敗：%+v", p)
	}
	if got := ClassifyFailure(e.LastError); got == FailQuotaExhausted || got != FailCloudSlow {
		t.Errorf("ClassifyFailure=%q want %q", got, FailCloudSlow)
	}
	if code, _ := StallReason(e.LastError); code == "quota" {
		t.Errorf("StallReason 不准是額度")
	}
	// 成功一次就歸零
	m.MarkIngestedBy("a.pdf", e.ContentHash, 2000, "workers-ai")
	if e.SlowTries != 0 || e.LastError != "" {
		t.Errorf("成功後要歸零：SlowTries=%d LastError=%q", e.SlowTries, e.LastError)
	}
}

// 端到端：模型比小幫手第一發的等待上限還慢 ⇒ 20 份一份都不失敗、不停工、不顯示額度用完，
// 小幫手每輪自己把等待加長，幾輪後全部整理完，而且每份都講得出花了多久。
func TestSlowModel_20份慢檔全部跑完(t *testing.T) {
	root := t.TempDir()
	const n = 20
	for i := 0; i < n; i++ {
		body := fmt.Sprintf("# 文件%02d\n\n這是第 %d 份測試文件的內容。", i, i)
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("doc%02d.md", i)), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 模型每份都要 150ms 才回；小幫手第一發只等 60ms ⇒ 第一、二輪等不到，第三輪（240ms）等得到。
	const modelDelay = 150 * time.Millisecond
	var extractCalls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/portal/daemon/extract") {
			atomic.AddInt32(&extractCalls, 1)
			body, _ := io.ReadAll(r.Body)
			var req map[string]any
			_ = json.Unmarshal(body, &req)
			pn, _ := req["page_name"].(string)
			select {
			case <-time.After(modelDelay):
			case <-r.Context().Done():
				return // 小幫手已經放手
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardFixture(pn, "測試主題")})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	}))
	defer srv.Close()

	oldHTTP := workersAIHTTP
	workersAIHTTP = &http.Client{Timeout: 60 * time.Millisecond}
	undoProbe := probeReadyStub(t)
	defer func() { workersAIHTTP = oldHTTP; undoProbe() }()

	cfg := &DirectConfig{
		WatchFolders: []string{root},
		Manifest:     filepath.Join(t.TempDir(), "m.json"),
		CypherURL:    srv.URL, Namespace: "demo", APIKey: "demo",
		Library: "kb", NarrativeRoute: "cards", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", MaxRemoved: DefaultMaxRemovedRatio,
	}

	var lastStatusRaw []byte
	for round := 1; round <= 6; round++ {
		results, _, _ := RunDirectOnce(cfg, false)
		_, files := splitInventory(results)
		for _, r := range files {
			if r.Status == "failed" {
				t.Fatalf("第 %d 輪：慢的檔不准算失敗：%+v", round, r)
			}
			if strings.Contains(r.Error, "額度") {
				t.Fatalf("第 %d 輪：慢的檔不准講成額度：%q", round, r.Error)
			}
			if r.Status == "partial" && !isSlowModelText(r.Error) {
				t.Fatalf("第 %d 輪：處理中的文案不對：%q", round, r.Error)
			}
		}
		m, err := LoadManifest(cfg.manifestPathFor(root), root)
		if err != nil {
			t.Fatal(err)
		}
		p := m.Progress()
		if p.Stuck != 0 || p.Failing != 0 {
			t.Fatalf("第 %d 輪：不准有卡住／失敗：%+v", round, p)
		}
		if b, err := os.ReadFile(filepath.Join(filepath.Dir(cfg.Manifest), "status.json")); err == nil {
			lastStatusRaw = b
		}
		t.Logf("第 %d 輪：完成 %d／%d，處理中 %d", round, p.Done, p.Total, p.Pending)
		if p.Done == n {
			break
		}
	}

	m, _ := LoadManifest(cfg.manifestPathFor(root), root)
	if p := m.Progress(); p.Done != n {
		t.Fatalf("6 輪內沒全部整理完：%+v（萃取呼叫 %d 次）", p, atomic.LoadInt32(&extractCalls))
	}
	// status.json 要帶 file_timings，失敗分類裡不准出現額度
	var st struct {
		FailureBreakdown FailureBreakdown `json:"failure_breakdown"`
		FileTimings      []FileTiming     `json:"file_timings"`
	}
	_ = json.Unmarshal(lastStatusRaw, &st)
	for _, g := range st.FailureBreakdown.Groups {
		if g.Category == FailQuotaExhausted {
			t.Fatalf("失敗分類出現額度用完：%+v", st.FailureBreakdown)
		}
	}
	t.Logf("status.json file_timings 前 3 筆：%+v", st.FileTimings[:min(3, len(st.FileTimings))])
}

func TestFileTimings_慢的排前面(t *testing.T) {
	m := &Manifest{Entries: map[string]*ManifestEntry{
		"fast.md": {ContentHash: "h1", IngestedHash: "h1", LastTookSec: 3},
		"long.md": {ContentHash: "h2", IngestedHash: "h2", LastTookSec: 610},
		"slow.md": {ContentHash: "h3", LastTookSec: 180, LastError: slowModelErr(180)},
		"none.md": {ContentHash: "h4", IngestedHash: "h4"},
	}}
	got := trimFileTimings(fileTimingsOf(m))
	if len(got) != 3 {
		t.Fatalf("got %+v", got)
	}
	if got[0].Path != "slow.md" || got[0].Done {
		t.Errorf("還沒回的要排第一：%+v", got[0])
	}
	if got[1].Path != "long.md" || !got[1].Done || got[1].TookSec != 610 {
		t.Errorf("第二個應是花最久的成功檔：%+v", got[1])
	}
	if !got[2].Done || got[2].TookSec != 3 {
		t.Errorf("%+v", got[2])
	}
}

// 資料夾樹每份檔帶費時：成功＝done＋秒數；慢的＝沒 done＋這次等的秒數；只有數字，不上雲、不進雜湊。
func TestFolderTree_每份檔帶費時(t *testing.T) {
	entries := map[string]*ManifestEntry{
		"a/ok.pdf":   {ContentHash: "h1", IngestedHash: "h1", LastTookSec: 3},
		"a/slow.pdf": {ContentHash: "h2", LastTookSec: 90, LastError: slowModelErr(90)},
		"a/new.pdf":  {ContentHash: "h3"},
	}
	tree := BuildFolderTree(t.TempDir(), "kb", map[string]*dirStat{}, entries, nil, IngestPlan{}, time.Unix(1000, 0))
	var got []FolderTimedItem
	for _, n := range tree.Nodes {
		if n.Path == "a" {
			got = n.TimedItems
		}
	}
	if len(got) != 2 || got[0].Name != "ok.pdf" || !got[0].Done || got[0].TookSec != 3 || got[1].Name != "slow.pdf" || got[1].Done || got[1].TookSec != 90 {
		t.Fatalf("timed_items 不對：%+v", got)
	}
	h := tree.Hash()
	for i := range tree.Nodes {
		tree.Nodes[i].TimedItems = nil
	}
	if tree.Hash() != h {
		t.Error("費時不准進雜湊（每輪都變，會讓整棵樹重送）")
	}
	for _, n := range tree.uploadNodes() {
		if len(n.TimedItems) > 0 {
			t.Error("費時只存本機，不上雲")
		}
	}
}
