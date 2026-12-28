package collector

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// 真小幫手對真地端引擎容器、假 Lemonade 固定延遲（inkstone/arcrun-rag#458，leo 2026-12-22）。
// 不壓縮時間：延遲是真實秒數。沒設 REAL_API 就跳過（平常 go test 不跑）。
//
//	REAL_API      地端引擎網址（例 http://172.18.0.3:8081）
//	REAL_KEY      連線憑證 dk1（POST /portal/daemon/config 取得）
//	REAL_LEM      假 Lemonade 網址（查 /__hits 數模型被叫幾次）
//	REAL_FILES    放測試檔的資料夾（檔內容含 DELAY=N 讓假 Lemonade 拖 N 秒）
//	REAL_MAXWALL  最多等幾分鐘（預設 60）
//	REAL_RESTART_CT / REAL_RESTART_AFTER  到第 N 秒 docker restart 這個容器一次（驗斷線後自己接著做完）
func TestReal_地端慢模型(t *testing.T) {
	api := os.Getenv("REAL_API")
	if api == "" {
		t.Skip("沒設 REAL_API")
	}
	key, lem, src := os.Getenv("REAL_KEY"), os.Getenv("REAL_LEM"), os.Getenv("REAL_FILES")
	maxWall := 60
	if v, err := strconv.Atoi(os.Getenv("REAL_MAXWALL")); err == nil && v > 0 {
		maxWall = v
	}
	root := t.TempDir()
	n := 0
	_ = filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(src, p)
		dst := filepath.Join(root, rel)
		_ = os.MkdirAll(filepath.Dir(dst), 0o755)
		if b, e := os.ReadFile(p); e == nil && os.WriteFile(dst, b, 0o644) == nil {
			n++
		}
		return nil
	})
	if n == 0 {
		t.Fatalf("REAL_FILES 沒有檔：%s", src)
	}
	RegisterCypherKey("main", key)
	cfg := &DirectConfig{
		WatchFolders: []string{root}, Manifest: filepath.Join(t.TempDir(), "m.json"),
		CypherURL: api, Namespace: "main", APIKey: "main", KbdbKey: key,
		Library: "kb", NarrativeRoute: "cards", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", MaxRemoved: DefaultMaxRemovedRatio,
	}
	if ct := os.Getenv("REAL_RESTART_CT"); ct != "" {
		after, _ := strconv.Atoi(os.Getenv("REAL_RESTART_AFTER"))
		go func() {
			time.Sleep(time.Duration(after) * time.Second)
			t.Logf("== %s 重啟容器 %s", time.Now().Format("15:04:05"), ct)
			out, err := exec.Command("docker", "restart", ct).CombinedOutput()
			t.Logf("== 重啟完成 %s %v", strings.TrimSpace(string(out)), err)
		}()
	}
	start := time.Now()
	var statusRaw []byte
	done := false
	for round := 1; time.Since(start) < time.Duration(maxWall)*time.Minute; round++ {
		results, _, _ := RunDirectOnce(cfg, false)
		_, files := splitInventory(results)
		for _, r := range files {
			t.Logf("第 %d 輪 %s：%s %s", round, r.Path, r.Status, r.Error)
			if strings.Contains(r.Error, "額度") {
				t.Fatalf("被講成額度：%q", r.Error)
			}
		}
		m, err := LoadManifest(cfg.manifestPathFor(root), root)
		if err != nil {
			t.Fatal(err)
		}
		p := m.Progress()
		if b, e := os.ReadFile(filepath.Join(filepath.Dir(cfg.Manifest), "status.json")); e == nil {
			statusRaw = b
		}
		t.Logf("第 %d 輪結束 +%ds：完成 %d／%d，處理中 %d，卡住 %d，失敗 %d", round, int(time.Since(start).Seconds()), p.Done, p.Total, p.Pending, p.Stuck, p.Failing)
		if p.Done == p.Total && p.Total > 0 {
			done = true
			break
		}
		time.Sleep(5 * time.Second)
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
	chat := 0
	if lem != "" {
		if resp, err := http.Get(lem + "/__hits"); err == nil {
			b, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			var hits []map[string]any
			_ = json.Unmarshal(b, &hits)
			for _, h := range hits {
				if h["path"] == "CHAT_START" {
					chat++
				}
			}
		}
	}
	for _, ft := range st.FileTimings {
		t.Logf("耗時 %s：%d 秒 done=%v", ft.Path, ft.TookSec, ft.Done)
	}
	t.Logf("摘要：檔 %d 份，總耗時 %ds，假 Lemonade 被叫 %d 次（CHAT_START）", n, int(time.Since(start).Seconds()), chat)
	if !done {
		t.Fatalf("%d 分鐘內沒全部整理完", maxWall)
	}
	fmt.Println("REAL_OK files", n, "chat_calls", chat)
}
