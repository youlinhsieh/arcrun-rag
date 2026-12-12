package main

// 暫停／繼續同步（inkstone/arcrun-rag#435）。
//
// 來歷：07-21 托盤殼規格就列了「暫停」（InkStoneCo system-dev/docs/3-specs/journeys/daemon-tray-shell-options.md），
// 12-05 設計稿把它放在上傳面板「選本機資料夾」旁；Portal 的按鈕早就畫好，只差小幫手這一半。
//
// 做法：暫停＝停掉同步引擎子行程，並在 ~/.arcrun-rag/paused 留一個標記，
// 重開小幫手、改設定（restartWatch）都照這個標記不拉起引擎；繼續＝拿掉標記、照常拉起。
// 不另造一套「引擎內部暫停」：子行程停了就不會再送任何東西，
// 大檔已送達的段落由 collector 自己的逐段送達紀錄接著補（#399），不會整份重送。

import (
	"os"
	"path/filepath"
)

func pausedFlag() string { return filepath.Join(appDir(), "paused") }

// syncPaused＝使用者按了「暫停」而且還沒按「繼續」。
func syncPaused() bool {
	_, err := os.Stat(pausedFlag())
	return err == nil
}

// PauseSync 停掉同步並記住使用者的選擇（重開小幫手後仍是暫停）。
func (a *App) PauseSync() error {
	_ = os.MkdirAll(appDir(), 0o755)
	if err := os.WriteFile(pausedFlag(), []byte("paused\n"), 0o644); err != nil {
		return err
	}
	stopSupervisor()
	appLog("使用者按了暫停，同步引擎已停")
	return nil
}

// ResumeSync 拿掉暫停標記並照常拉起同步引擎。
func (a *App) ResumeSync() error {
	if err := os.Remove(pausedFlag()); err != nil && !os.IsNotExist(err) {
		return err
	}
	appLog("使用者按了繼續，同步引擎重新啟動")
	restartWatch()
	return nil
}

func (a *App) pauseSync() error  { return a.PauseSync() }
func (a *App) resumeSync() error { return a.ResumeSync() }
