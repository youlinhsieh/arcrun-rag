package collector

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// 客戶檔回放（inkstone/arcrun-rag#458，leo 2026-12-22）。
//
// 為什麼有這支：長時間修不好的客戶問題，只拿到「檔案」不夠——病根常常是「這份檔 × 客戶那顆模型的速度」。
// 回放＝同一份客戶檔 ＋ 同一版小幫手程式 ＋ 客戶模型的實測回應秒數，在雲端重演一次，
// 通過了才准跟客戶說修好。規則卡：InkStoneCo wiki leo-rules「客戶卡住的檔要回放過才算修好」。
//
// 用法（沒設 REPLAY_DIR 就跳過，不影響平常的 go test）：
//
//	REPLAY_DIR=/path/客戶檔資料夾 REPLAY_MODEL_SEC=120 REPLAY_SCALE=1000 \
//	  go test -run TestReplay_客戶檔 -v -timeout 30m
//
//	REPLAY_DIR        放客戶卡住的檔（pdf/docx/xlsx/md…，可多份）
//	REPLAY_MODEL_SEC  客戶模型回一份要幾秒（從診斷檔 file_timings／Lemonade 紀錄來；沒量到就用估計值並標明）
//	REPLAY_SCALE      時間壓縮倍數，預設 1000：真實 120 秒 ⇒ 120 毫秒，小幫手等待上限也同比例縮，行為一樣、跑得完
//	REPLAY_ROUNDS     最多跑幾輪，預設 8
//
// 通過條件（全部要成立）：
//  1. 全部檔最後都整理完（Done==Total）
//  2. 過程中 0 份失敗、0 份卡住、沒有任何一份被講成「額度」
//  3. 失敗分類不出現「今天的 AI 額度用完了」
//
// 這只證明「小幫手對這份檔＋這種慢法」的行為。沒證明的：真的 Windows、真的 Lemonade、真的大前引擎。
// 那三格由虛擬 Windows 那一步補（見 onprem-203/458/客戶檔回放驗收.md）。
func TestReplay_客戶檔(t *testing.T) {
	src := os.Getenv("REPLAY_DIR")
	if src == "" {
		t.Skip("沒設 REPLAY_DIR：客戶檔回放只在要驗客戶案例時跑")
	}
	modelSec, _ := strconv.ParseFloat(os.Getenv("REPLAY_MODEL_SEC"), 64)
	if modelSec <= 0 {
		modelSec = 120
		t.Logf("⚠️ 沒給 REPLAY_MODEL_SEC，用估計值 %.0f 秒（不是客戶實測）", modelSec)
	}
	scale, _ := strconv.ParseFloat(os.Getenv("REPLAY_SCALE"), 64)
	if scale <= 0 {
		scale = 1000
	}
	rounds := 8
	if v, err := strconv.Atoi(os.Getenv("REPLAY_ROUNDS")); err == nil && v > 0 {
		rounds = v
	}

	// 複製客戶檔到暫存資料夾（不動原檔）
	root := t.TempDir()
	n := 0
	_ = filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(src, p)
		dst := filepath.Join(root, rel)
		_ = os.MkdirAll(filepath.Dir(dst), 0o755)
		b, e := os.ReadFile(p)
		if e == nil && os.WriteFile(dst, b, 0o644) == nil {
			n++
		}
		return nil
	})
	if n == 0 {
		t.Fatalf("REPLAY_DIR 裡沒有檔案：%s", src)
	}

	modelDelay := time.Duration(modelSec / scale * float64(time.Second))
	t.Logf("回放 %d 份檔；模型每份 %.0f 秒（壓縮後 %v），小幫手等到有答案才算", n, modelSec, modelDelay)

	var calls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/portal/daemon/extract") {
			atomic.AddInt32(&calls, 1)
			body, _ := io.ReadAll(r.Body)
			var req map[string]any
			_ = json.Unmarshal(body, &req)
			pn, _ := req["page_name"].(string)
			select {
			case <-time.After(modelDelay):
			case <-r.Context().Done():
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardFixture(pn, "回放")})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	}))
	defer srv.Close()

	oldHTTP := workersAIHTTP
	workersAIHTTP = newSyncWaitClient() // #458：不再有 N 秒就放手；每份只送一次、等到有答案
	undoProbe := probeReadyStub(t)
	defer func() { workersAIHTTP = oldHTTP; undoProbe() }()

	cfg := &DirectConfig{
		WatchFolders: []string{root},
		Manifest:     filepath.Join(t.TempDir(), "m.json"),
		CypherURL:    srv.URL, Namespace: "demo", APIKey: "demo",
		Library: "kb", NarrativeRoute: "cards", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", MaxRemoved: DefaultMaxRemovedRatio,
	}

	var statusRaw []byte
	done := false
	for round := 1; round <= rounds; round++ {
		results, _, _ := RunDirectOnce(cfg, false)
		_, files := splitInventory(results)
		for _, r := range files {
			if r.Status == "failed" {
				t.Fatalf("第 %d 輪：%s 失敗：%s（慢不准算失敗）", round, r.Path, r.Error)
			}
			if strings.Contains(r.Error, "額度") {
				t.Fatalf("第 %d 輪：%s 被講成額度：%q", round, r.Path, r.Error)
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
			statusRaw = b
		}
		t.Logf("第 %d 輪：完成 %d／%d，處理中 %d", round, p.Done, p.Total, p.Pending)
		if p.Done == p.Total && p.Total > 0 {
			done = true
			break
		}
	}
	if !done {
		t.Fatalf("%d 輪內沒全部整理完（模型呼叫 %d 次）", rounds, atomic.LoadInt32(&calls))
	}
	var st struct {
		FailureBreakdown FailureBreakdown `json:"failure_breakdown"`
		FileTimings      []FileTiming     `json:"file_timings"`
	}
	_ = json.Unmarshal(statusRaw, &st)
	for _, g := range st.FailureBreakdown.Groups {
		if g.Category == FailQuotaExhausted {
			t.Fatalf("失敗分類出現額度用完：%+v", st.FailureBreakdown)
		}
	}
	if c := int(atomic.LoadInt32(&calls)); c != n {
		t.Fatalf("模型被叫了 %d 次，檔案只有 %d 份：小幫手不准因為等不及而重問", c, n)
	}
	t.Logf("✅ 回放通過：%d 份全部整理完，0 失敗、0 卡住、0 額度誤報；模型呼叫 %d 次", n, atomic.LoadInt32(&calls))
}
