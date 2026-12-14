package pdftext

import (
	"fmt"
	"sort"
	"strings"
)

// maxImageReadPages：每輪最多新讀幾頁圖（collector 的讀圖流程也用它）。
const MaxImageReadPages = 60

// Text 把讀圖結果組成要併進原稿的文字（每頁一段，帶頁界）。
func (r *ImageReadResult) Text() string {
	if r == nil || len(r.Reads) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, p := range r.Reads {
		if p.Flagged {
			// 只留短標記：說明文字交給文件卡「讀不到的內容」段（機械產生）。
			// 以前這裡塞一整句解釋，萃取模型把它當內容、長出「圖片辨識結果存疑」之類的垃圾卡（真雲端實測）。
			fmt.Fprintf(&sb, "〔PDF 第 %d 頁・圖片辨識・需人工確認〕\n", p.Page)
		} else {
			fmt.Fprintf(&sb, "〔PDF 第 %d 頁・圖片辨識〕\n", p.Page)
		}
		sb.WriteString(p.Text)
		sb.WriteString("\n\n")
	}
	return strings.TrimSpace(sb.String())
}

// Notes 回傳要加進文件卡「讀不到的內容」段的人話（需人工確認、沒讀到的頁）。
func (r *ImageReadResult) Notes() []string {
	if r == nil {
		return nil
	}
	var out []string
	var flagged []string
	for _, p := range r.Reads {
		if p.Flagged {
			flagged = append(flagged, fmt.Sprintf("PDF 第 %d 頁", p.Page))
		}
	}
	if len(r.Reads) > 0 {
		out = append(out, fmt.Sprintf("有 %d 頁是圖片，已由機器辨識成文字，逐頁放在本卡「讀圖原文」段（機器辨識，不是原字串，數字請對原檔）。", len(r.Reads)))
	}
	if len(flagged) > 0 {
		out = append(out, fmt.Sprintf("其中 %s 的圖片辨識有疑點（兩次數字對不上或辨識途中亂轉），需人工確認；引用這些頁的數字時請說明未經確認，並請對方查原檔。", strings.Join(flagged, "、")))
	}
	if n := len(r.Skipped); n > 0 {
		out = append(out, fmt.Sprintf("另有 %d 頁圖片這一輪尚未讀（每輪最多新讀 %d 頁，其餘會在之後幾輪接著讀完），從 PDF 第 %d 頁起。", n, MaxImageReadPages, r.Skipped[0]))
	}
	if n := len(r.Failed); n > 0 {
		var ps []int
		for p := range r.Failed {
			ps = append(ps, p)
		}
		sort.Ints(ps)
		var s []string
		for _, p := range ps {
			s = append(s, fmt.Sprintf("第 %d 頁（%s）", p, ShortReason(r.Failed[p])))
		}
		out = append(out, fmt.Sprintf("PDF %s 的圖片讀取失敗，內容讀不到。", strings.Join(s, "、")))
	}
	return out
}

// AfterRead 回傳扣掉「已讀成功」頁之後的盤點（讀不到的說明只講還讀不到的）。
func (r *PDFReadReport) AfterRead(res *ImageReadResult) *PDFReadReport {
	if r == nil {
		return nil
	}
	done := res.ReadPages()
	out := &PDFReadReport{Pages: r.Pages, ImagePageNums: r.ImagePageNums, TextTables: r.TextTables, TextLists: r.TextLists, TextParagraphs: r.TextParagraphs, ImageReads: res.Reads, printedOff: r.printedOff}
	tablePages := map[int]bool{}
	for _, t := range r.ImageTables {
		tablePages[t.Page] = true
		if !done[t.Page] {
			out.ImageTables = append(out.ImageTables, t)
		}
	}
	for _, p := range r.ImagePageNums {
		if !tablePages[p] && !done[p] {
			out.ImagePages++
		}
	}
	out.Extra = res.Notes()
	return out
}

func ShortReason(err error) string {
	if err == nil {
		return "原因不明"
	}
	s := strings.Join(strings.Fields(err.Error()), " ")
	if r := []rune(s); len(r) > 60 {
		s = string(r[:60]) + "…"
	}
	return s
}
