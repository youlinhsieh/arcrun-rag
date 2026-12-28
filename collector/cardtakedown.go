// cardtakedown.go — 概念卡上雲之後，沒用的概念卡也要從雲端收掉（inkstone/arcrun-rag#493）。
//
// 病：#489 起每份文件的概念卡都上雲、各用自己的頁名；但只有「刪掉單一檔案」那條路會逐張下架。
//   - 移除資料夾並收回、檔案改名／搬移：只下架文件卡，概念卡全部留在雲端；
//   - 文件改過或失敗重送時會重新萃取，AI 可能換個概念名 ⇒ 新名字的卡送上去，舊名字那張沒人收。
//
// 解：兩處都用既有的 planTakedownCalls 算出該收哪幾張，走同一支下架工作流；
// 沒收成的留在帳本，下一輪再收。
package collector

import (
	"fmt"
	"sort"
)

// staleTakedowns 回「送新版之前雲端有、新版已經沒有」的概念卡（以頁名比）。
func staleTakedowns(before []takedownCall, relPath string, cards []string) []takedownCall {
	live := map[string]bool{pageNameOf(relPath): true}
	for _, c := range cards {
		live[pageNameOf(c)] = true
	}
	var out []takedownCall
	for _, tc := range before {
		if !live[tc.PageName] {
			out = append(out, tc)
		}
	}
	return out
}

// QueueStaleCards 記下這份檔要收掉的舊概念卡（重複的不重記；後來又用回同名的要拿掉，免得把新卡收走）。
func (m *Manifest) QueueStaleCards(relPath string, stale []takedownCall, cards []string) {
	merged := staleTakedowns(append(append([]takedownCall(nil), m.StaleCards[relPath]...), stale...), relPath, cards)
	seen := map[takedownCall]bool{}
	var keep []takedownCall
	for _, tc := range merged {
		if !seen[tc] {
			seen[tc] = true
			keep = append(keep, tc)
		}
	}
	if len(keep) == 0 {
		delete(m.StaleCards, relPath)
		return
	}
	if m.StaleCards == nil {
		m.StaleCards = map[string][]takedownCall{}
	}
	m.StaleCards[relPath] = keep
}

// takedownCards 逐張下架；回還沒收成的（從失敗那張起）與錯誤。每張寫一行 app.log。
func (cfg *DirectConfig) takedownCards(step callStep, library, relPath string, calls []takedownCall) ([]takedownCall, error) {
	mach := cfg.machineIdentity()
	for i, tc := range calls {
		paceFor(cfg)
		body := map[string]any{
			"page_name": tc.PageName, "path": relPath, "library": library,
			"machine": mach.ID, "machine_label": mach.Label,
		}
		if tc.Scope != "" {
			body["triplet_scope"] = tc.Scope
		}
		status, _, err := cfg.postJSON(step, cfg.triggerURL(cfg.RemovedWF), body)
		evLog("檔 %s：收掉雲端概念卡（%s）第 %d/%d 筆，HTTP %d，結果：%s", relPath, tc.PageName, i+1, len(calls), status, evErr(err))
		if err != nil {
			return calls[i:], err
		}
	}
	return nil, nil
}

// drainStaleCards 收掉帳本裡記著的舊概念卡；只收「新版已經送完」或「檔案已經不在」的，沒收成的下一輪再收。
func drainStaleCards(cfg *DirectConfig, m *Manifest, absRoot string, saveManifest func()) []DirectResult {
	paths := make([]string, 0, len(m.StaleCards))
	for p := range m.StaleCards {
		if e := m.Entries[p]; e == nil || e.IngestedHash != "" {
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	var out []DirectResult
	for _, p := range paths {
		if cfg.routeNote(cfg.triggerURL(cfg.RemovedWF)) != "" {
			break // #121：下架那條路正在退避，下一輪再收
		}
		left, err := cfg.takedownCards(stepTakedown, cfg.libraryFor(absRoot), p, m.StaleCards[p])
		if len(left) == 0 {
			delete(m.StaleCards, p)
		} else {
			m.StaleCards[p] = left
			out = append(out, DirectResult{Type: "resync", Path: p, Status: "noticed",
				Error: fmt.Sprintf("有 %d 筆舊的概念卡還沒從雲端收掉（不影響同步，稍後自動再試）：%s", len(left), err.Error())})
		}
		saveManifest()
	}
	return out
}
