package pdftext

// 給 collector（小幫手）用的出口：文件卡的段落分組與標題常數、文字報告收斂。
const (
	VerbatimTablesHeading     = verbatimTablesHeading
	VerbatimListsHeading      = verbatimListsHeading
	VerbatimParagraphsHeading = verbatimParagraphsHeading
	VerbatimImageReadHeading  = verbatimImageReadHeading
	ListsGroup                = listsGroup
	ParagraphsGroup           = paragraphsGroup
	ImageReadGroup            = imageReadGroup
)

// PlainTextReport＝純文字來源（非 PDF）用的報告（見 para.go）。
func PlainTextReport(rep *PDFReadReport, srcText string) *PDFReadReport {
	return plainTextReport(rep, srcText)
}

// StripVerbatimSection 去掉卡裡的逐字段（見 table.go）。
func StripVerbatimSection(card string) string { return stripVerbatimSection(card) }

// PageTexts＝逐頁文字（未正規化；比對與除錯用）。
func PageTexts(data []byte) ([]string, error) {
	eps, err := extractPages(data)
	if err != nil {
		return nil, err
	}
	out := make([]string, len(eps))
	for i, e := range eps {
		out[i] = e.Text
	}
	return out, nil
}
