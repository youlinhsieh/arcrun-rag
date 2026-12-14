package collector

import (
	"bytes"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// miniPDF 產一份 n 頁的最小 PDF，每頁印不同的字（畫出來的 PNG 各不相同，讀圖快取才分得出頁）。
func miniPDF(n int) []byte {
	var buf bytes.Buffer
	var offs []int
	w := func(s string) { buf.WriteString(s) }
	obj := func(body string) {
		offs = append(offs, buf.Len())
		w(fmt.Sprintf("%d 0 obj\n%s\nendobj\n", len(offs), body))
	}
	w("%PDF-1.4\n")
	obj("<< /Type /Catalog /Pages 2 0 R >>")
	kids := ""
	for i := 0; i < n; i++ {
		kids += fmt.Sprintf("%d 0 R ", 4+i*2)
	}
	obj(fmt.Sprintf("<< /Type /Pages /Count %d /Kids [%s] >>", n, kids))
	obj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>") // obj 3
	for i := 0; i < n; i++ {
		page := 4 + i*2
		obj(fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents %d 0 R /Resources << /Font << /F1 3 0 R >> >> >>", page+1))
		// 每頁畫不同大小的字與位置，確保 PNG 內容不同
		content := fmt.Sprintf("BT /F1 %d Tf %d %d Td (page %d of %d) Tj ET", 10+i%30, 5+i%50, 20+(i*7)%150, i+1, n)
		obj(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(content), content))
	}
	xref := buf.Len()
	w(fmt.Sprintf("xref\n0 %d\n0000000000 65535 f \n", len(offs)+1))
	for _, o := range offs {
		w(fmt.Sprintf("%010d 00000 n \n", o))
	}
	w(fmt.Sprintf("trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offs)+1, xref))
	return buf.Bytes()
}

func seq(a, b int) []int {
	var s []int
	for i := a; i <= b; i++ {
		s = append(s, i)
	}
	return s
}

// #444：長檔分輪讀完。第一輪新讀 60 頁、剩下列入 Skipped；第二輪讀過的不佔名額，只新讀剩下的。
func TestReadPDFImages_長檔分輪讀到底(t *testing.T) {
	const total = maxImageReadPages + 12
	data := miniPDF(total)
	rep := &PDFReadReport{Pages: total + 30, ImagePageNums: seq(1, total)} // Pages 大於圖片頁數＝不是整份掃描，每頁只讀一次
	dir := t.TempDir()
	calls := 0
	rd := cachedImageReader(dir, func(r ImageReadRequest) (string, error) {
		calls++
		return fmt.Sprintf("內容 %d", r.Page), nil
	})
	o := imageReadOpts{IsCached: imageCacheHas(dir)}

	res1, err := readPDFImagesOpts(data, rep, "long", rd, o)
	if err != nil || len(res1.Reads) != maxImageReadPages || len(res1.Skipped) != 12 {
		t.Fatalf("第一輪：reads=%d skipped=%d err=%v", len(res1.Reads), len(res1.Skipped), err)
	}
	if calls != maxImageReadPages {
		t.Fatalf("第一輪新讀應剛好 %d 次：%d", maxImageReadPages, calls)
	}
	if !strings.Contains(strings.Join(res1.Notes(), ""), "尚未讀") {
		t.Error("沒讀完要在說明講")
	}

	calls = 0
	res2, err := readPDFImagesOpts(data, rep, "long", rd, o)
	if err != nil || len(res2.Skipped) != 0 || len(res2.Reads) != total {
		t.Fatalf("第二輪應全部讀完：reads=%d skipped=%d err=%v", len(res2.Reads), len(res2.Skipped), err)
	}
	if calls != 12 {
		t.Errorf("第二輪只該新讀剩下 12 頁，讀過的不重讀：%d", calls)
	}
	// 讀滿之後的第三輪不再打雲端
	calls = 0
	if _, err := readPDFImagesOpts(data, rep, "long", rd, o); err != nil || calls != 0 {
		t.Errorf("全部讀過後不該再打雲端：%d %v", calls, err)
	}
}

// #444：截圖表所在頁請雲端「照列照欄讀成表格」（kind=table），其他圖頁不帶；名額不夠時表優先。
func TestReadPDFImages_截圖表帶table種類且優先(t *testing.T) {
	data := miniPDF(8)
	rep := &PDFReadReport{Pages: 50, ImagePageNums: seq(1, 8), ImageTables: []PDFImageTable{{Caption: "表 1 頻段", Page: 7}}}
	kinds := map[int]string{}
	res, err := readPDFImagesOpts(data, rep, "t", func(r ImageReadRequest) (string, error) {
		kinds[r.Page] = r.Kind
		return "| a | b |", nil
	}, imageReadOpts{Budget: 1})
	if err != nil {
		t.Fatal(err)
	}
	if kinds[7] != ImageKindTable || len(kinds) != 1 { // 名額 1：只有第 7 頁（表）新讀
		t.Fatalf("名額不夠時表優先、且帶 table：%v", kinds)
	}
	if len(res.Skipped) != 7 {
		t.Errorf("其餘 7 頁應排後面：%v", res.Skipped)
	}
}

func TestReadPDFImages_失敗的頁講原因(t *testing.T) {
	data := miniPDF(3)
	rep := &PDFReadReport{Pages: 50, ImagePageNums: []int{2}}
	res, err := readPDFImagesOpts(data, rep, "f", func(ImageReadRequest) (string, error) {
		return "", errors.New("雲端讀圖失敗（HTTP 503）：model overloaded")
	}, imageReadOpts{})
	if err != nil || len(res.Failed) != 1 {
		t.Fatalf("%v %+v", err, res)
	}
	n := strings.Join(res.Notes(), "")
	if !strings.Contains(n, "第 2 頁") || !strings.Contains(n, "503") {
		t.Errorf("讀不出要明說哪一頁、為什麼：%s", n)
	}
}

func TestAssessReport_評估與存取(t *testing.T) {
	rep := &PDFReadReport{
		Pages:         240,
		TextTables:    []PDFTextTable{{Page: 5}, {Page: 5}, {Page: 9, Garbled: true}},
		ImageTables:   []PDFImageTable{{Caption: "表 1", Page: 38}, {Caption: "表 2", Page: 38}},
		ImagePageNums: []int{20, 38, 43},
	}
	a := AssessReport("報告/nri.pdf", rep)
	if fmt.Sprint(a.TextTablePages) != "[5]" || fmt.Sprint(a.GarbledTablePages) != "[9]" ||
		fmt.Sprint(a.ImageTablePages) != "[38]" || fmt.Sprint(a.OtherImagePages) != "[20 43]" {
		t.Fatalf("頁分類錯：%+v", a)
	}
	if !a.Long || a.WholeScan {
		t.Errorf("240 頁是長檔、不是整份掃描：%+v", a)
	}
	want := []string{CrewTextTable, CrewImageTable, CrewImagePage, CrewLongRead}
	if strings.Join(a.Crews, ",") != strings.Join(want, ",") {
		t.Errorf("派工：%v", a.Crews)
	}
	a.RecordRead(&ImageReadResult{Reads: []ImagePageRead{{Page: 38, Flagged: true}, {Page: 20}}, Skipped: []int{43}, Failed: map[int]error{9: errors.New("逾時")}})
	root := t.TempDir()
	if err := SaveAssessment(root, "報告/nri.pdf", a); err != nil {
		t.Fatal(err)
	}
	got := LoadAssessment(root, "報告/nri.pdf")
	if got == nil || fmt.Sprint(got.ImagePagesPending) != "[43]" || got.ImagePagesFailed[9] != "逾時" || fmt.Sprint(got.ImagePagesFlagged) != "[38]" {
		t.Fatalf("讀回不對：%+v", got)
	}
	if !strings.Contains(got.Summary(), "截圖表 1 頁") {
		t.Errorf("摘要：%s", got.Summary())
	}
	if LoadAssessment(root, "別的.pdf") != nil {
		t.Error("沒評估過的檔應回 nil")
	}
	_ = filepath.Join
}

func TestWithPendingImagePages(t *testing.T) {
	cards := []string{"a.md"}
	if c, err := withPendingImagePages(cards, nil, 0, 70); err != nil || len(c) != 1 {
		t.Fatal("沒有待讀頁＝照常成功")
	}
	c, err := withPendingImagePages(cards, nil, 10, 70)
	pe, ok := asExtractInProgress(err)
	if !ok || len(c) != 1 || pe.Done != 60 || pe.Total != 70 || len(pe.Cards) != 1 {
		t.Fatalf("還有 10 頁沒讀 ⇒ 要回續讀訊號且帶著這輪的卡：%+v %v", pe, err)
	}
	boom := errors.New("boom")
	if _, err := withPendingImagePages(cards, boom, 10, 70); err != boom {
		t.Error("原本就失敗的不改")
	}
}
