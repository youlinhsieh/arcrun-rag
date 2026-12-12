package main

import (
	"os"
	"strings"
	"testing"
)

// inkstone/arcrun-rag#435：設計稿上傳面板的「暫停／繼續」。

func TestPause435CapsListed(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	for _, c := range []string{"pause", "resume"} {
		if !strings.Contains(caps, ","+c+",") {
			t.Errorf("caps 缺 %s", c)
		}
	}
}

func TestPause435StatusShowsPaused(t *testing.T) {
	st := UIState{Paused: true, Accounts: []UIAccount{{Name: "a", Host: "https://a.example"}}}
	msg := buildHelperStatus(st)
	if msg.Helper.State != "paused" || msg.Helper.EngineTrouble {
		t.Fatalf("暫停中要是 paused、不算引擎出錯：%+v", msg.Helper)
	}
	if len(msg.Accounts) != 1 || msg.Accounts[0].Upload.State != "paused" {
		t.Fatalf("帳號上傳狀態要是 paused：%+v", msg.Accounts)
	}
	if l := trayLinesFor(st, false); l.Progress != "已暫停" {
		t.Fatalf("托盤要寫已暫停：%q", l.Progress)
	}
}

func TestPause435BridgeForwards(t *testing.T) {
	h := newFakeHost()
	handleHelperMessage(h, twoAccounts(), 0, act("pause", ""))
	waitSent(t, h)
	handleHelperMessage(h, twoAccounts(), 0, act("resume", ""))
	waitSent(t, h)
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pauses != 1 || h.resumes != 1 {
		t.Fatalf("暫停／繼續要轉給小幫手：pause=%d resume=%d", h.pauses, h.resumes)
	}
}

func TestPause435FlagRemembered(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", os.Getenv("HOME"))
	if syncPaused() {
		t.Fatal("一開始不該是暫停")
	}
	a := &App{}
	if err := a.PauseSync(); err != nil {
		t.Fatal(err)
	}
	if !syncPaused() {
		t.Fatal("按了暫停要記住（重開小幫手也照做）")
	}
	if err := a.ResumeSync(); err != nil {
		t.Fatal(err)
	}
	if syncPaused() {
		t.Fatal("按了繼續要拿掉暫停")
	}
}
