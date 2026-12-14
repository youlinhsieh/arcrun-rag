// cardreconcile.go — 停工檔的「本地卡 vs 雲端卡」逐張對帳（inkstone/arcrun-rag#442）。
//
// 病（#442 實撞，leo 2026-12-13 第 ① 點）：一份大 PDF 的最後一段送出去、雲端其實已經寫完，
// 但小幫手等了 165 秒沒等到回應就記失敗；連失敗 8 次後被當成「停工」問用戶要不要通報。
// 票開出來，才發現雲端的卡早就齊了——**誤報**。小幫手只知道「呼叫逾時」，不知道「雲端到底有沒有」，
// 而這件事是問得到的：本機有哪幾張卡、雲端有哪幾張卡，逐張對一次就知道。
//
// 解：停工的檔先逐張對帳，再決定要不要打擾用戶——
//   - 全到：雲端這份檔的每一張卡都在 ⇒ 這個「失敗」其實已經成功，蓋章、清掉失敗病歷，**不報**。
//   - 缺：記下缺哪幾張卡（ReconMissing），排進佇列續送（不是整份重來：已送達的分段有 SentSlices 記帳，
//     見 slicememo.go）；回報文字會講缺哪張，不再只說「回得太慢」。
//   - 問不到（雲端連不上／回應看不懂）：**什麼都不改**。不知道 ≠ 全到，也 ≠ 缺（同 cloud_audit.go 的紅線）。
//
// 為什麼「卡在」就等於「全到」：大卡切段送時，第一段（帶 block）**最後送**，block 是整張卡的「提交標記」
// （cardslice.go 檔頭）。block 在 ⇒ 各段都送完了；block 不在 ⇒ 這張卡沒送完。
//
// 限制（誠實列出）：判準是「這個頁名在雲端有現役 block」，不比內文。檔案內容改過、新版還沒送完、
// 而雲端留著舊版的卡時，這裡會判成「在」。那個情境走的是「內容變更」路徑（Scan 產生事件、章被重算），
// 不會停在 stalled 清單上，所以這裡不處理。
package collector

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// reconRecheckInterval＝同一份停工檔多久重對一次（人按「立刻同步」時一律重對）。
const reconRecheckInterval = 30 * time.Minute

// reconBatch＝單輪每個資料夾最多對幾份停工檔（每份要問幾張卡，不能一輪湧完）。
const reconBatch = 5

// probeCloudPage 可在測試中替換。回 present／ok（ok=false＝這次沒查成，不准當成「沒有」）。
var probeCloudPage = cloudPagePresent

// cloudPagePresent 問雲端「這份檔的這個頁名，有沒有現役 block」。判準與 cloudCardPresent 同一把尺
// （含「全是 deprecated＝不在」「答不完＝不知道」），差別只在多帶 page_name 把同一份原稿的
// 文件卡與各概念卡分開（它們共用 source `kb://<原稿路徑>#0`）。
func cloudPagePresent(cfg *DirectConfig, library, relPath, pageName string) (present bool, ok bool, err error) {
	base := strings.TrimSuffix(cfg.CypherURL, "/")
	if base == "" || strings.TrimSpace(cfg.APIKey) == "" {
		return false, false, fmt.Errorf("沒有雲端連線資訊（cypher_url／api_key 是空的）")
	}
	seen := 0
	for page := 0; page < cloudAuditMaxPages; page++ {
		q := url.Values{}
		q.Set("source", "kb://"+relPath+"#0")
		q.Set("page_name", pageName)
		q.Set("template", "block")
		q.Set("limit", fmt.Sprint(cloudAuditPageSize))
		q.Set("offset", fmt.Sprint(page*cloudAuditPageSize))
		if strings.TrimSpace(library) != "" {
			q.Set("library", library)
		}
		entries, total, perr := fetchBlocksQuery(cfg, base, q)
		if perr != nil {
			return false, false, perr
		}
		if total == 0 {
			return false, true, nil
		}
		if len(entries) == 0 {
			return false, false, fmt.Errorf("雲端說有 %d 列、卻沒有回 entries，看不出是否現役", total)
		}
		for _, e := range entries {
			if !e.deprecated() {
				return true, true, nil
			}
		}
		seen += len(entries)
		if seen >= total {
			return false, true, nil
		}
	}
	return false, false, fmt.Errorf("同一個頁名有超過 %d 列、前 %d 列都是已下架，答不出是否還有現役", seen, seen)
}

// FileRecon＝一份檔對帳的結果。
type FileRecon struct {
	Expected []string // 本機有、而且應該上雲的卡（頁名）
	Missing  []string // 其中雲端沒有的
	Unknown  bool     // 沒查成（問不到）或本機沒卡可比 ⇒ 不下任何結論
	Err      string
}

// Complete＝逐張對過、全到。
func (r FileRecon) Complete() bool { return !r.Unknown && len(r.Expected) > 0 && len(r.Missing) == 0 }

// expectedCloudCards＝這份原稿「依本機現況，雲端應該有」的卡（頁名）。
// 文件卡（hub）一定上雲，頁名跟著原稿；概念卡只有走過續讀的大檔才上雲（見 docWentThroughResumable），頁名是卡檔名。
// 本機卡檔不存在的不列（沒有東西可比）。
func expectedCloudCards(absRoot, relPath string) []string {
	rels := WikiDocCardRels(absRoot, relPath)
	if len(rels) == 0 {
		return nil
	}
	exists := func(rel string) bool {
		_, err := os.Stat(filepath.Join(absRoot, filepath.FromSlash(rel)))
		return err == nil
	}
	if !exists(rels[0]) {
		return nil
	}
	out := []string{pageNameOf(relPath)}
	if docWentThroughResumable(absRoot, relPath) {
		for _, r := range rels[1:] {
			if exists(r) {
				out = append(out, pageNameOf(r))
			}
		}
	}
	return out
}

// reconcileFile 逐張對一份檔。
func reconcileFile(cfg *DirectConfig, absRoot, relPath string) FileRecon {
	exp := expectedCloudCards(absRoot, relPath)
	if len(exp) == 0 {
		return FileRecon{Unknown: true, Err: "本機找不到這份檔的卡，沒有東西可以對"}
	}
	lib := cfg.libraryFor(absRoot)
	r := FileRecon{Expected: exp}
	for _, pn := range exp {
		present, ok, err := probeCloudPage(cfg, lib, relPath, pn)
		if !ok {
			r.Unknown, r.Missing = true, nil
			if err != nil {
				r.Err = err.Error()
			}
			return r
		}
		if !present {
			r.Missing = append(r.Missing, pn)
		}
	}
	sort.Strings(r.Missing)
	return r
}

// reconResult＝一輪對帳的結果，給呼叫端組人話。
type reconResult struct {
	Checked  int // 這輪對了幾份
	Complete int // 其中雲端全到、已蓋章（不再算停工）
	Missing  int // 其中雲端缺卡、已排進續送
	Err      string
}

// reconcileStalledCards 對一個監看根裡「已被當成停工」的檔跑一輪逐張對帳（改 m，不落盤——呼叫端 saveManifest）。
// 回 nil＝這輪沒有要對的。
//
// 🔴 只動帳本、不動使用者的檔、不動雲端：
//   - 全到 ⇒ MarkIngestedBy（蓋章＋清失敗病歷）；
//   - 缺 ⇒ 記缺哪張，並把失敗次數退到「再試一次」的位置、退避歸零，下一輪走既有的送件路續送。
//     續送一天最多排一次（沿用 cloudAuditRepairGrace 與 CloudMissingAt）——再撞還是缺，就留在停工清單裡
//     照實報「缺這幾張」，不會變成每輪重送、燒額度的迴圈。
//   - 問不到 ⇒ 不動任何欄位（連 ReconCheckedAt 都不記，下一輪再問；但一輪只問一次，見 reconBatch 與 gate）。
func reconcileStalledCards(cfg *DirectConfig, absRoot string, m *Manifest, dryRun bool, now time.Time) *reconResult {
	if dryRun {
		return nil
	}
	nowUnix := now.Unix()
	recheck := int64(reconRecheckInterval.Seconds())
	var cands []string
	for p, e := range m.Entries {
		if !stalledEntry(e) {
			continue
		}
		if !cfg.ForceSync && e.ReconCheckedAt > 0 && nowUnix-e.ReconCheckedAt < recheck {
			continue
		}
		cands = append(cands, p)
	}
	if len(cands) == 0 {
		return nil
	}
	sort.Slice(cands, func(i, j int) bool {
		ai, aj := m.Entries[cands[i]].ReconCheckedAt, m.Entries[cands[j]].ReconCheckedAt
		if ai != aj {
			return ai < aj
		}
		return cands[i] < cands[j]
	})
	if len(cands) > reconBatch {
		cands = cands[:reconBatch]
	}
	res := &reconResult{}
	grace := int64(cloudAuditRepairGrace.Seconds())
	for _, p := range cands {
		e := m.Entries[p]
		if e == nil {
			continue
		}
		r := reconcileFile(cfg, absRoot, p)
		if r.Unknown {
			if r.Err != "" {
				res.Err = r.Err
			}
			// 本機沒卡可比：記下「對過了」免得每輪重問；連不上雲端：不記，下一輪再問，但整批停手。
			if len(r.Expected) == 0 {
				e.ReconCheckedAt = nowUnix
				continue
			}
			break
		}
		res.Checked++
		e.ReconCheckedAt = nowUnix
		if r.Complete() {
			hash := e.ContentHash
			ex := e.ExtractedBy
			m.MarkIngestedBy(p, hash, nowUnix, ex)
			e.ReconMissing = nil
			res.Complete++
			continue
		}
		e.ReconMissing = r.Missing
		res.Missing++
		if e.CloudMissingAt == 0 || nowUnix-e.CloudMissingAt >= grace {
			e.CloudMissingAt = nowUnix
			e.FailCount = MaxFailBeforeSkip - 1
			e.NextRetry = 0
		}
	}
	if res.Checked == 0 && res.Err == "" {
		return nil
	}
	return res
}

// ReconNote＝回報文字裡「對帳結果」那一行（只有卡的頁名，沒有文件內容）。
func ReconNote(files []StalledFile) string {
	reconciled, unknown := 0, 0
	missing := map[string]bool{}
	for _, f := range files {
		if !f.Reconciled {
			unknown++
			continue
		}
		reconciled++
		for _, n := range f.Missing {
			missing[n] = true
		}
	}
	if reconciled == 0 {
		return "還沒能跟雲端逐張對帳（讀不到雲端，或本機沒有可比的卡）"
	}
	var names []string
	for n := range missing {
		names = append(names, n)
	}
	sort.Strings(names)
	s := fmt.Sprintf("已逐張對過 %d 份：", reconciled)
	if len(names) == 0 {
		s += "雲端的卡都在（只是這份檔的送出一直沒有回應）"
	} else {
		s += "雲端缺這幾張卡：" + strings.Join(names, "、")
	}
	if unknown > 0 {
		s += fmt.Sprintf("；另有 %d 份還沒對到", unknown)
	}
	return s
}
