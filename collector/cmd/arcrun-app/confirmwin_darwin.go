//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework AppKit
void arcrunPrepareConfirmWindow(void);
*/
import "C"

// mainWindowRect：Mac 不必給位置，視窗會開在用戶正在用的那個螢幕。
func mainWindowRect() []int { return nil }

// placeConfirmWindow：Dock 不多一個圖示，主視窗在全螢幕桌面時也蓋得上去。
func placeConfirmWindow(_ []int) { C.arcrunPrepareConfirmWindow() }
