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

// ── 要用戶點頭的動作：全部走同一個確認視窗（confirmwin.go，#491）──
// Portal 的按鈕只是請求，同意一律在小幫手自己的視窗裡收。

// confirmRemoveFolder：一個視窗問完——資料夾名、「連雲端內容一起刪」（從不勾開始）、取消／移除。
// 本機由 Arcrun 產生的檔不問，移除時自動清（collector.ApplyCleanup 只認得出自己產的，用戶的檔不動）。
func (a *App) confirmRemoveFolder(accIdx int, path string) (bool, error) { // bool＝真的移除了（取消或沒答＝false）
	ans, err := a.confirm(removeFolderQuestion(path))
	if err != nil || ans.Choice != confirmYes {
		return false, err
	}
	// 資料夾現在讀不到（NAS 沒連、硬碟拔掉）就沒得清，不讓它變成「移除失敗」。
	plan, perr := a.PlanFolderCleanup(accIdx, path)
	cleanup := perr == nil && plan != nil && len(plan.Remove) > 0
	if err := a.RemoveFolder(accIdx, path, ans.Checked, cleanup); err != nil {
		if ans.Checked { // 多半是本機有檔刪不掉；雲端收回照樣現在就開始，不跟著等
			_ = a.SyncNow()
		}
		return false, err
	}
	return true, nil
}

func removeFolderQuestion(path string) confirmQuestion {
	return confirmQuestion{Icon: "folder", Title: folderTitle(path), Tip: path,
		Check: "連雲端內容一起刪", Yes: "移除", No: "取消"}
}

// folderTitle 取路徑最後一段；整顆磁碟（D:\、/）沒有最後一段，就用原路徑。
func folderTitle(path string) string {
	p := strings.TrimRight(path, `/\`)
	if i := strings.LastIndexAny(p, `/\`); i >= 0 {
		p = p[i+1:]
	}
	if p == "" || strings.HasSuffix(p, ":") {
		return path
	}
	return p
}

// reportQuestion：通報前先給看會寄出什麼。
func reportQuestion(shown string) confirmQuestion {
	return confirmQuestion{Icon: "report", Title: "通報這個問題", Body: shown, Yes: "通報", No: "不通報"}
}

// confirmStalls：Portal 停工卡的「同意通報」只是請求。先給看會寄出什麼（舊畫面「看內容」），
// 再選通報或不通報（舊畫面「不通報」：同一原因 7 天內不再問）。ReportStall 規定要先看過預覽才寄得出去（#330）。
// 有好幾組停工也只開一個視窗，內容放在一起（#491：以前每組各跳一次）。沒答就關掉＝什麼都不記，下次照問。
func (a *App) confirmStalls(fingerprints []string) (bool, error) { // bool＝真的寄出了
	var parts, seen []string
	var first error
	for _, fp := range fingerprints {
		shown, err := a.StallPreview(fp)
		if err != nil { // 這一組剛好自己好了：不擋其他組
			if first == nil {
				first = err
			}
			continue
		}
		parts, seen = append(parts, shown), append(seen, fp)
	}
	if len(seen) == 0 {
		return false, first
	}
	ans, err := a.confirm(reportQuestion(strings.Join(parts, reportPartSep)))
	if err != nil || ans.Choice == confirmClosed {
		return false, err
	}
	return a.settleStalls(seen, ans.Choice == confirmYes)
}

const reportPartSep = "\n\n———\n\n"

// settleStalls 把同一個答案套到每一組：通報就逐組寄，不通報就逐組記下。中間一組失敗不影響其他組，回第一個錯。
func (a *App) settleStalls(fingerprints []string, report bool) (bool, error) {
	var first error
	for _, fp := range fingerprints {
		do := a.DeclineStall
		if report {
			do = a.ReportStall
		}
		if err := do(fp); err != nil && first == nil {
			first = err
		}
	}
	return report && first == nil, first
}

// confirmErrors：Portal 問題卡的「同意通報」（動作 report-errors，#446）。
// leo 12-13：「出錯回報會打開資料夾，打開資料夾怎麼回報？那一大堆錯誤訊息應該收集在一個地方」——
// 這個確認視窗就是那一個地方：把這個知識庫現在全部出錯的原因收在一處給看，同意就一次寄出。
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
	groups := askedStallsForHost(cfg, host)
	var shown string
	var fps []string
	if len(groups) == 0 {
		shown, _, _ = buildProblemReport(cfg, accIdx, "")
	} else {
		var parts []string
		for _, g := range groups {
			if _, err := a.StallPreview(g.Fingerprint); err != nil { // 登記「看過了」，ReportStall 才寄得出去
				return false, err
			}
			parts = append(parts, stallReportText(g))
			fps = append(fps, g.Fingerprint)
		}
		shown = strings.Join(parts, reportPartSep) + "\n\n" + stallDiagSummary(groups[0].AccountName, a.buildDiagnosticsPayloadFor(host))
	}
	ans, err := a.confirm(reportQuestion(shown))
	if err != nil || ans.Choice == confirmClosed {
		return false, err
	}
	if len(groups) > 0 {
		return a.settleStalls(fps, ans.Choice == confirmYes)
	}
	if ans.Choice != confirmYes {
		return false, nil
	}
	if err := a.ReportProblem(accIdx, ""); err != nil {
		return false, err
	}
	return true, nil
}

// ── #430：舊原生面板有、改成 Portal 後少掉的動作（背後都是舊畫面呼叫的同一支方法）──

func (a *App) refreshUsage(accIdx int)            { a.RefreshUsage(accIdx) }
func (a *App) exportDiagnostics() (string, error) { return a.ExportDiagnostics() }
func (a *App) openURL(u string)                   { a.OpenURL(u) } // #463
func (a *App) dismiss(key string) error           { return a.Dismiss(key) }

func (a *App) connectLogin(url, email, password string) error {
	return a.Connect(url, email, password)
}

// confirmRemoveAccount：Portal 的「移除這個帳號」已經把網頁那邊拿掉；小幫手這邊停掉同步前，再用確認視窗問一次。
// 知識庫裡已整理好的知識、硬碟上的檔案都不動。
// 還有資料夾在「收回中」就拒絕（RemoveAccount 也會擋，這裡先把原因講白）。
func (a *App) confirmRemoveAccount(accIdx int) (bool, error) {
	plan, err := a.PlanAccountRemoval(accIdx)
	if err != nil {
		return false, err
	}
	if plan.Retiring > 0 {
		return false, fmt.Errorf("還有 %d 個資料夾正在把雲端的資料收回，收完才能移除", plan.Retiring)
	}
	q := confirmQuestion{Icon: "account", Title: plan.Name, Yes: "移除", No: "取消"}
	if plan.Folders > 0 {
		q.Note = fmt.Sprintf("%d 個資料夾停止同步", plan.Folders)
	}
	ans, err := a.confirm(q)
	if err != nil || ans.Choice != confirmYes {
		return false, err
	}
	// 視窗開著的時候帳號清單可能變了：位置上的還是同一個才動手，不移錯人。
	if now, err := a.PlanAccountRemoval(accIdx); err != nil || now.Name != plan.Name {
		return false, fmt.Errorf("帳號清單剛剛變了，請再按一次移除")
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
