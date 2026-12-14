package officetext

import (
	"os"
	"path/filepath"
	"testing"
)

// testdata/ 是「小幫手＝雲端零件」逐字相同的證據：
//   - 這裡（原生 Go）對每個 fixture 轉出的文字必須等於 testdata/golden/<檔名>.txt；
//   - Arcrun 的 office_text 零件把同一批 fixture 與 golden 原樣帶過去，用「出貨的 wasm」再比一次
//     （registry/components/office_text 的 go test 與 workflows/tests/office-text-656.test.mjs）。
// 重新產生 fixture 與 golden：UPDATE_FIXTURES=1 go test ./...（改了抽取邏輯才需要，要在 PR 說明為什麼輸出變了）。

func fixtureBuilders(t *testing.T) map[string][]byte {
	return map[string][]byte{
		// 康熙部首「⼀」「⼆」＋全形括號＋多個 run＋tab＋斷行：NFKC 與段落處理都要吃到
		"合約.docx": makeDocx(t, `<w:p><w:r><w:t>船舶維修合約（甲方）</w:t></w:r></w:p>`+
			`<w:p><w:r><w:t>⼀、金額</w:t></w:r><w:r><w:t>三十五萬</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Ｔ１</w:t></w:r></w:p>`+
			`<w:p><w:r><w:t>第</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>⼆行</w:t></w:r></w:p>`),
		"報價.xlsx": makeXLSX(t),
		"季報.pptx": makePPTX(t,
			[]string{`<a:p><a:r><a:t>季報（Ｑ３）</a:t></a:r></a:p><a:p><a:r><a:t>重點｜營收</a:t></a:r></a:p>`, `<a:p><a:r><a:t>第二頁</a:t></a:r></a:p>`},
			map[int]string{1: `<a:p><a:r><a:t>講稿：先講營收</a:t></a:r></a:p>`}),
		"維修.csv": []byte("\xEF\xBB\xBF工單號,船名,金額\nWO-1001,海運三號,\"350,000\"\nWO-1002,\"長榮|七號\",\"128,500\"\nWO-1003,短列\n"),
	}
}

func TestFixtures_golden(t *testing.T) {
	update := os.Getenv("UPDATE_FIXTURES") == "1"
	for name, data := range fixtureBuilders(t) {
		fx := filepath.Join("testdata", name)
		gd := filepath.Join("testdata", "golden", name+".txt")
		if update {
			os.MkdirAll(filepath.Dir(gd), 0o755)
			if err := os.WriteFile(fx, data, 0o644); err != nil {
				t.Fatal(err)
			}
			got, err := convertByName(name, data)
			if err != nil {
				t.Fatalf("%s：%v", name, err)
			}
			if err := os.WriteFile(gd, []byte(got), 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		raw, err := os.ReadFile(fx)
		if err != nil {
			t.Fatalf("缺 fixture %s（UPDATE_FIXTURES=1 產生）：%v", fx, err)
		}
		want, err := os.ReadFile(gd)
		if err != nil {
			t.Fatalf("缺 golden %s：%v", gd, err)
		}
		got, err := convertByName(name, raw)
		if err != nil {
			t.Fatalf("%s：%v", name, err)
		}
		if got != string(want) {
			t.Errorf("%s 轉出的文字與 golden 不同：\n got %q\nwant %q", name, got, string(want))
		}
	}
}
