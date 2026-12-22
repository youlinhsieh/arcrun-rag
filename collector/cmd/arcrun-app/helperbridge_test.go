package main

import (
	collector "arcrun-rag/collector"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeHost struct {
	mu       sync.Mutex
	token    UIEmbedToken
	tokenFor []int
	sent     []any
	picked   []int
	opened   []string
	syncs    int
	connects []int
	state    UIState
	done     chan struct{}
	// v1.1
	logs        int
	revealed    []string
	reported    []string
	errorsAsked []int
	removed     []string
	purges      []*bool
	applied     int
	checks      int
	dismissed   []string
	trees       map[string]*collector.FolderTree
	// #418 第 19 則
	includes   []string // "+root|rel" / "-root|rel"
	forced     map[string][]string
	repFiles   []string // root|rel（已回報）
	reportErr  error
	openedURLs []string // #463
	// #430
	usageAsked  []int
	acctRemoved []int
	acctErr     error
	logins      []string
	// #435
	pauses, resumes int
	diagPath        string
	diagErr         error
	diagN           int
}

func newFakeHost() *fakeHost { return &fakeHost{done: make(chan struct{}, 8)} }

func (f *fakeHost) embedToken(i int) UIEmbedToken {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokenFor = append(f.tokenFor, i)
	return f.token
}
func (f *fakeHost) status() UIState { return f.state }
func (f *fakeHost) pickAndAddFolder(i int) error {
	f.mu.Lock()
	f.picked = append(f.picked, i)
	f.mu.Unlock()
	return nil
}
func (f *fakeHost) openFolder(p string) error {
	f.mu.Lock()
	f.opened = append(f.opened, p)
	f.mu.Unlock()
	return nil
}
func (f *fakeHost) syncNow() error { f.mu.Lock(); f.syncs++; f.mu.Unlock(); return nil }
func (f *fakeHost) showConnect(i int) {
	f.mu.Lock()
	f.connects = append(f.connects, i)
	f.mu.Unlock()
}
func (f *fakeHost) send(m any) {
	f.mu.Lock()
	f.sent = append(f.sent, m)
	f.mu.Unlock()
	select {
	case f.done <- struct{}{}:
	default:
	}
}

func (f *fakeHost) openLogs() error { f.mu.Lock(); f.logs++; f.mu.Unlock(); return nil }
func (f *fakeHost) reveal(p string) error {
	f.mu.Lock()
	f.revealed = append(f.revealed, p)
	f.mu.Unlock()
	return nil
}
func (f *fakeHost) confirmErrors(i int) (bool, error) {
	f.mu.Lock()
	f.errorsAsked = append(f.errorsAsked, i)
	f.mu.Unlock()
	return true, nil
}
func (f *fakeHost) confirmStall(fp string) (bool, error) {
	f.mu.Lock()
	f.reported = append(f.reported, fp)
	f.mu.Unlock()
	return true, nil
}
func (f *fakeHost) pauseSync() error  { f.mu.Lock(); f.pauses++; f.mu.Unlock(); return nil }
func (f *fakeHost) resumeSync() error { f.mu.Lock(); f.resumes++; f.mu.Unlock(); return nil }
func (f *fakeHost) exportDiagnostics() (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.diagN++
	return f.diagPath, f.diagErr
}
func (f *fakeHost) openURL(u string) {
	f.mu.Lock()
	f.openedURLs = append(f.openedURLs, u)
	f.mu.Unlock()
}
func (f *fakeHost) refreshUsage(i int) {
	f.mu.Lock()
	f.usageAsked = append(f.usageAsked, i)
	f.mu.Unlock()
}
func (f *fakeHost) confirmRemoveAccount(i int) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.acctErr != nil {
		return false, f.acctErr
	}
	f.acctRemoved = append(f.acctRemoved, i)
	return true, nil
}
func (f *fakeHost) connectLogin(url, email, pw string) error {
	f.mu.Lock()
	f.logins = append(f.logins, url+"|"+email)
	f.mu.Unlock()
	return nil
}
func (f *fakeHost) confirmRemoveFolder(i int, p string, purge *bool) (bool, error) {
	f.mu.Lock()
	f.removed = append(f.removed, p)
	f.purges = append(f.purges, purge)
	f.mu.Unlock()
	return true, nil
}
func (f *fakeHost) checkUpdate() { f.mu.Lock(); f.checks++; f.mu.Unlock() }
func (f *fakeHost) dismiss(k string) error {
	f.mu.Lock()
	f.dismissed = append(f.dismissed, k)
	f.mu.Unlock()
	return (&App{}).Dismiss(k)
}
func (f *fakeHost) applyUpdate() error { f.mu.Lock(); f.applied++; f.mu.Unlock(); return nil }
func (f *fakeHost) folderTree(p string) (*collector.FolderTree, error) {
	if f.trees == nil {
		return nil, nil
	}
	return f.trees[p], nil
}

func (f *fakeHost) setNodeInclude(root, rel string, include bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	sign := "-"
	if include {
		sign = "+"
	}
	f.includes = append(f.includes, sign+root+"|"+rel)
	if f.forced == nil {
		f.forced = map[string][]string{}
	}
	var keep []string
	for _, r := range f.forced[root] {
		if r != rel {
			keep = append(keep, r)
		}
	}
	if include {
		keep = append(keep, rel)
	}
	f.forced[root] = keep
	return nil
}
func (f *fakeHost) forcedIncludes(root string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.forced[root]...)
}
func (f *fakeHost) reportFile(i int, root, rel string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.reportErr != nil {
		return f.reportErr
	}
	f.repFiles = append(f.repFiles, root+"|"+rel)
	return nil
}
func (f *fakeHost) reportedFiles(i int) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.repFiles...)
}

func twoAccounts() *directConfig {
	return &directConfig{Accounts: []accountCfg{
		{CypherURL: "https://arcrun-cypher-executor.a.workers.dev", WatchFolders: []string{"/Users/x/公司文件"}},
		{CypherURL: "https://arcrun-cypher-executor.b.workers.dev", WatchFolders: []string{"/Users/x/私人"}},
	}}
}

func TestEmbedReadyGivesTokenThenStatus(t *testing.T) {
	h := newFakeHost()
	h.token = UIEmbedToken{Token: "DK1-ABC"}
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:embed-ready"}`)
	if len(h.sent) != 2 {
		t.Fatalf("應先送 token 再送一份快照，實際 %d 則：%v", len(h.sent), h.sent)
	}
	tok, _ := h.sent[0].(map[string]any)
	if tok["type"] != "arcrun:embed-token" || tok["token"] != "DK1-ABC" {
		t.Errorf("第一則應是 embed-token：%v", h.sent[0])
	}
	if st, ok := h.sent[1].(helperStatusMsg); !ok || st.Type != "arcrun:helper-status" {
		t.Errorf("第二則應是 helper-status：%v", h.sent[1])
	}
	if h.tokenFor[0] != 0 {
		t.Errorf("沒帶 origin 時用視窗目前帳號（0），實際 %v", h.tokenFor)
	}
}

func TestEmbedReadyWithOriginPicksThatAccount(t *testing.T) {
	h := newFakeHost()
	h.token = UIEmbedToken{Token: "T"}
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:embed-ready","origin":"https://arcrun-rag-ui.b.workers.dev"}`)
	if h.tokenFor[0] != 1 {
		t.Errorf("該拿第二個帳號的憑證：%v", h.tokenFor)
	}
}

// 憑證拿不到（要重新連線）時不能回一個空 token——Portal 會拿空字串當憑證。
func TestEmbedReadyWithoutTokenSendsNoToken(t *testing.T) {
	h := newFakeHost()
	h.token = UIEmbedToken{NeedsReconnect: true, Error: "需要重新連線"}
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:embed-ready"}`)
	for _, m := range h.sent {
		if mm, ok := m.(map[string]any); ok && mm["type"] == "arcrun:embed-token" {
			t.Fatalf("沒有憑證時不准送 embed-token：%v", mm)
		}
	}
}

func TestEmbedReconnectShowsConnectForThatAccount(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 1, `{"type":"arcrun:embed-reconnect"}`)
	if len(h.connects) != 1 || h.connects[0] != 1 {
		t.Errorf("應帶去重新連線畫面並指向第二個帳號：%v", h.connects)
	}
}

func TestActionPickFolderAddsToAccountAndReportsNextSnapshot(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:helper-action","v":1,"action":"pick-folder","account_origin":"https://arcrun-rag-ui.b.workers.dev"}`)
	select {
	case <-h.done:
	case <-time.After(2 * time.Second):
		t.Fatal("選完資料夾後應再送一份新快照（約定：Portal 不等回應值，看下一份快照）")
	}
	if len(h.picked) != 1 || h.picked[0] != 1 {
		t.Errorf("該加進第二個帳號：%v", h.picked)
	}
}

func TestActionOpenFolderOnlyOpensWatchedFolders(t *testing.T) {
	h := newFakeHost()
	cfg := twoAccounts()
	id := folderID("/Users/x/公司文件")
	handleHelperMessage(h, cfg, 0, `{"type":"arcrun:helper-action","action":"open-folder","folder_id":"`+id+`"}`)
	if len(h.opened) != 1 || h.opened[0] != "/Users/x/公司文件" {
		t.Fatalf("應打開看守中的資料夾：%v", h.opened)
	}
	// 不在看守清單裡的 id（含 Portal 想塞任意路徑）一律不開
	h2 := newFakeHost()
	handleHelperMessage(h2, cfg, 0, `{"type":"arcrun:helper-action","action":"open-folder","folder_id":"/etc"}`)
	handleHelperMessage(h2, cfg, 0, `{"type":"arcrun:helper-action","action":"open-folder","folder_id":"`+folderID("/Users/x/私人")+`"}`) // 別的帳號的資料夾
	if len(h2.opened) != 0 {
		t.Errorf("不准打開清單外／別的帳號的資料夾：%v", h2.opened)
	}
}

func TestActionRetryAndConnect(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:helper-action","action":"retry"}`)
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:helper-action","action":"connect-account"}`)
	if h.syncs != 1 || len(h.connects) != 1 || h.connects[0] != -1 {
		t.Errorf("retry＝立即同步；connect-account＝新增帳號畫面：syncs=%d connects=%v", h.syncs, h.connects)
	}
}

// 未知的 type／action／壞 JSON 一律忽略（約定：小幫手與 Portal 各自加欄位不必等對方）。
func TestUnknownMessagesAreIgnored(t *testing.T) {
	h := newFakeHost()
	for _, raw := range []string{
		`not json`, `{}`, `{"type":"arcrun:future-thing"}`,
		`{"type":"arcrun:helper-action","action":"future-action"}`, // #435 起 pause 是真動作，改用不存在的動作
		`{"type":"arcrun:helper-action","action":"remove-account"}`,
		`{"type":"arcrun:helper-action","action":"pick-folder","account_origin":"https://unknown.example"}`,
	} {
		handleHelperMessage(h, twoAccounts(), 0, raw)
	}
	time.Sleep(50 * time.Millisecond)
	if len(h.sent)+len(h.picked)+len(h.opened)+h.syncs+len(h.connects)+len(h.tokenFor) != 0 {
		t.Errorf("未知訊息不該觸發任何動作：%+v", h)
	}
}

func TestPostRejectsWrongSecretAndLoaderMessagesNeedLocalScreen(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	// 暗號不對：Portal 訊息丟掉（不會碰到 loadCfg／任何動作）
	b := &HelperBridge{app: &App{}}
	b.Post(`{"s":"wrong","m":{"type":"arcrun:helper-action","action":"retry"}}`)
	if _, err := os.Stat(syncNowSignal()); err == nil {
		t.Fatal("暗號不對仍觸發了立即同步")
	}
	// 暗號對：照常處理
	b.Post(`{"s":"` + bridgeSecret + `","m":{"type":"arcrun:helper-action","action":"retry"}}`)
	if _, err := os.Stat(syncNowSignal()); err != nil {
		t.Fatalf("暗號正確卻沒觸發立即同步：%v", err)
	}
	// loader:connect 在視窗載入遠端 Portal 時（localScreen=false）不處理
	app := &App{}
	if !app.handleLoaderMessage(`{"type":"loader:connect","url":"https://x","email":"a","password":"b"}`) {
		t.Error("loader:* 訊息應被認出來（即使不處理）")
	}
	if cfg, _ := loadCfg(); cfg != nil && len(cfg.Accounts) != 0 {
		t.Errorf("非本機畫面時 loader:connect 不准連線／寫設定：%+v", cfg.Accounts)
	}
}

func TestBridgeSecretIsRandomLooking(t *testing.T) {
	if len(bridgeSecret) != 32 {
		t.Fatalf("暗號應是 16 bytes 的 hex，實際 %q", bridgeSecret)
	}
	if newBridgeSecret() == bridgeSecret {
		t.Error("每次產生的暗號要不同")
	}
}

func TestJSExprEscapesLineSeparators(t *testing.T) {
	s := jsExpr(map[string]string{"a": "x y z"})
	if strings.ContainsAny(s, "  ") {
		t.Errorf("U+2028/2029 必須跳脫：%q", s)
	}
}

// 真的在 JS 引擎（node）裡跑注入腳本：origin 白名單、post 的封裝、onMessage 補送最近快照。
func TestInjectedScriptBehavesInAJavaScriptEngine(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("沒有 node")
	}
	dir := t.TempDir()
	script := helperInjectJS([]string{"https://arcrun-rag-ui.a.workers.dev"}, "SECRET123")
	if err := os.WriteFile(filepath.Join(dir, "inject.js"), []byte(script), 0o644); err != nil {
		t.Fatal(err)
	}
	status, _ := json.Marshal(buildHelperStatus(sampleState()))
	test := `
const fs=require('fs'), vm=require('vm');
const src=fs.readFileSync(process.argv[2],'utf8');
function mk(origin, native){
  const events=[]; const w={location:{origin}, CustomEvent:function(n){this.type=n}, dispatchEvent:(e)=>events.push(e.type)};
  w.window=w; if(native==='win') w.chrome={webview:{postMessage:(m)=>w.__sent.push(m)}};
  if(native==='mac') w.webkit={messageHandlers:{external:{postMessage:(m)=>w.__sent.push(m)}}};
  w.__sent=[]; w.__events=events; return w;
}
function run(w){ vm.createContext(w); vm.runInContext(src,w); return w; }
let ok=true; const fail=(m)=>{ok=false;console.log('FAIL',m)};
// ① 別的網站：什麼都不注入
let w=run(mk('https://evil.workers.dev','win')); if(w.__arcrunHelper) fail('非白名單 origin 不該注入');
// ② Windows：post 走 chrome.webview，封裝 {s,m}，呼叫 main.HelperBridge.Post
w=run(mk('https://arcrun-rag-ui.a.workers.dev','win'));
if(!w.__arcrunHelper) fail('白名單 origin 應注入');
if(!w.__events.includes('arcrun:helper-ready')) fail('應發 arcrun:helper-ready');
if(w.__arcrunHelper.post({type:'arcrun:embed-ready'})!==true) fail('post 應回 true');
const call=JSON.parse(w.__sent[0].slice(1)); if(w.__sent[0][0]!=='C') fail('訊息要以 C 開頭');
if(call.name!=='main.HelperBridge.Post') fail('綁定名稱：'+call.name);
const inner=JSON.parse(call.args[0]); if(inner.s!=='SECRET123'||inner.m.type!=='arcrun:embed-ready') fail('封裝不對：'+call.args[0]);
// ③ macOS：走 webkit.messageHandlers.external
w=run(mk('https://arcrun-rag-ui.a.workers.dev','mac')); w.__arcrunHelper.post({type:'x'}); if(w.__sent.length!==1) fail('mac 通道');
// ④ 晚註冊的 onMessage 會補到最近一份快照；之後的快照照送
w=run(mk('https://arcrun-rag-ui.a.workers.dev','win'));
const got=[]; w.__arcrunHelper._recv(` + string(status) + `); w.__arcrunHelper.onMessage((m)=>got.push(m.type));
if(got.join()!=='arcrun:helper-status') fail('晚註冊應補送最近快照：'+got);
w.__arcrunHelper._recv({type:'arcrun:embed-token',token:'t'}); if(got.length!==2) fail('後續訊息應照送');
// ⑤ 重複注入不重建（保留已註冊的 callback）
vm.runInContext(src,w); w.__arcrunHelper._recv({type:'arcrun:embed-token'}); if(got.length!==3) fail('重複注入不該洗掉 callback');
// ⑥ 沒有原生通道（一般瀏覽器）：post 回 false，不丟例外
w=run(mk('https://arcrun-rag-ui.a.workers.dev',null)); if(w.__arcrunHelper.post({})!==false) fail('沒通道應回 false');
process.exit(ok?0:1);`
	if err := os.WriteFile(filepath.Join(dir, "run.js"), []byte(test), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(node, filepath.Join(dir, "run.js"), filepath.Join(dir, "inject.js")).CombinedOutput()
	if err != nil {
		t.Fatalf("注入腳本在 JS 引擎裡行為不對：%v\n%s", err, out)
	}
}

// #402：抽屜裡別的已連帳號——頂層 Portal 要那個帳號的憑證，回覆帶 account_origin、與自己的 embed-token 分開。
func TestAccountTokenRequestForOtherConnectedAccount(t *testing.T) {
	cfg := &directConfig{Accounts: []accountCfg{
		{InstanceName: "geek", CypherURL: "https://arcrun-cypher-executor.a.workers.dev"},
		{InstanceName: "leo21c", CypherURL: "https://arcrun-cypher-executor.c.workers.dev"},
	}}
	h := newFakeHost()
	h.token = UIEmbedToken{Token: "DK1-LEO"}
	handleHelperMessage(h, cfg, 0, `{"type":"arcrun:account-token-request","account_origin":"https://arcrun-rag-ui.c.workers.dev/"}`)
	if len(h.sent) != 1 {
		t.Fatalf("應回一則，得到 %v", h.sent)
	}
	m := h.sent[0].(map[string]any)
	if m["type"] != "arcrun:account-token" || m["token"] != "DK1-LEO" || m["account_origin"] != "https://arcrun-rag-ui.c.workers.dev" {
		t.Fatalf("回覆不對：%v", m)
	}
	// 沒連過的 origin、沒給 origin：什麼都不回（不退回目前帳號）
	h2 := newFakeHost()
	handleHelperMessage(h2, cfg, 0, `{"type":"arcrun:account-token-request","account_origin":"https://evil.example.com"}`)
	handleHelperMessage(h2, cfg, 0, `{"type":"arcrun:account-token-request"}`)
	if len(h2.sent) != 0 {
		t.Fatalf("沒連過的帳號不該拿到憑證：%v", h2.sent)
	}
	// 沒有憑證：只說要重新連線，不帶 token
	h3 := newFakeHost()
	h3.token = UIEmbedToken{NeedsReconnect: true}
	handleHelperMessage(h3, cfg, 0, `{"type":"arcrun:account-token-request","account_origin":"https://arcrun-rag-ui.c.workers.dev"}`)
	if m := h3.sent[0].(map[string]any); m["token"] != nil || m["needs_reconnect"] != true {
		t.Fatalf("無憑證回覆不對：%v", m)
	}
}
