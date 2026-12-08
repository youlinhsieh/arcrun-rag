//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa
#include <stdlib.h>
void createTray(const char *iconBytes, int iconLen, const char *tooltip, const char *quitTitle, const char *label, const char *openTitle);
void setTrayStatus(const char *progress, const char *meter, int update);
*/
import "C"
import (
	"unsafe"

	"arcrun-rag/collector/channel"
)

// trayApp 讓 C 回呼找得到 App（cgo 匯出函式不能帶 Go 參數）。
var trayApp *App

//export trayOnLeftClick
func trayOnLeftClick() {
	if trayApp != nil {
		trayApp.ShowWindow()
	}
}

//export trayOnSync
func trayOnSync() {
	if trayApp != nil {
		go func() { _ = trayApp.SyncNow() }()
	}
}

//export trayOnDiag
func trayOnDiag() {
	if trayApp != nil {
		go func() { _, _ = trayApp.ExportDiagnostics() }()
	}
}

//export trayOnUpdate
func trayOnUpdate() {
	if trayApp != nil {
		go func() { _ = trayApp.ApplyUpdate() }()
	}
}

//export trayOnCheckUpdate
func trayOnCheckUpdate() {
	if trayApp != nil {
		go trayApp.TrayCheckUpdate()
	}
}

//export trayOnQuit
func trayOnQuit() {
	if trayApp != nil {
		trayApp.Quit()
	}
}

// setupTray 建立選單列 icon。
// ⚠️ **必須在主執行緒呼叫**（NSStatusItem 內部會 new NSWindow）。
func setupTray(app *App) {
	trayApp = app
	ch := channel.Current()
	tip := C.CString(ch.AppName + " — 你的知識庫同步小幫手")
	quit := C.CString("結束 " + ch.AppName)
	// 🔴 #135：Stage 版在選單列 icon 旁多一段字（" Stage"）。選單列圖示是「模板圖」（只有形狀、系統上色），
	//    換顏色看不出差別，文字才是兩個 App 並排時一眼分得出來的記號。正式版傳空字串＝與以前完全相同。
	label := C.CString(trayLabel(ch))
	open := C.CString("打開 " + ch.AppName)
	defer C.free(unsafe.Pointer(open))
	defer C.free(unsafe.Pointer(tip))
	defer C.free(unsafe.Pointer(quit))
	defer C.free(unsafe.Pointer(label))
	C.createTray((*C.char)(unsafe.Pointer(&trayIcon[0])), C.int(len(trayIcon)), tip, quit, label, open)
}

// updateTrayStatus 更新托盤面板最上面的狀態字（可從任何執行緒呼叫）。
func updateTrayStatus(l trayLines) {
	p := C.CString(l.Progress)
	m := C.CString(l.Meter)
	defer C.free(unsafe.Pointer(p))
	defer C.free(unsafe.Pointer(m))
	u := C.int(0)
	if l.Update {
		u = 1
	}
	C.setTrayStatus(p, m, u)
}
