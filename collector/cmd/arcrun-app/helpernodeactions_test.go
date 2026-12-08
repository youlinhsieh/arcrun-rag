package main

import (
	"errors"
	"strings"
	"testing"
	"time"

	collector "arcrun-rag/collector"
)

// inkstone/arcrun-rag#418 第 19 則（約定見 inkstone/Arcrun#619 第 23 則）：
// include-node／exclude-node／report-file。

func treeFixture(root string) *collector.FolderTree {
	return &collector.FolderTree{Root: root, DisplayName: "公司文件", GeneratedAt: 100, Nodes: []collector.FolderNode{
		{Path: "", Name: "公司文件", Parent: "-", TotalFiles: 2},
		{Path: "system-dev", Name: "system-dev", Parent: "", Depth: 1, TotalFiles: 5, Skipped: true},
		{Path: "壞檔", Name: "壞檔", Parent: "", Depth: 1, TotalFiles: 2, ErrorFiles: 2, ErrorItems: []collector.FolderErrorItem{
			{Rel: "壞檔/a.pdf", Name: "a.pdf", Kind: "unsolvable"},
			{Rel: "壞檔/b.pdf", Name: "b.pdf", Kind: "fixable"},
		}},
	}}
}

func lastTree(t *testing.T, h *fakeHost) helperFolderTreeMsg {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	for i := len(h.sent) - 1; i >= 0; i-- {
		if m, ok := h.sent[i].(helperFolderTreeMsg); ok {
			return m
		}
	}
	t.Fatalf("沒有送出 folder-tree：%v", h.sent)
	return helperFolderTreeMsg{}
}

func nodeOf(m helperFolderTreeMsg, path string) collector.FolderNode {
	for _, n := range m.Tree.Nodes {
		if n.Path == path {
			return n
		}
	}
	return collector.FolderNode{}
}

func TestV19CapsListed(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	for _, c := range []string{"include-node", "exclude-node", "report-file"} {
		if !strings.Contains(caps, ","+c+",") {
			t.Errorf("caps 缺 %s", c)
		}
	}
}

func TestIncludeExcludeNodeResendsTree(t *testing.T) {
	oe, om := folderTreeFollowEvery, folderTreeFollowMax
	folderTreeFollowEvery, folderTreeFollowMax = 10*time.Millisecond, 200*time.Millisecond
	defer func() { folderTreeFollowEvery, folderTreeFollowMax = oe, om }()

	root := "/Users/x/公司文件"
	h := newFakeHost()
	h.trees = map[string]*collector.FolderTree{root: treeFixture(root)}
	fid := `,"folder_id":"` + folderID(root) + `"`

	handleHelperMessage(h, twoAccounts(), 0, act("include-node", fid+`,"node":"system-dev"`))
	waitSent(t, h)
	if len(h.includes) != 1 || h.includes[0] != "+"+root+"|system-dev" {
		t.Fatalf("收進來要寫進逃生口清單：%v", h.includes)
	}
	m := lastTree(t, h)
	if m.FolderID != folderID(root) || m.AccountOrigin != "https://arcrun-rag-ui.a.workers.dev" || !nodeOf(m, "system-dev").Included {
		t.Fatalf("收進來後重送的樹，那一層要 included：%+v", m)
	}
	if h.trees[root].Nodes[1].Included {
		t.Fatal("不准改到原本那棵樹（快照是 collector 的）")
	}

	// collector 重出樹 → 再送一次
	nt := treeFixture(root)
	nt.GeneratedAt = 200
	h.mu.Lock()
	n0 := len(h.sent)
	h.trees[root] = nt
	h.mu.Unlock()
	time.Sleep(80 * time.Millisecond)
	h.mu.Lock()
	n1 := len(h.sent)
	h.mu.Unlock()
	if n1 <= n0 {
		t.Errorf("collector 重出樹後要再送一次")
	}

	handleHelperMessage(h, twoAccounts(), 0, act("exclude-node", fid+`,"node":"system-dev"`))
	waitSent(t, h)
	time.Sleep(20 * time.Millisecond)
	if h.includes[len(h.includes)-1] != "-"+root+"|system-dev" || nodeOf(lastTree(t, h), "system-dev").Included {
		t.Errorf("取消後那一層不再 included：%v", h.includes)
	}
}

func TestIncludeNodeRejectsOutsideRoot(t *testing.T) {
	root := "/Users/x/公司文件"
	h := newFakeHost()
	cfg := twoAccounts()
	for _, extra := range []string{
		`,"folder_id":"fdeadbeef","node":"a"`,
		`,"folder_id":"` + folderID(root) + `","node":"../../etc"`,
		`,"folder_id":"` + folderID(root) + `","node":"/etc"`,
		`,"folder_id":"` + folderID(root) + `","node":""`,
		`,"folder_id":"` + folderID("/Users/x/私人") + `","node":"a"`, // 別帳號的
	} {
		handleHelperMessage(h, cfg, 0, act("include-node", extra))
	}
	time.Sleep(50 * time.Millisecond)
	if len(h.includes) != 0 {
		t.Errorf("看守清單外／跳出監看根的層不准動：%v", h.includes)
	}
}

func TestReportFileMarksReported(t *testing.T) {
	root := "/Users/x/公司文件"
	h := newFakeHost()
	h.trees = map[string]*collector.FolderTree{root: treeFixture(root)}
	handleHelperMessage(h, twoAccounts(), 0, act("report-file", `,"folder_id":"`+folderID(root)+`","rel":"壞檔/a.pdf"`))
	waitSent(t, h)
	if len(h.repFiles) != 1 || h.repFiles[0] != root+"|壞檔/a.pdf" {
		t.Fatalf("要寄出這一份：%v", h.repFiles)
	}
	items := nodeOf(lastTree(t, h), "壞檔").ErrorItems
	if !items[0].Reported || items[1].Reported {
		t.Errorf("回報過的那筆帶 reported:true，其他不變：%+v", items)
	}

	// 寄失敗：照實回原狀
	h2 := newFakeHost()
	h2.trees = map[string]*collector.FolderTree{root: treeFixture(root)}
	h2.reportErr = errors.New("網路斷了")
	handleHelperMessage(h2, twoAccounts(), 0, act("report-file", `,"folder_id":"`+folderID(root)+`","rel":"壞檔/a.pdf"`))
	waitSent(t, h2)
	if nodeOf(lastTree(t, h2), "壞檔").ErrorItems[0].Reported {
		t.Error("沒寄成功不准標已回報")
	}
}
