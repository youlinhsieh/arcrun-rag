package main

// helperactions.go — 約定 v1.1 動作的 App 端實作（inkstone/arcrun-rag#418 第 17 則）。
// 都是舊小幫手畫面原本就有的按鈕，這裡只是改由 Portal 底部列觸發，背後呼叫同一支方法。

import (
	"fmt"
	"os/exec"
	goruntime "runtime"
	"strings"
	"time"

	collector "arcrun-rag/collector"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

func (a *App) openLogs() error                                       { return a.OpenLogFolder() }
func (a *App) applyUpdate() error                                    { return a.ApplyUpdate() }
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
func (a *App) reportFile(accIdx int, root, rel string) error {
	return a.ReportFileProblem(accIdx, root, rel)
}
func (a *App) reportedFiles(accIdx int) []string { return a.ReportedFiles(accIdx) }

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

// askYesNo：所有「要不要」都走這一支原生對話框（inkstone/arcrun-rag#430）。
//
// 🔴 Windows 的 Wails MessageDialog 不吃自訂按鈕：問句一律是系統的「是／否」，回傳 "Yes"／"No"
// （wails v2.13.0 internal/frontend/desktop/windows/dialog.go calculateMessageDialogFlags）。
// 舊寫法拿回傳值比對「移除」「連同雲端收回」，在 Windows 上永遠對不到 ⇒ 按了等於沒按。
// 所以每個問題都拆成「是／否」；Mac 照樣顯示 yes／no 兩個字，Windows 在內文最後一行說「是」「否」各代表什麼。
func (a *App) askYesNo(title, msg, yes, no string) (bool, error) {
	if a.ctx == nil {
		return false, fmt.Errorf("視窗還沒準備好")
	}
	opt := runtime.MessageDialogOptions{Type: runtime.QuestionDialog, Title: title, Message: msg}
	if goruntime.GOOS == "darwin" {
		opt.Buttons = []string{yes, no}
		opt.DefaultButton, opt.CancelButton = no, no
	} else {
		opt.Message = msg + "\n\n" + yesNoLegend(yes, no)
		opt.DefaultButton = "No"
	}
	ans, err := runtime.MessageDialog(a.ctx, opt)
	if err != nil {
		return false, err
	}
	return dialogSaidYes(ans, yes), nil
}

// yesNoLegend／dialogSaidYes 拆出來給測試（Windows 只回 Yes／No）。
func yesNoLegend(yes, no string) string  { return "是＝" + yes + "　否＝" + no }
func dialogSaidYes(ans, yes string) bool { return ans == yes || ans == "Yes" }

// confirmRemoveFolder：Portal 的「移除」按鈕只是請求；真正的同意在小幫手自己的原生對話框。
// 依序問（每題都是「是／否」，預設停在否——刪雲端資料不可逆，預設值往什麼都不動倒）：
//  1. 移除這個資料夾？
//  2. 雲端也一起收回？（purge 非 nil＝Portal 已經問過，不再問）
//  3. 本機有 Arcrun 產生的殘檔才問：一起清掉？先列出要刪幾個、多大、前幾個是什麼（舊畫面「移除前的預覽」）
func (a *App) confirmRemoveFolder(accIdx int, path string, purge *bool) (bool, error) { // bool＝真的移除了（按取消＝false）
	if a.ctx == nil {
		return false, fmt.Errorf("視窗還沒準備好")
	}
	a.ShowWindow()
	ok, err := a.askYesNo("移除資料夾", path+"\n\n這台電腦不再同步這個資料夾。", "移除", rmBtnCancel)
	if err != nil || !ok {
		return false, err
	}
	takedown := false
	if purge != nil {
		takedown = *purge
	} else if takedown, err = a.askYesNo("移除資料夾", "雲端知識庫裡這個資料夾的內容也一起收回？", rmBtnTakedown, rmBtnUnwatch); err != nil {
		return false, err
	}
	cleanup := false
	if plan, perr := a.PlanFolderCleanup(accIdx, path); perr == nil && plan != nil && len(plan.Remove) > 0 {
		if cleanup, err = a.askYesNo("清掉本機殘檔", cleanupPlanText(plan), "一起清掉", "留著"); err != nil {
			return false, err
		}
	}
	if err := a.RemoveFolder(accIdx, path, takedown, cleanup); err != nil {
		return false, err
	}
	return true, nil
}

// cleanupPlanText：移除前的預覽，白話列出會刪什麼、留什麼（最多列 8 筆，其餘講數字）。
func cleanupPlanText(p *collector.CleanupPlan) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Arcrun 在這個資料夾裡產生了 %d 個檔（%s），你自己的檔案不動。\n", p.Files, humanBytes(p.Bytes))
	for i, it := range p.Remove {
		if i == 8 {
			fmt.Fprintf(&b, "…另外 %d 項\n", len(p.Remove)-8)
			break
		}
		fmt.Fprintf(&b, "刪：%s\n", it.Rel)
	}
	if len(p.Keep) > 0 {
		fmt.Fprintf(&b, "留：%d 項（裡面有你自己的檔）\n", len(p.Keep))
	}
	b.WriteString("\n一起清掉？")
	return b.String()
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%d KB", n>>10)
	}
	return fmt.Sprintf("%d B", n)
}

// confirmStall：Portal 停工卡的「同意通報」只是請求。先給看會寄出什麼（舊畫面「看內容」），
// 再問通報或不通報（舊畫面「不通報」：同一原因 7 天內不再問）。ReportStall 規定要先看過預覽才寄得出去（#330）。
func (a *App) confirmStall(fingerprint string) (bool, error) { // bool＝真的寄出了（選不通報＝false）
	shown, err := a.StallPreview(fingerprint)
	if err != nil {
		return false, err
	}
	a.ShowWindow()
	ok, err := a.askYesNo("通報這個問題", "會寄出下面這些內容：\n\n"+shown, "通報", "不通報")
	if err != nil {
		return false, err
	}
	if ok {
		if err := a.ReportStall(fingerprint); err != nil {
			return false, err
		}
		return true, nil
	}
	return false, a.DeclineStall(fingerprint)
}

// confirmErrors：Portal 問題卡的「同意通報」（動作 report-errors，#446）。
// leo 12-13：「出錯回報會打開資料夾，打開資料夾怎麼回報？那一大堆錯誤訊息應該收集在一個地方」——
// 這個原生框就是那一個地方：把這個知識庫現在全部出錯的原因收在一處給看，同意就一次寄出。
//   - 有小幫手修不了的停工組：列出全部組別，同意＝每一組走既有的 StallPreview→ReportStall（同一個事件鍵，不開重複的票）
//   - 沒有停工組：列這個知識庫的出錯摘要，同意＝既有的 ReportProblem
//   - 已經回報過：不再問、不再寄
func (a *App) confirmErrors(accIdx int) (bool, error) { // bool＝真的寄出了
	cfg, err := loadCfg()
	if err != nil || accIdx < 0 || accIdx >= len(cfg.Accounts) {
		return false, fmt.Errorf("讀不到設定")
	}
	host := shortHost(cfg.Accounts[accIdx].CypherURL)
	if scopeReported(loadStallReports(), helpStore(), host, "", time.Now()) {
		return false, nil
	}
	if a.ctx == nil {
		return false, fmt.Errorf("視窗還沒準備好")
	}
	groups := askedStallsForHost(cfg, host)
	var shown string
	if len(groups) == 0 {
		shown, _, _ = buildProblemReport(cfg, accIdx, "")
	} else {
		var parts []string
		for _, g := range groups {
			if _, err := a.StallPreview(g.Fingerprint); err != nil { // 登記「看過了」，ReportStall 才寄得出去
				return false, err
			}
			parts = append(parts, stallReportText(g))
		}
		shown = strings.Join(parts, "\n\n———\n\n") + "\n\n" + stallDiagSummary(groups[0].AccountName, a.buildDiagnosticsPayloadFor(host))
	}
	a.ShowWindow()
	ok, err := a.askYesNo("通報這個問題", "會寄出下面這些內容：\n\n"+shown, "通報", "不通報")
	if err != nil {
		return false, err
	}
	if len(groups) == 0 {
		if !ok {
			return false, nil
		}
		if err := a.ReportProblem(accIdx, ""); err != nil {
			return false, err
		}
		return true, nil
	}
	var first error
	for _, g := range groups {
		if ok {
			if err := a.ReportStall(g.Fingerprint); err != nil && first == nil {
				first = err
			}
		} else if err := a.DeclineStall(g.Fingerprint); err != nil && first == nil {
			first = err
		}
	}
	return ok && first == nil, first
}

// ── #430：舊原生面板有、改成 Portal 後少掉的動作（背後都是舊畫面呼叫的同一支方法）──

func (a *App) refreshUsage(accIdx int)            { a.RefreshUsage(accIdx) }
func (a *App) exportDiagnostics() (string, error) { return a.ExportDiagnostics() }
func (a *App) openURL(u string)                   { a.OpenURL(u) } // #463
func (a *App) dismiss(key string) error           { return a.Dismiss(key) }

func (a *App) connectLogin(url, email, password string) error {
	return a.Connect(url, email, password)
}

// confirmRemoveAccount：Portal 的「移除這個帳號」已經把網頁那邊拿掉；小幫手這邊停掉同步前，再用原生框說清楚會怎樣。
// 還有資料夾在「收回中」就拒絕（RemoveAccount 也會擋，這裡先把原因講白）。
func (a *App) confirmRemoveAccount(accIdx int) (bool, error) {
	plan, err := a.PlanAccountRemoval(accIdx)
	if err != nil {
		return false, err
	}
	if plan.Retiring > 0 {
		return false, fmt.Errorf("還有 %d 個資料夾正在把雲端的資料收回，收完才能移除", plan.Retiring)
	}
	a.ShowWindow()
	msg := "這台電腦停止同步到「" + plan.Name + "」。\n知識庫裡已整理好的知識不受影響。"
	if plan.Folders > 0 {
		msg += fmt.Sprintf("\n它的 %d 個資料夾不再被看守（硬碟上的檔案不動）。", plan.Folders)
	}
	ok, err := a.askYesNo("移除帳號", msg, "移除", rmBtnCancel)
	if err != nil || !ok {
		return false, err
	}
	return true, a.RemoveAccount(accIdx)
}

// ── #424 第 10 則：「檢查更新」入口 ──

func (a *App) updateFlowDeps() updateFlowDeps {
	return updateFlowDeps{
		check:    a.CheckUpdate,
		download: a.DownloadUpdate,
		apply:    a.ApplyUpdate,
		notify:   func() { a.pushStatus(true) },
		openURL:  a.OpenURL,
	}
}

// checkUpdate 供 Portal 版本號觸發（結果顯示在底部列，不跳框）。
func (a *App) checkUpdate() { runUpdateFlow(a.updateFlowDeps()) }
