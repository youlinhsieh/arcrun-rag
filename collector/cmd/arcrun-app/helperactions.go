package main

// helperactions.go — 約定 v1.1 動作的 App 端實作（inkstone/arcrun-rag#418 第 17 則）。
// 都是舊小幫手畫面原本就有的按鈕，這裡只是改由 Portal 底部列觸發，背後呼叫同一支方法。

import (
	"fmt"
	"os/exec"
	goruntime "runtime"

	collector "arcrun-rag/collector"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func (a *App) openLogs() error                                        { return a.OpenLogFolder() }
func (a *App) reportStall(fp string) error                            { return a.ReportStall(fp) }
func (a *App) applyUpdate() error                                     { return a.ApplyUpdate() }
func (a *App) folderTree(path string) (*collector.FolderTree, error) { return a.GetFolderTree(path) }

// #418 第 19 則：資料夾樹的「收進來／取消」與出錯檔「回報」——背後就是舊畫面那三支。
func (a *App) setNodeInclude(root, rel string, include bool) error {
	if include {
		return a.IncludeFolder(root, rel)
	}
	return a.ExcludeFolder(root, rel)
}
func (a *App) forcedIncludes(root string) []string {
	return collector.LoadForceIncludeStore(forceIncludeStorePath()).For(root)
}
func (a *App) reportFile(accIdx int, root, rel string) error { return a.ReportFileProblem(accIdx, root, rel) }
func (a *App) reportedFiles(accIdx int) []string            { return a.ReportedFiles(accIdx) }

// reveal 在 Finder／檔案總管裡選取這個檔（舊畫面「!N 帶到出錯的位置」）。
func (a *App) reveal(path string) error {
	switch goruntime.GOOS {
	case "darwin":
		return exec.Command("open", "-R", path).Start()
	case "windows":
		_ = exec.Command("explorer", "/select,", path).Start() // explorer 回非 0 是常態
		return nil
	default:
		return openInFileManager(path)
	}
}

const (
	rmBtnTakedown = "連同雲端收回"
	rmBtnUnwatch  = "只停同步"
	rmBtnCancel   = "取消"
)

// confirmRemoveFolder：Portal 的「移除」按鈕只是請求；真正的同意在小幫手自己的原生確認框
// （同舊畫面的兩個選項，預設停在「取消」——刪雲端資料不可逆，預設值往什麼都不動倒）。
// purge 非 nil＝Portal 已經問過要不要連雲端收回，確認框就只問「確定／取消」。
// 不清本機殘檔（舊畫面那格預設不勾，而且要先攤出清單；那份清單 Portal 還沒有地方畫）。
func (a *App) confirmRemoveFolder(accIdx int, path string, purge *bool) error {
	if a.ctx == nil {
		return fmt.Errorf("視窗還沒準備好")
	}
	a.ShowWindow()
	var takedown bool
	if purge != nil {
		what := rmBtnUnwatch
		if *purge {
			what = rmBtnTakedown
		}
		ans, err := runtime.MessageDialog(a.ctx, runtime.MessageDialogOptions{
			Type: runtime.QuestionDialog, Title: "移除資料夾",
			Message:       path + "\n\n" + what + "？",
			Buttons:       []string{"移除", rmBtnCancel},
			DefaultButton: rmBtnCancel, CancelButton: rmBtnCancel,
		})
		if err != nil || ans != "移除" {
			return err
		}
		takedown = *purge
	} else {
		ans, err := runtime.MessageDialog(a.ctx, runtime.MessageDialogOptions{
			Type: runtime.QuestionDialog, Title: "移除資料夾",
			Message:       path + "\n\n連同雲端收回：雲端知識庫裡這個資料夾的內容一起收回。\n只停同步：雲端內容留著，這台電腦不再送新的。",
			Buttons:       []string{rmBtnTakedown, rmBtnUnwatch, rmBtnCancel},
			DefaultButton: rmBtnCancel, CancelButton: rmBtnCancel,
		})
		if err != nil {
			return err
		}
		switch ans {
		case rmBtnTakedown:
			takedown = true
		case rmBtnUnwatch:
			takedown = false
		default:
			return nil
		}
	}
	return a.RemoveFolder(accIdx, path, takedown, false)
}

// ── #424 第 10 則：「檢查更新」入口 ──

func (a *App) updateFlowDeps() updateFlowDeps {
	return updateFlowDeps{
		check:    a.CheckUpdate,
		download: a.DownloadUpdate,
		apply:    a.ApplyUpdate,
		notify:   func() { a.pushStatus(true) },
	}
}

// checkUpdate 供 Portal 版本號觸發（結果顯示在底部列，不跳框）。
func (a *App) checkUpdate() { runUpdateFlow(a.updateFlowDeps()) }

// TrayCheckUpdate 供選單列／系統匣觸發：Portal 視窗可能沒開，所以結果用原生對話框回報
// （已是最新／失敗原因；有新版就直接換版重開，不跳框）。
func (a *App) TrayCheckUpdate() {
	p := runUpdateFlow(a.updateFlowDeps())
	txt := updateResultText(p)
	if txt == "" || p.Phase == updPhaseApplying || a.ctx == nil {
		return
	}
	typ := runtime.InfoDialog
	if p.Phase == updPhaseError {
		typ = runtime.ErrorDialog
	}
	_, _ = runtime.MessageDialog(a.ctx, runtime.MessageDialogOptions{Type: typ, Title: "檢查更新", Message: txt})
}
