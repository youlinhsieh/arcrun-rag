package main

import "unsafe"

var (
	procGetWindowRect = user32dll.NewProc("GetWindowRect")
	procSetWindowPos  = user32dll.NewProc("SetWindowPos")
)

type winRect struct{ Left, Top, Right, Bottom int32 }

func windowRect(hwnd uintptr) (winRect, bool) {
	var r winRect
	ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	return r, ok != 0 && r.Right > r.Left && r.Bottom > r.Top
}

// mainWindowRect 回傳主視窗在整個桌面上的位置（左、上、右、下）；拿不到回 nil。
func mainWindowRect() []int {
	for _, h := range findMainWindows() {
		if r, ok := windowRect(h); ok {
			return []int{int(r.Left), int(r.Top), int(r.Right), int(r.Bottom)}
		}
	}
	return nil
}

// placeConfirmWindow 把確認視窗擺到主視窗正中間（主視窗可能在第二個螢幕，Wails 的置中只會用主螢幕）。
func placeConfirmWindow(over []int) {
	if len(over) != 4 {
		return
	}
	const swpNoSize, swpNoZOrder, swpNoActivate = 0x0001, 0x0004, 0x0010
	for _, h := range findMainWindows() {
		if r, ok := windowRect(h); ok {
			x, y := centerIn(over, int(r.Right-r.Left), int(r.Bottom-r.Top))
			procSetWindowPos.Call(h, 0, uintptr(x), uintptr(y), 0, 0, swpNoSize|swpNoZOrder|swpNoActivate)
		}
	}
}
