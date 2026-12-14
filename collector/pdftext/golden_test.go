package pdftext

// 逐字相同的根據：testdata 裡每份 PDF 轉出的文字，必須等於 testdata/golden 的檔。
// 雲端 pdf 轉檔（office_text 零件，TinyGo 編的同一份原始碼）對同一批 PDF 比對同一批 golden，
// 所以「小幫手與雲端逐字相同」不是口說（inkstone/Arcrun#669）。
// 更新 golden：go test ./pdftext -run Golden -update（要人看過 diff 才能提交）。

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var update = flag.Bool("update", false, "重寫 golden")

func TestConvert_Golden(t *testing.T) {
	files, _ := filepath.Glob(filepath.Join("testdata", "*.pdf"))
	if len(files) < 5 {
		t.Fatalf("缺 fixture：%v", files)
	}
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		got, _, err := Convert(data)
		if err != nil {
			t.Fatalf("%s：%v", f, err)
		}
		gp := filepath.Join("testdata", "golden", filepath.Base(f)+".txt")
		if *update {
			os.WriteFile(gp, []byte(got), 0o644)
			continue
		}
		want, err := os.ReadFile(gp)
		if err != nil {
			t.Fatalf("缺 golden %s", gp)
		}
		if got != string(want) {
			t.Errorf("%s 與 golden 不同\n--- got\n%s\n--- want\n%s", f, got, strings.TrimSpace(string(want)))
		}
	}
}
