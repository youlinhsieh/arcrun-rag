package main

// updateflow.go — 「現在就去查有沒有新版」的入口（inkstone/arcrun-rag#424 第 10 則）。
//
// #418 把小幫手畫面換成 Portal 之後，舊的「檢查更新」畫面消失，update_api.go 的三步
// （CheckUpdate／DownloadUpdate／ApplyUpdate）沒有任何入口叫得到。這支把三步串成一條，
// 讓兩個入口共用：① 選單列／系統匣右鍵「檢查更新…」 ② Portal 底部列的版本號（helper-action check-update）。
// 不另做下載／換版：全部走 update_api.go 既有三步。

import (
	"sync"
	"time"
)

// 更新流程的階段（也是 helper-status 的 helper.update.phase）。
const (
	updPhaseChecking    = "checking"    // 查中
	updPhaseDownloading = "downloading" // 下載中
	updPhaseLatest      = "latest"      // 已是最新
	updPhaseApplying    = "applying"    // 已備妥，正在換版重開
	updPhaseError       = "error"       // 失敗（err 寫原因）
	updPhaseStore       = "store"       // Microsoft Store 版：更新由 Store 發
)

// updateProgress 是目前這次手動更新的進度；Phase 空＝沒在跑也沒有要顯示的結果。
type updateProgress struct {
	Phase  string
	Latest string
	Err    string
}

var (
	updProgMu sync.Mutex
	updProg   updateProgress
	// 結果（已是最新／失敗）顯示多久後自動消失，測試會調短。
	updResultTTL = 60 * time.Second
)

func currentUpdateProgress() updateProgress {
	updProgMu.Lock()
	defer updProgMu.Unlock()
	return updProg
}

func setUpdateProgress(p updateProgress) {
	updProgMu.Lock()
	updProg = p
	updProgMu.Unlock()
}

// updateFlowDeps 把三步與「通知畫面」抽成可替換，測試不必碰網路與磁碟。
type updateFlowDeps struct {
	check    func() UpdateInfo
	download func() UpdateInfo
	apply    func() error
	notify   func()           // 進度變了：重送 Portal 快照、更新選單
	openURL  func(url string) // 開系統瀏覽器；Windows 按「更新」時帶用戶去 Store 頁（可為 nil）
}

// runUpdateFlow：查 → 有新版就下載 → 換版重開。回傳最後的進度。
// 同時間只跑一條；已在跑時直接回傳目前進度（連按不會重複下載）。
func runUpdateFlow(d updateFlowDeps) updateProgress {
	updProgMu.Lock()
	switch updProg.Phase {
	case updPhaseChecking, updPhaseDownloading, updPhaseApplying:
		p := updProg
		updProgMu.Unlock()
		return p
	}
	updProg = updateProgress{Phase: updPhaseChecking}
	updProgMu.Unlock()
	d.notify()

	finish := func(p updateProgress) updateProgress {
		setUpdateProgress(p)
		d.notify()
		if p.Phase == updPhaseLatest || p.Phase == updPhaseError || p.Phase == updPhaseStore {
			time.AfterFunc(updResultTTL, func() {
				updProgMu.Lock()
				if updProg == p { // 期間沒有新一輪才清
					updProg = updateProgress{}
					updProgMu.Unlock()
					d.notify()
					return
				}
				updProgMu.Unlock()
			})
		}
		return p
	}

	info := d.check()
	switch {
	case info.StoreManaged:
		// inkstone/arcrun-collector#4：Windows 按更新一律帶去 Store（msix 版也是，不再只寫一句話）。
		if d.openURL != nil {
			d.openURL(microsoftStoreURL)
		}
		return finish(updateProgress{Phase: updPhaseStore})
	case info.Err != "":
		return finish(updateProgress{Phase: updPhaseError, Err: info.Err})
	case !info.Available:
		return finish(updateProgress{Phase: updPhaseLatest, Latest: info.Latest})
	}
	if !info.Staged { // 背景已經下載好同一版就不再下載
		setUpdateProgress(updateProgress{Phase: updPhaseDownloading, Latest: info.Latest})
		d.notify()
		dl := d.download()
		if dl.Err != "" {
			return finish(updateProgress{Phase: updPhaseError, Latest: info.Latest, Err: dl.Err})
		}
		if !dl.Staged {
			return finish(updateProgress{Phase: updPhaseError, Latest: info.Latest, Err: "下載完成但沒有備妥新版"})
		}
	}
	setUpdateProgress(updateProgress{Phase: updPhaseApplying, Latest: info.Latest})
	d.notify()
	if err := d.apply(); err != nil {
		return finish(updateProgress{Phase: updPhaseError, Latest: info.Latest, Err: "換版失敗：" + err.Error()})
	}
	return updProg // 成功時程序會重開，不會走到這裡
}

// updateResultText 是給原生對話框／托盤用的一句話。
func updateResultText(p updateProgress) string {
	switch p.Phase {
	case updPhaseLatest:
		return "已是最新版本" + ifNotEmpty("（"+p.Latest+"）", p.Latest)
	case updPhaseError:
		return "更新失敗：" + p.Err
	case updPhaseStore:
		return "已開啟 Microsoft Store"
	case updPhaseApplying:
		return "新版 " + p.Latest + " 已備妥，正在重新啟動"
	}
	return ""
}

func ifNotEmpty(s, cond string) string {
	if cond == "" {
		return ""
	}
	return s
}
