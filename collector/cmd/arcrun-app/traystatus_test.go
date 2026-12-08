package main

import (
	"strings"
	"testing"
)

func TestTrayLinesProgressAndMeter(t *testing.T) {
	st := sampleState()
	st.Working = true
	st.Progress = UIProgress{Total: 352, Done: 340, Errors: 1}
	l := trayLinesFor(st, false)
	if l.Progress != "上傳中 340／352 份・1 份送不上" {
		t.Errorf("上傳中那行：%q", l.Progress)
	}
	if !strings.Contains(l.Meter, "80%") {
		t.Errorf("碼表那行：%q", l.Meter)
	}
	if l.Update {
		t.Error("沒有新版不該亮更新")
	}
}

func TestTrayLinesStates(t *testing.T) {
	cases := []struct {
		name string
		st   UIState
		want string
	}{
		{"沒帳號", UIState{}, "還沒連上知識庫"},
		{"引擎沒跑", UIState{Accounts: []UIAccount{{}}, EngineTrouble: true}, "同步引擎沒有在跑"},
		{"閒置有檔", UIState{Accounts: []UIAccount{{}}, Progress: UIProgress{Total: 5, Done: 5}}, "已同步 5 份"},
		{"閒置有失敗", UIState{Accounts: []UIAccount{{}}, Progress: UIProgress{Total: 5, Done: 3, Errors: 2}}, "2 份送不上去"},
		{"閒置沒檔", UIState{Accounts: []UIAccount{{}}}, "看守中"},
		{"同步中但沒數字", UIState{Accounts: []UIAccount{{}}, Working: true}, "同步中…"},
	}
	for _, c := range cases {
		if got := trayLinesFor(c.st, false).Progress; got != c.want {
			t.Errorf("%s：got %q want %q", c.name, got, c.want)
		}
	}
	if !trayLinesFor(UIState{}, true).Update {
		t.Error("有新版備妥要亮「重新啟動以更新」")
	}
}

// 多帳號時碼表講最吃緊的那個，不是第一個。
func TestTrayMeterPicksTightestAccount(t *testing.T) {
	st := UIState{Accounts: []UIAccount{
		{Battery: &UIBattery{Percent: 80, PctKnown: true, Line: "今日剩餘用量 80%"}},
		{Battery: &UIBattery{Percent: 12, PctKnown: true, Line: "今日剩餘用量 12%"}},
		{},
	}}
	if got := trayLinesFor(st, false).Meter; got != "今日剩餘用量 12%" {
		t.Errorf("應講最吃緊的：%q", got)
	}
}
