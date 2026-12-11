package main

import (
	"encoding/binary"
	"os"
	"strings"
	"testing"
)

// inkstone/arcrun-rag#429：Windows 工作列顯示代替圖。
// 真因＝Wails 只送 ICON_SMALL、從不送 ICON_BIG；解＝OnStartup 呼叫 fixTaskbarIcon 補大圖。
// 這支測試守兩件事（在任何平台都跑得動）：①啟動時真的有呼叫；②內嵌的 icon.ico 各尺寸齊全。

func TestFixTaskbarIconIsCalledAtStartup(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "fixTaskbarIcon()") {
		t.Fatal("main.go 的 OnStartup 沒有呼叫 fixTaskbarIcon()：Windows 工作列會再次顯示代替圖（#429）")
	}
}

func TestWindowsIconSendsBigIcon(t *testing.T) {
	src, err := os.ReadFile("winicon_windows.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	for _, want := range []string{"iconBig", "wmSetIcon", "wailsWindow"} {
		if !strings.Contains(s, want) {
			t.Errorf("winicon_windows.go 缺 %q", want)
		}
	}
}

func TestAppIcoHasAllSizes(t *testing.T) {
	d, err := os.ReadFile("build/windows/icon.ico")
	if err != nil {
		t.Fatal(err)
	}
	n := int(binary.LittleEndian.Uint16(d[4:6]))
	got := map[int]bool{}
	for i := 0; i < n; i++ {
		w := int(d[6+16*i])
		if w == 0 {
			w = 256
		}
		got[w] = true
	}
	for _, w := range []int{16, 24, 32, 48, 64, 128, 256} {
		if !got[w] {
			t.Errorf("icon.ico 缺 %dx%d 這一層", w, w)
		}
	}
}
