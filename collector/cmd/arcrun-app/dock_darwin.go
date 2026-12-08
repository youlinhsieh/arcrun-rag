//go:build darwin

// dock_darwin.go — Dock icon 一直在、視窗可原生全螢幕（inkstone/arcrun-rag#418）。
//
// 🔴 這支推翻 07-24／08-06 的「托盤唯一指示器、Dock 不出現」（leo 12-05 定調：托盤＋Dock 都有，
//    像 ChatGPT／Gemini 桌面版；只有一個 App、一個下載檔、送審一個）。
//
// 為什麼以前綠色按鈕進不了全螢幕（雲端讀 Wails v2.13.0 原始碼的真因）：
//   ① OnStartup 的 hideDockIcon() 把 App 切成 Accessory ⇒ 沒有 Dock、沒有正常的主視窗身分。
//   ② Wails 只在 StartFullscreen 時才給視窗 NSWindowCollectionBehaviorFullScreenPrimary
//      （AppDelegate.m:55-58／WailsContext.m），一般視窗沒有這個旗標 ⇒ 綠色按鈕不是「全螢幕」。
//   現在：維持 Regular（Wails 自己在 applicationWillFinishLaunching 就設成 Regular）＋
//   視窗補上 FullScreenPrimary。細節在 dock_darwin.m。
//   ⚠️ 需要 Mac 實機驗證（見 inkstone/arcrun-rag#418 的地端驗收清單）：雲端沒有 macOS 可跑。
package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework AppKit
void arcrunPrepareDockAndFullscreen(void);
void arcrunEnsureWindowOnScreen(void);
*/
import "C"

//export dockOnReopen
func dockOnReopen() {
	if shellApp != nil {
		shellApp.ShowWindow()
	}
}

// shellApp 讓 C 回呼找得到 App（cgo 匯出函式不能帶 Go 參數）。
var shellApp *App

// prepareDockAndFullscreen 在 NSApp 起來之後呼叫（OnStartup）：
// 確保 Dock icon 在、視窗可全螢幕、點 Dock icon 會把隱藏的視窗叫回來。
func prepareDockAndFullscreen(app *App) {
	shellApp = app
	C.arcrunPrepareDockAndFullscreen()
}

// ensureWindowOnScreen：視窗不在任何螢幕可見範圍內就移回主螢幕置中，並帶到前景（#418 第 8 則）。
func ensureWindowOnScreen() { C.arcrunEnsureWindowOnScreen() }
