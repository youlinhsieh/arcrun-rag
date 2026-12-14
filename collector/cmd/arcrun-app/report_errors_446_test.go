package main

import (
	"strings"
	"testing"
)

// #446：問題卡「同意通報」（report-errors）是收在一個框裡看、一次送，不是打開資料夾。
func TestReportErrorsCapListed(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	if !strings.Contains(caps, ",report-errors,") {
		t.Fatalf("caps 缺 report-errors：%s", caps)
	}
}

func TestReportErrorsAsksNativeDialogNotFolder(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, act("report-errors", ""))
	waitSent(t, h)
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.errorsAsked) != 1 || h.errorsAsked[0] != 0 {
		t.Fatalf("要對這個帳號跳一次通報框：%v", h.errorsAsked)
	}
	if len(h.revealed) != 0 {
		t.Errorf("通報不准打開資料夾／選取檔案：%v", h.revealed)
	}
}
