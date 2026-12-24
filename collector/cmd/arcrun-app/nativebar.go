package main

// nativebar.go — 小幫手自己畫的底部列（inkstone/arcrun-rag#508 第一刀）。
//
// 做法：Wails v2 一個視窗只有一個 webview，所以不另開視窗；onDomReady（shell.go）每次頁面載入完成，
// 在注入橋的同一時機再注入 nativebar.js，畫在 Shadow DOM 裡。畫面與資料都不靠 Portal：
// 資料＝既有的 helper-status 快照，動作＝helperbridge.go 白名單裡既有的動作，不新增、不放寬。
//
// 🔴 安全：暗號（bridgeSecret）仍只在注入時交出。注入條件＝origin 是已連帳號的 Portal，
//
//	或是小幫手自己內嵌的前門頁（frontDoorOrigins）；視窗被帶去別的網站什麼都不注入，也就沒有橋、沒有這條。
//
// 🔴 只出現一條：nativebar.js 注入後宣告 window.__arcrunNativeBar、發 arcrun:native-bar，並用 CSS 藏起
//
//	舊 Portal 的 #hbar／#hpanel。舊小幫手＋新 Portal 沒有這個宣告，Portal 照畫自己那條；瀏覽器直開沒有橋＝沒有這條。

import (
	_ "embed"
	"strings"
)

//go:embed nativebar.js
var nativeBarJS string

// nativeBarScript 在橋之後執行：橋沒建起來（origin 不在放行名單）時它自己什麼都不做。
var nativeBarScript = "\n" + strings.TrimSpace(nativeBarJS) + "\n"

// frontDoorOrigins＝Wails 內嵌前門頁（連線畫面／離線畫面）在各平台的 origin：
// macOS／Linux 是 wails://wails，Windows（WebView2）是 http(s)://wails.localhost。
// 遠端網站不可能有這些 origin。
var frontDoorOrigins = []string{"wails://wails", "http://wails.localhost", "https://wails.localhost"}
