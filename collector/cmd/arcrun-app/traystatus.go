package main

// traystatus.go — 托盤面板的內容（inkstone/arcrun-rag#418）。
//
// 🔴 leo 12-05：關掉視窗後，托盤面板仍看得到上傳進度、用量碼表，並有「打開 Arcrun」。
// 這支只做一件事：把 GetState 已經算好的數字翻成托盤上那兩行字——不重新判斷，
// 與 Portal 底部列（helperstatus.go）同一個來源，兩邊不會各說各話。

import (
	"fmt"
	"strings"
)

// trayLines 是托盤面板最上面的兩行狀態字與一個「有新版」旗標。空字串＝那一行不顯示。
type trayLines struct {
	Progress string
	Meter    string
	Update   bool
}

// trayLinesFor 由 UIState 組托盤文字。
func trayLinesFor(st UIState, updateIsReady bool) trayLines {
	var l trayLines
	l.Update = updateIsReady
	p := st.Progress
	switch {
	case len(st.Accounts) == 0:
		l.Progress = "還沒連上知識庫"
	case st.Paused:
		l.Progress = "已暫停"
	case st.EngineTrouble:
		l.Progress = "同步引擎沒有在跑"
	case st.Working && p.Total > 0:
		l.Progress = fmt.Sprintf("上傳中 %d／%d 份", p.Done, p.Total)
		if p.Errors > 0 {
			l.Progress += fmt.Sprintf("・%d 份送不上", p.Errors)
		}
	case st.Working:
		l.Progress = "同步中…"
	case p.Errors > 0:
		l.Progress = fmt.Sprintf("%d 份送不上去", p.Errors)
	case p.Total > 0:
		l.Progress = fmt.Sprintf("已同步 %d 份", p.Done)
	default:
		l.Progress = "看守中"
	}
	// 用量碼表：第一個有數字的帳號（與舊畫面側欄同一條 Battery.Line）；多帳號時只講最吃緊的那個。
	var worst *UIBattery
	for i := range st.Accounts {
		b := st.Accounts[i].Battery
		if b == nil {
			continue
		}
		if worst == nil || (b.PctKnown && (!worst.PctKnown || b.Percent < worst.Percent)) {
			worst = b
		}
	}
	if worst != nil {
		l.Meter = strings.TrimSpace(worst.Line)
	}
	return l
}

// updateReady：新版已下載備妥、重新啟動就會套用（Microsoft Store 版不走這條）。
func updateReady() bool {
	if updatesManagedByStore() {
		return false
	}
	return currentStaged.Ready
}
