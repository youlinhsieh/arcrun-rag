// assess.go — 工頭的「派工前評估」（inkstone/arcrun-rag#444）。
//
// 以前：轉檔層只看副檔名就派抽取器，檔案裡有什麼（文字表、截圖表、掃描頁、很長）沒有人先看一眼、
// 更沒有留下紀錄——用戶問「那份報告的表有沒有讀進去」時，沒有東西可以查。
//
// 現在：轉檔讀完頁面觀察（buildPDFReport，機械、零 LLM）之後、派讀圖工班之前，工頭先做一份評估：
//
//	有哪幾頁是文字表（文字表工班已逐格還原）、哪幾頁是截圖表、哪幾頁是其他大圖、是不是整份掃描、
//	是不是長檔（要分幾輪讀）→ 據此決定派哪幾個工班、各讀哪幾頁。
//
// 評估結果寫在本機 `.wiki/.assessment/<頁名>.json`（同 `.wiki/.gitignore` 蓋住，不進雲端、不進版控），
// 讀圖每輪結束再更新「已讀／還沒讀／讀失敗（附原因）」，所以任何時候都查得到這份檔讀到哪。
// 這跟 #253／#251／#274／#279 是同一套機制（buildPDFReport → readPDFImages → 文件卡），只是把
// 「評估」從隱含在程式裡變成一份看得見的紀錄；沒有開第二條讀檔的路。
package collector

import (
	"arcrun-rag/pdftext"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// longPDFPages：頁數超過這個數就標「長檔」（讀圖要分輪、文字要分段）。
const longPDFPages = 60

// 工班名（給人看的，寫進評估紀錄）。
const (
	CrewTextTable  = "文字表工班"
	CrewImageTable = "截圖表工班"
	CrewImagePage  = "圖片頁工班"
	CrewScan       = "掃描頁工班"
	CrewLongRead   = "長檔續讀"
)

// ContentAssessment＝一份檔案派工前的內容評估，加上讀圖進度。
type ContentAssessment struct {
	File   string `json:"file"`
	Format string `json:"format"`
	Pages  int    `json:"pages"`

	TextTablePages    []int `json:"text_table_pages,omitempty"`    // 文字層還原出表的頁
	GarbledTablePages []int `json:"garbled_table_pages,omitempty"` // 看得出有表但字被拆碎、無法逐字抽取的頁
	ImageTablePages   []int `json:"image_table_pages,omitempty"`   // 截圖表所在頁
	OtherImagePages   []int `json:"other_image_pages,omitempty"`   // 其他大圖頁（圖表、照片、掃描頁）
	WholeScan         bool  `json:"whole_scan,omitempty"`          // 整份都是圖
	Long              bool  `json:"long,omitempty"`

	Crews []string `json:"crews"` // 這份檔派了哪幾個工班

	// 讀圖進度（readPDFImages 每輪結束更新）
	ImagePagesRead    []int          `json:"image_pages_read,omitempty"`
	ImagePagesPending []int          `json:"image_pages_pending,omitempty"` // 這輪名額用完、之後輪次接著讀
	ImagePagesFailed  map[int]string `json:"image_pages_failed,omitempty"`  // 頁→原因
	ImagePagesFlagged []int          `json:"image_pages_flagged,omitempty"` // 兩次辨識對不上、需人工確認
	Rounds            int            `json:"rounds,omitempty"`
	UpdatedAt         string         `json:"updated_at"`
}

// AssessReport 依轉檔盤點（PDFReadReport）做派工前評估。rep 為 nil（非 PDF）時只記格式與工班。
func AssessReport(relPath string, rep *PDFReadReport) *ContentAssessment {
	a := &ContentAssessment{File: relPath, Format: strings.TrimPrefix(strings.ToLower(filepath.Ext(relPath)), ".")}
	if rep == nil {
		return a
	}
	a.Pages = rep.Pages
	seenT, seenG := map[int]bool{}, map[int]bool{}
	for _, t := range rep.TextTables {
		if t.Garbled {
			if !seenG[t.Page] {
				seenG[t.Page] = true
				a.GarbledTablePages = append(a.GarbledTablePages, t.Page)
			}
			continue
		}
		if !seenT[t.Page] {
			seenT[t.Page] = true
			a.TextTablePages = append(a.TextTablePages, t.Page)
		}
	}
	imgTable := map[int]bool{}
	for _, t := range rep.ImageTables {
		if !imgTable[t.Page] {
			imgTable[t.Page] = true
			a.ImageTablePages = append(a.ImageTablePages, t.Page)
		}
	}
	for _, p := range rep.ImagePageNums {
		if !imgTable[p] {
			a.OtherImagePages = append(a.OtherImagePages, p)
		}
	}
	for _, s := range [][]int{a.TextTablePages, a.GarbledTablePages, a.ImageTablePages, a.OtherImagePages} {
		sort.Ints(s)
	}
	a.WholeScan = rep.Pages > 0 && len(rep.ImagePageNums) >= rep.Pages
	a.Long = rep.Pages > longPDFPages || len(rep.ImagePageNums) > maxImageReadPages
	if len(a.TextTablePages) > 0 {
		a.Crews = append(a.Crews, CrewTextTable)
	}
	if len(a.ImageTablePages) > 0 {
		a.Crews = append(a.Crews, CrewImageTable)
	}
	if a.WholeScan {
		a.Crews = append(a.Crews, CrewScan)
	} else if len(a.OtherImagePages) > 0 {
		a.Crews = append(a.Crews, CrewImagePage)
	}
	if a.Long {
		a.Crews = append(a.Crews, CrewLongRead)
	}
	return a
}

// RecordRead 把一輪讀圖結果記進評估（已讀／還沒讀／失敗附原因／需人工確認）。
func (a *ContentAssessment) RecordRead(res *ImageReadResult) {
	if a == nil || res == nil {
		return
	}
	a.Rounds++
	a.ImagePagesRead, a.ImagePagesFlagged = nil, nil
	for _, r := range res.Reads {
		a.ImagePagesRead = append(a.ImagePagesRead, r.Page)
		if r.Flagged {
			a.ImagePagesFlagged = append(a.ImagePagesFlagged, r.Page)
		}
	}
	a.ImagePagesPending = append([]int(nil), res.Skipped...)
	a.ImagePagesFailed = nil
	for p, e := range res.Failed {
		if a.ImagePagesFailed == nil {
			a.ImagePagesFailed = map[int]string{}
		}
		a.ImagePagesFailed[p] = pdftext.ShortReason(e)
	}
}

// Summary：一行人話（給 log 與診斷）。
func (a *ContentAssessment) Summary() string {
	if a == nil {
		return ""
	}
	parts := []string{fmt.Sprintf("%s 共 %d 頁", a.File, a.Pages)}
	if n := len(a.TextTablePages); n > 0 {
		parts = append(parts, fmt.Sprintf("文字表 %d 頁", n))
	}
	if n := len(a.ImageTablePages); n > 0 {
		parts = append(parts, fmt.Sprintf("截圖表 %d 頁", n))
	}
	if n := len(a.OtherImagePages); n > 0 {
		parts = append(parts, fmt.Sprintf("其他大圖 %d 頁", n))
	}
	if a.WholeScan {
		parts = append(parts, "整份掃描")
	}
	if len(a.Crews) > 0 {
		parts = append(parts, "派："+strings.Join(a.Crews, "、"))
	}
	if a.Rounds > 0 {
		parts = append(parts, fmt.Sprintf("讀圖第 %d 輪：已讀 %d、待讀 %d、失敗 %d", a.Rounds, len(a.ImagePagesRead), len(a.ImagePagesPending), len(a.ImagePagesFailed)))
	}
	return strings.Join(parts, "；")
}

func assessmentPath(absRoot, relPath string) string {
	return filepath.Join(wikiDirFor(absRoot, ""), ".assessment", pageNameOf(relPath)+"-"+docIDOf("", filepath.ToSlash(relPath))+".json")
}

// SaveAssessment 把評估寫到本機（失敗不影響萃取，回 error 讓呼叫端自己決定要不要記）。
func SaveAssessment(absRoot, relPath string, a *ContentAssessment) error {
	if a == nil {
		return nil
	}
	a.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	data, err := json.MarshalIndent(a, "", "  ")
	if err != nil {
		return err
	}
	p := assessmentPath(absRoot, relPath)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	ensureWikiIgnored(filepath.Dir(filepath.Dir(p)))
	return os.WriteFile(p, data, 0o644)
}

// LoadAssessment 讀回一份檔案的評估（沒有就 nil）。
func LoadAssessment(absRoot, relPath string) *ContentAssessment {
	data, err := os.ReadFile(assessmentPath(absRoot, relPath))
	if err != nil {
		return nil
	}
	var a ContentAssessment
	if json.Unmarshal(data, &a) != nil {
		return nil
	}
	return &a
}
