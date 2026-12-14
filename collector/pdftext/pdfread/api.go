package pdfread

// api.go — arcrun 加的薄層：頁樹走訪與給 pdftext 用的編碼表出口（上游 page.go 的字型／內容解讀不用，
// 那份對 Chrome 列印的 PDF 會吐亂碼，所以 pdftext/extract.go 自己解讀）。

const maxPageTreeDepth = 1024

// Page 是一頁（V 是頁面字典）。
type Page struct{ V Value }

// FindInherited 取頁面字典或其祖先的某個 key（Resources、MediaBox、Rotate 等可繼承）。
func (p Page) FindInherited(key string) Value {
	v := p.V
	for depth := 0; !v.IsNull() && depth <= maxPageTreeDepth; depth++ {
		if r := v.Key(key); !r.IsNull() {
			return r
		}
		v = v.Key("Parent")
	}
	return Value{}
}

// Pages 依序走訪頁樹，回所有頁（有深度上限；壞樹回已走到的部分）。
func (r *Reader) Pages() []Page {
	var out []Page
	var walk func(n Value, depth int)
	seen := 0
	walk = func(n Value, depth int) {
		if depth > maxPageTreeDepth || seen > 1<<20 {
			return
		}
		seen++
		kids := n.Key("Kids")
		if kids.Kind() == Array {
			for i := 0; i < kids.Len(); i++ {
				walk(kids.Index(i), depth+1)
			}
			return
		}
		if !n.IsNull() {
			out = append(out, Page{n})
		}
	}
	walk(r.Trailer().Key("Root").Key("Pages"), 0)
	return out
}

// SingleByteTable 回 256 格的 code→rune 對照（WinAnsi／MacRoman／PDFDoc），給簡單字型用。
func SingleByteTable(name string) *[256]rune {
	switch name {
	case "WinAnsiEncoding":
		return &winAnsiEncoding
	case "MacRomanEncoding":
		return &macRomanEncoding
	}
	return &pdfDocEncoding
}

// GlyphRune 把字形名（例：eacute）轉成 rune；查不到回 0,false。
func GlyphRune(name string) (rune, bool) {
	r, ok := nameToRune[name]
	return r, ok
}
