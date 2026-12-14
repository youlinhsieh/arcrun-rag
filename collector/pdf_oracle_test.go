package collector

// Arcrun#669 對照：同一批 PDF，拿舊引擎（PDFium）逐頁文字當標準答案，比 pdftext（雲端與小幫手共用的新抽字器）。
// 只在設了 PDF_ORACLE_DIR（放一批 .pdf 的資料夾）時跑；正式測試不依賴它。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"arcrun-rag/officetext"
	"arcrun-rag/pdftext"

	"github.com/klippa-app/go-pdfium/requests"
)

func pdfiumPageTexts(t *testing.T, data []byte) []string {
	if err := initPDFPool(); err != nil {
		t.Fatal(err)
	}
	pdfMu.Lock()
	defer pdfMu.Unlock()
	inst, err := pdfPool.GetInstance(30 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer inst.Close()
	doc, err := inst.OpenDocument(&requests.OpenDocument{File: &data})
	if err != nil {
		t.Fatal(err)
	}
	defer inst.FPDF_CloseDocument(&requests.FPDF_CloseDocument{Document: doc.Document})
	n, _ := inst.FPDF_GetPageCount(&requests.FPDF_GetPageCount{Document: doc.Document})
	var out []string
	for i := 0; i < n.PageCount; i++ {
		r, err := inst.GetPageText(&requests.GetPageText{Page: requests.Page{ByIndex: &requests.PageByIndex{Document: doc.Document, Index: i}}})
		if err != nil {
			out = append(out, "")
			continue
		}
		out = append(out, trimLines(officetext.NormalizeText(r.Text)))
	}
	return out
}

func TestPDFOracle_新舊抽字器逐頁比對(t *testing.T) {
	dir := os.Getenv("PDF_ORACLE_DIR")
	if dir == "" {
		t.Skip("未設 PDF_ORACLE_DIR")
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.pdf"))
	same, total := 0, 0
	for _, f := range files {
		data, _ := os.ReadFile(f)
		old := pdfiumPageTexts(t, data)
		nw, err := pdftext.PageTexts(data)
		if err != nil {
			t.Errorf("%s：新抽字器失敗 %v", f, err)
			continue
		}
		for i := range old {
			total++
			var nt string
			if i < len(nw) {
				nt = trimLines(officetext.NormalizeText(nw[i]))
			}
			if nt == old[i] {
				same++
				continue
			}
			ol, nl := strings.Split(old[i], "\n"), strings.Split(nt, "\n")
			for k := 0; k < len(ol) || k < len(nl); k++ {
				var a, b string
				if k < len(ol) {
					a = ol[k]
				}
				if k < len(nl) {
					b = nl[k]
				}
				if a != b {
					t.Logf("%s p%d L%d\n  PDFium: %q\n  pdftext: %q", filepath.Base(f), i+1, k+1, a, b)
				}
			}
		}
	}
	t.Logf("逐頁完全相同：%d / %d", same, total)
}

// trimLines：比對時忽略每行頭尾空白（PDFium 會留下 PDF 裡明寫的行尾空白字元，pdftext 不留）。
func trimLines(s string) string {
	ls := strings.Split(s, "\n")
	for i := range ls {
		ls[i] = strings.TrimSpace(ls[i])
	}
	return strings.Join(ls, "\n")
}
