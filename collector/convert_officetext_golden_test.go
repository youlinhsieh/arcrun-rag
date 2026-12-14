package collector

import (
	"os"
	"path/filepath"
	"testing"
)

// inkstone/Arcrun#656：小幫手的 ConvertToText 對 docx／xlsx／pptx／csv 轉出的文字，
// 必須與 officetext 的 golden（＝雲端 WASM 零件 office_text 也要對上的那份）逐字相同。
func TestConvertToText_與officetext_golden逐字相同(t *testing.T) {
	files, _ := filepath.Glob(filepath.Join("officetext", "testdata", "*.*"))
	if len(files) < 4 {
		t.Fatalf("找不到 officetext/testdata 的 fixture：%v", files)
	}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		want, err := os.ReadFile(filepath.Join("officetext", "testdata", "golden", filepath.Base(f)+".txt"))
		if err != nil {
			t.Fatalf("%s 沒有 golden：%v", f, err)
		}
		got, err := ConvertToText(f, raw)
		if err != nil {
			t.Fatalf("%s：%v", f, err)
		}
		if got != string(want) {
			t.Errorf("%s：小幫手轉出與 golden 不同\n got %q\nwant %q", f, got, string(want))
		}
	}
}
