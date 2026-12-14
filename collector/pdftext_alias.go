package collector

import "arcrun-rag/pdftext"

// PDF 版面還原搬到 pdftext（Arcrun#669）；這裡保留舊名，小幫手其他檔不用跟著改。
const (
	verbatimTablesHeading     = pdftext.VerbatimTablesHeading
	verbatimListsHeading      = pdftext.VerbatimListsHeading
	verbatimParagraphsHeading = pdftext.VerbatimParagraphsHeading
	verbatimImageReadHeading  = pdftext.VerbatimImageReadHeading
	listsGroup                = pdftext.ListsGroup
	paragraphsGroup           = pdftext.ParagraphsGroup
	imageReadGroup            = pdftext.ImageReadGroup
)

func plainTextReport(rep *PDFReadReport, srcText string) *PDFReadReport {
	return pdftext.PlainTextReport(rep, srcText)
}

func stripVerbatimSection(card string) string { return pdftext.StripVerbatimSection(card) }
