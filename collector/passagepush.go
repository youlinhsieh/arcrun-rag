// passagepush.go — 已萃過、但沒送過原稿段落的檔，小幫手更新後自動補送一次（inkstone/Arcrun#343）。
//
// 背景：雲端改成「收卡（rag_ingest_card）時產生原稿段落」。新收的卡自然有段落；但更新前就萃好、送好的檔，
// 原檔內容沒變 ⇒ 小幫手判「送過了」⇒ 永遠不會再送 ⇒ 永遠沒有段落。
//
// 作法與 secretrescan.go 同一條路（那是這類「既有資料」處置的前例）：
//
//	重萃    要再燒一次 AI 額度、模型每次判斷不同、使用者眼前的卡會無故變樣 ⇒ 不用。
//	重推    ✅ 本機卡還在 ⇒ 原樣再送一次 rag_ingest_card（零 LLM）。雲端卡內容沒變就只補段落
//	         （同 id 覆寫、已是最新的原樣不動），卡與三元組一個字不動。
//
// 約束：
//   - 每個檔只補一次：ManifestEntry.PassageRev < passageRevision 才送，送成功蓋章；改 chunker 要補送時把它加一（目前 2，見上）。
//   - 只送「有原文層」的檔（卡上有原文表格／條列／段落／讀圖原文其中一段）；沒有原文層＝零段落，不必送。
//   - 雲端還沒更新（不認得段落）時不送、不蓋章：等雲端更新後的下一輪自然補。
//   - 一次只處理一批（passageRepushBatch 份）；沒處理完下一輪接著來。收卡那條路在退避、省電模式都不做。
//   - 使用者什麼都不用按：跟著每輪同步自己跑。
package collector

import (
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// passageRevision＝原稿段落補送的世代。1＝收卡時產生段落（Arcrun#343）。
// 2＝雲端認得「PDF 第 N 頁・印刷頁 M的…」這種單元標題（inkstone/arcrun-rag#442）：
// 之前所有讀得到印刷頁碼的頁（＝整份報告的本文）都不進段落，NRI 期中報告 240 頁只剩前 7 頁有段落。
// 世代 1 補送過的檔一律要再送一次——卡原樣、零 AI，雲端按新切法補上漏掉的段落。
const passageRevision = 2

// printedPageFixRelease＝雲端第一個認得印刷頁單元標題的版本（#442）。比它舊的雲端不補送、也不蓋世代 2 的章：
// 否則舊雲端上補送「成功」蓋了章，等雲端升級後就永遠不會再補。
// ⚠️ 出貨時要對一下：這個版本號必須等於實際帶上 kbdb/src/lib/card-passages.ts 修正的那一版。
const printedPageFixRelease = "1.4.437"

// cloudHasPassagePageFix＝這個雲端版本的段落切法認得印刷頁單元標題。
func cloudHasPassagePageFix(version string) bool {
	head := strings.TrimSpace(strings.SplitN(version, "+", 2)[0])
	return isSemverLike(head) && compareSemver(head, printedPageFixRelease) >= 0
}

// cardPassageRelease＝雲端第一個在收卡時產生原稿段落的版本。
const cardPassageRelease = "1.4.216"

// passageRepushBatch＝單輪最多補送幾份文件。
const passageRepushBatch = 20

// cloudHasCardPassages＝這個雲端版本收卡時會產生原稿段落（""、舊日期格式、比 1.4.216 舊 ⇒ false）。
func cloudHasCardPassages(version string) bool {
	head := strings.TrimSpace(strings.SplitN(version, "+", 2)[0])
	return isSemverLike(head) && compareSemver(head, cardPassageRelease) >= 0
}

var passageLayerHeads = []string{"## 原文表格", "## 原文條列", "## 原文段落", "## 讀圖原文"}

// cardHasSourceLayer＝這張卡有沒有原文層（與雲端切段認的四個二級標題一致）。
func cardHasSourceLayer(md string) bool {
	for _, h := range passageLayerHeads {
		if strings.Contains(md, "\n"+h) || strings.HasPrefix(md, h) {
			return true
		}
	}
	return false
}

type passageRepushResult struct {
	Scanned  int // 這一輪看過幾份要補送的文件
	Repushed int // 成功補送的文件數
	Err      string
	Done     bool
}

// repushCardPassages 掃一個監看根的 wiki manifest，把上過雲、卡上有原文層、還沒補過段落的文件原樣重推一次。
func repushCardPassages(cfg *DirectConfig, absRoot string, m *Manifest, dryRun bool, now time.Time) *passageRepushResult {
	if m == nil || cfg.SaverMode || !cloudHasPassagePageFix(cfg.CloudVersion) {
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

	res := &passageRepushResult{}
	remaining := 0
	for di := range wm.Docs {
		d := &wm.Docs[di]
		if len(d.Cards) == 0 {
			continue
		}
		libPath := path.Join(nodeFromKey(d.Node), filepath.ToSlash(d.Path))
		e := m.Entries[libPath]
		if e == nil || strings.TrimSpace(e.IngestedHash) == "" || e.NoCloudCard || e.PassageRev >= passageRevision {
			continue // 沒上過雲的檔，之後收卡時自然有段落；補過的不再補
		}
		multiCard := docWentThroughResumable(absRoot, libPath)

		type sendCard struct {
			idx  int
			body string
		}
		var sends []sendCard
		for ci, c := range d.Cards {
			if ci > 0 && !multiCard {
				continue // 概念卡沒走續讀＝只落本機、雲端沒有
			}
			raw, rerr := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(c)))
			if rerr != nil {
				continue // 卡不見了（使用者刪過）
			}
			if !cardHasSourceLayer(string(raw)) {
				continue
			}
			sends = append(sends, sendCard{idx: ci, body: string(raw)})
		}
		if len(sends) == 0 {
			if !dryRun {
				e.PassageRev = passageRevision // 沒有原文層＝沒有段落可補，蓋章不再看
			}
			continue
		}
		res.Scanned++
		if res.Scanned > passageRepushBatch {
			remaining++
			continue
		}
		if dryRun {
			continue
		}
		pushFailed := false
		for _, sc := range sends {
			cardData := sc.body
			if sc.idx == 0 && !multiCard && len(d.Cards) > 1 {
				cardData = unlinkUnsentConceptCards(cardData, conceptCardNames(d.Cards[1:]))
			}
			pageName := pageNameOf(libPath)
			if sc.idx > 0 {
				pageName = pageNameOf(d.Cards[sc.idx])
			}
			base := map[string]any{
				"page_name":     pageName,
				"path":          libPath,
				"card_content":  cardData,
				"library":       library,
				"machine":       mach.ID,
				"machine_label": mach.Label,
			}
			for _, sl := range planCardSlices(cardData, sc.idx, pageName, cloudHasSlicedNotes(cfg.CloudVersion)) {
				status, _, perr := cfg.postJSON(stepRepairOrigin, cfg.triggerURL(cfg.CardIngestWF), sl.body(base))
				if perr != nil || status < 200 || status >= 300 {
					if perr != nil {
						res.Err = perr.Error()
					} else {
						res.Err = "補送原稿段落失敗（HTTP " + itoa(status) + "）"
					}
					pushFailed = true
					break
				}
			}
			if pushFailed {
				break
			}
		}
		if pushFailed {
			remaining++ // 不蓋章、下一輪再試；後面幾份打同一條路，一份失敗就停手（#121）
			break
		}
		e.PassageRev = passageRevision
		res.Repushed++
	}
	res.Done = remaining == 0 && res.Err == ""
	if res.Scanned == 0 && res.Repushed == 0 && res.Err == "" {
		return nil
	}
	return res
}

// ── 已上雲的舊檔：直接由原檔切段補上（inkstone/arcrun-rag#296 重開，leo 12-13）─────────────────
//
// 為什麼要另一條：repushCardPassages 是「重推卡、讓雲端從卡上的原文層切段」——卡的原文層有字數上限
// （段落 24000 字／30 塊、條列 600 項／20 段），NRI 240 頁報告因此少收約 6.5 萬字，卡切不出來的永遠查不到。
// 這裡改成**重讀原檔、用新路同一支切段（chunkNarrative）直接送 rag_ingest_passages**：
//   - 不經卡、不受卡的上限，整份頁數都有段落；
//   - 零 LLM（切段是機械的；讀圖頁沿用既有的雲端讀圖，同新檔那條路）；
//   - 卡與三元組一個字不動——新機制只多補段落，不替用戶改卡；
//   - 冪等：段落 id 由（機器、庫、路徑、序號）決定，重送＝原地覆寫；SrcPassageHash 與 IngestedHash 相同就不再送，
//     改版後（卡重萃、IngestedHash 變了）自然再補一次，舊版比新版長的尾巴由 prev count 刪掉。
//
// 範圍：有 IngestedHash、不是新路的檔（新路的檔本來就是段落）、不是雙胞胎（本尊自己會補）、
// 不是表格類／關鍵資料夾（照舊預先編譯）、檔案內容與上雲那版一致（改到一半的檔等它重萃完再補）。
// 轉不出文字／判成表格＝蓋章不再試（count 0）：這種檔本來就沒有可切的敘述原稿，每輪重轉只是白耗使用者的 Mac。

// passageSrcBackfillBatch＝單輪最多補幾份（轉檔吃本機 CPU，一輪不要一次轉太多）。
const passageSrcBackfillBatch = 3

type srcPassageResult struct {
	Scanned int // 這一輪看到幾份要補
	Done    int // 成功補上的份數
	Err     string
}

// backfillSourcePassages 掃一個監看根的 manifest，把舊檔補上由原檔切出的段落。dryRun 只數不送。
func backfillSourcePassages(cfg *DirectConfig, absRoot string, m *Manifest, dryRun bool, now time.Time) *srcPassageResult {
	if m == nil || cfg.SaverMode || cfg.Extractor == "" ||
		strings.EqualFold(strings.TrimSpace(cfg.NarrativeRoute), narrativeRouteCards) ||
		!cloudHasCardPassages(cfg.CloudVersion) {
		return nil
	}
	if !dryRun && cfg.routeNote(cfg.triggerURL(cfg.passageWF())) != "" {
		return nil // 收段落那條路正在退避，這輪整個不做
	}
	var todo []string
	for p, e := range m.Entries {
		if !srcPassageBackfillWanted(cfg, absRoot, p, e) {
			continue
		}
		todo = append(todo, p)
	}
	if len(todo) == 0 {
		return nil
	}
	sort.Strings(todo)
	res := &srcPassageResult{Scanned: len(todo)}
	if dryRun {
		return res
	}
	mach := cfg.machineIdentity()
	lib := cfg.libraryFor(absRoot)
	if len(todo) > passageSrcBackfillBatch {
		todo = todo[:passageSrcBackfillBatch]
	}
	for _, p := range todo {
		e := m.Entries[p]
		raw, rerr := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(p)))
		if rerr != nil {
			continue // 檔暫時讀不到：之後再說（不蓋章）
		}
		text, terr := passageSourceText(cfg, absRoot, p, raw)
		if terr != nil || classifyDocKind(p, text) == docKindTable {
			e.SrcPassageHash, e.SrcPassageCount = e.IngestedHash, 0 // 沒有可切的敘述原稿：蓋章不再試
			continue
		}
		ps := chunkNarrative(pageNameOf(p), text)
		if len(ps) == 0 {
			e.SrcPassageHash, e.SrcPassageCount = e.IngestedHash, 0
			continue
		}
		assignPassageIDs(ps, mach.ID, lib, p)
		paceFor(cfg)
		if perr := cfg.pushPassages(cfg.passagePoster(stepIngestPassages.on(p), p, false), p, pageNameOf(p), lib, mach.ID, mach.Label,
			e.IngestedHash, ps, e.SrcPassageCount); perr != nil {
			res.Err = perr.Error()
			break // 同一條路，一份失敗就停手，下一輪接著來
		}
		e.SrcPassageHash, e.SrcPassageCount = e.IngestedHash, len(ps)
		res.Done++
	}
	return res
}

// srcPassageBackfillWanted：這份檔這一輪該不該由原檔補段落（純判斷，不讀檔）。
func srcPassageBackfillWanted(cfg *DirectConfig, absRoot, p string, e *ManifestEntry) bool {
	if e == nil || strings.TrimSpace(e.IngestedHash) == "" || e.PassageMode || e.TwinPath != "" {
		return false
	}
	if e.SrcPassageHash == e.IngestedHash {
		return false // 這一版補過了
	}
	if e.ContentHash != e.IngestedHash {
		return false // 檔案已經改了、還沒重萃：等新版上雲再補，免得補到一半又作廢
	}
	if tableExts[strings.ToLower(filepath.Ext(p))] || isCriticalFolder(cfg.CriticalFolders, absRoot, p) {
		return false
	}
	return true
}
