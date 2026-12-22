// evlog_458_test.go — inkstone/arcrun-rag#458 只加紀錄版：app.log 要能還原一輪發生了什麼，且不含內容與金鑰。
package collector

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func useEvLog(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "app.log")
	old := evLogPathOverride
	evLogPathOverride = p
	evScanMu.Lock()
	evScanLast = map[string]string{}
	evScanMu.Unlock()
	t.Cleanup(func() { evLogPathOverride = old })
	return p
}

func TestEvScrub_MasksSecretsKeepsPaths(t *testing.T) {
	cases := map[string]string{
		"Authorization: Bearer abcdef1234567890abcdef":          "abcdef1234567890abcdef",
		"api_key=SUPERSECRETVALUE123":                           "SUPERSECRETVALUE123",
		"https://x/y?token=abc123xyz789&a=1":                    "abc123xyz789",
		"key dk1_abcdefghijklmnop1234":                          "dk1_abcdefghijklmnop1234",
		"hash 0123456789abcdef0123456789abcdef0123456789abcdef": "0123456789abcdef0123456789abcdef",
	}
	for in, secret := range cases {
		if out := evScrub(in); strings.Contains(out, secret) {
			t.Errorf("沒遮到 %q → %q", in, out)
		}
	}
	if out := evScrub("檔 1-交機售服/000-交機售服系統目錄.pdf：結局 ingested"); !strings.Contains(out, "000-交機售服系統目錄.pdf") {
		t.Errorf("檔名被誤遮：%q", out)
	}
}

func TestEvLog_RotatesAtCap(t *testing.T) {
	p := useEvLog(t)
	big := strings.Repeat("字", 500)
	for i := 0; i < (evLogMaxBytes/1000)+400; i++ { // 每行約 1.5KB 以上，必超過上限
		evLog("填充 %d %s", i, big)
	}
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() > evLogMaxBytes {
		t.Fatalf("app.log 超過上限：%d", fi.Size())
	}
	if _, err := os.Stat(p + ".old"); err != nil {
		t.Fatalf("沒有輪替出 .old：%v", err)
	}
}

// 一輪：一份獨有內容的檔、一份和它一模一樣的雙胞胎、一個 .gitignore（隱藏檔）、一個內容帶金鑰的檔。
// app.log 要看得出每一項，且不含檔案內容與金鑰。
func TestDirectRound_WritesAppLogForEveryStep(t *testing.T) {
	logPath := useEvLog(t)
	root := t.TempDir()
	const secretBody = "# 機密手冊\n\n內容獨有字串 ZETA-UNIQUE-BODY-7731。api_key=SUPERSECRETVALUE123456\n"
	writeSameContent(t, filepath.Join(root, "a", "原件.md"), secretBody)
	writeSameContent(t, filepath.Join(root, "c", "另一份.md"), "# 另一份\n\n完全不同的內容 OMEGA-OTHER-5520\n")
	writeSameContent(t, filepath.Join(root, ".gitignore"), "node_modules\n")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Body != nil {
			_, _ = io.Copy(io.Discard, r.Body)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	}))
	defer srv.Close()
	defer extractStub(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardFixture("測試主題", "對象")})
	})()

	cfg := &DirectConfig{
		WatchFolders: []string{root},
		Manifest:     filepath.Join(t.TempDir(), "m.json"),
		CypherURL:    srv.URL, Namespace: "demo", APIKey: "demo",
		Library: "kb", NarrativeRoute: "cards", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", MaxRemoved: DefaultMaxRemovedRatio,
	}
	if _, exit, _ := RunDirectOnce(cfg, false); exit != 0 {
		t.Fatalf("exit=%d", exit)
	}
	// 第二輪：丟進一份和「原件」內容一模一樣的副本 ⇒ 雙胞胎（本尊已完成，才併得起來）。
	writeSameContent(t, filepath.Join(root, "b", "副本.md"), secretBody)
	if _, exit, _ := RunDirectOnce(cfg, false); exit != 0 {
		t.Fatalf("round2 exit=%d", exit)
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	log := string(raw)
	t.Log("\n" + log)
	for _, want := range []string{
		"掃描",             // 掃到什麼
		".gitignore（隱藏檔", // 略過與原因
		"開始處理",           // 每份檔開始
		"送出萃取",           // 每份檔送出
		"第 1/1 段",        // 第幾段／共幾段
		"HTTP 200",       // 回應狀態碼
		"解析出 2 張卡",       // 解析出幾張卡
		"雙胞胎",            // 雙胞胎指向誰
		"結局 ingested",    // 記完成的理由
		"第 1 張卡",         // 上傳每段
	} {
		if !strings.Contains(log, want) {
			t.Errorf("app.log 缺少 %q", want)
		}
	}
	if strings.Contains(log, "‹已遮›") && strings.Contains(strings.SplitN(log, "\n", 2)[0], "掃描 ‹已遮›") {
		t.Errorf("資料夾路徑被誤遮")
	}
	for _, forbid := range []string{"ZETA-UNIQUE-BODY-7731", "OMEGA-OTHER-5520", "SUPERSECRETVALUE123456"} {
		if strings.Contains(log, forbid) {
			t.Errorf("app.log 不該出現內容或金鑰：%q", forbid)
		}
	}
}
