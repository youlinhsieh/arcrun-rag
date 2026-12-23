// probe458 driver：在 GitHub Windows runner 上，對「真的小幫手 exe」跑 #458 的逐步紀錄驗證。
//
// 全部用自製假資料：本機假雲端（含假慢模型）、自己組的 PDF；不連任何真實網址、不放任何金鑰。
// 只用標準函式庫。小幫手的 app.log 寫在 <work>/home/.arcrun-rag/app.log（HOME／USERPROFILE 指到暫存目錄）。
//
// 用法：driver -collector <collector 執行檔> -work <工作資料夾> [-short 20] [-long 210]
//
// 選用模式 B（有 STAGE_458_URL／STAGE_458_NAMESPACE／STAGE_458_KEY 三個環境變數才跑，否則寫明跳過）：
// 連 youlin stage 跑一份短等待，log 出口一律把這三個值換成 ***。
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	collectorExe = flag.String("collector", "", "collector 執行檔")
	workDir      = flag.String("work", "", "工作資料夾")
	shortSec     = flag.Int("short", 20, "慢模型短等待秒數")
	longSec      = flag.Int("long", 210, "慢模型長等待秒數")
)

// ───────── 結果輸出 ─────────

var results []string
var failed int32

func verdict(id string, ok bool, desc string) {
	tag := "PASS"
	if !ok {
		tag = "FAIL"
		atomic.StoreInt32(&failed, 1)
	}
	line := fmt.Sprintf("[%s] %s  %s", tag, id, desc)
	results = append(results, line)
	out(line)
}

func skip(id, why string) {
	line := fmt.Sprintf("[SKIP] %s  %s", id, why)
	results = append(results, line)
	out(line)
}

var scrubWords []string // 模式 B 的敏感值，輸出前一律換掉

func scrub(s string) string {
	for _, w := range scrubWords {
		if w != "" {
			s = strings.ReplaceAll(s, w, "***")
		}
	}
	return s
}

func out(format string, a ...any) {
	fmt.Println(scrub(fmt.Sprintf(format, a...)))
}

// ───────── 假雲端＋假慢模型 ─────────

type hit struct {
	At       time.Time
	Path     string
	PageName string
	TextLen  int
}

type fakeCloud struct {
	mu       sync.Mutex
	hits     []hit
	delayMs  atomic.Int64
	srv      *http.Server
	URL      string
	Cards    map[string]int // page_name → 收到幾次卡
	Extracts int32
}

func newFakeCloud() *fakeCloud {
	f := &fakeCloud{Cards: map[string]int{}}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	f.URL = "http://" + ln.Addr().String()
	f.srv = &http.Server{Handler: http.HandlerFunc(f.handle)}
	go f.srv.Serve(ln)
	return f
}

func (f *fakeCloud) setDelay(sec int) { f.delayMs.Store(int64(sec) * 1000) }

func (f *fakeCloud) extractCount() int { return int(atomic.LoadInt32(&f.Extracts)) }

func (f *fakeCloud) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req map[string]any
	_ = json.Unmarshal(body, &req)
	pn, _ := req["page_name"].(string)
	txt, _ := req["text"].(string)
	h := hit{At: time.Now(), Path: r.URL.Path, PageName: pn, TextLen: len(txt)}
	f.mu.Lock()
	f.hits = append(f.hits, h)
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch {
	case strings.HasSuffix(r.URL.Path, "/portal/daemon/extract"):
		if pn == "" && txt == "" { // 小幫手每輪的「雲端 AI 通了嗎」探測：立刻回
			_, _ = w.Write([]byte(`{"success":false}`))
			return
		}
		atomic.AddInt32(&f.Extracts, 1)
		select {
		case <-time.After(time.Duration(f.delayMs.Load()) * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardJSON(pn)})
	case strings.Contains(r.URL.Path, "/webhooks/named/") && strings.HasSuffix(r.URL.Path, "/trigger"):
		if pn != "" && !strings.HasPrefix(pn, "00-INDEX") {
			f.mu.Lock()
			f.Cards[pn]++
			f.mu.Unlock()
		}
		_, _ = w.Write([]byte(`{"success":true}`))
	default:
		_, _ = w.Write([]byte(`{"success":true}`))
	}
}

func (f *fakeCloud) cardTotal() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.Cards {
		n += c
	}
	return n
}

func (f *fakeCloud) pathsSeen() map[string]int {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := map[string]int{}
	for _, h := range f.hits {
		p := regexp.MustCompile(`/named/[^/]+/`).ReplaceAllString(h.Path, "/named/<ns>/")
		m[p]++
	}
	return m
}

// cardJSON：萃取食譜收得下、會產出一張文件卡的回答格式（與 collector 單元測試的 cardFixture 同形）。
func cardJSON(subject string) string {
	if subject == "" {
		subject = "測試文件"
	}
	concept := subject + "·概念"
	return `{"gloss":"` + subject + `的測試用一句話","tags":["測試"],` +
		`"summary":"這是測試用的文件摘要，交代 ` + subject + ` 與 假客體 的關係。",` +
		`"points":["本文的核心判斷落在 [[` + concept + `]] 上，其餘是背景"],` +
		`"no_concept":false,"reason":"",` +
		`"concepts":[{"name":"` + concept + `","gloss":"一句話說明這個概念",` +
		`"tags":["測試"],"summary":"概念層的摘要，說明它離開原稿也能獨立成立。",` +
		`"points":["第一個判斷句含具體條件"],` +
		`"entities":[{"name":"` + subject + `","type":"概念","desc":"測試主體"},` +
		`{"name":"假客體","type":"組織","desc":"測試客體"}],` +
		`"facts":[["` + subject + `","屬於","假客體"]],` +
		`"relations":[]}]}`
}

// ───────── 自製 PDF（未壓縮、Helvetica、純英文假資料）─────────

func makePDF(title string, paras []string) []byte {
	var content strings.Builder
	content.WriteString("BT\n/F1 12 Tf\n14 TL\n50 780 Td\n")
	content.WriteString("(" + pdfEsc(title) + ") Tj T*\nT*\n")
	for _, p := range paras {
		// 一段切成每行約 80 字元
		for len(p) > 0 {
			n := 80
			if n > len(p) {
				n = len(p)
			} else if i := strings.LastIndex(p[:n], " "); i > 20 {
				n = i
			}
			content.WriteString("(" + pdfEsc(strings.TrimSpace(p[:n])) + ") Tj T*\n")
			p = p[n:]
		}
		content.WriteString("T*\n")
	}
	content.WriteString("ET")
	objs := []string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", content.Len(), content.String()),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	}
	var b strings.Builder
	b.WriteString("%PDF-1.4\n")
	offs := make([]int, len(objs))
	for i, o := range objs {
		offs[i] = b.Len()
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", i+1, o)
	}
	xref := b.Len()
	fmt.Fprintf(&b, "xref\n0 %d\n0000000000 65535 f \n", len(objs)+1)
	for _, o := range offs {
		fmt.Fprintf(&b, "%010d 00000 n \n", o)
	}
	fmt.Fprintf(&b, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objs)+1, xref)
	return []byte(b.String())
}

func pdfEsc(s string) string {
	return strings.NewReplacer(`\`, `\\`, `(`, `\(`, `)`, `\)`).Replace(s)
}

func samplePDF(title, seed string) []byte {
	return makePDF(title, []string{
		"This is a synthetic probe document " + seed + ". It contains invented text only and describes a fictional maintenance procedure for a fictional machine.",
		"Section one explains how the operator inspects the fictional machine before every shift, records the readings in a logbook, and reports anything unusual to the supervisor on duty.",
		"Section two explains how spare parts are ordered, how the warehouse confirms stock levels, and how the finance team approves purchases above the weekly limit.",
		"Section three lists the people involved: the operator, the supervisor, the warehouse clerk and the finance approver. None of them are real persons.",
	})
}

// ───────── 小幫手行程 ─────────

type daemon struct {
	cmd  *exec.Cmd
	done chan struct{}
}

var (
	homeDir  string
	cfgPath  string
	manifest string
)

func appLogPath() string { return filepath.Join(homeDir, ".arcrun-rag", "app.log") }

func readLog() string {
	b, _ := os.ReadFile(appLogPath())
	return string(b)
}

// logSince：從某個位元組位置之後的 app.log。
func logSince(off int) string {
	s := readLog()
	if off > len(s) {
		off = 0
	}
	return s[off:]
}

func writeConfig(cloudURL, ns, key string, watch, retiring []string) {
	cfg := map[string]any{
		"watch_folders":        watch,
		"manifest":             manifest,
		"cypher_url":           cloudURL,
		"namespace":            ns,
		"api_key":              ns,
		"library":              "kb",
		"narrative_route":      "cards",
		"extractor":            "workers-ai",
		"extractor_explicit":   true,
		"card_ingest_workflow": "rag_ingest_card",
		"poll_interval_sec":    10,
		"idle_poll_max_sec":    10,
		"max_removed_ratio":    0.4,
	}
	if key != "" {
		cfg["kbdb_key"] = key
	}
	if len(retiring) > 0 {
		cfg["retiring_folders"] = retiring
	}
	b, _ := json.MarshalIndent(cfg, "", "  ")
	if err := os.WriteFile(cfgPath, b, 0o600); err != nil {
		panic(err)
	}
}

func startDaemon(tag string) *daemon {
	logf, _ := os.Create(filepath.Join(*workDir, "daemon-"+tag+".log"))
	cmd := exec.Command(*collectorExe, "direct", "--config", cfgPath)
	cmd.Env = append(os.Environ(), "HOME="+homeDir, "USERPROFILE="+homeDir)
	cmd.Stdout, cmd.Stderr = logf, logf
	if err := cmd.Start(); err != nil {
		panic(err)
	}
	d := &daemon{cmd: cmd, done: make(chan struct{})}
	go func() { _ = cmd.Wait(); logf.Close(); close(d.done) }()
	return d
}

func (d *daemon) stop() {
	_ = d.cmd.Process.Kill()
	select {
	case <-d.done:
	case <-time.After(10 * time.Second):
	}
}

func waitFor(timeout time.Duration, what string, cond func() bool) bool {
	end := time.Now().Add(timeout)
	for time.Now().Before(end) {
		if cond() {
			return true
		}
		time.Sleep(500 * time.Millisecond)
	}
	out("   （等不到：%s，已等 %s）", what, timeout)
	return false
}

// grepLines：回傳含任一關鍵字的行（已過一次 scrub）。
func grepLines(s string, subs ...string) []string {
	var r []string
	for _, ln := range strings.Split(s, "\n") {
		for _, sub := range subs {
			if strings.Contains(ln, sub) {
				r = append(r, ln)
				break
			}
		}
	}
	return r
}

func showLines(title string, lines []string) {
	out("   ── %s ──", title)
	if len(lines) == 0 {
		out("   （沒有符合的 app.log 行）")
	}
	for _, l := range lines {
		out("   | %s", l)
	}
}

func hasSecretShape(s string) bool {
	return regexp.MustCompile(`(?i)(dk1[._-][A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|\bsk-[A-Za-z0-9]{12,})`).MatchString(s)
}

// ───────── 主流程 ─────────

func main() {
	flag.Parse()
	if *collectorExe == "" || *workDir == "" {
		fmt.Fprintln(os.Stderr, "需要 -collector 與 -work")
		os.Exit(2)
	}
	*workDir, _ = filepath.Abs(*workDir)
	homeDir = filepath.Join(*workDir, "home")
	manifest = filepath.Join(*workDir, "state", "m.json")
	cfgPath = filepath.Join(*workDir, "state", "config.json")
	for _, d := range []string{homeDir, filepath.Dir(manifest)} {
		_ = os.MkdirAll(d, 0o755)
	}
	folderA := filepath.Join(*workDir, "folderA")
	folderB := filepath.Join(*workDir, "folderB")
	_ = os.MkdirAll(folderA, 0o755)
	_ = os.MkdirAll(folderB, 0o755)

	out("=== #458 probe：小幫手 %s ===", *collectorExe)
	ver, _ := exec.Command(*collectorExe, "--version").CombinedOutput()
	out("小幫手版本：%s", strings.TrimSpace(string(ver)))

	cloud := newFakeCloud()
	out("假雲端（含假慢模型）：%s", cloud.URL)

	runFakeScenarios(cloud, folderA, folderB)
	runStageScenario()

	out("")
	out("================ 總結 ================")
	for _, l := range results {
		out("%s", l)
	}
	if atomic.LoadInt32(&failed) != 0 {
		out("有 FAIL")
		os.Exit(1)
	}
	out("全部 PASS（SKIP 者不算）")
}

func runFakeScenarios(cloud *fakeCloud, folderA, folderB string) {
	// ── (a)(b)(f 短) 一份 PDF 放進新資料夾，資料夾內有 .gitignore，慢模型短等待 ──
	out("")
	out(">>> 場景 1：新資料夾 A（含 .gitignore）＋一份 PDF＋慢模型 %d 秒", *shortSec)
	cloud.setDelay(*shortSec)
	pdfA := samplePDF("Fictional Maintenance Manual", "alpha")
	_ = os.WriteFile(filepath.Join(folderA, "manual-a.pdf"), pdfA, 0o644)
	_ = os.WriteFile(filepath.Join(folderA, ".gitignore"), []byte("*.tmp\n"), 0o644)
	writeConfig(cloud.URL, "probe", "", []string{folderA}, nil)
	t0 := time.Now()
	off := len(readLog())
	d := startDaemon("1")
	okA := waitFor(time.Duration(*shortSec+240)*time.Second, "manual-a.pdf 的結局", func() bool {
		return len(grepLines(logSince(off), "manual-a.pdf：結局")) > 0
	})
	time.Sleep(3 * time.Second)
	lg := logSince(off)
	showLines("manual-a.pdf 相關 app.log", grepLines(lg, "manual-a.pdf", "掃描", "小幫手引擎啟動"))
	final := grepLines(lg, "manual-a.pdf：結局")
	gotCard := cloud.cardTotal() > 0
	reasonLine := len(grepLines(lg, "manual-a.pdf：萃取回來", "失敗", "不產卡")) > 0
	timing := grepLines(lg, "萃取回來", "第 1/1 段", "送出整份萃取", "段回來")
	verdict("a", okA && (gotCard || reasonLine),
		fmt.Sprintf("PDF 跑到結局：假雲端收到 %d 張卡；app.log 結局行 %d 行；總耗時 %s；模型被叫 %d 次", cloud.cardTotal(), len(final), time.Since(t0).Round(time.Second), cloud.extractCount()))
	showLines("每段秒數與卡數", timing)
	// g：拆出幾張卡就要送上幾張（inkstone/arcrun-rag#489）：app.log 的「解析出 N 張卡」＝「第 i 張卡…送上知識庫 HTTP 200」行數＝假雲端收到的 manual-a 頁名數
	{
		parsed := 0
		for _, l := range grepLines(lg, "manual-a.pdf：萃取回來") {
			if i := strings.Index(l, "解析出 "); i >= 0 {
				fmt.Sscanf(l[i+len("解析出 "):], "%d", &parsed)
				break
			}
		}
		sent := 0
		for _, l := range grepLines(lg, "manual-a.pdf：第 ") {
			if strings.Contains(l, "送上知識庫") && strings.Contains(l, "HTTP 200") {
				sent++
			}
		}
		cloud.mu.Lock()
		got := 0
		for pn := range cloud.Cards {
			if strings.HasPrefix(pn, "manual-a") {
				got++
			}
		}
		cloud.mu.Unlock()
		verdict("g", parsed > 0 && parsed == sent && sent == got,
			fmt.Sprintf("拆出 %d 張卡、app.log 記 %d 張送上知識庫 HTTP 200、假雲端收到 %d 個 manual-a 頁名", parsed, sent, got))
	}
	// b
	gi := grepLines(lg, ".gitignore")
	giSkipped := false
	giSucceeded := false
	for _, l := range gi {
		if strings.Contains(l, "隱藏檔") || strings.Contains(l, "略過") || strings.Contains(l, "沒收") {
			giSkipped = true
		}
		if strings.Contains(l, ".gitignore：結局 ingested") {
			giSucceeded = true
		}
	}
	showLines(".gitignore 相關行", gi)
	verdict("b", giSkipped && !giSucceeded, ".gitignore 被略過且 app.log 寫了理由，沒有被算成成功")
	verdict("f-short", okA, fmt.Sprintf("慢模型 %d 秒等待下一份文件整理完（見場景 1 的每段秒數）", *shortSec))

	// ── (d) 慢模型等待中按「立即同步」──
	out("")
	out(">>> 場景 2：慢模型 40 秒等待中按「立即同步」")
	cloud.setDelay(40)
	before := cloud.extractCount()
	off = len(readLog())
	_ = os.WriteFile(filepath.Join(folderA, "manual-d.pdf"), samplePDF("Fictional Warehouse Guide", "delta"), 0o644)
	okStart := waitFor(90*time.Second, "模型收到 manual-d 的請求", func() bool { return cloud.extractCount() > before })
	time.Sleep(3 * time.Second)
	sig := filepath.Join(filepath.Dir(manifest), "sync-now")
	tSig := time.Now()
	_ = os.WriteFile(sig, []byte("x"), 0o644)
	out("   訊號檔寫入時間 %s（模型等待中）", tSig.Format(time.RFC3339))
	okSig := waitFor(120*time.Second, "app.log 出現收到立即同步訊號", func() bool {
		return len(grepLines(logSince(off), "收到「立即同步」訊號")) > 0
	})
	okEnd := waitFor(120*time.Second, "按了立即同步那一輪結束", func() bool {
		lg := logSince(off)
		i := strings.Index(lg, "按了立即同步")
		return i >= 0 && strings.Contains(lg[i:], "輪結束")
	})
	lg = logSince(off)
	var dl []string
	for _, l := range grepLines(lg, "manual-d.pdf：送出整份萃取", "manual-d.pdf：萃取回來", "manual-d.pdf：結局", "輪結束", "收到「立即同步」", "按了立即同步") {
		dl = append(dl, l)
		if len(dl) >= 8 {
			break
		}
	}
	showLines("立即同步相關行", dl)
	var tSeen time.Time
	if ls := grepLines(lg, "收到「立即同步」訊號"); len(ls) > 0 {
		tSeen, _ = time.Parse(time.RFC3339, strings.Fields(ls[0])[0])
	}
	delay := int(tSeen.Sub(tSig).Seconds())
	out("   訊號寫入 %s → app.log 記到收到 %s（延遲 %d 秒；目標 ≤ 5 秒；模型被叫 %d→%d 次）",
		tSig.Format("15:04:05"), tSeen.Local().Format("15:04:05"), delay, before, cloud.extractCount())
	_, sigGone := os.Stat(sig)
	verdict("d", okStart && okSig && okEnd && sigGone != nil && !tSeen.IsZero() && delay <= 5 && cloud.extractCount() == before+1,
		fmt.Sprintf("等待中寫入訊號 %s；app.log 在 5 秒內記了收到訊號並處理；模型只被叫 1 次；訊號檔已被刪", tSig.Format("15:04:05")))

	// ── (f 長) 慢模型長等待 ──
	out("")
	out(">>> 場景 3：慢模型長等待 %d 秒（新檔）", *longSec)
	cloud.setDelay(*longSec)
	off = len(readLog())
	before = cloud.extractCount()
	t1 := time.Now()
	_ = os.WriteFile(filepath.Join(folderA, "manual-f.pdf"), samplePDF("Fictional Finance Memo", "foxtrot"), 0o644)
	okLong := waitFor(time.Duration(*longSec+300)*time.Second, "manual-f.pdf 的結局", func() bool {
		return len(grepLines(logSince(off), "manual-f.pdf：結局")) > 0
	})
	lg = logSince(off)
	showLines("長等待相關行", grepLines(lg, "manual-f.pdf"))
	badQuota := strings.Contains(lg, "額度")
	verdict("f-long", okLong && !badQuota && cloud.extractCount() == before+1,
		fmt.Sprintf("等 %d 秒仍整理完；耗時 %s；模型只被叫 %d 次（不重問）；沒有出現「額度」字樣=%v", *longSec, time.Since(t1).Round(time.Second), cloud.extractCount()-before, !badQuota))
	cloud.setDelay(1)

	d.stop()

	// ── (e 加庫)(c 雙胞胎) 加第二個資料夾，內含與 A 內容完全相同的 PDF ──
	out("")
	out(">>> 場景 4：加一個庫（資料夾 B，內含與 A 完全相同的 PDF）")
	_ = os.WriteFile(filepath.Join(folderB, "same-as-a.pdf"), pdfA, 0o644)
	writeConfig(cloud.URL, "probe", "", []string{folderA, folderB}, nil)
	off = len(readLog())
	before = cloud.extractCount()
	tAdd := time.Now()
	d = startDaemon("2")
	okTwin := waitFor(120*time.Second, "same-as-a.pdf 的結局", func() bool {
		return len(grepLines(logSince(off), "same-as-a.pdf：結局")) > 0
	})
	lg = logSince(off)
	showLines("加庫與雙胞胎相關行", grepLines(lg, "folderB", "same-as-a.pdf", "雙胞胎", "掃描"))
	verdict("e-add", len(grepLines(lg, "folderB")) > 0, fmt.Sprintf("加庫後（%s 起）app.log 有該資料夾的掃描／處理紀錄", tAdd.Format("15:04:05")))
	twinLine := grepLines(lg, "雙胞胎")
	verdict("c", okTwin && len(twinLine) > 0 && cloud.extractCount() == before,
		fmt.Sprintf("app.log 寫了雙胞胎且指向本尊；模型沒有被呼叫（呼叫數 %d→%d）", before, cloud.extractCount()))
	d.stop()

	// ── (e 刪庫) ──
	out("")
	out(">>> 場景 5：刪一個庫（資料夾 B 收回）")
	writeConfig(cloud.URL, "probe", "", []string{folderA}, []string{folderB})
	off = len(readLog())
	tDel := time.Now()
	d = startDaemon("3")
	okRetire := waitFor(120*time.Second, "收回處理完", func() bool {
		return len(grepLines(logSince(off), "收回處理完")) > 0
	})
	lg = logSince(off)
	showLines("刪庫相關行", grepLines(lg, "收到刪庫", "收回處理完"))
	verdict("e-del", okRetire, fmt.Sprintf("刪庫（%s 起）app.log 記了收到待辦與處理結果", tDel.Format("15:04:05")))
	d.stop()

	// ── 整份 app.log：先檢查不含金鑰樣式，再整份印出 ──
	full := readLog()
	verdict("scrub", !hasSecretShape(full) && !strings.Contains(full, "maintenance procedure"), "整份 app.log 不含金鑰樣式（dk1.／Bearer＋長串／sk-），也不含 PDF 內文")
	out("")
	out("---------------- app.log 全文（已過 evScrub）----------------")
	out("%s", full)
	out("---------------- app.log 結束（%d 位元組）----------------", len(full))
	out("假雲端看過的路徑（namespace 已省略）：%v", cloud.pathsSeen())
}

// 模式 B：連 youlin stage。沒有三個環境變數就跳過。
func runStageScenario() {
	url, ns, key := os.Getenv("STAGE_458_URL"), os.Getenv("STAGE_458_NAMESPACE"), os.Getenv("STAGE_458_KEY")
	if url == "" || ns == "" || key == "" {
		skip("B", "沒有設 STAGE_458_URL／STAGE_458_NAMESPACE／STAGE_458_KEY，模式 B（連 stage）不跑")
		return
	}
	scrubWords = []string{url, ns, key, strings.TrimPrefix(strings.TrimPrefix(url, "https://"), "http://")}
	out("")
	out(">>> 模式 B：連 stage，一份短文件")
	folder := filepath.Join(*workDir, "folderStage")
	_ = os.MkdirAll(folder, 0o755)
	_ = os.WriteFile(filepath.Join(folder, "stage-probe.pdf"), samplePDF("Fictional Stage Probe", fmt.Sprint(time.Now().Unix())), 0o644)
	// 模式 B 用另一個家目錄，避免和假雲端那份 app.log 混在一起
	savedHome, savedMan, savedCfg := homeDir, manifest, cfgPath
	homeDir = filepath.Join(*workDir, "home-stage")
	manifest = filepath.Join(*workDir, "state-stage", "m.json")
	cfgPath = filepath.Join(*workDir, "state-stage", "config.json")
	_ = os.MkdirAll(homeDir, 0o755)
	_ = os.MkdirAll(filepath.Dir(manifest), 0o755)
	defer func() { homeDir, manifest, cfgPath = savedHome, savedMan, savedCfg }()
	writeConfig(url, ns, key, []string{folder}, nil)
	d := startDaemon("stage")
	ok := waitFor(10*time.Minute, "stage-probe.pdf 的結局", func() bool {
		return len(grepLines(readLog(), "stage-probe.pdf：結局")) > 0
	})
	d.stop()
	full := readLog()
	out("---------------- 模式 B app.log ----------------")
	out("%s", full)
	verdict("B", ok && !hasSecretShape(full), "stage 上一份短文件跑到結局，app.log 不含金鑰樣式")
}
