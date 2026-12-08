//go:build !darwin

package main

// prepareDockAndFullscreen 在非 macOS 平台是 no-op：
// Windows 本來就是工作列＋系統匣、視窗有最大化；不需要額外處理（inkstone/arcrun-rag#418）。
func prepareDockAndFullscreen(_ *App) {}

// ensureWindowOnScreen 在非 macOS 是 no-op（#418 第 8 則的螢幕外問題只在 Mac 撞到）。
func ensureWindowOnScreen() {}
