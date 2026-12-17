// slowmodel.go — 模型回得慢不是失敗（inkstone/arcrun-rag#458）。
//
// 來由：大前地端把萃取 AI 設成自己內網的 Lemonade（Gemma-4-31B）。小幫手請 AI 整理
// 一份文件時寫死只等 90 秒（workersAIHTTP），整份文件常常超過 90 秒 ⇒ 每一發都
// 等到逾時、記成失敗、滿 8 次停工，畫面還講成「今天的 AI 額度用完了」。
//
// leo 2026-12-17 收成兩條驗收：
//
//	① 模型跑多久我們都能處理完，不會因為慢就失敗。
//	② 跑得慢的時候，客戶看得到時間花在哪、是誰在拖，才能找對的人解決。
//
// 這支檔管小幫手這一半：
//
//	· 等待時間跟著慢的次數加長（每慢一次加倍，上限 maxSlowWait）——不是寫死。
//	· 慢＝「處理中」：不加失敗次數、不排退避、不停工、不進失敗清單（manifest.MarkSlow）。
//	· 每一發都記下花了幾秒（ManifestEntry.LastTookSec），畫面與診斷檔講得出
//	  數字：成功花了幾秒、或這次等了幾秒還沒回（畫面畫成 ✓ N 秒／轉圈＋N 秒，不寫句子）。
//
// 治本（送出去、跑完再回報，不再有一條連線吊著）要動引擎，另開票處理。
package collector

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// slowModelMarker＝MarkSlow 寫進 LastError 的內部記號（不是給人看的字）。
//
// 🔴 leo 12-17：「成功就小勾，費時 N 秒，沒回也是顯示在等待⋯⋯不要寫一堆字，客觀顯示數字」
// ⇒ 這裡不放任何句子。畫面只拿 FileTiming 的數字畫「✓ N 秒」或「轉圈＋已等 N 秒」。
// 記號不可含「稍後會自動恢復」「額度」等字：那些是額度／斷路器的識別字。
const slowModelMarker = "slow_model"

// slowModelErr＝內部記號＋這次等了幾秒（只給程式判斷與診斷檔，不給畫面當字顯示）。
func slowModelErr(waitedSec int) string {
	if waitedSec < 0 {
		waitedSec = 0
	}
	return fmt.Sprintf("%s waited=%ds", slowModelMarker, waitedSec)
}

// isSlowModelText＝這段病歷是不是 MarkSlow 寫下的記號。
func isSlowModelText(raw string) bool {
	return strings.HasPrefix(raw, slowModelMarker)
}

// maxSlowWait＝一發萃取最多等多久。只用來擋「真的不回來」，不是表達「模型該多快」。
var maxSlowWait = 30 * time.Minute

// slowScaledTimeout＝這份檔已經慢過 slowTries 次，這一發要等多久：
// 每慢一次加倍，上限 maxSlowWait。slowTries＝0 時原樣回 base（行為與改版前一字不變）。
func slowScaledTimeout(base time.Duration, slowTries int) time.Duration {
	if base <= 0 || slowTries <= 0 {
		return base
	}
	d := base
	for i := 0; i < slowTries; i++ {
		d *= 2
		if d >= maxSlowWait {
			return maxSlowWait
		}
	}
	return d
}

// FileTiming＝一份檔最近一次萃取的時間帳（#458 ④）。
type FileTiming struct {
	Path    string `json:"path"`
	TookSec int    `json:"took_sec"`
	Done    bool   `json:"done"` // true＝成功（畫面：✓ N 秒）；false＝還在等（畫面：轉圈＋N 秒）
}

// maxFileTimingsListed＝status.json／診斷檔最多列幾份（慢的排前面）。
const maxFileTimingsListed = 50

// fileTimingsOf 從一份 manifest 現況撈出有時間帳的檔。
func fileTimingsOf(m *Manifest) []FileTiming {
	var out []FileTiming
	for p, e := range m.Entries {
		if e == nil || e.LastTookSec <= 0 {
			continue
		}
		ft := FileTiming{Path: p, TookSec: e.LastTookSec}
		if isSlowModelText(e.LastError) {
			// 還在等：Done＝false
		} else if e.IngestedHash != "" && e.IngestedHash == e.ContentHash {
			ft.Done = true
		} else {
			continue // 內容改過、還沒重送：舊的時間帳不代表現況
		}
		out = append(out, ft)
	}
	return out
}

// trimFileTimings＝慢的（還沒回的優先、再來是花最久的）排前面，最多 maxFileTimingsListed 份。
func trimFileTimings(in []FileTiming) []FileTiming {
	sort.SliceStable(in, func(i, j int) bool {
		if in[i].Done != in[j].Done {
			return !in[i].Done
		}
		if in[i].TookSec != in[j].TookSec {
			return in[i].TookSec > in[j].TookSec
		}
		return in[i].Path < in[j].Path
	})
	if len(in) > maxFileTimingsListed {
		in = in[:maxFileTimingsListed]
	}
	return in
}
