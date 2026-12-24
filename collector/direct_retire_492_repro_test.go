// direct_retire_492_repro_test.go — arcrun-rag#492：用假雲端重現「按了移除並雲端也收回，
// 雲端卻沒收、畫面也沒說」的幾種情況，並釘住修法。
//
//	① 帳本檔不存在         ② 雲端回 success:true 但一張都沒命中（count 0）
//	③ 送過但沒蓋章（慢模型逾時）④ 一切正常（對照組：命中數要記下來）
package collector

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func fakeCloud(hits *int32, body string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete { // Arcrun#778：收完後的刪庫登記不算「撤卡」的發數
			w.WriteHeader(200)
			return
		}
		atomic.AddInt32(hits, 1)
		w.WriteHeader(200)
		_, _ = w.Write([]byte(body))
	}))
}

func retireCfg(base, url, root string) *DirectConfig {
	return &DirectConfig{Manifest: filepath.Join(base, "m.json"), CypherURL: url, Namespace: "ns1", APIKey: "ns1",
		RetiringFolders: []string{root}, MaxRemoved: DefaultMaxRemovedRatio, ExtractorExplicit: true}
}

// ① 帳本不存在：沒送是事實，但不能靜默——要有一筆講得出來的結果。
func TestRepro492_NoManifestSaysSo(t *testing.T) {
	var hits int32
	srv := fakeCloud(&hits, `{"success":true}`)
	defer srv.Close()
	base := t.TempDir()
	root := filepath.Join(base, "slow-llm-test")
	_ = os.MkdirAll(root, 0o755)
	cfg := retireCfg(base, srv.URL, root)
	res, exit, remaining, done := retireRootOnce(cfg, root, false)
	if hits != 0 || exit != 0 || remaining != 0 || !done {
		t.Fatalf("前提：沒帳本就無從撤，hits=%d exit=%d remaining=%d done=%v", hits, exit, remaining, done)
	}
	if w := retireWarning(res, done); w != retireNoLedgerNote {
		t.Fatalf("沒帳本、一發沒送，必須留下提醒，實得 %q results=%+v", w, res)
	}
}

// ② 雲端回 success:true、count:0：照舊收完（沒別條路），但 0 要被記下並對帳出提醒。
func TestRepro492_CountZeroIsReported(t *testing.T) {
	var hits int32
	srv := fakeCloud(&hits, `{"success":true,"data":{"success":true,"dead_count":0,"count":0}}`)
	defer srv.Close()
	base := t.TempDir()
	root := filepath.Join(base, "r")
	cfg := retireCfg(base, srv.URL, root)
	seedSyncedRoot(t, cfg, root, "a.md", "b.md")
	res, exit, remaining, done := retireRootOnce(cfg, root, false)
	if hits != 2 || exit != 0 || remaining != 0 || !done {
		t.Fatalf("hits=%d exit=%d remaining=%d done=%v", hits, exit, remaining, done)
	}
	for _, r := range res {
		if r.Hits == nil || *r.Hits != 0 {
			t.Errorf("雲端回 count 0，結果要照實記 0，實得 %v", r.Hits)
		}
	}
	if w := retireWarning(res, done); !strings.Contains(w, "一張卡都沒找到") {
		t.Fatalf("兩筆都零命中，收完要有提醒，實得 %q", w)
	}
}

// ④ 對照組：雲端說收掉了 ⇒ 不該有提醒。
func TestRepro492_RealHitsNoWarning(t *testing.T) {
	var hits int32
	srv := fakeCloud(&hits, `{"success":true,"data":{"success":true,"dead_count":3}}`)
	defer srv.Close()
	base := t.TempDir()
	root := filepath.Join(base, "r")
	cfg := retireCfg(base, srv.URL, root)
	seedSyncedRoot(t, cfg, root, "a.md")
	res, _, _, done := retireRootOnce(cfg, root, false)
	if w := retireWarning(res, done); w != "" {
		t.Fatalf("有命中不該提醒，實得 %q", w)
	}
	if res[0].Hits == nil || *res[0].Hits != 3 {
		t.Fatalf("命中數要記下 3，實得 %v", res[0].Hits)
	}
}

// ③ 送過但沒蓋章（慢模型逾時，雲端可能事後才寫完）也要撤；從沒送過的仍不空打。
func TestRepro492_TriedButNotStampedIsRetired(t *testing.T) {
	var hits int32
	srv := fakeCloud(&hits, `{"success":true,"dead_count":1}`)
	defer srv.Close()
	base := t.TempDir()
	root := filepath.Join(base, "slow")
	cfg := retireCfg(base, srv.URL, root)
	_ = os.MkdirAll(root, 0o755)
	abs, _ := filepath.Abs(root)
	m := &Manifest{FolderID: "f", Root: abs, Entries: map[string]*ManifestEntry{
		"stamped.md": {ContentHash: "h", IngestedHash: "h"},
		"timeout.md": {ContentHash: "h", SlowTries: 2},
		"failed.md":  {ContentHash: "h", FailCount: 3, LastError: "x"},
		"never.md":   {ContentHash: "h"},
	}}
	if err := m.Save(cfg.manifestPathFor(abs)); err != nil {
		t.Fatal(err)
	}
	if _, exit, _, done := retireRootOnce(cfg, root, false); exit != 0 || !done {
		t.Fatalf("exit=%d done=%v", exit, done)
	}
	if hits != 3 {
		t.Fatalf("蓋過章 1＋逾時 1＋失敗過 1 ＝ 3 發，從沒送過的不撤；實得 %d", hits)
	}
}

func TestCloudHitsOf(t *testing.T) {
	zero, three := 0, 3
	cases := map[string]*int{
		`{"success":true,"count":0}`:               &zero,
		`{"success":true,"data":{"dead_count":3}}`: &three,
		`{"success":true}`:                         nil,
		`<html>`:                                   nil,
		`{"success":true,"data":"x"}`:              nil,
		`{"data":{"count":0},"count":3}`:           &three, // 外層優先
	}
	for body, want := range cases {
		got := cloudHitsOf(body)
		if (got == nil) != (want == nil) || (got != nil && *got != *want) {
			t.Errorf("%s → %v want %v", body, got, want)
		}
	}
}

// 雲端回應超過 1KB 時，「雲端收掉幾張」仍要讀得到（postJSON 會截 1KB，撤除改走完整回應）。
func TestRetire492_HitsReadBeyond1KB(t *testing.T) {
	big := strings.Repeat("x", 3000)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"success":true,"data":{"note":"` + big + `","dead_count":0}}`))
	}))
	defer srv.Close()
	cfg := &DirectConfig{CypherURL: srv.URL, Namespace: "demo", APIKey: "demo", RemovedWF: "rag_takedown_direct"}
	_, snip, err := cfg.postJSONWide(stepTakedown, cfg.triggerURL(cfg.RemovedWF), map[string]any{"page_name": "a", "path": "a.md"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if h := cloudHitsOf(snip); h == nil || *h != 0 {
		t.Fatalf("回應 >1KB 也要讀得出 dead_count:0，實得 %v", h)
	}
	// 其他呼叫端仍是 1KB
	_, short, _ := cfg.postJSON(stepTakedown, cfg.triggerURL(cfg.RemovedWF), map[string]any{"page_name": "a", "path": "a.md"})
	if len(short) > 1024 {
		t.Fatalf("postJSON 不該變長：%d", len(short))
	}
}
