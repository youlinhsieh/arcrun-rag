package officetext

import (
	"archive/zip"
	"bytes"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

// convertByName：測試用——像 collector.ConvertToText 那樣依檔名的副檔名派工。
func convertByName(name string, data []byte) (string, error) {
	return Convert(strings.ToLower(filepath.Ext(name)), data)
}

func TestConvert_副檔名不歸本套件要回ErrUnsupported(t *testing.T) {
	for _, ext := range []string{".pdf", ".xyz", "", ".md"} {
		if Supports(ext) {
			t.Errorf("%q 不該被 Supports", ext)
		}
		if _, err := Convert(ext, []byte("x")); !errors.Is(err, ErrUnsupported) {
			t.Errorf("%q 應回 ErrUnsupported，實得 %v", ext, err)
		}
	}
	for _, ext := range Exts {
		if !Supports(ext) {
			t.Errorf("%q 應被 Supports", ext)
		}
	}
}

// 逐字固定的輸出：這四種格式的「雲端 WASM 零件」與「小幫手」都用這份原始碼，
// 這個測試把輸出釘死，任何一邊改了抽取邏輯，兩邊的 golden 一起紅（零件那邊有同一份 golden）。
func TestConvert_golden(t *testing.T) {
	docx, err := convertByName("a.docx", makeDocx(t, `<w:p><w:r><w:t>船舶維修合約</w:t></w:r></w:p><w:p><w:r><w:t>金額 350,000 元（含稅）</w:t></w:r></w:p>`))
	if err != nil {
		t.Fatal(err)
	}
	if want := "船舶維修合約\n金額 350,000 元(含稅)"; docx != want {
		t.Errorf("docx golden 不符：\n got %q\nwant %q", docx, want)
	}
	csv, err := convertByName("a.csv", []byte("工單,金額\nWO-1,\"350,000\"\n"))
	if err != nil {
		t.Fatal(err)
	}
	if want := "| 工單 | 金額 |\n| --- | --- |\n| WO-1 | 350,000 |"; csv != want {
		t.Errorf("csv golden 不符：\n got %q\nwant %q", csv, want)
	}
	pptx, err := convertByName("a.pptx", makePPTX(t, []string{`<a:p><a:r><a:t>季報（Q3）</a:t></a:r></a:p>`}, map[int]string{1: `<a:p><a:r><a:t>講稿</a:t></a:r></a:p>`}))
	if err != nil {
		t.Fatal(err)
	}
	if want := "## 投影片 1\n\n季報(Q3)\n\n（備註）\n講稿"; pptx != want {
		t.Errorf("pptx golden 不符：\n got %q\nwant %q", pptx, want)
	}
}

// makeXLSX 造一個結構正確的最小 .xlsx（兩個分頁、分頁名是中文、字串走 sharedStrings、含一格 inlineStr）。
func makeXLSX(t *testing.T) []byte {
	t.Helper()
	files := map[string]string{
		"xl/workbook.xml":            `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="維修紀錄" sheetId="1" r:id="rId1"/><sheet name="報價單" sheetId="2" r:id="rId2"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
		"xl/sharedStrings.xml":       `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>工單號</t></si><si><t>金額</t></si><si><t>WO-1</t></si><si><r><t>主機</t></r><r><t>大修</t></r></si></sst>`,
		"xl/worksheets/sheet1.xml":   `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>350000</v></c></row></sheetData></worksheet>`,
		"xl/worksheets/sheet2.xml":   `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>項目</t></is></c></row><row r="2"><c r="A2" t="s"><v>3</v></c></row></sheetData></worksheet>`,
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range []string{"xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedStrings.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		w.Write([]byte(files[name]))
	}
	zw.Close()
	return buf.Bytes()
}

func TestConvert_xlsx_golden(t *testing.T) {
	got, err := convertByName("a.xlsx", makeXLSX(t))
	if err != nil {
		t.Fatal(err)
	}
	want := "## 維修紀錄\n\n| 工單號 | 金額 |\n| --- | --- |\n| WO-1 | 350000 |\n\n## 報價單\n\n| 項目 |\n| --- |\n| 主機大修 |"
	if got != want {
		t.Errorf("xlsx golden 不符：\n got %q\nwant %q", got, want)
	}
}
