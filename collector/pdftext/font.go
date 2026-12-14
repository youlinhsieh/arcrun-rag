// font.go — PDF 字型的「字碼 → 字、字寬」解讀（inkstone/Arcrun#669）。
//
// 為什麼自己寫、不用上游 pdf 套件的字型解讀：上游對「Chrome／Skia 列印的 PDF」（Type0 複合字型＋Identity-H＋ToUnicode）
// 的標題吐亂碼、CJK 字寬回 0（實測 Arcrun#669，見 collector/pdftext/NOTICE）。這裡只借它的「物件讀取層」（pdfread），
// 字型與內容串流自己解：ToUnicode 優先，其次 Encoding（含 Differences），再其次內建編碼。
package pdftext

import (
	"strings"

	"arcrun-rag/pdftext/pdfread"
)

// glyph＝解出來的一個字碼。
type glyph struct {
	code  int
	runes []rune  // 對應的字（可能 0 個＝讀不出來、也可能多個＝合字）
	adv   float64 // 字寬（text space，單位：字級的倍數，即 width/1000）
	space bool    // 單位元組的 32 號字碼（Tw 只作用在它）
}

type pdfFont struct {
	composite bool
	codeLen   int // 複合字型的字碼位元組數（1、2、3、4）；0＝混合長度
	utf16Code bool
	toUni     map[int][]rune
	enc       *[256]rune
	diff      map[int]rune
	hasWidths bool
	first     int
	widths    []float64
	missing   float64
	dw        float64
	cidW      map[int]float64
	scale     float64 // 字寬單位換算（一般 1/1000；Type3 用 FontMatrix 的 a）
	asc, desc float64 // 字框上緣／下緣（字級的倍數）
	std       string  // 沒有 Widths 的內建字型：helvetica／courier
}

func loadFont(fd pdfread.Value) *pdfFont {
	f := &pdfFont{codeLen: 1, scale: 0.001, asc: 0.8, desc: -0.2, dw: 1000}
	sub := fd.Key("Subtype").Name()
	if sub == "Type0" {
		f.composite = true
		f.codeLen = 2
		encV := fd.Key("Encoding")
		switch encV.Kind() {
		case pdfread.Name:
			n := encV.Name()
			switch {
			case strings.HasPrefix(n, "Identity"):
			case strings.HasPrefix(n, "Uni") && (strings.Contains(n, "UCS2") || strings.Contains(n, "UTF16")):
				f.utf16Code = true
			case strings.HasPrefix(n, "Uni") && strings.Contains(n, "UTF8"):
				f.codeLen = 1
			default:
				// 其他預先定義的 CMap（GBK-EUC、90ms-RKSJ、ETen-B5…）：<0x80 單位元組，其餘雙位元組。
				f.codeLen = 0
			}
		case pdfread.Stream:
			f.codeLen = 0
		}
		d := fd.Key("DescendantFonts").Index(0)
		if v := d.Key("DW"); !v.IsNull() {
			f.dw = v.Float64()
		}
		f.cidW = map[int]float64{}
		w := d.Key("W")
		for i := 0; i < w.Len(); {
			c := int(w.Index(i).Float64())
			nx := w.Index(i + 1)
			if nx.Kind() == pdfread.Array {
				for j := 0; j < nx.Len(); j++ {
					f.cidW[c+j] = nx.Index(j).Float64()
				}
				i += 2
			} else {
				c2 := int(nx.Float64())
				wv := w.Index(i + 2).Float64()
				if c2-c > 70000 {
					c2 = c + 70000
				}
				for k := c; k <= c2; k++ {
					f.cidW[k] = wv
				}
				i += 3
			}
		}
		f.descriptor(d.Key("FontDescriptor"))
	} else {
		f.descriptor(fd.Key("FontDescriptor"))
		f.first = int(fd.Key("FirstChar").Int64())
		ws := fd.Key("Widths")
		if ws.Kind() == pdfread.Array {
			f.hasWidths = true
			n := ws.Len()
			if n > 1024 {
				n = 1024
			}
			for i := 0; i < n; i++ {
				f.widths = append(f.widths, ws.Index(i).Float64())
			}
		}
		if sub == "Type3" {
			fm := fd.Key("FontMatrix")
			if fm.Kind() == pdfread.Array && fm.Len() >= 1 && fm.Index(0).Float64() != 0 {
				f.scale = fm.Index(0).Float64()
			}
		}
		base := strings.ToLower(fd.Key("BaseFont").Name())
		if !f.hasWidths {
			if strings.Contains(base, "courier") {
				f.std = "courier"
			} else {
				f.std = "helvetica"
			}
		}
		f.simpleEncoding(fd.Key("Encoding"))
	}
	if tu := fd.Key("ToUnicode"); tu.Kind() == pdfread.Stream {
		m, cl := parseToUnicode(tu)
		if len(m) > 0 {
			f.toUni = m
		}
		if f.composite && f.codeLen == 0 && cl > 0 {
			f.codeLen = cl
		}
	}
	if f.composite && f.codeLen == 0 && !f.utf16Code && f.toUni == nil {
		f.codeLen = 2
	}
	return f
}

func (f *pdfFont) descriptor(d pdfread.Value) {
	if d.IsNull() {
		return
	}
	if v := d.Key("MissingWidth"); !v.IsNull() {
		f.missing = v.Float64()
	}
	if a := d.Key("Ascent").Float64(); a > 0 {
		f.asc = clampF(a/1000, 0.5, 1.2)
	}
	if de := d.Key("Descent").Float64(); de < 0 {
		f.desc = clampF(de/1000, -0.5, -0.05)
	}
}

func clampF(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func (f *pdfFont) simpleEncoding(e pdfread.Value) {
	f.enc = pdfread.SingleByteTable("WinAnsiEncoding")
	switch e.Kind() {
	case pdfread.Name:
		f.enc = pdfread.SingleByteTable(e.Name())
	case pdfread.Dict:
		if b := e.Key("BaseEncoding"); b.Kind() == pdfread.Name {
			f.enc = pdfread.SingleByteTable(b.Name())
		}
		df := e.Key("Differences")
		n := -1
		for i := 0; i < df.Len(); i++ {
			x := df.Index(i)
			switch x.Kind() {
			case pdfread.Integer, pdfread.Real:
				n = int(x.Float64())
			case pdfread.Name:
				if n >= 0 && n < 256 {
					if r, ok := glyphNameRune(x.Name()); ok {
						if f.diff == nil {
							f.diff = map[int]rune{}
						}
						f.diff[n] = r
					}
				}
				n++
			}
		}
	}
}

func glyphNameRune(name string) (rune, bool) {
	if r, ok := pdfread.GlyphRune(name); ok {
		return r, true
	}
	if strings.HasPrefix(name, "uni") && len(name) >= 7 {
		if v, ok := parseHex(name[3:7]); ok {
			return rune(v), true
		}
	}
	if strings.HasPrefix(name, "u") && len(name) >= 5 && len(name) <= 7 {
		if v, ok := parseHex(name[1:]); ok {
			return rune(v), true
		}
	}
	return 0, false
}

func parseHex(s string) (int, bool) {
	v := 0
	if s == "" {
		return 0, false
	}
	for _, c := range s {
		switch {
		case c >= '0' && c <= '9':
			v = v*16 + int(c-'0')
		case c >= 'a' && c <= 'f':
			v = v*16 + int(c-'a') + 10
		case c >= 'A' && c <= 'F':
			v = v*16 + int(c-'A') + 10
		default:
			return 0, false
		}
	}
	return v, true
}

// decode 把一個字串運算元切成字碼。
func (f *pdfFont) decode(s string) []glyph {
	out := make([]glyph, 0, len(s))
	if !f.composite {
		for i := 0; i < len(s); i++ {
			c := int(s[i])
			out = append(out, glyph{code: c, runes: f.simpleRunes(c), adv: f.simpleWidth(c), space: c == 32})
		}
		return out
	}
	for i := 0; i < len(s); {
		n := f.codeLen
		if n == 0 { // 混合長度
			if s[i] < 0x80 || i+1 >= len(s) {
				n = 1
			} else {
				n = 2
			}
		}
		if i+n > len(s) {
			n = len(s) - i
		}
		c := 0
		for k := 0; k < n; k++ {
			c = c<<8 | int(s[i+k])
		}
		i += n
		g := glyph{code: c, adv: f.compositeWidth(c), space: n == 1 && c == 32}
		if r, ok := f.toUni[c]; ok {
			g.runes = r
		} else if f.utf16Code && c > 0 {
			g.runes = []rune{rune(c)}
		}
		out = append(out, g)
	}
	return out
}

func (f *pdfFont) compositeWidth(c int) float64 {
	if w, ok := f.cidW[c]; ok {
		return w * f.scale
	}
	return f.dw * f.scale
}

func (f *pdfFont) simpleWidth(c int) float64 {
	if f.hasWidths {
		if i := c - f.first; i >= 0 && i < len(f.widths) {
			return f.widths[i] * f.scale
		}
		return f.missing * f.scale
	}
	if f.std == "courier" {
		return 0.6
	}
	return helveticaWidth(f.runeOf(c))
}

func (f *pdfFont) runeOf(c int) rune {
	if r, ok := f.diff[c]; ok {
		return r
	}
	if f.enc != nil && c >= 0 && c < 256 {
		return f.enc[c]
	}
	return rune(c)
}

func (f *pdfFont) simpleRunes(c int) []rune {
	if r, ok := f.toUni[c]; ok {
		return r
	}
	r := f.runeOf(c)
	if r == 0 || r == 0xFFFD {
		return nil
	}
	return []rune{r}
}

// helveticaWidth＝沒有 Widths 的內建字型（標準 14 字型）用的字寬（Helvetica AFM，單位 1/1000 → 回字級倍數）。
func helveticaWidth(r rune) float64 {
	if r >= 32 && r <= 126 {
		return float64(helv[r-32]) / 1000
	}
	if r >= 0x2E80 { // CJK 全形
		return 1
	}
	return 0.556
}

var helv = [95]int{
	278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
	556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
	1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
	667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
	333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
	556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
}

// ── ToUnicode CMap ──

// parseToUnicode 解 bfchar／bfrange，回 字碼→字，以及 codespacerange 推出的字碼位元組數（讀不到回 0）。
func parseToUnicode(v pdfread.Value) (map[int][]rune, int) {
	rd := v.Reader()
	if rd == nil {
		return nil, 0
	}
	defer rd.Close()
	buf := make([]byte, 0, 4096)
	tmp := make([]byte, 4096)
	for len(buf) < 4<<20 {
		n, err := rd.Read(tmp)
		buf = append(buf, tmp[:n]...)
		if err != nil {
			break
		}
	}
	toks := cmapTokens(buf)
	m := map[int][]rune{}
	codeLen := 0
	for i := 0; i < len(toks); i++ {
		switch toks[i].s {
		case "begincodespacerange":
			for i+1 < len(toks) && toks[i+1].hex {
				if codeLen == 0 {
					codeLen = len(toks[i+1].s) / 2
				}
				i += 2
			}
		case "beginbfchar":
			for i+2 < len(toks) && toks[i+1].hex {
				src, ok := hexInt(toks[i+1].s)
				if ok && toks[i+2].hex {
					m[src] = hexUTF16(toks[i+2].s)
				}
				i += 2
			}
		case "beginbfrange":
			for i+3 < len(toks) && toks[i+1].hex {
				lo, ok1 := hexInt(toks[i+1].s)
				hi, ok2 := hexInt(toks[i+2].s)
				if !ok1 || !ok2 || hi < lo || hi-lo > 70000 {
					i += 3
					continue
				}
				d := toks[i+3]
				if d.hex {
					base := hexUTF16(d.s)
					for c := lo; c <= hi; c++ {
						r := append([]rune(nil), base...)
						if len(r) > 0 {
							r[len(r)-1] += rune(c - lo)
						}
						m[c] = r
					}
					i += 3
				} else if d.s == "[" {
					j := i + 4
					c := lo
					for j < len(toks) && toks[j].s != "]" {
						if toks[j].hex && c <= hi {
							m[c] = hexUTF16(toks[j].s)
						}
						c++
						j++
					}
					i = j
				} else {
					i += 3
				}
			}
		}
	}
	return m, codeLen
}

type cmapTok struct {
	s   string
	hex bool
}

func cmapTokens(b []byte) []cmapTok {
	var out []cmapTok
	for i := 0; i < len(b); {
		c := b[i]
		switch {
		case c == '<' && i+1 < len(b) && b[i+1] == '<':
			i += 2
		case c == '>' && i+1 < len(b) && b[i+1] == '>':
			i += 2
		case c == '<':
			j := i + 1
			var sb strings.Builder
			for j < len(b) && b[j] != '>' {
				if b[j] > ' ' {
					sb.WriteByte(b[j])
				}
				j++
			}
			out = append(out, cmapTok{s: sb.String(), hex: true})
			i = j + 1
		case c == '[' || c == ']':
			out = append(out, cmapTok{s: string(c)})
			i++
		case c == '%':
			for i < len(b) && b[i] != '\n' && b[i] != '\r' {
				i++
			}
		case c <= ' ':
			i++
		case c == '/':
			j := i + 1
			for j < len(b) && b[j] > ' ' && b[j] != '/' && b[j] != '<' && b[j] != '[' && b[j] != ']' {
				j++
			}
			i = j
		case c == '(':
			depth := 0
			for i < len(b) {
				if b[i] == '\\' {
					i += 2
					continue
				}
				if b[i] == '(' {
					depth++
				} else if b[i] == ')' {
					depth--
					if depth == 0 {
						i++
						break
					}
				}
				i++
			}
		default:
			j := i
			for j < len(b) && b[j] > ' ' && b[j] != '<' && b[j] != '[' && b[j] != ']' && b[j] != '/' && b[j] != '(' {
				j++
			}
			if j == i {
				j = i + 1
			}
			out = append(out, cmapTok{s: string(b[i:j])})
			i = j
		}
	}
	return out
}

func hexInt(s string) (int, bool) {
	if len(s) > 8 {
		return 0, false
	}
	return parseHex(s)
}

func hexUTF16(s string) []rune {
	if len(s) == 2 { // 單位元組目的地
		if v, ok := parseHex(s); ok {
			return []rune{rune(v)}
		}
	}
	if len(s)%4 != 0 {
		s += strings.Repeat("0", 4-len(s)%4)
	}
	var u []int
	for i := 0; i+4 <= len(s); i += 4 {
		if v, ok := parseHex(s[i : i+4]); ok {
			u = append(u, v)
		}
	}
	var out []rune
	for i := 0; i < len(u); i++ {
		c := u[i]
		if c >= 0xD800 && c < 0xDC00 && i+1 < len(u) && u[i+1] >= 0xDC00 && u[i+1] < 0xE000 {
			out = append(out, rune(0x10000+((c-0xD800)<<10)+(u[i+1]-0xDC00)))
			i++
			continue
		}
		out = append(out, rune(c))
	}
	return out
}
