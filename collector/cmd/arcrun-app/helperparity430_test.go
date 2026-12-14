package main

import (
	"errors"
	"strings"
	"testing"
	"time"

	collector "arcrun-rag/collector"
)

// inkstone/arcrun-rag#430：舊原生面板的功能接回既有入口後面（規格 InkStoneCo system-dev/design/20261210-小幫手功能清單與落點/spec.md）。

func TestParity430CapsListed(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	for _, c := range []string{"refresh-usage", "remove-account", "connect-login"} {
		if !strings.Contains(caps, ","+c+",") {
			t.Errorf("caps 缺 %s", c)
		}
	}
	// 只接背後真的有動作的；Portal 沒位置的匯出診斷檔不准列（列了 Portal 就畫假按鈕）
	for _, c := range []string{"export-diagnostics-unimplemented"} {
		if strings.Contains(caps, ","+c+",") {
			t.Errorf("caps 不該有 %s", c)
		}
	}
}

func lastResult(h *fakeHost) (helperResultMsg, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for i := len(h.sent) - 1; i >= 0; i-- {
		if r, ok := h.sent[i].(helperResultMsg); ok {
			return r, true
		}
	}
	return helperResultMsg{}, false
}

func TestRefreshUsageForThatAccount(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, act("refresh-usage", ""))
	waitSent(t, h)
	if len(h.usageAsked) != 1 || h.usageAsked[0] != 0 {
		t.Fatalf("要問 origin 對到的那個帳號：%v", h.usageAsked)
	}
}

func TestRemoveAccountNeedsExactOrigin(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:helper-action","v":1,"action":"remove-account","account_origin":"https://arcrun-rag-ui.b.workers.dev"}`)
	waitSent(t, h)
	if len(h.acctRemoved) != 1 || h.acctRemoved[0] != 1 {
		t.Fatalf("要停掉第二個帳號：%v", h.acctRemoved)
	}
	// 沒給 origin／對不到：不准退回成目前帳號
	h2 := newFakeHost()
	handleHelperMessage(h2, twoAccounts(), 0, `{"type":"arcrun:helper-action","v":1,"action":"remove-account"}`)
	handleHelperMessage(h2, twoAccounts(), 0, `{"type":"arcrun:helper-action","v":1,"action":"remove-account","account_origin":"https://evil.example"}`)
	time.Sleep(100 * time.Millisecond)
	if len(h2.acctRemoved) != 0 {
		t.Fatalf("對不到帳號不准移除：%v", h2.acctRemoved)
	}
	// 被拒（還在收回中）：回原因
	h3 := newFakeHost()
	h3.acctErr = errors.New("還有 1 個資料夾正在把雲端的資料收回")
	handleHelperMessage(h3, twoAccounts(), 0, act("remove-account", ""))
	waitSent(t, h3)
	if r, _ := lastResult(h3); r.OK || !strings.Contains(r.Msg, "收回") {
		t.Fatalf("被拒要講原因：%+v", r)
	}
}

func TestConnectLoginNeedsAllFields(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:helper-action","v":1,"action":"connect-login","url":"https://c.example","email":"a@b.c"}`)
	time.Sleep(50 * time.Millisecond)
	if len(h.logins) != 0 {
		t.Fatal("少密碼不准連")
	}
	handleHelperMessage(h, twoAccounts(), 0, `{"type":"arcrun:helper-action","v":1,"action":"connect-login","url":"https://c.example","email":"a@b.c","password":"pw"}`)
	waitSent(t, h)
	if len(h.logins) != 1 || h.logins[0] != "https://c.example|a@b.c" {
		t.Fatalf("要交給小幫手連線：%v", h.logins)
	}
}

// Windows 的 Wails 問句只回 Yes／No：對話框結果一律用這支判斷，不准拿按鈕字比對。
func TestDialogSaidYesOnWindowsAndMac(t *testing.T) {
	if !dialogSaidYes("Yes", "移除") || !dialogSaidYes("移除", "移除") {
		t.Error("Windows 回 Yes、Mac 回按鈕字，都算是")
	}
	if dialogSaidYes("No", "移除") || dialogSaidYes("取消", "移除") || dialogSaidYes("", "移除") {
		t.Error("No／取消／關掉都不算")
	}
	if got := yesNoLegend("通報", "不通報"); got != "是＝通報　否＝不通報" {
		t.Errorf("Windows 內文要講是／否各代表什麼：%q", got)
	}
}

func TestCleanupPlanTextListsWhatGoes(t *testing.T) {
	p := &collector.CleanupPlan{Files: 12, Bytes: 3 << 20, Keep: []collector.CleanupKeep{{Rel: "我的筆記", Reason: "有用戶檔"}}}
	for i := 0; i < 10; i++ {
		p.Remove = append(p.Remove, collector.CleanupItem{Rel: ".wiki/卡" + string(rune('A'+i))})
	}
	s := cleanupPlanText(p)
	for _, want := range []string{"12 個檔", "3.0 MB", "刪：.wiki/卡A", "另外 2 項", "留：1 項", "一起清掉？"} {
		if !strings.Contains(s, want) {
			t.Errorf("預覽缺「%s」：\n%s", want, s)
		}
	}
	if strings.Contains(s, "卡I") {
		t.Error("最多列 8 筆")
	}
}

// #430 第 18 則：求救頁「匯出診斷檔」標題在小幫手裡可按 → 小幫手跳存檔框
func TestExportDiagnosticsFromHelpPage(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	if !strings.Contains(caps, ",export-diagnostics,") {
		t.Fatal("caps 缺 export-diagnostics")
	}
	h := newFakeHost()
	h.diagPath = "/Users/leo/Desktop/arcrun-diagnostics.json"
	handleHelperMessage(h, twoAccounts(), 0, act("export-diagnostics", ""))
	waitSent(t, h)
	if r, ok := lastResult(h); !ok || !r.OK || !strings.Contains(r.Msg, "arcrun-diagnostics.json") {
		t.Fatalf("存好要回存到哪：%+v", r)
	}
	// 取消存檔框：不回任何結果
	h2 := newFakeHost()
	handleHelperMessage(h2, twoAccounts(), 0, act("export-diagnostics", ""))
	time.Sleep(80 * time.Millisecond)
	h2.mu.Lock()
	n, sent := h2.diagN, len(h2.sent)
	h2.mu.Unlock()
	if n != 1 || sent != 0 {
		t.Fatalf("取消時只問一次、不回話：n=%d sent=%d", n, sent)
	}
	// 失敗：回原因
	h3 := newFakeHost()
	h3.diagErr = errors.New("磁碟滿了")
	handleHelperMessage(h3, twoAccounts(), 0, act("export-diagnostics", ""))
	waitSent(t, h3)
	if r, _ := lastResult(h3); r.OK || !strings.Contains(r.Msg, "磁碟滿了") {
		t.Fatalf("失敗要講原因：%+v", r)
	}
}
