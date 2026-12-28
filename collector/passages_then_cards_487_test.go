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
	"time"
)

// inkstone/arcrun-rag#487（0.18.147）：預設設定（不寫 narrative_route）下，
// 新檔先送原文段落、接著萃卡，卡送完才記完成。leo 12-23「Mac 也不產生 Wiki，根本壞了」。

type fake487 struct {
	mu           sync.Mutex
	passageCalls int
	cardPosts    []map[string]any
	extractCalls int
	extractMode  string // ok／fail／noconcept
	maxText      int    // >0：萃取請求的 text 超過這個位元組數就回 502「3046: Request timeout」（0.18.150）
	textLens     []int  // 每次萃取請求的 text 長度
}

func (f *fake487) server(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/health"):
			_, _ = w.Write([]byte(healthyNew))
			return
		case strings.HasSuffix(r.URL.Path, "/portal/daemon/extract"):
			if isWorkersAIProbeBody(r) {
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": "{}"})
				return
			}
			f.mu.Lock()
			f.extractCalls++
			mode := f.extractMode
			maxText := f.maxText
			f.mu.Unlock()
			if maxText > 0 {
				b, _ := io.ReadAll(r.Body)
				var rq struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(b, &rq)
				f.mu.Lock()
				f.textLens = append(f.textLens, len(rq.Text))
				f.mu.Unlock()
				if len(rq.Text) > maxText {
					w.WriteHeader(http.StatusBadGateway)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": "Workers AI 執行失敗：3046: Request timeout"})
					return
				}
			}
			switch mode {
			case "fail":
				w.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "AI 沒有回傳內容"})
			case "noconcept":
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true,
					"output": `{"gloss":"空","summary":"","points":[],"no_concept":true,"reason":"模型說沒有概念","concepts":[]}`})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardFixture("報銷規則", "財務部")})
			}
			return
		case strings.HasSuffix(r.URL.Path, "/rag_ingest_passages/trigger"):
			f.mu.Lock()
			f.passageCalls++
			f.mu.Unlock()
		case strings.Contains(r.URL.Path, "rag_ingest_card/trigger"):
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			f.mu.Lock()
			f.cardPosts = append(f.cardPosts, m)
			f.mu.Unlock()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"success": true}})
	}))
}

// 段落收件端壞掉（回 500）時，預設模式照樣萃卡（#487 第 84 則：段落失敗不擋完成）。
func TestPassagesThenCards487_段落失敗不擋卡(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	_ = os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(longNarrative()), 0o644)
	f := &fake487{extractMode: "ok"}
	inner := f.server(t)
	defer inner.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/rag_ingest_passages/trigger") {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"boom"}`))
			return
		}
		req, _ := http.NewRequest(r.Method, inner.URL+r.URL.Path, r.Body)
		req.Header = r.Header
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		defer resp.Body.Close()
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	RunDirectOnce(cfg, false)
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash == "" || len(cardFiles487(root)) == 0 {
		t.Fatalf("段落失敗不該擋住知識卡：%+v", e)
	}
}

// 明寫 passages（問到才整理）：只送段落、不萃卡。
func TestPassagesThenCards487_問到才整理不萃卡(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	_ = os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(longNarrative()), 0o644)
	f := &fake487{extractMode: "ok"}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	cfg.NarrativeRoute = "passages"
	RunDirectOnce(cfg, false)
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || !e.PassageMode || f.extractCalls != 0 || len(cardFiles487(root)) != 0 {
		t.Fatalf("passages 模式不該萃卡：%+v extract=%d", e, f.extractCalls)
	}
}

func longNarrative() string {
	s := "# 報銷政策\n\n## 差旅\n\n"
	for i := 0; i < 120; i++ {
		s += "第" + string(rune('A'+i%26)) + "條：出差住宿每晚上限三千元，必須附上發票才能報銷，逾期不受理，主管簽核後交財務部入帳處理。\n\n"
	}
	return s
}

func cfg487(srvURL, root string) *DirectConfig {
	return &DirectConfig{
		WatchFolders: []string{root}, Manifest: filepath.Join(filepath.Dir(root), filepath.Base(root)+"-m.json"),
		CypherURL: srvURL, Namespace: "demo", APIKey: "demo", Library: "kb",
		Extractor: "workers-ai", ExtractorExplicit: true, CardIngestWF: "rag_ingest_card",
		MaxRemoved: DefaultMaxRemovedRatio, // 🔴 刻意不設 NarrativeRoute：用用戶拿到的預設值
	}
}

func prep487(t *testing.T) {
	cloudRoutes.reset()
	t.Cleanup(func() { resetD1Quota(); resetCloudChecks(); cloudRoutes.reset() })
	origFetch := fetchCloudVersion
	fetchCloudVersion = fetchBundleVersion
	t.Cleanup(func() { fetchCloudVersion = origFetch })
}

func entry487(t *testing.T, cfg *DirectConfig, root, rel string) *ManifestEntry {
	t.Helper()
	m, err := LoadManifest(cfg.manifestPathFor(root), root)
	if err != nil {
		t.Fatal(err)
	}
	return m.Entries[rel]
}

func cardFiles487(root string) []string {
	var out []string
	_ = filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && strings.HasSuffix(p, ".md") && strings.Contains(filepath.ToSlash(p), "/.wiki/") && filepath.Base(p) != "00-INDEX.md" {
			out = append(out, p)
		}
		return nil
	})
	return out
}

// 預設設定、從零送：段落上去、卡也上去，本機有 md 卡，完成章蓋下去，段落記帳接到原稿段落。
func TestPassagesThenCards487_預設從零送兩樣都有(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(longNarrative()), 0o644); err != nil {
		t.Fatal(err)
	}
	f := &fake487{extractMode: "ok"}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	if _, exit, _ := RunDirectOnce(cfg, false); exit != 0 {
		t.Fatalf("exit=%d", exit)
	}
	if f.passageCalls == 0 {
		t.Fatal("原文段落應該送上去")
	}
	if f.extractCalls == 0 || len(f.cardPosts) == 0 {
		t.Fatalf("段落送完要接著萃卡並送卡：extract=%d 卡=%d", f.extractCalls, len(f.cardPosts))
	}
	if len(cardFiles487(root)) == 0 {
		t.Fatal("本機應該有 md 卡")
	}
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash == "" || e.PassageMode || e.NoCloudCard {
		t.Fatalf("完成章／模式不對：%+v", e)
	}
	if e.SrcPassageHash != e.IngestedHash || e.SrcPassageCount == 0 || e.SrcPassageCount != e.PassagesSentCount {
		t.Fatalf("段落記帳沒接上（下架才刪得到）：%+v", e)
	}
	// 第二輪沒變 ⇒ 不重送段落、不重萃
	pc, ec := f.passageCalls, f.extractCalls
	RunDirectOnce(cfg, false)
	if f.passageCalls != pc || f.extractCalls != ec {
		t.Fatalf("內容沒變不該重送：段落 %d→%d 萃取 %d→%d", pc, f.passageCalls, ec, f.extractCalls)
	}
}

// 模型失敗：段落已送、不打勾；下一輪只重做萃卡（段落不重送），成功後才打勾。
func TestPassagesThenCards487_模型失敗不打勾且段落不重送(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(longNarrative()), 0o644); err != nil {
		t.Fatal(err)
	}
	f := &fake487{extractMode: "fail"}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	RunDirectOnce(cfg, false)
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash != "" {
		t.Fatalf("模型失敗不准打勾：%+v", e)
	}
	if e.PassagesSentHash == "" || e.PassagesSentCount == 0 {
		t.Fatalf("段落已經送上去，要記得：%+v", e)
	}
	if len(cardFiles487(root)) != 0 {
		t.Fatal("模型失敗不該有卡")
	}
	pc := f.passageCalls
	f.mu.Lock()
	f.extractMode = "ok"
	f.mu.Unlock()
	cfg.ForceSync = true // 跳過退避
	RunDirectOnce(cfg, false)
	if f.passageCalls != pc {
		t.Fatalf("重試只該萃卡，段落不該重送：%d→%d", pc, f.passageCalls)
	}
	e = entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash == "" || len(f.cardPosts) == 0 || len(cardFiles487(root)) == 0 {
		t.Fatalf("重試成功後要有卡且打勾：%+v 卡=%d", e, len(f.cardPosts))
	}
}

// 0.18.144～146 留下的「只有段落、沒有卡」的檔：更新後自己補出卡，不用重放檔案，段落不重送。
func TestPassagesThenCards487_舊的只有段落的檔自動補卡(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(longNarrative()), 0o644); err != nil {
		t.Fatal(err)
	}
	f := &fake487{extractMode: "ok"}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	// 用舊行為（只送段落就完成）造出舊狀態
	old := *cfg
	old.NarrativeRoute = "passages"
	old.Extractor = "workers-ai"
	// 舊版沒有「接著萃卡」：直接手寫舊 manifest 狀態
	RunDirectOnce(&old, false) // 新程式碼下這輪也會萃卡；先把它收回成舊狀態
	mp := cfg.manifestPathFor(root)
	m, err := LoadManifest(mp, root)
	if err != nil {
		t.Fatal(err)
	}
	e := m.Entries["報銷政策.md"]
	if e == nil || !e.PassageMode || e.PassageCount == 0 {
		t.Fatalf("前置失敗：%+v", e)
	}
	n := e.PassageCount
	e.PassageMode, e.PassageCount, e.NoCloudCard = true, n, true
	e.SrcPassageHash, e.SrcPassageCount, e.PassagesSentHash, e.PassagesSentCount = "", 0, "", 0
	if err := m.Save(mp); err != nil {
		t.Fatal(err)
	}
	for _, p := range cardFiles487(root) {
		_ = os.Remove(p)
	}
	pc := f.passageCalls
	f.mu.Lock()
	f.cardPosts = nil
	f.mu.Unlock()
	RunDirectOnce(cfg, false)
	if f.passageCalls != pc {
		t.Fatalf("補卡不該重送段落：%d→%d", pc, f.passageCalls)
	}
	if len(f.cardPosts) == 0 || len(cardFiles487(root)) == 0 {
		t.Fatalf("應自動補出卡並送上雲：卡=%d", len(f.cardPosts))
	}
	e = entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash == "" || e.PassageMode || e.SrcPassageCount != n {
		t.Fatalf("補完後狀態不對：%+v", e)
	}
}

// 原文很長、模型卻回「沒有概念」＝不是合法的空結果 ⇒ 不打勾。
func TestPassagesThenCards487_長文回零張卡不打勾(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(longNarrative()), 0o644); err != nil {
		t.Fatal(err)
	}
	f := &fake487{extractMode: "noconcept"}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	RunDirectOnce(cfg, false)
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash != "" || e.FailCount == 0 {
		t.Fatalf("長文 0 張卡不准打勾、要記失敗：%+v", e)
	}
}

// 改短後重送、刪檔：段落記帳要讓尾巴與整份刪得到（卡片模式的檔）。
func TestPassagesThenCards487_刪檔連段落一起下架(t *testing.T) {
	prep487(t)
	root := t.TempDir()
	p := filepath.Join(root, "報銷政策.md")
	if err := os.WriteFile(p, []byte(longNarrative()), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"b.md", "c.md", "d.md"} { // 刪 1 份不能是整個資料夾（大量刪除防呆）
		_ = os.WriteFile(filepath.Join(root, n), []byte("# "+n+"\n\n另一份。\n"), 0o644)
	}
	var mu sync.Mutex
	deleted := 0
	f := &fake487{extractMode: "ok"}
	base := f.server(t)
	defer base.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/rag_ingest_passages/trigger") {
			b, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(strings.NewReader(string(b)))
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			if d, ok := m["delete_ids"].([]any); ok {
				mu.Lock()
				deleted += len(d)
				mu.Unlock()
			}
		}
		req, _ := http.NewRequest(r.Method, base.URL+r.URL.RequestURI(), r.Body)
		req.Header = r.Header
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		defer resp.Body.Close()
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	RunDirectOnce(cfg, false)
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.SrcPassageCount == 0 {
		t.Fatalf("前置：%+v", e)
	}
	total := e.SrcPassageCount
	_ = os.Remove(p)
	RunDirectOnce(cfg, false)
	mu.Lock()
	defer mu.Unlock()
	if deleted != total {
		t.Fatalf("下架應連 %d 段原文段落一起刪，實際刪 %d", total, deleted)
	}
}

// 🔴 第 92 則第 2 項：雙胞胎不可以指到「只有原文段落、沒有卡」的檔。
// 兩個資料夾放同一份文件，A 是舊版留下的只有段落狀態：B 這輪要自己萃卡，不能併到 A 然後記完成。
func TestPassagesThenCards487_雙胞胎不指向沒有卡的檔(t *testing.T) {
	prep487(t)
	base := t.TempDir()
	rootA, rootB := filepath.Join(base, "a"), filepath.Join(base, "b")
	_ = os.MkdirAll(rootA, 0o755)
	_ = os.MkdirAll(rootB, 0o755)
	body := []byte(longNarrative())
	_ = os.WriteFile(filepath.Join(rootA, "報銷政策.md"), body, 0o644)
	_ = os.WriteFile(filepath.Join(rootB, "報銷政策.md"), body, 0o644)
	f := &fake487{extractMode: "ok"}
	srv := f.server(t)
	defer srv.Close()

	// A：先用「問到才整理」造出只有段落的舊狀態
	pre := cfg487(srv.URL, rootA)
	pre.NarrativeRoute = "passages"
	RunDirectOnce(pre, false)
	ea := entry487(t, pre, rootA, "報銷政策.md")
	if ea == nil || !ea.PassageMode {
		t.Fatalf("前置失敗：%+v", ea)
	}

	// 雲端萃取壞掉：A 補卡補不成。兩個資料夾一起看守、B 排在前面。
	f.mu.Lock()
	f.extractMode = "fail"
	f.mu.Unlock()
	cfg := cfg487(srv.URL, rootB)
	cfg.WatchFolders = []string{rootB, rootA}
	cfg.Manifest = pre.Manifest
	RunDirectOnce(cfg, false)

	eb := entry487(t, cfg, rootB, "報銷政策.md")
	if eb == nil {
		t.Fatal("B 沒有條目")
	}
	if eb.IngestedHash != "" || eb.TwinPath != "" {
		t.Fatalf("B 併到了沒有卡的 A 還記成完成：%+v", eb)
	}
}

// 🔴 第 92 則第 3 項：設定檔內容變了，引擎在兩輪之間自己套用，不必重啟。
func TestDirectLoop487_設定變動兩輪之間套用(t *testing.T) {
	prep487(t)
	base := t.TempDir()
	rootA, rootB := filepath.Join(base, "a"), filepath.Join(base, "b")
	_ = os.MkdirAll(rootA, 0o755)
	_ = os.MkdirAll(rootB, 0o755)
	_ = os.WriteFile(filepath.Join(rootA, "x.md"), []byte("# x\n\n一些內容。\n"), 0o644)
	_ = os.WriteFile(filepath.Join(rootB, "y.md"), []byte("# y\n\n另一些內容。\n"), 0o644)
	f := &fake487{extractMode: "ok"}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, rootA)
	cfg.PollSec = 1
	cfg.Manifest = filepath.Join(base, "m.json")
	cfgPath := filepath.Join(base, "config.json")
	write := func(c *DirectConfig) {
		b, _ := json.Marshal(c)
		if err := os.WriteFile(cfgPath, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(cfg)
	logPath := filepath.Join(base, "app.log")
	evLogPathOverride = logPath
	stop := make(chan struct{})
	directLoopStopForTest = stop
	done := make(chan int, 1)
	go func() { done <- runDirect([]string{"--config", cfgPath}) }()
	defer func() {
		close(stop)
		<-done
		evLogPathOverride = ""
		directLoopStopForTest = nil
	}()
	time.Sleep(2500 * time.Millisecond)
	cfg.WatchFolders = []string{rootA, rootB}
	write(cfg)
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		b, _ := os.ReadFile(logPath)
		if strings.Contains(string(b), "已在兩輪之間套用") {
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
	b, _ := os.ReadFile(logPath)
	t.Fatalf("沒看到套用新設定的紀錄：\n%s", b)
}

// 0.18.150（#487）：模型一次撐不住整份（超過就回 3046 逾時）⇒ 自動對半切小再送、補齊；
// 切到的長度被記住，下一份檔直接用小段；絕不原樣重送同一段。
func TestExtractTimeoutHalves487(t *testing.T) {
	prep487(t)
	resetExtractSizeForTest()
	t.Cleanup(resetExtractSizeForTest)
	root := t.TempDir()
	var sb strings.Builder
	for sb.Len() < 5800 {
		sb.WriteString("報銷規則第一條：員工出差需先申請，核准後才可報銷交通與住宿費用，逾期不受理。\n")
	}
	_ = os.WriteFile(filepath.Join(root, "報銷政策.md"), []byte(sb.String()), 0o644)
	f := &fake487{extractMode: "ok", maxText: 2000}
	srv := f.server(t)
	defer srv.Close()
	cfg := cfg487(srv.URL, root)
	RunDirectOnce(cfg, false)
	e := entry487(t, cfg, root, "報銷政策.md")
	if e == nil || e.IngestedHash == "" || len(cardFiles487(root)) == 0 {
		t.Fatalf("切小後要補齊、有卡、打勾：%+v lens=%v", e, f.textLens)
	}
	over := 0
	for _, n := range f.textLens {
		if n > 2000 {
			over++
		}
	}
	if over == 0 || f.textLens[len(f.textLens)-1] > 2000 {
		t.Fatalf("應該先逾時再切小成功：%v", f.textLens)
	}
	if got := extractStartBytes(workersAIExtractURL(srv.URL)); got > 3000 {
		t.Fatalf("要記住切小後的長度，實際 %d", got)
	}
}
