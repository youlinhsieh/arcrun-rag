package main

import (
	"strings"
	"testing"
	"time"
)

// #430（InkStoneCo#335 第 36 則，leo 12-22 實機）：按「同意通報」「移除」之後一直轉、不知道成功沒。
// 要按原生框的動作跑完一定回一次 helper-result，Portal 才收得掉「處理中」並說一句結果。
func TestNativeDialogActionsAlwaysReply(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	if !strings.Contains(caps, ",action-done,") {
		t.Fatal("caps 缺 action-done（Portal 靠它知道要等結果、不靠下一份快照）")
	}
	cases := []struct{ action, extra, want string }{
		{"report-errors", "", "已通報"},
		{"remove-folder", `,"folder_id":"` + folderID("/Users/x/公司文件") + `"`, "已移除"},
	}
	for _, c := range cases {
		h := newFakeHost()
		handleHelperMessage(h, twoAccounts(), 0, act(c.action, c.extra))
		waitSent(t, h)
		var r helperResultMsg
		ok := false
		for i := 0; i < 40 && !ok; i++ {
			time.Sleep(10 * time.Millisecond)
			r, ok = lastResult(h)
		}
		if !ok || !r.OK || r.Msg != c.want || r.Action != c.action {
			t.Errorf("%s 做完要回「%s」：%+v ok=%v", c.action, c.want, r, ok)
		}
	}
}
