package collector

import (
	"os"
	"testing"
	"time"
)

// inkstone/arcrun-rag#487：讀圖階段超過總時限，剩下的頁列入 Skipped、不再呼叫雲端，整輪不被卡住。
func TestReadPDFImages_超過總時限的頁列入Skipped不再呼叫雲端(t *testing.T) {
	data, err := os.ReadFile("pdftext/testdata/chrome.pdf")
	if err != nil {
		t.Skip("無測資")
	}
	rep := &PDFReadReport{Pages: 2, ImagePageNums: []int{1}}
	called := 0
	rd := func(r ImageReadRequest) (string, error) { called++; return "x", nil }
	res, err := readPDFImagesOpts(data, rep, "t", rd, imageReadOpts{Deadline: time.Nanosecond})
	if err != nil {
		t.Fatal(err)
	}
	if called != 0 || len(res.Skipped) != 1 || res.Skipped[0] != 1 {
		t.Fatalf("called=%d skipped=%v", called, res.Skipped)
	}
}
