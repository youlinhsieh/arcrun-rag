// extract_adaptive.go — inkstone/arcrun-rag#487（0.18.150）：萃取逾時就把那一段對半切小再送，
// 並記住這個知識庫的模型上次撐得住多長，下一份檔直接從小段開始。
//
// 為什麼要有它（12-24 leo VM 實錄）：整份 7714 位元組送出去，雲端等了約 122 秒回 HTTP 502
// 「Workers AI 執行失敗：3046: Request timeout」，重試又原樣送同一份 7714，同樣 122 秒、同樣失敗，
// 之後每一輪都重複。同一份文件 6856 位元組那次 76.8 秒就回了。
// 所以：①逾時不准原樣重送，要切小；②切小之後撐得住的長度要記下來。
//
// 這個 122 秒不是我們設的：小幫手這端沒有逾時（保險 syncWaitCap 是 60 分鐘），
// 雲端引擎呼叫 Workers AI 時也沒有設逾時、只對 4007／4002 重試（Arcrun cypher-executor
// src/lib/extract-ai.ts `binding.run(model, payload)` 與 WORKERS_AI_MAX_ATTEMPTS）。
// 3046 是 Workers AI 自己丟出來、引擎原樣轉成 502 的（src/routes/portal.ts catch 區塊）。
package collector

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"arcrun-rag/collector/channel"
)

const (
	// extractMinChunkBytes：再怎麼切也不會小於這個長度（位元組）。
	extractMinChunkBytes = 1500
	// extractDefaultStartBytes：沒有記憶時每段的起始長度。0.18.148 的實錄是 6856 能過、7714 不能過，
	// 取 6000 留一點餘裕；之後由「逾時就切半並記下」自己收斂，沒有設定、沒有開關。
)

// extractDefaultStartBytes 是變數只為了讓測試能放大（見 cardslice_e2e_test.go）；正式程式不改它。
var extractDefaultStartBytes = 6000

var extractSizeMem = struct {
	sync.Mutex
	loaded bool
	m      map[string]int
}{m: map[string]int{}}

// extractSizePathOverride：測試用。
var extractSizePathOverride string

func extractSizePath() string {
	if extractSizePathOverride != "" {
		return extractSizePathOverride
	}
	if isTestBinary() {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, channel.Current().DataDirName, "extract-size.json")
}

func extractSizeLoadLocked() {
	if extractSizeMem.loaded {
		return
	}
	extractSizeMem.loaded = true
	p := extractSizePath()
	if p == "" {
		return
	}
	if data, err := os.ReadFile(p); err == nil {
		m := map[string]int{}
		if json.Unmarshal(data, &m) == nil {
			for k, v := range m {
				extractSizeMem.m[k] = v
			}
		}
	}
}

// extractStartBytes：這個知識庫（以萃取網址為鍵）下一份檔每段從多長開始。
func extractStartBytes(url string) int {
	extractSizeMem.Lock()
	defer extractSizeMem.Unlock()
	extractSizeLoadLocked()
	if v := extractSizeMem.m[url]; v >= extractMinChunkBytes && v < extractDefaultStartBytes {
		return v
	}
	return extractDefaultStartBytes
}

// rememberExtractSize：記下撐得住的長度（逾時後切半的那個長度）。只會往小記，
// 不會因為某一次小檔成功就把它拉大。
func rememberExtractSize(url string, n int) {
	if n < extractMinChunkBytes {
		n = extractMinChunkBytes
	}
	extractSizeMem.Lock()
	defer extractSizeMem.Unlock()
	extractSizeLoadLocked()
	if cur, ok := extractSizeMem.m[url]; ok && cur <= n {
		return
	}
	extractSizeMem.m[url] = n
	if p := extractSizePath(); p != "" {
		if data, err := json.Marshal(extractSizeMem.m); err == nil {
			_ = os.MkdirAll(filepath.Dir(p), 0o755)
			_ = os.WriteFile(p, data, 0o644)
		}
	}
}

// resetExtractSizeForTest：測試用。
func resetExtractSizeForTest() {
	extractSizeMem.Lock()
	extractSizeMem.m = map[string]int{}
	extractSizeMem.loaded = true
	extractSizeMem.Unlock()
}

// splitWorthy：這個錯是不是「這段太長、切小再送有機會過」的那一類。
// 逾時（3046／Request timeout）、閘道 502／504／524、連線被切斷。
// 額度用完、沒網路、金鑰錯、模型回的格式不對都不是——切小也不會好，照原本的路走。
func splitWorthy(err error) (string, bool) {
	if err == nil {
		return "", false
	}
	if isLocalNetworkErr(err) || isQuotaExhausted(err.Error()) {
		return "", false
	}
	var cut *cloudCutErr
	if errors.As(err, &cut) {
		return "雲端入口切斷連線", true
	}
	s := err.Error()
	low := strings.ToLower(s)
	switch {
	case isOutputBudgetErr(err):
		// #506／#495：模型把輸出額度想光，或這段超過它的 context——等再久、原樣再送都一樣，只有切小有機會。
		return "模型輸出額度用光或超過 context", true
	case strings.Contains(s, "3046") || strings.Contains(low, "request timeout"):
		return "模型逾時（3046）", true
	case strings.Contains(s, "HTTP 504") || strings.Contains(s, "HTTP 524"):
		return "閘道逾時（" + firstHTTP(s) + "）", true
	case strings.Contains(s, "HTTP 502"):
		return "雲端回 HTTP 502", true
	case strings.Contains(low, "connection reset") || strings.Contains(low, "unexpected eof") ||
		strings.Contains(low, "eof") || strings.Contains(low, "connection closed") || strings.Contains(low, "broken pipe"):
		return "連線中斷", true
	}
	return "", false
}

func firstHTTP(s string) string {
	if i := strings.Index(s, "HTTP "); i >= 0 {
		j := i + 5
		for j < len(s) && s[j] >= '0' && s[j] <= '9' {
			j++
		}
		return s[i:j]
	}
	return "HTTP"
}

// halveChunk 把一段文字對半切：優先切在最接近中點的換行，沒有換行才切在字元邊界。
// 兩半相接等於原文（逐位元組）。
func halveChunk(s string) (string, string) {
	mid := len(s) / 2
	best := -1
	for d := 0; d < len(s)/2; d++ {
		if i := mid + d; i < len(s)-1 && s[i] == '\n' {
			best = i + 1
			break
		}
		if i := mid - d; i > 0 && s[i] == '\n' {
			best = i + 1
			break
		}
	}
	// 換行離中點太遠（單行巨長）就直接在字元邊界切
	if best < 0 || best < len(s)/4 || best > len(s)*3/4 {
		best = mid
		for best > 0 && !utf8.RuneStart(s[best]) {
			best--
		}
	}
	return s[:best], s[best:]
}

// isOutputBudgetErr：這個錯是不是「這一段的內容把模型撐爆了」——輸出額度被思考吃光（引擎回 code=output_length，
// 舊引擎只回 502「AI 沒有回傳內容」／「沒有照契約回 JSON」），或這段超過模型的 context。
// 這類錯切小有機會好，切到最小還不行就只能跳過這一段（見 extract_resume.go）；
// 逾時、斷線不算：那是暫時的，之後還要再試，不能當成「這段讀不了」。
func isOutputBudgetErr(err error) bool {
	if err == nil {
		return false
	}
	s := err.Error()
	low := strings.ToLower(s)
	switch {
	case strings.Contains(s, "code=output_length"),
		strings.Contains(s, "沒有回傳內容"), strings.Contains(s, "沒有照契約"),
		strings.Contains(s, "萃取 JSON 解析失敗"),                   // #506：模型回的 JSON 壞掉，重問一次還壞才切小
		strings.Contains(s, "code=ai_output_not_json_object"), // 引擎修不好 JSON 的固定代碼（#506）
		strings.Contains(low, "finish_reason=length"):
		return true
	}
	return contextLimitFromErr(s) > 0 || isContextOverflowText(low)
}

var contextWords = []string{"context length", "context size", "context window", "n_ctx", "maximum context", "context_length_exceeded", "上下文長度", "超過 context"}

func isContextOverflowText(low string) bool {
	for _, w := range contextWords {
		if strings.Contains(low, w) {
			return true
		}
	}
	return false
}

var ctxNumRe = regexp.MustCompile(`(\d{3,7})\s*(?:tokens?|token)`)

// contextLimitFromErr：從「超過 context」類的錯誤文字裡讀出主機實際的 context（token）。讀不到回 0。
// llama.cpp／Lemonade／OpenAI 的說法不同（"available context size (8192 tokens)"、
// "maximum context length is 8192 tokens"），所以只認「context 字樣附近的數字＋tokens」。
func contextLimitFromErr(s string) int {
	low := strings.ToLower(s)
	if !isContextOverflowText(low) {
		return 0
	}
	best := 0
	for _, m := range ctxNumRe.FindAllStringSubmatch(low, -1) {
		n, _ := strconv.Atoi(m[1])
		// 錯誤文字常同時寫「你送了 N tokens」與「上限 M tokens」，上限是比較小的那個
		if n >= 256 && (best == 0 || n < best) {
			best = n
		}
	}
	return best
}

// bytesForContext：模型 context 為 ctxTokens 時，每段原文最多送多少位元組。
// 扣掉指示（約 1200 token）與要留給回答的長度（至少 1024 token、至少 1/4 context），
// 剩下的 token 以每 token 2 位元組估（中文 UTF-8 約每字 3 位元組、每字約 1.5 token，偏保守）。
// 結果夾在 [extractMinChunkBytes, extractDefaultStartBytes]：context 大不會把段拉長（段長由逾時機制收斂）。
func bytesForContext(ctxTokens int) int {
	reserve := ctxTokens / 4
	if reserve < 1024 {
		reserve = 1024
	}
	usable := ctxTokens - 1200 - reserve
	n := usable * 2
	if n < extractMinChunkBytes {
		n = extractMinChunkBytes
	}
	if n > extractDefaultStartBytes {
		n = extractDefaultStartBytes
	}
	return n
}

// rememberExtractContext：知道這個知識庫背後模型的實際 context（引擎回報的 context_tokens，或從錯誤文字讀到）
// ⇒ 記下對應的段長（只往小記）。ctxTokens<=0 ＝ 不知道，什麼都不記，維持保守的預設段長。
func rememberExtractContext(url string, ctxTokens int) {
	if ctxTokens <= 0 {
		return
	}
	rememberExtractSize(url, bytesForContext(ctxTokens))
}

// isJSONBrokenErr：模型有回、但回答的 JSON 語法壞掉（引擎修不好回固定代碼，或小幫手自己解析失敗）。
// #506 規格：這種先重問一次（同段原樣），同一種原因兩次都不行才切小——不能一壞就切，
// 段太大沒有證據；被截斷（output_length）不在此列，那種直接切小。
func isJSONBrokenErr(err error) bool {
	if err == nil {
		return false
	}
	s := err.Error()
	return strings.Contains(s, "萃取 JSON 解析失敗") ||
		strings.Contains(s, "code=ai_output_not_json_object") ||
		strings.Contains(s, "模型輸出裡找不到 JSON 物件")
}
