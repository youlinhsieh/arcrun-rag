package main

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	collector "arcrun-rag/collector"
)

// inkstone/arcrun-rag#418 第 17 則：v1.1 動作。

func waitSent(t *testing.T, h *fakeHost) {
	t.Helper()
	select {
	case <-h.done:
	case <-time.After(2 * time.Second):
		t.Fatal("等不到小幫手回送快照")
	}
}

func act(action, extra string) string {
	return `{"type":"arcrun:helper-action","v":1,"action":"` + action + `","account_origin":"https://arcrun-rag-ui.a.workers.dev"` + extra + `}`
}

func TestV11CapsListed(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	for _, c := range []string{"open-logs", "open-errors", "report-stall", "remove-folder", "restart-update", "folder-tree"} {
		if !strings.Contains(caps, ","+c+",") {
			t.Errorf("caps 缺 %s（Portal 沒列就不畫按鈕）", c)
		}
	}
}

func TestOpenLogs(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, act("open-logs", ""))
	if h.logs != 1 {
		t.Errorf("open-logs 要打開紀錄檔資料夾，實際 %d 次", h.logs)
	}
}

func TestRestartUpdateOnlyWhenReady(t *testing.T) {
	old := helperUpdateReady
	defer func() { helperUpdateReady = old }()
	h := newFakeHost()
	helperUpdateReady = func() bool { return false }
	handleHelperMessage(h, twoAccounts(), 0, act("restart-update", ""))
	if h.applied != 0 {
		t.Fatal("沒有備妥的新版不准重新啟動")
	}
	helperUpdateReady = func() bool { return true }
	handleHelperMessage(h, twoAccounts(), 0, act("restart-update", ""))
	if h.applied != 1 {
		t.Errorf("有新版要套用並重啟，實際 %d", h.applied)
	}
}

func TestRemoveFolderOnlyWatchedAndConfirms(t *testing.T) {
	h := newFakeHost()
	cfg := twoAccounts()
	handleHelperMessage(h, cfg, 0, act("remove-folder", `,"folder_id":"f00000000"`))
	handleHelperMessage(h, cfg, 0, act("remove-folder", `,"folder_id":"`+folderID("/Users/x/私人")+`"`)) // 別帳號的資料夾
	time.Sleep(50 * time.Millisecond)
	if len(h.removed) != 0 {
		t.Fatalf("看守清單外／別帳號的資料夾不准移除：%v", h.removed)
	}
	handleHelperMessage(h, cfg, 0, act("remove-folder", `,"folder_id":"`+folderID("/Users/x/公司文件")+`"`))
	waitSent(t, h)
	waitSent(t, h) // 快照＋結果（#430 action-done）
	if len(h.removed) != 1 || h.removed[0] != "/Users/x/公司文件" || h.purges[0] != nil {
		t.Errorf("要走確認框移除該資料夾、沒帶 purge_cloud 就讓確認框自己問：%v %v", h.removed, h.purges)
	}
	handleHelperMessage(h, cfg, 0, act("remove-folder", `,"folder_id":"`+folderID("/Users/x/公司文件")+`","purge_cloud":true`))
	waitSent(t, h)
	waitSent(t, h)
	if len(h.purges) != 2 || h.purges[1] == nil || !*h.purges[1] {
		t.Errorf("purge_cloud 要帶到確認框：%v", h.purges)
	}
}

func TestReportStallOnlyAskOfThisAccount(t *testing.T) {
	h := newFakeHost()
	h.state = UIState{
		Accounts: []UIAccount{{Name: "公司", Host: "arcrun-cypher-executor.a.workers.dev"}, {Name: "私人", Host: "arcrun-cypher-executor.b.workers.dev"}},
		Stalls: []UIStall{
			{Fingerprint: "A1", Account: "公司", Label: "PDF 轉不了", State: "ask"},
			{Fingerprint: "A2", Account: "公司", Label: "逾時", State: "reported"},
			{Fingerprint: "B1", Account: "私人", Label: "PDF 轉不了", State: "ask"},
			{Fingerprint: "A3", Account: "公司", Label: "逾時2", State: ""},
		},
	}
	handleHelperMessage(h, twoAccounts(), 0, act("report-stall", ""))
	waitSent(t, h)
	waitSent(t, h)
	if strings.Join(h.reported, ",") != "A1,A3" {
		t.Errorf("只對本帳號、待同意的停工跳通報框：%v", h.reported)
	}
	h.reported = nil
	handleHelperMessage(h, twoAccounts(), 0, act("report-stall", `,"stall":"逾時2"`))
	waitSent(t, h)
	waitSent(t, h)
	if strings.Join(h.reported, ",") != "A3" {
		t.Errorf("帶 stall 只通報那一張：%v", h.reported)
	}
}

func TestOpenErrorsRevealsFirstErrorFile(t *testing.T) {
	h := newFakeHost()
	root := "/Users/x/公司文件"
	h.trees = map[string]*collector.FolderTree{root: {Root: root, Nodes: []collector.FolderNode{
		{Path: "", Name: "公司文件"},
		{Path: "報價", Name: "報價", ErrorFiles: 1, ErrorItems: []collector.FolderErrorItem{{Rel: "報價/壞掉.pdf", Name: "壞掉.pdf"}}},
	}}}
	handleHelperMessage(h, twoAccounts(), 0, act("open-errors", ""))
	if len(h.revealed) != 1 || h.revealed[0] != filepath.Join(root, "報價", "壞掉.pdf") {
		t.Errorf("要在 Finder 選取第一份出錯的檔：%v", h.revealed)
	}
	// 還沒有樹：退回打開資料夾
	h2 := newFakeHost()
	handleHelperMessage(h2, twoAccounts(), 0, act("open-errors", ""))
	if len(h2.revealed) != 0 || len(h2.opened) != 1 || h2.opened[0] != root {
		t.Errorf("沒有樹要退回打開資料夾：%v %v", h2.revealed, h2.opened)
	}
}

func TestFolderTreeReply(t *testing.T) {
	h := newFakeHost()
	root := "/Users/x/公司文件"
	h.trees = map[string]*collector.FolderTree{root: {Root: root, DisplayName: "公司文件"}}
	handleHelperMessage(h, twoAccounts(), 0, act("folder-tree", `,"folder_id":"`+folderID(root)+`"`))
	if len(h.sent) != 1 {
		t.Fatalf("要回一則 folder-tree：%v", h.sent)
	}
	m, ok := h.sent[0].(helperFolderTreeMsg)
	if !ok || m.Type != "arcrun:helper-folder-tree" || m.FolderID != folderID(root) || m.Tree == nil || m.Tree.DisplayName != "公司文件" || m.AccountOrigin != "https://arcrun-rag-ui.a.workers.dev" {
		t.Errorf("回覆形狀不對：%+v", h.sent[0])
	}
	// 看守清單外的 id 不回
	handleHelperMessage(h, twoAccounts(), 0, act("folder-tree", `,"folder_id":"fdeadbeef"`))
	if len(h.sent) != 1 {
		t.Errorf("看守清單外不回資料：%v", h.sent)
	}
}
