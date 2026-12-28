package main

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"

	collector "arcrun-rag/collector"
)

// inkstone/arcrun-rag#491（leo 12-23）：「我在 Windows 裡刪除一個子庫，問我 3 次，這個太糟糕了」。

// askedApp 回傳一個不開視窗、照 ans 回答的 App；asked 記下問過的每一個視窗。
func askedApp(t *testing.T, ans confirmAnswer, err error) (*App, *[]confirmQuestion) {
	t.Helper()
	var asked []confirmQuestion
	askInstead = func(q confirmQuestion) (confirmAnswer, error) {
		asked = append(asked, q)
		return ans, err
	}
	t.Cleanup(func() { askInstead = nil })
	return &App{}, &asked
}

func watchedFolder(t *testing.T) string {
	t.Helper()
	tempHome(t)
	root := filepath.Join(t.TempDir(), "kb")
	makeFakeWatched(t, root)
	newTestCfgWithFolder(t, root)
	return root
}

func folderLists(t *testing.T) (watch, retiring []string) {
	t.Helper()
	cfg, err := loadCfg()
	if err != nil {
		t.Fatal(err)
	}
	return cfg.Accounts[0].WatchFolders, cfg.Accounts[0].RetiringFolders
}

func snapshot(t *testing.T, root string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, rel := range listFiles(t, root) {
		b, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatal(err)
		}
		out[rel] = string(b)
	}
	return out
}

var userFiles = map[string]string{"我的原稿.md": "使用者的知識\n", "docs/設計.md": "使用者的設計\n"}

// 不勾：只問一次、雲端留著；Arcrun 自己的檔自動清掉，用戶的檔一字不差。
func TestRemoveFolderUncheckedKeepsCloud(t *testing.T) {
	root := watchedFolder(t)
	a, asked := askedApp(t, confirmAnswer{Choice: confirmYes}, nil)
	done, err := a.confirmRemoveFolder(0, root)
	if err != nil || !done {
		t.Fatalf("done=%v err=%v", done, err)
	}
	if len(*asked) != 1 {
		t.Fatalf("只准問一次，實際 %d 次", len(*asked))
	}
	watch, retiring := folderLists(t)
	if len(watch) != 1 || watch[0] == root {
		t.Errorf("資料夾要離開清單、別的不動：%v", watch)
	}
	if len(retiring) != 0 {
		t.Errorf("沒勾就不准收回雲端：%v", retiring)
	}
	if got := snapshot(t, root); !reflect.DeepEqual(got, userFiles) {
		t.Errorf("只清 Arcrun 自己的檔、用戶的檔不動：%v", got)
	}
}

// 勾：排進雲端收回。
func TestRemoveFolderCheckedRetiresCloud(t *testing.T) {
	root := watchedFolder(t)
	a, asked := askedApp(t, confirmAnswer{Choice: confirmYes, Checked: true}, nil)
	if done, err := a.confirmRemoveFolder(0, root); err != nil || !done {
		t.Fatalf("done=%v err=%v", done, err)
	}
	if len(*asked) != 1 {
		t.Fatalf("只准問一次，實際 %d 次", len(*asked))
	}
	if _, retiring := folderLists(t); len(retiring) != 1 || retiring[0] != root {
		t.Errorf("勾了就要收回雲端：%v", retiring)
	}
	if got := snapshot(t, root); !reflect.DeepEqual(got, userFiles) {
		t.Errorf("用戶的檔不動：%v", got)
	}
}

// 取消、關掉視窗、視窗打不開：設定檔與硬碟一個位元組都不變——就算回來的答案帶著打勾。
func TestRemoveFolderNotAnsweredChangesNothing(t *testing.T) {
	for name, c := range map[string]struct {
		ans confirmAnswer
		err error
	}{
		"取消":  {confirmAnswer{Choice: confirmNo, Checked: true}, nil},
		"關掉":  {confirmAnswer{Choice: confirmClosed, Checked: true}, nil},
		"空答案": {confirmAnswer{}, nil},
		"打不開": {confirmAnswer{Choice: confirmYes, Checked: true}, errConfirmWindow},
	} {
		t.Run(name, func(t *testing.T) {
			root := watchedFolder(t)
			cfgBefore, _ := os.ReadFile(configPath())
			disk := snapshot(t, root)
			a, _ := askedApp(t, c.ans, c.err)
			done, err := a.confirmRemoveFolder(0, root)
			if done || !errors.Is(err, c.err) {
				t.Errorf("done=%v err=%v", done, err)
			}
			if cfgAfter, _ := os.ReadFile(configPath()); string(cfgAfter) != string(cfgBefore) {
				t.Error("設定檔不准變")
			}
			if !reflect.DeepEqual(snapshot(t, root), disk) {
				t.Error("硬碟不准變")
			}
			if _, err := os.Stat(syncNowSignal()); err == nil {
				t.Error("不准觸發同步")
			}
		})
	}
}

// 資料夾現在讀不到（NAS 沒連）：照樣移除得掉，不回報成失敗。
func TestRemoveFolderUnreachablePath(t *testing.T) {
	tempHome(t)
	root := filepath.Join(t.TempDir(), "沒連上的NAS")
	newTestCfgWithFolder(t, root)
	a, _ := askedApp(t, confirmAnswer{Choice: confirmYes, Checked: true}, nil)
	if done, err := a.confirmRemoveFolder(0, root); err != nil || !done {
		t.Fatalf("done=%v err=%v", done, err)
	}
	if _, retiring := folderLists(t); len(retiring) != 1 {
		t.Errorf("雲端照勾選收回：%v", retiring)
	}
}

// 網頁說「已經問過、雲端也要刪」不算數：只認視窗裡的勾選。
func TestPortalPurgeCloudIsNotConsent(t *testing.T) {
	root := watchedFolder(t)
	a, asked := askedApp(t, confirmAnswer{Choice: confirmYes}, nil)
	var m incoming
	m.Action, m.FolderID = "remove-folder", folderID(root)
	cfg, _ := loadCfg()
	raw := fmt.Sprintf(`{"type":"arcrun:helper-action","action":"remove-folder","folder_id":%q,"purge_cloud":true}`, m.FolderID)
	h := &bridgeOnlyRemove{fakeHost: newFakeHost(), a: a, over: make(chan struct{})}
	handleHelperMessage(h, cfg, 0, raw)
	<-h.over
	if len(*asked) != 1 {
		t.Fatalf("還是要在小幫手自己的視窗問：%d 次", len(*asked))
	}
	if watch, retiring := folderLists(t); len(retiring) != 0 || len(watch) != 1 {
		t.Errorf("視窗裡沒勾，雲端就不准動：watch=%v retiring=%v", watch, retiring)
	}
}

type bridgeOnlyRemove struct {
	*fakeHost
	a    *App
	over chan struct{}
}

func (b *bridgeOnlyRemove) confirmRemoveFolder(i int, p string) (bool, error) {
	defer close(b.over)
	return b.a.confirmRemoveFolder(i, p)
}

// 斷網時移除並勾選：連不上就留著待辦，連上後真的逐筆撤除；本機先清掉不影響收回。
func TestRemoveFolderOfflineRetiresAfterReconnect(t *testing.T) {
	tempHome(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close() // 現在這個位址沒有人在聽＝連不上
	url := "http://" + addr

	root := filepath.Join(t.TempDir(), "kb")
	makeFakeWatched(t, root)
	if err := saveCfg(&directConfig{Extractor: "workers-ai", Accounts: []accountCfg{{
		CypherURL: url, Namespace: "ns1", APIKey: "ns1", WatchFolders: []string{root}}}}); err != nil {
		t.Fatal(err)
	}
	mp := collector.ManifestPathFor(filepath.Join(appDir(), "manifest.json"), url, root)
	m := &collector.Manifest{FolderID: "f", Root: root, Entries: map[string]*collector.ManifestEntry{
		"我的原稿.md": {ContentHash: "h", IngestedHash: "h", IngestedAt: 1}}}
	if err := m.Save(mp); err != nil {
		t.Fatal(err)
	}

	a, _ := askedApp(t, confirmAnswer{Choice: confirmYes, Checked: true}, nil)
	if done, err := a.confirmRemoveFolder(0, root); err != nil || !done {
		t.Fatalf("斷網也要移除得掉：done=%v err=%v", done, err)
	}
	round := func() collector.RetiringStatus {
		t.Helper()
		cc, err := collector.LoadDirectConfig(configPath())
		if err != nil {
			t.Fatal(err)
		}
		cc.ForceSync = true
		collector.RunDirectOnce(cc, false)
		st, err := collector.LoadSyncStatus(collector.StatusFilePath(cc.Manifest))
		if err != nil {
			t.Fatal(err)
		}
		return st.Retiring[root]
	}
	if st := round(); st.Done || st.Remaining != 1 {
		t.Fatalf("連不上時不准當成收完：%+v", st)
	}
	if _, retiring := folderLists(t); len(retiring) != 1 {
		t.Fatalf("待辦要留著：%v", retiring)
	}

	var mu sync.Mutex
	var paths []string
	ln, err = net.Listen("tcp", addr)
	if err != nil {
		t.Skipf("同一個埠拿不回來：%v", err)
	}
	srv := &httptest.Server{Listener: ln, Config: &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "rag_takedown_direct") {
			mu.Lock()
			paths = append(paths, r.URL.Path)
			mu.Unlock()
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})}}
	srv.Start()
	defer srv.Close()
	if st := round(); !st.Done {
		t.Fatalf("連上後要接著收完：%+v", st)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(paths) != 1 {
		t.Errorf("要對雲端送出撤除：%v", paths)
	}
}

func TestRemoveFolderQuestionText(t *testing.T) {
	q := removeFolderQuestion(`D:\NAS\slow-llm-test`)
	want := confirmQuestion{Icon: "folder", Title: "slow-llm-test", Tip: `D:\NAS\slow-llm-test`, Check: "連雲端內容一起刪", Yes: "移除", No: "取消"}
	if !reflect.DeepEqual(q, want) {
		t.Errorf("照稿：%+v", q)
	}
	for in, want := range map[string]string{
		"/Users/x/型錄": "型錄", "/Users/x/型錄/": "型錄", `D:\型錄\`: "型錄", `D:\`: `D:\`, "/": "/", `\\nas\share`: "share",
	} {
		if got := folderTitle(in); got != want {
			t.Errorf("folderTitle(%q)=%q，要 %q", in, got, want)
		}
	}
}

// 移除帳號：取消就不動；移除只拿掉這個帳號。
func TestRemoveAccountUsesSameWindow(t *testing.T) {
	watchedFolder(t)
	before, _ := os.ReadFile(configPath())
	a, asked := askedApp(t, confirmAnswer{Choice: confirmNo}, nil)
	if done, err := a.confirmRemoveAccount(0); done || err != nil {
		t.Fatalf("done=%v err=%v", done, err)
	}
	if after, _ := os.ReadFile(configPath()); string(after) != string(before) {
		t.Error("取消不准動設定")
	}
	q := (*asked)[0]
	if q.Yes != "移除" || q.No != "取消" || q.Title == "" || q.Check != "" || q.Note != "2 個資料夾停止同步" {
		t.Errorf("%+v", q)
	}
	a, _ = askedApp(t, confirmAnswer{Choice: confirmYes}, nil)
	if done, err := a.confirmRemoveAccount(0); !done || err != nil {
		t.Fatalf("done=%v err=%v", done, err)
	}
	if cfg, _ := loadCfg(); cfg != nil && len(cfg.Accounts) != 0 {
		t.Errorf("帳號要拿掉：%d", len(cfg.Accounts))
	}
}

// 通報：先給看內容；關掉視窗＝沒答（不寄、下次照問），不通報＝不寄且記下。
func TestConfirmStallsAnswers(t *testing.T) {
	for _, c := range []struct {
		choice          confirmChoice
		sent, stillAsks bool
	}{{confirmClosed, false, true}, {confirmNo, false, false}, {confirmYes, true, false}} {
		t.Run(string(c.choice), func(t *testing.T) {
			tempHome(t)
			f := &feedbackFakeServer{respBody: `{"success":true,"data":{"success":true}}`}
			srv := newFeedbackFakeServer(f)
			defer srv.Close()
			t.Setenv("ARCRUN_FEEDBACK_INBOX", srv.URL+"/webhooks/named/inbox-feedback/feedback_report/trigger")
			setupStalledAccount(t, srv.URL, 5, "雲端沒有把這一份寫進你的知識庫，稍後會自動再試。")
			cfg, _ := loadCfg()
			fp := uiStalls(cfg)[0].Fingerprint
			a, asked := askedApp(t, confirmAnswer{Choice: c.choice}, nil)
			// 第二組已經自己好了：不擋第一組，也不多開視窗
			done, err := a.confirmStalls([]string{fp, "已經不在的"})
			if err != nil || done != c.sent {
				t.Fatalf("done=%v err=%v", done, err)
			}
			if len(*asked) != 1 || !strings.Contains((*asked)[0].Body, "停工份數：5") || (*asked)[0].Yes != "通報" || (*asked)[0].No != "不通報" {
				t.Errorf("一個視窗、先給看內容：%+v", *asked)
			}
			if sent := f.gotPath == "/webhooks/named/inbox-feedback/feedback_report/trigger"; sent != c.sent {
				t.Errorf("寄出＝%v，要 %v", sent, c.sent)
			}
			cachedStalls(cfg, true)
			asks := false
			for _, s := range uiStalls(cfg) {
				asks = asks || s.State == stallAsk
			}
			if asks != c.stillAsks {
				t.Errorf("還會再問＝%v，要 %v", asks, c.stillAsks)
			}
		})
	}
}

// ── 視窗與主程式之間 ──

func TestReadConfirmReply(t *testing.T) {
	ok := "Gtk 訊息\n" + confirmReplyPrefix + `{"choice":"yes","checked":true}` + "\n"
	if ans, err := readConfirmReply(strings.NewReader(ok)); err != nil || ans != (confirmAnswer{confirmYes, true}) {
		t.Errorf("%+v %v", ans, err)
	}
	for _, bad := range []string{"", "yes\n", `{"choice":"yes"}` + "\n", confirmReplyPrefix + "壞掉\n", confirmReplyPrefix + `{"choice":"好"}` + "\n"} {
		if ans, err := readConfirmReply(strings.NewReader(bad)); err == nil || ans.Choice != confirmClosed || ans.Checked {
			t.Errorf("%q 不算答案：%+v %v", bad, ans, err)
		}
	}
}

func TestConfirmWindowFirstAnswerOnly(t *testing.T) {
	var out strings.Builder
	w := &ConfirmWindow{q: confirmQuestion{Check: "x"}, out: &out}
	w.Answer("no", true)
	w.Answer("yes", true)
	if out.String() != confirmReplyPrefix+`{"choice":"no","checked":false}`+"\n" {
		t.Errorf("第一次算數、取消不帶勾：%q", out.String())
	}
	out.Reset()
	(&ConfirmWindow{out: &out}).Answer("yes", true)
	if !strings.Contains(out.String(), `"checked":false`) {
		t.Errorf("沒有勾選格就沒有勾：%q", out.String())
	}
}

// 真的起一個子行程走一遍 stdin／stdout；子行程中途死掉＝沒答。
func TestRunConfirmProcess(t *testing.T) {
	child := func(mode string) *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^TestConfirmChild$")
		cmd.Env = append(os.Environ(), "ARCRUN_CONFIRM_CHILD="+mode)
		return cmd
	}
	q := removeFolderQuestion("/x/型錄\n\"引號\"")
	if ans, err := runConfirmProcess(child("yes"), q); err != nil || ans != (confirmAnswer{confirmYes, true}) {
		t.Errorf("%+v %v", ans, err)
	}
	if ans, err := runConfirmProcess(child("die"), q); err == nil || ans.Choice != confirmClosed {
		t.Errorf("視窗死掉不算答：%+v %v", ans, err)
	}
	if ans, err := runConfirmProcess(exec.Command(filepath.Join(t.TempDir(), "沒有這支")), q); err == nil || ans.Choice != confirmClosed {
		t.Errorf("起不來不算答：%+v %v", ans, err)
	}
}

func TestConfirmChild(t *testing.T) {
	switch os.Getenv("ARCRUN_CONFIRM_CHILD") {
	case "yes":
		var line string
		_, _ = fmt.Scanln(&line)
		fmt.Printf("%s{\"choice\":\"yes\",\"checked\":true}\n", confirmReplyPrefix)
		os.Exit(0)
	case "die":
		os.Exit(3)
	}
}

func TestConfirmSizeFollowsDraft(t *testing.T) {
	if w, h := confirmSize(removeFolderQuestion("/x")); w != 360 || h != 160 {
		t.Errorf("移除資料夾照稿 360×160，實際 %d×%d", w, h)
	}
	if x, y := centerIn([]int{2000, 100, 3000, 900}, 360, 160); x != 2320 || y != 420 {
		t.Errorf("要在主視窗正中間（含第二螢幕）：%d,%d", x, y)
	}
}

// 系統的「是／否」框不准再回來：Windows 放不了動作名，也放不了勾選。
func TestNoSystemYesNoDialog(t *testing.T) {
	files, _ := filepath.Glob("*.go")
	re := regexp.MustCompile(`MessageDialog\(|MessageBoxW?"|是＝.*否＝`)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, _ := os.ReadFile(f)
		if m := re.Find(b); m != nil {
			t.Errorf("%s 還有 %q，改用 a.confirm", f, m)
		}
	}
	page, _ := confirmAssets.ReadFile("confirmui/index.html")
	if regexp.MustCompile(`(?i)<input[^>]*type="checkbox"[^>]*\schecked[\s/>]`).Match(page) {
		t.Error("勾選格一律從不勾開始")
	}
	if regexp.MustCompile(`(?i)(src|href)\s*=\s*"https?:|url\(\s*https?:|innerHTML`).Match(page) {
		t.Error("確認視窗只准載入內嵌的東西、內容只准當文字放")
	}
}
