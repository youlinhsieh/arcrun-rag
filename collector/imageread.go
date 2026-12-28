// imageread.go — 讀圖：掃描頁、圖片表、圖表、照片，寫入時送雲端多模態模型讀一次、存成文字
// （inkstone/arcrun-rag#251，leo 2026-10-10 改裁「要做」）。
//
// 鐵律：
//   - 讀一次、存成文字（附 PDF 頁碼），查詢時不重讀。
//   - 桌面小幫手不持有任何 LLM 金鑰：圖畫好後送自己雲端的 /portal/daemon/read-image，
//     用哪個模型由雲端決定（Arcrun#300）；這裡只說「第一次讀」或「核對讀」（pass）。
//   - 數字表直接採信不行（c18787 實測最準的模型也會錯一個字）：同一頁讀兩次（兩個不同模型），
//     數字對不上就標「需人工確認」，不靜默入庫。
//   - 舊雲端沒有這條 route（404）⇒ 退回改動前的行為（說明讀不到），不讓萃取失敗。
package collector

import (
	"arcrun-rag/pdftext"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
)

// maxImageReadPages：一個檔單次最多讀幾頁圖。以每頁約 US$0.0013 計，60 頁約 US$0.16（核對讀再 ×2）。
// 超過的頁在文件卡明講沒讀，不是靜默漏掉。
const maxImageReadPages = pdftext.MaxImageReadPages

// 讀圖的兩個 pass 名（雲端依此選不同模型，雲端的對照見 Arcrun#300）。
const (
	ImagePassPrimary = "primary"
	ImagePassCheck   = "check"
)

// ErrImageReadUnsupported：雲端還沒有讀圖入口（舊版）。
var ErrImageReadUnsupported = errors.New("你的知識庫還不支援讀圖，請到 portal 按「立即更新」")

// ImageReadRequest 是對雲端的一次讀圖請求。
type ImageReadRequest struct {
	PageName string
	Page     int // PDF 頁序，1 起算
	Caption  string
	Pass     string
	PNG      []byte
	// Kind：這頁預期是什麼（目前只有 ImageKindTable＝圖片表）。雲端可據此要求「照列照欄讀成表格」；舊雲端不認得就忽略。
	Kind string
}

// ImageKindTable：這頁是貼成圖片的表（截圖表）——請讀成列欄結構（Markdown 表格），不是一段文字。
const ImageKindTable = "table"

// ImageReader 讀一頁圖，回文字。測試用假的，正式走 cloudImageReader。
type ImageReader func(ImageReadRequest) (string, error)

// 讀圖結果的型別住在 pdftext（雲端零件與小幫手共用同一份 PDF 轉檔原始碼，見 collector/pdftext）。
type ImagePageRead = pdftext.ImagePageRead

type ImageReadResult = pdftext.ImageReadResult

var numTokenRe = regexp.MustCompile(`[0-9０-９]+(?:[.．,，][0-9０-９]+)*`)

// numberSet 取出一段文字裡所有數字（去千分位、轉半形；單一位數略過——頁碼、註記常見，噪音大）。
func numberSet(s string) map[string]bool {
	out := map[string]bool{}
	for _, m := range numTokenRe.FindAllString(s, -1) {
		m = strings.NewReplacer("，", "", ",", "", "．", ".").Replace(m)
		var b strings.Builder
		for _, r := range m {
			if r >= '０' && r <= '９' {
				r = r - '０' + '0'
			}
			b.WriteRune(r)
		}
		m = b.String()
		if len(m) >= 2 {
			out[m] = true
		}
	}
	return out
}

// numberDiff 回兩次讀取數字集合的對稱差（排序、最多 8 個）。空＝一致。
func numberDiff(a, b string) []string {
	sa, sb := numberSet(a), numberSet(b)
	var d []string
	for k := range sa {
		if !sb[k] {
			d = append(d, k)
		}
	}
	for k := range sb {
		if !sa[k] {
			d = append(d, k)
		}
	}
	sort.Strings(d)
	if len(d) > 8 {
		d = d[:8]
	}
	return d
}

// textSimilarity：兩次讀取的字（去空白與標記符號）以相鄰兩字為單位的重疊比例（0–1）。
// 數字對得上但字差很多（例：姓名讀成不同的人）時，數字比對抓不到，用它補一道。
func textSimilarity(a, b string) float64 {
	grams := func(s string) map[string]bool {
		var rs []rune
		for _, r := range s {
			if unicode.IsLetter(r) || unicode.IsDigit(r) {
				rs = append(rs, r)
			}
		}
		m := map[string]bool{}
		for i := 0; i+1 < len(rs); i++ {
			m[string(rs[i:i+2])] = true
		}
		return m
	}
	ga, gb := grams(a), grams(b)
	if len(ga) == 0 || len(gb) == 0 {
		return 0
	}
	inter := 0
	for k := range ga {
		if gb[k] {
			inter++
		}
	}
	small := len(ga)
	if len(gb) < small {
		small = len(gb)
	}
	return float64(inter) / float64(small)
}

// minTextSimilarity：低於這個比例就視為兩次讀到的不是同一份內容。
const minTextSimilarity = 0.6

// trimRepetition 偵測模型「重複亂轉」（同一小段字無限重複直到用完字數上限，c18787 後的實測：
// mistral-small-3.1 讀勾選框很多的掃描表單時，同一頁會出現幾千個「吸 [ ]」）。
// 一行裡某個 1–12 字的單位連續重複 ≥ 6 次 ⇒ 從重複開始處截斷（保留一個單位）並回報 true。
func trimRepetition(s string) (string, bool) {
	const minRepeats = 6
	lines := strings.Split(s, "\n")
	hit := false
	for li, ln := range lines {
		r := []rune(ln)
		if len(r) < minRepeats {
			continue
		}
		for p := 1; p <= 12 && !hit; p++ {
			run := 0
			for i := p; i < len(r); i++ {
				if r[i] == r[i-p] {
					run++
					if run >= p*(minRepeats-1) {
						start := i - run + 1 - p // 重複區起點（含第一個單位之前）
						if start < 0 {
							start = 0
						}
						lines[li] = string(r[:start+p])
						hit = true
						break
					}
				} else {
					run = 0
				}
			}
		}
		if hit {
			return strings.Join(lines[:li+1], "\n"), true
		}
	}
	return s, false
}

// imageReadOpts：一輪讀圖的選項。
//
//	IsCached：這張圖（PNG）的讀圖結果本機已有。已有的不花額度、不佔這輪的「新讀」名額，
//	          所以長檔每一輪都往前推進，不會每輪都卡在同樣的前 60 頁（inkstone/arcrun-rag#444）。
//	Budget：這輪最多「新讀」幾頁（0＝預設 maxImageReadPages）。
type imageReadOpts struct {
	IsCached func(png []byte) bool
	Budget   int
	// Deadline：這一輪讀圖階段的總時限（0＝預設 imageReadPhaseLimit）。到時還沒讀的頁列入 Skipped，
	// 下一輪從快取接著讀；不讓一份檔把整輪卡住（inkstone/arcrun-rag#487）。
	Deadline time.Duration
	// NoDeadline：連地端時不套雲端的總時限（inkstone/arcrun-rag#458，leo 2026-12-24）。
	NoDeadline bool
}

// imageReadPhaseLimit：讀圖階段（畫圖＋每頁雲端讀圖）一輪的總時限。
const imageReadPhaseLimit = 5 * time.Minute

// readPDFImages 把 pages（PDF 頁序）逐頁畫圖、讀兩次、比對。
// 雲端不支援讀圖（ErrImageReadUnsupported）⇒ 回 (nil, 該錯誤)，呼叫端退回舊行為。
func readPDFImages(data []byte, rep *PDFReadReport, pageName string, rd ImageReader) (*ImageReadResult, error) {
	return readPDFImagesOpts(data, rep, pageName, rd, imageReadOpts{})
}

// readPDFImagesOpts＝readPDFImages，多一份「這輪的新讀名額」與「哪些圖已讀過」。
//
// 以前一個檔最多讀 60 頁、其餘永遠略過（NRI 240 頁報告 72 頁圖只讀到 60，且下一輪還是同樣那 60 頁）。
// 現在名額只算「新讀」的頁：讀過的頁（本機快取有）不佔名額，名額用完剩下的頁列入 Skipped，
// 呼叫端（extractWithWorkersAI）據此回「還沒讀完」，下一輪從快取接著讀、一輪比一輪多，直到全部讀完。
func readPDFImagesOpts(data []byte, rep *PDFReadReport, pageName string, rd ImageReader, o imageReadOpts) (*ImageReadResult, error) {
	if rep == nil || len(rep.ImagePageNums) == 0 {
		return nil, nil
	}
	budget := o.Budget
	if budget <= 0 {
		budget = maxImageReadPages
	}
	res := &ImageReadResult{Failed: map[int]error{}}
	// 圖片表所在頁優先讀（名額不夠時，先讀的是數字表，被往後排的是圖表／照片）。
	tablePage := map[int]bool{}
	for _, t := range rep.ImageTables {
		tablePage[t.Page] = true
	}
	var first, rest []int
	for _, p := range rep.ImagePageNums {
		if tablePage[p] {
			first = append(first, p)
		} else {
			rest = append(rest, p)
		}
	}
	ordered := append(first, rest...)
	// 整份都是圖（掃描檔）⇒ 每頁都當要確認的內容；否則只有圖片表讀兩次，圖表與照片讀一次。
	wholeScan := rep.Pages > 0 && len(rep.ImagePageNums) >= rep.Pages
	caps := map[int]string{}
	for _, t := range rep.ImageTables {
		if caps[t.Page] == "" {
			caps[t.Page] = t.Caption
		} else {
			caps[t.Page] += "；" + t.Caption
		}
	}
	limit := o.Deadline
	if limit <= 0 {
		limit = imageReadPhaseLimit
	}
	phaseEnd := time.Now().Add(limit)
	if o.NoDeadline {
		phaseEnd = time.Now().AddDate(10, 0, 0) // 地端：沒有總時限（只剩每輪名額）
		evLog("檔 %s：讀圖階段開始（%d 頁含大圖，本輪最多新讀 %d 頁、連地端：不設總時限）", pageName, len(ordered), budget)
	} else {
		evLog("檔 %s：讀圖階段開始（%d 頁含大圖，本輪最多新讀 %d 頁、總時限 %v）", pageName, len(ordered), budget, limit)
	}
	newReads := 0
	// 分批畫圖（一批最多 maxImageReadPages 張）：長檔不必一次把所有頁的 PNG 放進記憶體。
	for start := 0; start < len(ordered); start += maxImageReadPages {
		end := start + maxImageReadPages
		if end > len(ordered) {
			end = len(ordered)
		}
		batch := ordered[start:end]
		t0 := time.Now()
		evLog("檔 %s：開始把第 %d–%d 頁畫成圖（%d dpi）", pageName, batch[0], batch[len(batch)-1], imageReadDPI)
		pngs, rfail, err := renderPDFPagesPNG(data, batch, imageReadDPI)
		if err != nil {
			evLog("檔 %s：畫圖失敗（%v 後）：%s", pageName, time.Since(t0).Round(time.Millisecond), evErr(err))
			return nil, err
		}
		evLog("檔 %s：畫圖完成，%d 頁成功、%d 頁失敗，花 %v", pageName, len(pngs), len(rfail), time.Since(t0).Round(time.Millisecond))
		for p, e := range rfail {
			res.Failed[p] = e
		}
		for _, p := range batch {
			png, ok := pngs[p]
			if !ok {
				continue
			}
			if o.IsCached == nil || !o.IsCached(png) {
				if newReads >= budget || time.Now().After(phaseEnd) {
					res.Skipped = append(res.Skipped, p)
					evLog("檔 %s：第 %d 頁這一輪不讀（名額或時限用完），留到下一輪", pageName, p)
					continue
				}
				newReads++
			}
			req := ImageReadRequest{PageName: pageName, Page: p, Caption: caps[p], Pass: ImagePassPrimary, PNG: png}
			if tablePage[p] {
				req.Kind = ImageKindTable
			}
			evLog("檔 %s：第 %d 頁開始讀圖（第一次辨識）", pageName, p)
			tRead := time.Now()
			a, err := readOnceMore(rd, req)
			if errors.Is(err, ErrImageReadUnsupported) {
				return nil, err
			}
			if err != nil {
				evLog("檔 %s：第 %d 頁讀圖失敗，花 %v：%s", pageName, p, time.Since(tRead).Round(time.Millisecond), evErr(err))
				res.Failed[p] = err
				continue
			}
			evLog("檔 %s：第 %d 頁第一次辨識完成，花 %v，%d 字", pageName, p, time.Since(tRead).Round(time.Millisecond), len([]rune(a)))
			a, loopA := trimRepetition(a)
			if strings.TrimSpace(a) == "" {
				continue // 該頁沒有可讀的字（純照片等）
			}
			if !wholeScan && !tablePage[p] {
				// 圖表、照片：讀一次就收（總管 c18860 裁示，成本減半）；不做兩次核對。
				res.Reads = append(res.Reads, ImagePageRead{Page: p, Text: strings.TrimSpace(a), Caption: caps[p], Flagged: loopA, Diff: loopNote(loopA)})
				continue
			}
			req.Pass = ImagePassCheck
			evLog("檔 %s：第 %d 頁開始核對辨識（第二次）", pageName, p)
			tCheck := time.Now()
			b, err := readOnceMore(rd, req)
			if errors.Is(err, ErrImageReadUnsupported) {
				return nil, err
			}
			evLog("檔 %s：第 %d 頁核對辨識結束，花 %v，結果：%s", pageName, p, time.Since(tCheck).Round(time.Millisecond), evErr(err))
			pr := ImagePageRead{Page: p, Text: strings.TrimSpace(a), Caption: caps[p]}
			b, loopB := trimRepetition(b)
			if err != nil {
				// 核對讀失敗＝沒有核對過 ⇒ 一樣標需人工確認，不當成已確認
				pr.Flagged = true
				pr.Diff = []string{"（核對讀取失敗）"}
			} else if d := numberDiff(a, b); len(d) > 0 {
				pr.Flagged = true
				pr.Diff = d
			}
			if err == nil && textSimilarity(a, b) < minTextSimilarity {
				pr.Flagged = true
				pr.Diff = append(pr.Diff, "（兩次辨識的文字差異很大）")
			}
			if loopA || loopB {
				// 模型重複亂轉：已從重複處截斷，後半頁可能沒讀到 ⇒ 不當成已確認
				pr.Flagged = true
				pr.Diff = append(pr.Diff, "（辨識途中重複亂轉，已截斷，後面的內容可能沒讀到）")
			}
			res.Reads = append(res.Reads, pr)
		}
	}
	sort.Slice(res.Reads, func(i, j int) bool { return res.Reads[i].Page < res.Reads[j].Page })
	sort.Ints(res.Skipped)
	return res, nil
}

// ── 雲端呼叫 ──

// workersAIReadImageURL＝讀圖端點，與萃取同一族。
func workersAIReadImageURL(cypherURL string) string {
	return strings.TrimSuffix(strings.TrimSpace(cypherURL), "/") + "/portal/daemon/read-image"
}

// cloudImageReader 回傳打自己雲端 /portal/daemon/read-image 的 ImageReader。
// 契約（暫定，以 Arcrun#300 交件為準）：
//
//	POST {page_name, page, caption, pass, mime:"image/png", image_base64}
//	→ {success, output, model}
func cloudImageReader(client *http.Client, url, apiKey string) ImageReader {
	return func(r ImageReadRequest) (string, error) {
		body, _ := json.Marshal(map[string]any{
			"page_name":    r.PageName,
			"page":         r.Page,
			"caption":      r.Caption,
			"kind":         r.Kind,
			"pass":         r.Pass,
			"mime":         "image/png",
			"image_base64": base64.StdEncoding.EncodeToString(r.PNG),
		})
		req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json")
		SetCypherAuth(req, apiKey)
		resp, err := client.Do(req)
		if err != nil {
			return "", cloudCallErr(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		if resp.StatusCode == http.StatusNotFound {
			return "", ErrImageReadUnsupported
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return "", fmt.Errorf("雲端讀圖失敗（HTTP %d）：%.200s", resp.StatusCode, string(b))
		}
		var parsed struct {
			Success bool   `json:"success"`
			Output  string `json:"output"`
			Error   string `json:"error"`
		}
		if err := json.Unmarshal(b, &parsed); err != nil {
			return "", fmt.Errorf("雲端讀圖回應解析失敗：%w", err)
		}
		if !parsed.Success {
			return "", fmt.Errorf("雲端讀圖失敗：%s", parsed.Error)
		}
		return parsed.Output, nil
	}
}

var imageReadHTTP = &http.Client{Timeout: 120 * time.Second}

// readOnceMore：讀圖失敗（逾時、5xx）再試一次。真雲端實測：NRI 第 38 頁（約 40 列合併格的大表）
// 有一次整頁「讀取失敗」，同一頁重打就讀得出來（inkstone/arcrun-rag#251 c18845）。
// 「雲端不支援讀圖」不重試。
func readOnceMore(rd ImageReader, req ImageReadRequest) (string, error) {
	out, err := rd(req)
	if err != nil && !errors.Is(err, ErrImageReadUnsupported) {
		return rd(req)
	}
	return out, err
}

// shortReason：讀不到的頁在文件卡上講原因，只留一行短句（雲端錯誤全文可能很長）。

// imageCacheHas 回傳「這張圖的讀圖結果本機是否已有」的探測（cachedImageReader 同一把鍵：圖內容＋primary）。
func imageCacheHas(dir string) func(png []byte) bool {
	return func(png []byte) bool {
		sum := sha256.Sum256(png)
		_, err := os.Stat(filepath.Join(dir, hex.EncodeToString(sum[:16])+"-"+ImagePassPrimary+".txt"))
		return err == nil
	}
}

// cachedImageReader 把讀圖結果存在本機（dir 底下，以圖片內容＋pass 為鍵），同一張圖不重讀。
// 為什麼要有：大檔走「分段、每天接著讀」，每次接著讀都會重新轉檔、重新讀圖；
// 模型每次讀出來的字不完全一樣 ⇒ 原稿指紋變 ⇒ 書籤作廢、整份重來，而且再花一次讀圖費。
// 只存成功的結果；失敗不存（下次還會再試）。
func cachedImageReader(dir string, rd ImageReader) ImageReader {
	return func(r ImageReadRequest) (string, error) {
		sum := sha256.Sum256(r.PNG)
		path := filepath.Join(dir, hex.EncodeToString(sum[:16])+"-"+r.Pass+".txt")
		if b, err := os.ReadFile(path); err == nil {
			return string(b), nil
		}
		out, err := rd(r)
		if err == nil {
			if os.MkdirAll(dir, 0o755) == nil {
				_ = os.WriteFile(path, []byte(out), 0o644)
			}
		}
		return out, err
	}
}

func loopNote(loop bool) []string {
	if !loop {
		return nil
	}
	return []string{"（辨識途中重複亂轉，已截斷，後面的內容可能沒讀到）"}
}
