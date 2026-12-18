package pdftext

import (
	"bytes"
	"fmt"
	"testing"
)

// buildScanPDF 做一份「每頁只有一張整頁圖、沒有任何文字」的 PDF，
// 圖片串流用給定的 Filter（掃描檔常見 DCTDecode）。圖片內容不必是真的 JPEG：
// 抽字器只量面積、算指紋，從不解碼圖片。
func buildScanPDF(t *testing.T, filter string, pages int) []byte {
	t.Helper()
	var buf bytes.Buffer
	var offs []int
	obj := func(body string) {
		offs = append(offs, buf.Len())
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", len(offs), body)
	}
	buf.WriteString("%PDF-1.4\n")
	// 1 catalog, 2 pages, then per page: page, content, image
	kids := ""
	for i := 0; i < pages; i++ {
		kids += fmt.Sprintf("%d 0 R ", 3+i*3)
	}
	obj("<< /Type /Catalog /Pages 2 0 R >>")
	obj(fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", kids, pages))
	for i := 0; i < pages; i++ {
		base := 3 + i*3
		obj(fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 841.92 595.32] /Resources << /XObject << /x1 %d 0 R >> >> /Contents %d 0 R >>", base+2, base+1))
		content := "q\n1 0 0 1 6 6 cm\n829.92 0 0 583.2 0 0 cm\n/x1 Do\nQ\n"
		obj(fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", len(content), content))
		img := fmt.Sprintf("fake-jpeg-page-%d-bytes", i)
		obj(fmt.Sprintf("<< /Type /XObject /Subtype /Image /Width 10 /Height 10 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /%s /Length %d >>\nstream\n%s\nendstream", filter, len(img), img))
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(offs)+1)
	for _, o := range offs {
		fmt.Fprintf(&buf, "%010d 00000 n \n", o)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offs)+1, xref)
	return buf.Bytes()
}

// 掃描檔（整頁 JPEG、沒有文字）要被認成「圖片頁」，上層才會送讀圖；
// 不能因為圖片解碼器不支援 DCTDecode 就把圖丟掉、整份變成「沒有可抽取的文字」。
func TestExtractDetailed_掃描JPEG整頁圖要算圖片頁(t *testing.T) {
	for _, f := range []string{"DCTDecode", "JBIG2Decode", "JPXDecode"} {
		t.Run(f, func(t *testing.T) {
			_, rep, err := ExtractDetailed(buildScanPDF(t, f, 2))
			if err != nil {
				t.Fatalf("ExtractDetailed: %v", err)
			}
			if rep == nil || rep.ImagePages != 2 {
				t.Fatalf("兩頁整頁掃描圖應算 2 個圖片頁，實得 %+v", rep)
			}
		})
	}
}
