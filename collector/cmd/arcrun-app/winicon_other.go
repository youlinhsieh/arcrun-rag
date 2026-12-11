//go:build !windows

package main

// fixTaskbarIcon 只在 Windows 有事做（inkstone/arcrun-rag#429）；Mac 的 Dock 圖示來自 .icns。
func fixTaskbarIcon() {}
