// pdftext.go — PDF 轉文字的唯一入口（inkstone/Arcrun#669）。
//
// 小幫手（collector）原生 import、雲端 pdf_text 零件編成 WASM，兩邊跑同一份，所以同一份 PDF 轉出逐字相同。
package pdftext

import (
	"strings"

	"arcrun-rag/officetext"
)

// ErrNoText＝讀得到但抽不出字（掃描件）。與 officetext 共用同一個哨兵。
var ErrNoText = officetext.ErrNoText

// Convert：PDF 位元組 → 正規化後的文字。抽不出字回 ErrNoText（並仍回盤點 rep，供呼叫端走讀圖）。
func Convert(data []byte) (string, *PDFReadReport, error) {
	txt, rep, err := ExtractDetailed(data)
	if err != nil {
		return "", nil, err
	}
	txt = officetext.NormalizeText(txt)
	if strings.TrimSpace(txt) == "" {
		return "", rep, ErrNoText
	}
	return txt, rep, nil
}

// ExtractDetailed＝抽字＋版面還原，文字尚未做 NormalizeText；多回「讀不到什麼」的盤點。
func ExtractDetailed(data []byte) (string, *PDFReadReport, error) {
	eps, err := extractPages(data)
	if err != nil {
		return "", nil, err
	}
	pages := make([]pdfPageInfo, 0, len(eps))
	for i, ep := range eps {
		info := pdfPageInfo{Index: i}
		if ep.W < 0 {
			info.Failed = true
			pages = append(pages, info)
			continue
		}
		info.Text = ep.Text
		info.ImageSigs = ep.ImageSigs
		info.BigImages = len(ep.ImageSigs)
		info.Tables = pageTables(ep, i+1)
		pages = append(pages, info)
	}
	return renderPDFPages(pages), buildPDFReport(pages), nil
}

// pageTables 還原一頁文字層裡的表。失敗一律當沒有——這是加值，不能讓整頁讀不了。
func pageTables(ep extractedPage, pageNo int) []PDFTextTable {
	if len(ep.Chars) < 12 {
		return nil
	}
	rects := make([]pdfTextRect, 0, len(ep.Chars))
	for _, x := range ep.Chars {
		if ep.W > 0 && ep.H > 0 && offPage(x.Left, x.Right, x.Top, x.Bottom, ep.W, ep.H) {
			continue
		}
		rects = append(rects, x)
	}
	return detectTextTables(pageNo, rects)
}
