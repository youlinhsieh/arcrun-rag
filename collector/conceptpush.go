// conceptpush.go — 以前只上了文件卡的舊檔，把本機已有的概念卡補送上雲（inkstone/arcrun-rag#489）。
//
// 為什麼：改版前只有文件卡上雲、概念卡只落本機（leo 2026-12-23「全部都要上雲端」）。
// 這些檔內容沒變、已蓋章，小幫手判「送過了」永遠不補。這裡掃本機 wiki 帳本，
// 把「已上過雲、有概念卡、還沒補過」的文件，原樣重推一次（文件卡＋每張概念卡）：
//   - 零 AI：卡是本機現成的，不重新萃取；
//   - 冪等：rag_ingest_card 以 page_name upsert，重送＝原地覆寫、不產生重複卡；
//   - 文件卡一起重推：以前送出去的副本把指向概念卡的 [[連結]] 拆掉了，概念卡上雲後要把連結還原；
//   - 每個檔只補一次：ManifestEntry.ConceptRev < conceptRevision 才送，整份都送成功才蓋章；
//     任何一張沒送成就不蓋章、下一輪再試，並如實回報。
package collector

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// conceptRevision＝「每張概念卡都上雲」這套送法的世代。0＝改版前（只送文件卡）。
const conceptRevision = 1

// conceptRepushBatch＝單輪最多補送幾份文件。
const conceptRepushBatch = 10

type conceptRepushResult struct {
	Scanned  int // 這一輪看過幾份要補送的文件
	Repushed int // 成功補送的文件數
	Cards    int // 其中補上雲的概念卡張數
	Err      string
	Done     bool
}

// repushConceptCards 掃一個監看根的 wiki 帳本，把上過雲、有概念卡、還沒補過概念卡的文件重推一次。
func repushConceptCards(cfg *DirectConfig, absRoot string, m *Manifest, dryRun bool) *conceptRepushResult {
	if m == nil || cfg.SaverMode {
		return nil
	}
	if !dryRun && cfg.routeNote(cfg.triggerURL(cfg.CardIngestWF)) != "" {
		return nil // #121：收卡那條路正在退避，這輪整個不做
	}
	wm := loadWikiManifest(absRoot)
	if len(wm.Docs) == 0 {
		return nil
	}
	mach := cfg.machineIdentity()
	library := cfg.libraryFor(absRoot)

	res := &conceptRepushResult{}
	remaining := 0
	for di := range wm.Docs {
		d := &wm.Docs[di]
		if len(d.Cards) == 0 {
			continue
		}
		libPath := path.Join(nodeFromKey(d.Node), filepath.ToSlash(d.Path))
		e := m.Entries[libPath]
		if e == nil || strings.TrimSpace(e.IngestedHash) == "" || e.NoCloudCard || e.ConceptRev >= conceptRevision {
			continue
		}
		if len(d.Cards) < 2 {
			if !dryRun {
				e.ConceptRev = conceptRevision // 單卡文件沒有概念卡，不必補
			}
			continue
		}
		res.Scanned++
		if res.Scanned > conceptRepushBatch {
			remaining++
			continue
		}
		if dryRun {
			continue
		}
		pushFailed := false
		sentConcepts := 0
		for ci, c := range d.Cards {
			raw, rerr := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(c)))
			if rerr != nil {
				continue // 卡不見了（使用者刪過）
			}
			cardData := string(raw)
			pageName := pageNameOf(libPath)
			if ci > 0 {
				pageName = pageNameOf(c)
			}
			base := map[string]any{
				"page_name":     pageName,
				"path":          libPath,
				"card_content":  cardData,
				"library":       library,
				"machine":       mach.ID,
				"machine_label": mach.Label,
			}
			for _, sl := range planCardSlices(cardData, ci, pageName, cloudHasSlicedNotes(cfg.CloudVersion)) {
				status, _, perr := cfg.postJSON(stepRepairOrigin, cfg.triggerURL(cfg.CardIngestWF), sl.body(base))
				if perr != nil || status < 200 || status >= 300 {
					if perr != nil {
						res.Err = fmt.Sprintf("補送概念卡失敗（第 %d 張）：%s", ci+1, perr.Error())
					} else {
						res.Err = fmt.Sprintf("補送概念卡失敗（第 %d 張，HTTP %d）", ci+1, status)
					}
					pushFailed = true
					break
				}
			}
			if pushFailed {
				break
			}
			if ci > 0 {
				sentConcepts++
			}
		}
		if pushFailed {
			remaining++ // 不蓋章、下一輪再試；後面幾份打同一條路，一份失敗就停手（#121）
			break
		}
		e.ConceptRev = conceptRevision
		res.Repushed++
		res.Cards += sentConcepts
	}
	res.Done = remaining == 0 && res.Err == ""
	if res.Scanned == 0 && res.Repushed == 0 && res.Err == "" {
		return nil
	}
	return res
}
