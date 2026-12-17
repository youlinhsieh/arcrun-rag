// progress.go — 「你有幾份、我做完幾份、卡住的是哪幾類」（2026-08-08，Evan 封測 + leo 重新定形）。
//
// 🔴 這一層同時服務兩件事，所以獨立成檔：
//
//	t210 首頁統計（使用者每天看的）
//	t213 診斷檔（出事時唯一能拿到的東西）
//
// 兩邊必須是**同一組數字**——不然又會出現「畫面說 20、檔案說別的」。
//
// ── 為什麼要有分母 ────────────────────────────────────────────────────────
// leo 轉述 Evan：「我有 9000 個檔，雲端只有 101 張卡，畫面卻說『20 份沒送進知識庫』
// ——這幾個數字到底是怎麼回事？是壞了嗎？還是繼續在跑？」
// 病根：首頁每個數字都是**本輪**的（單輪上限 25 筆），使用者問的是**總量**的。
// 兩者永遠對不起來 ⇒ 他無法判斷「還在跑」還是「壞了」＝會不會來找客服的分水嶺。
//
// ── 為什麼是分類而不是逐檔 ────────────────────────────────────────────────
// leo 2026-08-08：「**我不要枚舉每個檔案可能的問題和解法，應該是統計的**，
// 因為客戶的可能性太多了，以後會花很多力氣去想為什麼不能支援」
// ⇒ 分類**收斂且窮舉得完**，多出來的一律進「其他」。畫面不解釋、不給解法，
//
//	細節去 Docs FAQ。這取代 08-06 那套逐檔白話翻譯（humanizeFailure）。
package collector

import "strings"

// SyncProgress＝總量進度。**單位一律是「份檔案」**（使用者丟進資料夾的東西）。
//
// 🔴 單位為什麼不是「張知識卡」（leo 原稿寫的）：地端**算不出**待同步幾張卡——
// 還沒萃取的檔不知道會生出幾張。卡數只有雲端知道。而 leo 最初的痛點原話
// （「他的原檔 9000⋯⋯送到雲端 101/9000」）本來就是檔案單位。
// ⇒ 同一行內單位一致，數字才加得起來；卡與關聯另起一行當成果展示。
//
// 不變式：Total == Done + Pending + Stuck + Unreadable（t210 驗法①，測試守著）
type SyncProgress struct {
	Total      int `json:"total"`      // 看守的資料夾裡，我認得的檔案總數
	Done       int `json:"done"`       // 已送進知識庫且內容沒再變過
	Pending    int `json:"pending"`    // 還沒送，會自動接著做（含退避等待中的）
	Stuck      int `json:"stuck"`      // 連續失敗達上限、已暫停自動重試——**不會自己好**
	Unreadable int `json:"unreadable"` // 格式讀不了，根本沒進 manifest（由呼叫端補進來）
	// Failing＝Pending 裡「最近一次已經送失敗過、正在退避等重試」的份數
	// （`inkstone/arcrun-rag#159`）。**它是 Pending 的子集合，不進不變式**——
	// 加總永遠只算 Total == Done+Pending+Stuck+Unreadable。
	//
	// 🔴 為什麼要分出來：Pending 同時裝著兩種完全不同的處境——「還沒輪到」與
	// 「一直送不上去」。混在一起時畫面只能講「同步中」，而 2026-08-28 leo 桌面上
	// geek6688-test1 的 14 份**每一份都在失敗重試**（雲端回 HTTP 500 Too many
	// subrequests，fail_count 是 7 與 3），講「同步中」等於叫他等一件正在壞掉的事。
	// 分出來，畫面才判斷得出該不該示警（見 arcrun-app/folder_badge.go）。
	Failing int `json:"failing"`
	// NoText＝沒有文字層的掃描檔份數（c18750）：歸「不支援」，**不在 Total 裡**，只供 hover 說「另有幾份暫不收」。
	NoText int `json:"no_text,omitempty"`
	// StuckFix＝Stuck 裡「用戶自己做得到什麼就能好」的份數（檔案太大、讀不出字、格式不支援）。
	// 其餘的 Stuck（Stuck−StuckFix）是「我們沒有 FAQ 的新問題」，畫面給回報按鈕。子集合，不進不變式。
	StuckFix int `json:"stuck_fix,omitempty"`
	// StuckWhy＝StuckFix 裡最多的那一類的短標籤（≤6 字），畫面直接顯示。
	StuckWhy string `json:"stuck_why,omitempty"`
}

// Errors＝出錯的份數：只有「真的放棄了」的——停住（Stuck，重試用盡或明確拒收）＋讀不了（Unreadable）。
// 🔴 inkstone/arcrun-rag#428（leo 2026-12-09：「它的問題是沒失敗顯示失敗」）：
// 以前這裡還加上 Failing（排隊中、失敗過一次、正在退避等重試的）——結果改一個檔、第一次送沒成功，
// 畫面就紅字「出錯 1／失敗 1」，幾十秒後自己好了，用戶以為檔案壞掉。會自己再試的不是出錯，
// 它歸 Waiting（待上傳），並另用 Retrying() 給畫面一句「自動重試中」。
// 「!N」（狀態列、資料夾列、同步分頁）仍只准用這一個口徑（#246 c18681）。
func (p SyncProgress) Errors() int { return p.Stuck + p.Unreadable }

// Waiting＝待上傳的份數：還在排隊的全部（含失敗過、正在退避等下一輪的）。
// 與 Done、Errors 三者互斥，恆等式 Total == Done + Waiting + Errors。
func (p SyncProgress) Waiting() int { return p.Pending }

// Retrying＝Waiting 裡「失敗過、正等著自動重試」的份數（子集合，不進恆等式）。
// 畫面講「自動重試中」，不講「出錯」。
func (p SyncProgress) Retrying() int {
	if p.Failing > p.Pending {
		return p.Pending
	}
	return p.Failing
}

// FixableKind 回「用戶自己能處理」的問題短標籤；空字串＝我們沒有現成解法（要回報）。
// 標籤 ≤6 字（字數預算）。判斷字串都來自實撞的錯誤原文（見 collector.log）。
func FixableKind(lastError string) string {
	switch {
	// 🔴 「太大了」不再是用戶要修的事：#213 之後大檔分次讀＋書籤續讀，這句只剩舊版病歷（見 isLegacyTooBigText）。
	case strings.Contains(lastError, "轉檔失敗"):
		return LabelNoText
	case strings.Contains(lastError, "尚未支援的檔案格式") || strings.Contains(lastError, "不支援"):
		return LabelUnsupFmt
	}
	return ""
}

// Add 把另一個資料夾／帳號的進度累加進來——首頁與診斷檔講的都是總量。
func (p SyncProgress) Add(o SyncProgress) SyncProgress {
	return SyncProgress{
		Total:      p.Total + o.Total,
		Done:       p.Done + o.Done,
		Pending:    p.Pending + o.Pending,
		Stuck:      p.Stuck + o.Stuck,
		Unreadable: p.Unreadable + o.Unreadable,
		Failing:    p.Failing + o.Failing,
		NoText:     p.NoText + o.NoText,
		StuckFix:   p.StuckFix + o.StuckFix,
		StuckWhy:   firstNonEmptyWhy(p.StuckWhy, o.StuckWhy),
	}
}

// Progress 數這份 manifest 的現況。
// manifest 每輪由 Scan() 重建、涵蓋現況所有檔（scan.go 第 7 步「現況檔全數收錄」）
// ⇒ 這裡原地數就是對的，不必另外維護計數器（也就不會有「計數器漂掉」那類病）。
func (m *Manifest) Progress() SyncProgress {
	var p SyncProgress
	whyCount := map[string]int{}
	for _, e := range m.Entries {
		if e == nil {
			continue
		}
		// #240 c18620：同目錄同名不同格式的副本不是另一份原文件（用戶的一份文件只算一次），
		// 也不會被送——它不進分母，才不會永遠掛在「排隊」。
		if e.FormatDupOf != "" {
			continue
		}
		// #246 c18750：讀不出字的掃描檔＝不支援，不進分母、不進 !N（恆等式 Total＝Done+Pending+Stuck+Unreadable 照舊）。
		if e.IngestedHash != e.ContentHash && isNoTextText(e.LastError) {
			p.NoText++
			continue
		}
		p.Total++
		switch {
		case e.IngestedHash != "" && e.IngestedHash == e.ContentHash:
			p.Done++
		case isCardCollisionText(e.LastError):
			// #246 c18722：撞名由機器自己消歧，不是用戶的錯、不算出錯；舊版留下的病歷照排隊重試。
			p.Pending++
		case isLegacyTooBigText(e.LastError):
			// #246 c18745：舊版「檔太大、沒收」的病歷不是用戶的錯——排隊重來，走分次續讀。
			p.Pending++
		case isLocalNetworkText(e.LastError):
			// #201：上次只是這台電腦沒連上網路 ⇒ 會自己再試，是排隊中，不是卡住。
			p.Pending++
		case isSlowModelText(e.LastError):
			// #458：模型回得太慢＝還在整理中，不是卡住、也不是失敗（下一輪接著整理、等得更久）。
			p.Pending++
		case e.FailCount >= MaxFailBeforeSkip || (e.FailCount > 0 && FixableKind(e.LastError) != ""):
			// #240 c18620：「無法處理或刻意不處理」（檔案太大、讀不出字、卡位被佔、格式不支援）
			// 重試也不會好，第一次撞上就歸「!N」，不躺在排隊裡等一件不會發生的事。
			// 已經放棄自動重試的不能混在 Pending 裡假裝還在排隊——
			// 使用者會一直等一件永遠不會發生的事。
			p.Stuck++
			if k := FixableKind(e.LastError); k != "" {
				p.StuckFix++
				whyCount[k]++
			}
		default:
			p.Pending++
			if e.FailCount > 0 {
				// #159：還在排隊，但**已經失敗過**——退避等下一次重試。
				// 與 Pending 並存（子集合），不影響上面的不變式。
				p.Failing++
			}
		}
	}
	// #264：目錄卡沒上雲＝AI 走不到卡片，要像檔案一樣算一筆「!」（排隊中但失敗過，退避到點自動重送）。
	for _, f := range m.WikiIndexFails {
		if f == nil {
			continue
		}
		p.Total++
		p.Pending++
		p.Failing++
	}
	best := 0
	for k, n := range whyCount {
		if n > best || (n == best && k < p.StuckWhy) {
			best, p.StuckWhy = n, k
		}
	}
	return p
}

func firstNonEmptyWhy(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// ── 失敗分類（取代逐檔解釋）──────────────────────────────────────────────
//
// 🔴 收斂原則：這個清單**不准為每個新錯誤一直加**。認不出來的一律進 FailOther，
// 需要細節的人去 Docs FAQ 查。否則就會回到 leo 說的「花很多力氣去想為什麼不能支援」。
const (
	FailUnsupportedFormat = "格式不支援"
	FailQuotaExhausted    = "今天的 AI 額度用完了"
	// `inkstone/InkStoneCo#140` 條件③：雲端資料庫（D1）的每日額度是**另一件事**，
	// 不准跟上面那個講成同一句——AI 額度的出口是「換一個模型」，而換模型救不了資料庫。
	// 把它歸錯類，使用者就會去做一件不會有用的事，正是 `inkstone/arcrun-rag#197` 在治的歸錯因。
	FailCloudDBQuota = "雲端資料庫今天的額度用完了"
	// inkstone/arcrun-rag#458：知識庫（或它背後的 AI，例如地端 Lemonade）回得太慢、等到逾時、
	// 連線中途被切斷。這**不是額度**——2026-12-14 大前地端 17 份裡 15 份被講成「今天的 AI 額度用完了」，
	// 而那台根本不用 Workers AI、剎車也關了；用戶照著那句話去找額度，永遠找不到。
	// 措辭與 stalled.go StallReason 的 cloud_slow 同一句（兩個面板講同一件事要同一句話）。
	FailCloudSlow    = "知識庫回應太慢"
	FailNoTextInFile = "檔案讀不出文字"
	FailOther        = "其他"
)

// FailCategories 是分類的**固定順序**（畫面與診斷檔都照這個序，不隨 map 迭代跳動）。
var FailCategories = []string{FailUnsupportedFormat, FailQuotaExhausted, FailCloudDBQuota, FailCloudSlow, FailNoTextInFile, FailOther}

// ClassifyFailure 把 collector／雲端吐出的原始錯誤歸進上面四類。
//
// 判斷用的識別字全部來自實撞紀錄，不是猜的：
//   - `4006` / `neurons`：Cloudflare Workers AI 當日免費額度用完（leo 2026-08-06 從
//     Windows collector.log 挖出來的原文）
//   - `沒有可抽取的文字`：掃描成圖片的 PDF（同日第二例）
//   - `尚未支援的檔案格式`：白名單外的副檔名（G-6.2）
//   - 退避訊息會把上游真因接在「｜原因：」後面（direct.go retrySkipReason）
//     ⇒ 先看得到真因就照真因分類，看不到才落到「其他」
func ClassifyFailure(raw string) string {
	switch {
	// 🔴 必須排在 AI 額度那一格**之前**：我們給 D1 額度組的那幾句人話裡本來就有「額度」
	// 兩個字，順序一反過來就會被歸成 AI 額度 ⇒ 畫面叫使用者去換模型（見 FailCloudDBQuota）。
	case isD1QuotaText(raw):
		return FailCloudDBQuota
	// 先認**精確**的 AI 額度識別字（上游原文 4006／neurons、QuotaNotice 的「幫你整理了」）。
	// 2026-08-09（P8）：額度用完的檔，錯誤欄位存的是 QuotaNotice 三句話（quota.go Combined()），
	// 文案裡刻意沒有「4006」——「幫你整理了」是三句話裡最不會變動的一段（兩個分支都有）。
	case strings.Contains(raw, "neurons"), strings.Contains(raw, "4006"),
		strings.Contains(raw, "幫你整理了"):
		return FailQuotaExhausted
	// 🔴 #458：必須排在下面那個寬鬆的「額度」**之前**。以前這裡還用「會自動恢復」當額度識別字，
	// 而 stallguard 的逾時句結尾正是「稍後會自動恢復」、路由退避句裡有「雲端額度用光」
	// ⇒ 地端 AI 回得太慢全被講成「今天的 AI 額度用完了」。
	case isSlowModelText(raw), isCloudSlowText(raw):
		return FailCloudSlow
	case isRouteBackoffText(raw):
		return FailOther // 這條路連續失敗、暫停中：原因要看上游，不准猜成額度
	case strings.Contains(raw, "額度"):
		return FailQuotaExhausted
	case strings.Contains(raw, "沒有可抽取的文字"):
		return FailNoTextInFile
	case strings.Contains(raw, "尚未支援的檔案格式"), strings.Contains(raw, "不支援"):
		return FailUnsupportedFormat
	}
	return FailOther
}

// isCloudSlowText＝知識庫回得太慢／等到逾時／連線中途被切斷（#458）。
// 識別字取自 stallguard.go（record／strike）、cloudcallerr.go 與 Go net/http 的逾時原文，
// 與 stalled.go StallReason 的 cloud_slow、connection_cut 兩格同源。
func isCloudSlowText(raw string) bool {
	if strings.Contains(raw, "等了") && (strings.Contains(raw, "沒有回應") || strings.Contains(raw, "回得太慢")) {
		return true // stallguard：「「請雲端讀一份文件」等了 N 秒，知識庫「…」回得太慢／沒有回應；…稍後會自動恢復。」
	}
	for _, m := range []string{
		"回得太慢", "等不到回應", "件事都等不到回覆", // stallguard／cloudcallerr 的白話
		"連線在中途被切斷",                                                   // cloudcallerr（#330）
		"context deadline exceeded", "Client.Timeout", "i/o timeout", // Go 逾時原文
	} {
		if strings.Contains(raw, m) {
			return true
		}
	}
	return false
}

// isRouteBackoffText＝routebackoff.go 的「這條路連續失敗 N 次…先停…再試」暫停句。
func isRouteBackoffText(raw string) bool {
	return strings.Contains(raw, "這條路連續失敗")
}

// FailureBreakdown 是「無法同步 F 份」展開後的內容：只有分類與份數，**沒有檔名、沒有解法**。
// 用固定順序的 slice 而非 map——JSON 輸出穩定、畫面不會每次重排。
type FailureBreakdown struct {
	Total  int            `json:"total"`
	Groups []FailureGroup `json:"groups"`
}

// FailureGroup＝一類與它的份數。
type FailureGroup struct {
	Category string `json:"category"`
	Count    int    `json:"count"`
}

// BuildFailureBreakdown 把一批原始錯誤訊息歸類統計。
// 份數為 0 的分類不出現（沒事就別佔畫面，同 buildSkipped 的慣例）。
func BuildFailureBreakdown(rawErrors []string) FailureBreakdown {
	counts := map[string]int{}
	for _, raw := range rawErrors {
		counts[ClassifyFailure(raw)]++
	}
	b := FailureBreakdown{Total: len(rawErrors)}
	for _, cat := range FailCategories {
		if n := counts[cat]; n > 0 {
			b.Groups = append(b.Groups, FailureGroup{Category: cat, Count: n})
		}
	}
	return b
}
