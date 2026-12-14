package officetext

import (
	"os"
	"strings"
	"testing"
)

// inkstone/arcrun-rag#449：舊版 .doc 讀得出正文。樣本由 LibreOffice 轉出（MS Word 97 格式）。
func TestDoc_CJK(t *testing.T) {
	data, err := os.ReadFile("testdata/報價單.doc")
	if err != nil {
		t.Fatal(err)
	}
	txt, err := Convert(".doc", data)
	if err != nil {
		t.Fatalf("Convert: %v", err)
	}
	for _, want := range []string{"報價單 Quotation", "台北測試股份有限公司", "伺服器 Server", "NT$ 45,000", "合計:90,000 元整"} {
		if !strings.Contains(txt, want) {
			t.Errorf("缺 %q；實際：\n%s", want, txt)
		}
	}
	if strings.ContainsAny(txt, "\x07\x13\x14\x15") {
		t.Errorf("殘留 Word 控制字元：%q", txt)
	}
}

func TestDoc_ASCIICompressed(t *testing.T) {
	data, err := os.ReadFile("testdata/quote_ascii.doc")
	if err != nil {
		t.Fatal(err)
	}
	txt, err := Convert(".doc", data)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Quotation No. 42", "Café", "“quoted”", "Second line"} {
		if !strings.Contains(txt, want) {
			t.Errorf("缺 %q；實際：%q", want, txt)
		}
	}
}

func TestDoc_Garbage(t *testing.T) {
	for name, data := range map[string][]byte{
		"非OLE": []byte("hello not ole"),
		"只有魔數": append(append([]byte{}, cfbMagic...), make([]byte, 600)...),
		"截斷": func() []byte {
			d, _ := os.ReadFile("testdata/報價單.doc")
			return d[:700]
		}(),
	} {
		if _, err := extractDoc(data); err == nil {
			t.Errorf("%s：應回錯誤而不是 panic／成功", name)
		}
	}
}

func TestDoc_Supported(t *testing.T) {
	if !Supports(".doc") {
		t.Fatal(".doc 應歸 officetext")
	}
}

// .doc 的 fixture 是 LibreOffice 轉出的真檔（不是測試裡拼的），所以不在 fixtureBuilders 裡；
// 與其他格式一樣有 golden，雲端 office_text 零件與小幫手都要轉出逐字相同的文字。
// 重產 golden：UPDATE_FIXTURES=1 go test ./...
func TestDoc_golden(t *testing.T) {
	for _, name := range []string{"報價單.doc", "quote_ascii.doc"} {
		raw, err := os.ReadFile("testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		got, err := convertByName(name, raw)
		if err != nil {
			t.Fatalf("%s：%v", name, err)
		}
		gd := "testdata/golden/" + name + ".txt"
		if os.Getenv("UPDATE_FIXTURES") == "1" {
			if err := os.WriteFile(gd, []byte(got), 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		want, err := os.ReadFile(gd)
		if err != nil {
			t.Fatalf("缺 golden %s：%v", gd, err)
		}
		if got != string(want) {
			t.Errorf("%s 與 golden 不同：\n got %q\nwant %q", name, got, string(want))
		}
	}
}
