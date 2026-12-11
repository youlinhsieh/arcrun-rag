//go:build windows

package main

// winicon_windows.go — 工作列圖示（inkstone/arcrun-rag#429，leo 2026-12-09）
//
// leo 在 Windows 裝正式版 0.18.139：「dock 的 icon 不是標準圖樣，是個代替的圖」。
// 現場：視窗標題列左上角是 a»，工作列上卻是一張藍綠色的代替圖。
//
// 🔴 真因（讀 Wails v2.13.0 原始碼，不是猜的）：
//   · exe 內嵌的 icon.ico 是對的（0.18.139 實抽：群組 3，16～256 共 7 層，全是 a»）。
//   · 但 Wails 只對視窗送 `WM_SETICON`＋ICON_SMALL（window.go:98 `SetIcon(0, ico)`，
//     iconType 0＝ICON_SMALL，標題列用的就是它）——**從不送 ICON_BIG**。
//   · 視窗類別又是 `LoadIcon(hInstance, IDI_APPLICATION)`（winc/utils.go:83）：
//     對自己的模組要系統預設圖 ⇒ 找不到 ⇒ 類別圖示是空的。
//   · 工作列、Alt-Tab 吃的是 ICON_BIG，大圖沒有、類別也沒有 ⇒ Windows 退到自己挑的代替圖。
//   ⇒ 標題列對、工作列錯，兩處症狀完全吻合。
//
// 解＝視窗建好後，自己把內嵌的 a» 以「大圖」「小圖」兩種系統指定尺寸各送一次，
// 並寫進視窗類別（之後同類別新視窗也有）。資源 id 3＝Wails 打包時內嵌 icon.ico 的群組（與 Wails 自己讀的同一個）。

import (
	"syscall"
	"time"
	"unsafe"
)

const (
	iconResID    = 3 // winc.AppIconID：wails build 把 build/windows/icon.ico 內嵌成群組 3
	wmSetIcon    = 0x0080
	iconSmall    = 0
	iconBig      = 1
	imageIcon    = 1
	smCxIcon     = 11
	smCyIcon     = 12
	smCxSmIcon   = 49
	smCySmIcon   = 50
	gclpHIcon    = -14
	gclpHIconSm  = -34
	lrDefaultClr = 0
)

var (
	user32dll         = syscall.NewLazyDLL("user32.dll")
	kernel32dll       = syscall.NewLazyDLL("kernel32.dll")
	procEnumWindows   = user32dll.NewProc("EnumWindows")
	procGetWinThread  = user32dll.NewProc("GetWindowThreadProcessId")
	procGetClassNameW = user32dll.NewProc("GetClassNameW")
	procSendMessageW  = user32dll.NewProc("SendMessageW")
	procLoadImageW    = user32dll.NewProc("LoadImageW")
	procGetSysMetrics = user32dll.NewProc("GetSystemMetrics")
	procSetClassLongP = user32dll.NewProc("SetClassLongPtrW")
	procGetModuleHnd  = kernel32dll.NewProc("GetModuleHandleW")
	procGetCurPid     = kernel32dll.NewProc("GetCurrentProcessId")
)

// loadAppIcon 從 exe 資源載入指定尺寸的 a»（Windows 會從 .ico 的多層裡挑最接近的一層）。
func loadAppIcon(w, h int) uintptr {
	inst, _, _ := procGetModuleHnd.Call(0)
	h2, _, _ := procLoadImageW.Call(inst, uintptr(iconResID), imageIcon, uintptr(w), uintptr(h), lrDefaultClr)
	return h2
}

func sysMetric(i int) int {
	v, _, _ := procGetSysMetrics.Call(uintptr(i))
	return int(v)
}

// findMainWindows 找本行程所有 Wails 主視窗（類別 wailsWindow；托盤、單一實例的隱藏視窗類別不同，不會誤傷）。
func findMainWindows() []uintptr {
	pid, _, _ := procGetCurPid.Call()
	var found []uintptr
	cb := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		var wpid uint32
		procGetWinThread.Call(hwnd, uintptr(unsafe.Pointer(&wpid)))
		if uintptr(wpid) != pid {
			return 1
		}
		buf := make([]uint16, 64)
		n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if syscall.UTF16ToString(buf[:n]) == "wailsWindow" {
			found = append(found, hwnd)
		}
		return 1
	})
	procEnumWindows.Call(cb, 0)
	return found
}

// applyWindowIcons 把 a» 以大圖／小圖送給主視窗並寫進類別。回傳實際處理的視窗數（給 app.log 與測試用）。
func applyWindowIcons() int {
	big := loadAppIcon(sysMetric(smCxIcon), sysMetric(smCyIcon))
	small := loadAppIcon(sysMetric(smCxSmIcon), sysMetric(smCySmIcon))
	if big == 0 && small == 0 {
		return 0 // exe 沒內嵌圖示（例如 go run 的開發版）；不動 Wails 原本做的
	}
	n := 0
	for _, hwnd := range findMainWindows() {
		if big != 0 {
			procSendMessageW.Call(hwnd, wmSetIcon, iconBig, big)
			neg := gclpHIcon
			procSetClassLongP.Call(hwnd, uintptr(neg), big)
		}
		if small != 0 {
			procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, small)
			neg := gclpHIconSm
			procSetClassLongP.Call(hwnd, uintptr(neg), small)
		}
		n++
	}
	return n
}

// fixTaskbarIcon 在背景補上工作列圖示。OnStartup 時視窗通常已建好，但保險起見重試幾次，
// 並在之後再補一次（Windows 換顯示縮放或 explorer 重啟後，大圖不會自己回來）。
func fixTaskbarIcon() {
	go func() {
		for i := 0; i < 20; i++ {
			if n := applyWindowIcons(); n > 0 {
				appLog("工作列圖示已設定（ICON_BIG/SMALL，視窗 %d 個）", n)
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		for i := 0; i < 3; i++ {
			time.Sleep(10 * time.Second)
			applyWindowIcons()
		}
	}()
}
