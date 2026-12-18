// extract.go — PDF → 逐頁的「字元框＋頁文字＋大圖指紋」（inkstone/Arcrun#669）。
//
// 這是雲端 office_text 同款的「唯一一份」PDF 抽字器：小幫手原生跑它、雲端零件（pdf_text）編成 WASM 跑它，
// 所以同一份 PDF 兩邊轉出逐字相同。取代原本的 PDFium（5.2MB，放不進零件、wazero 也不能在 wasm 裡跑）。
// 文字層的版面還原（表／條列／段落／圖表刻度）沿用原本吃「字元框」的那批程式，只是字元框現在由這裡產生。
package pdftext

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"sort"
	"strings"

	"arcrun-rag/pdftext/pdfread"
)

// 一頁的原始觀察（餵給後面的版面還原）。
type extractedPage struct {
	W, H      float64
	Chars     []pdfTextRect
	Text      string
	ImageSigs []string
}

type mat [6]float64

var ident = mat{1, 0, 0, 1, 0, 0}

// mul＝a 先、b 後（PDF 慣例：新矩陣 × 舊矩陣 寫成 mul(new, old)）。
func mul(a, b mat) mat {
	return mat{
		a[0]*b[0] + a[1]*b[2], a[0]*b[1] + a[1]*b[3],
		a[2]*b[0] + a[3]*b[2], a[2]*b[1] + a[3]*b[3],
		a[4]*b[0] + a[5]*b[2] + b[4], a[4]*b[1] + a[5]*b[3] + b[5],
	}
}

func (m mat) apply(x, y float64) (float64, float64) {
	return m[0]*x + m[2]*y + m[4], m[1]*x + m[3]*y + m[5]
}

type gstate struct {
	ctm       mat
	font      *pdfFont
	fs        float64
	tc, tw    float64
	th        float64 // 水平縮放（1＝100%）
	tl, trise float64
}

// pageExtractor＝處理一頁。
type pageExtractor struct {
	page      pdfread.Page
	fonts     map[string]*pdfFont // 以字型字典的物件識別快取
	fontByKey map[string]*pdfFont
	out       []placed
	images    []imgObj
	depth     int
	pageArea  float64
}

// placed＝一個放好位置的字（含它所屬的 show 運算序號，用來判斷換行）。
type placed struct {
	rect pdfTextRect
	op   int
	sp   bool // 這個字本身是空白
}

type imgObj struct {
	area float64
	sig  string
}

func extractPages(data []byte) ([]extractedPage, error) {
	var r *pdfread.Reader
	var err error
	func() {
		defer func() {
			if e := recover(); e != nil {
				err = fmt.Errorf("%v", e)
			}
		}()
		r, err = pdfread.NewReaderEncrypted(bytes.NewReader(data), int64(len(data)), func() string { return "" })
	}()
	if err != nil || r == nil {
		return nil, fmt.Errorf("PDF 打不開（可能損壞或有密碼保護）：%v", err)
	}
	var pages []pdfread.Page
	func() {
		defer func() { _ = recover() }()
		pages = r.Pages()
	}()
	if len(pages) == 0 {
		return nil, fmt.Errorf("PDF 打不開（讀不到任何頁）")
	}
	fontCache := map[string]*pdfFont{}
	out := make([]extractedPage, 0, len(pages))
	for _, pg := range pages {
		ep := extractedPage{}
		func() {
			defer func() {
				if e := recover(); e != nil {
					ep = extractedPage{Text: "", W: -1}
				}
			}()
			ep = extractOnePage(pg, fontCache)
		}()
		out = append(out, ep)
	}
	return out, nil
}

func pageBox(pg pdfread.Page) (x0, y0, w, h float64) {
	b := pg.FindInherited("CropBox")
	if b.Kind() != pdfread.Array || b.Len() < 4 {
		b = pg.FindInherited("MediaBox")
	}
	if b.Kind() != pdfread.Array || b.Len() < 4 {
		return 0, 0, 612, 792
	}
	a, c := b.Index(0).Float64(), b.Index(2).Float64()
	d, e := b.Index(1).Float64(), b.Index(3).Float64()
	x0, y0 = math.Min(a, c), math.Min(d, e)
	w, h = math.Abs(c-a), math.Abs(e-d)
	if w <= 0 || h <= 0 {
		return 0, 0, 612, 792
	}
	return
}

func extractOnePage(pg pdfread.Page, fonts map[string]*pdfFont) extractedPage {
	x0, y0, w, h := pageBox(pg)
	pe := &pageExtractor{page: pg, fontByKey: fonts, pageArea: w * h}
	res := pg.FindInherited("Resources")
	base := mat{1, 0, 0, 1, -x0, -y0}
	pe.run(pg.V.Key("Contents"), res, gstate{ctm: base, th: 1})
	ep := extractedPage{W: w, H: h}
	for _, p := range pe.out {
		ep.Chars = append(ep.Chars, p.rect)
	}
	ep.Text = assemblePageText(pe.out)
	for _, im := range pe.images {
		if im.area > bigImageFrac*pe.pageArea {
			ep.ImageSigs = append(ep.ImageSigs, im.sig)
		}
	}
	return ep
}

func (pe *pageExtractor) fontFor(res pdfread.Value, name string) *pdfFont {
	fd := res.Key("Font").Key(name)
	if fd.IsNull() {
		return nil
	}
	key := fd.String()
	if len(key) > 200 {
		key = key[:200]
	}
	key = name + "|" + key
	if f, ok := pe.fontByKey[key]; ok {
		return f
	}
	f := loadFont(fd)
	pe.fontByKey[key] = f
	return f
}

// run 解一段內容串流（頁面或 form XObject）。
func (pe *pageExtractor) run(contents pdfread.Value, res pdfread.Value, gs gstate) {
	if pe.depth > 8 || contents.IsNull() {
		return
	}
	var stack []gstate
	var tm, tlm mat
	show := func(s string) {
		if gs.font == nil {
			return
		}
		op := pe.nextOp()
		for _, g := range gs.font.decode(s) {
			trm := mul(mat{gs.fs * gs.th, 0, 0, gs.fs, 0, gs.trise}, mul(tm, gs.ctm))
			wpx := g.adv
			asc, desc := gs.font.asc, gs.font.desc
			xa, ya := trm.apply(0, desc)
			xb, yb := trm.apply(wpx, asc)
			left, right := math.Min(xa, xb), math.Max(xa, xb)
			bot, top := math.Min(ya, yb), math.Max(ya, yb)
			size := math.Abs(gs.fs) * math.Sqrt(math.Abs(tmDet(mul(tm, gs.ctm))))
			txt := string(foldRadicals(g.runes))
			if len(g.runes) > 0 {
				pe.out = append(pe.out, placed{
					rect: pdfTextRect{Text: txt, Left: left, Right: right, Top: top, Bottom: bot, Size: size},
					op:   op, sp: strings.TrimSpace(txt) == "",
				})
			}
			tx := (g.adv*gs.fs + gs.tc)
			if g.space {
				tx += gs.tw
			}
			tm = mul(mat{1, 0, 0, 1, tx * gs.th, 0}, tm)
		}
	}
	num := func(stk *pdfread.Stack, n int) []float64 {
		v := make([]float64, n)
		for i := n - 1; i >= 0; i-- {
			v[i] = stk.Pop().Float64()
		}
		return v
	}
	pdfread.Interpret(contents, func(stk *pdfread.Stack, op string) {
		defer func() {
			if e := recover(); e != nil {
				// 單一運算壞掉不拖累整頁
				for stk.Len() > 0 {
					stk.Pop()
				}
			}
		}()
		switch op {
		case "q":
			stack = append(stack, gs)
			if len(stack) > 256 {
				stack = stack[1:]
			}
		case "Q":
			if n := len(stack); n > 0 {
				gs = stack[n-1]
				stack = stack[:n-1]
			}
		case "cm":
			v := num(stk, 6)
			gs.ctm = mul(mat{v[0], v[1], v[2], v[3], v[4], v[5]}, gs.ctm)
		case "BT":
			tm, tlm = ident, ident
		case "ET":
		case "Tf":
			sz := stk.Pop().Float64()
			nm := stk.Pop().Name()
			gs.font = pe.fontFor(res, nm)
			gs.fs = sz
		case "Tc":
			gs.tc = stk.Pop().Float64()
		case "Tw":
			gs.tw = stk.Pop().Float64()
		case "Tz":
			gs.th = stk.Pop().Float64() / 100
		case "TL":
			gs.tl = stk.Pop().Float64()
		case "Ts":
			gs.trise = stk.Pop().Float64()
		case "Td":
			v := num(stk, 2)
			tlm = mul(mat{1, 0, 0, 1, v[0], v[1]}, tlm)
			tm = tlm
		case "TD":
			v := num(stk, 2)
			gs.tl = -v[1]
			tlm = mul(mat{1, 0, 0, 1, v[0], v[1]}, tlm)
			tm = tlm
		case "Tm":
			v := num(stk, 6)
			tm = mat{v[0], v[1], v[2], v[3], v[4], v[5]}
			tlm = tm
		case "T*":
			tlm = mul(mat{1, 0, 0, 1, 0, -gs.tl}, tlm)
			tm = tlm
		case "Tj":
			show(stk.Pop().RawString())
		case "'":
			tlm = mul(mat{1, 0, 0, 1, 0, -gs.tl}, tlm)
			tm = tlm
			show(stk.Pop().RawString())
		case "\"":
			s := stk.Pop().RawString()
			gs.tc = stk.Pop().Float64()
			gs.tw = stk.Pop().Float64()
			tlm = mul(mat{1, 0, 0, 1, 0, -gs.tl}, tlm)
			tm = tlm
			show(s)
		case "TJ":
			arr := stk.Pop()
			for i := 0; i < arr.Len(); i++ {
				x := arr.Index(i)
				switch x.Kind() {
				case pdfread.String:
					show(x.RawString())
				case pdfread.Integer, pdfread.Real:
					tm = mul(mat{1, 0, 0, 1, -x.Float64() / 1000 * gs.fs * gs.th, 0}, tm)
				}
			}
		case "Do":
			nm := stk.Pop().Name()
			xo := res.Key("XObject").Key(nm)
			switch xo.Key("Subtype").Name() {
			case "Image":
				pe.addImage(xo, gs.ctm)
			case "Form":
				pe.depth++
				sub := gs
				if m := xo.Key("Matrix"); m.Kind() == pdfread.Array && m.Len() >= 6 {
					sub.ctm = mul(mat{m.Index(0).Float64(), m.Index(1).Float64(), m.Index(2).Float64(), m.Index(3).Float64(), m.Index(4).Float64(), m.Index(5).Float64()}, gs.ctm)
				}
				r2 := xo.Key("Resources")
				if r2.IsNull() {
					r2 = res
				}
				pe.run(xo, r2, sub)
				pe.depth--
			}
		default:
			// 其他運算（路徑、顏色、gs…）：清掉運算元即可
			for stk.Len() > 0 {
				stk.Pop()
			}
		}
	})
}

func tmDet(m mat) float64 { return m[0]*m[3] - m[1]*m[2] }

var opCounter int

func (pe *pageExtractor) nextOp() int { opCounter++; return opCounter }

func (pe *pageExtractor) addImage(xo pdfread.Value, ctm mat) {
	// 單位正方形經 ctm 的面積
	area := math.Abs(tmDet(ctm))
	sig := ""
	// 先記上這張圖，再算指紋：指紋算不出來也不能讓圖消失。
	// 掃描檔的整頁圖多半是 JPEG（DCTDecode），用會解碼的 Reader 會 panic 被外層吞掉，
	// 整頁就被當成「沒有圖、沒有字」而不送讀圖（inkstone/arcrun-rag#458 打包時在真實掃描檔上查到）。
	// 指紋只拿來判斷「同一張圖重複出現＝底圖」，取未解碼的原始位元組即可（同舊 PDFium GetImageDataRaw）。
	pe.images = append(pe.images, imgObj{area: area})
	if area > bigImageFrac*pe.pageArea {
		func() {
			defer func() { _ = recover() }()
			if rd := xo.RawReader(); rd != nil {
				hsh := sha256.New()
				io.CopyN(hsh, rd, 1<<20) //nolint:errcheck
				rd.Close()
				sig = hex.EncodeToString(hsh.Sum(nil)[:12])
			}
		}()
		pe.images[len(pe.images)-1].sig = sig
	}
}

// assemblePageText：依內容串流順序把字接成頁文字（等同 PDFium GetPageText 的作法）：
// 換列（垂直位移超過字高的一半、或同列往回跳）→ 換行；同列且間隙夠大 → 補一個空白。
func assemblePageText(ps []placed) string {
	var sb strings.Builder
	var prev *placed
	for i := range ps {
		c := &ps[i]
		if prev != nil {
			size := math.Max(c.rect.Size, prev.rect.Size)
			if size <= 0 {
				size = c.rect.Top - c.rect.Bottom
			}
			pcy := (prev.rect.Top + prev.rect.Bottom) / 2
			ccy := (c.rect.Top + c.rect.Bottom) / 2
			dy := math.Abs(ccy - pcy)
			gap := c.rect.Left - prev.rect.Right
			switch {
			case dy > 0.5*size || (c.op != prev.op && gap < -2*size):
				trimTrailingSpace(&sb)
				sb.WriteByte('\n')
			case !c.sp && !prev.sp && gap > 0.2*size && c.op != prev.op:
				sb.WriteByte(' ')
			case !c.sp && !prev.sp && gap > 0.35*size:
				sb.WriteByte(' ')
			}
		}
		if c.sp && (prev == nil || prev.sp || sb.Len() == 0 || strings.HasSuffix(sb.String(), "\n")) {
			prev = c
			continue // 連續空白與行首空白不收（PDFium 同樣把它們收成一個／丟掉）
		}
		sb.WriteString(c.rect.Text)
		prev = c
	}
	trimTrailingSpace(&sb)
	return sb.String()
}

func trimTrailingSpace(sb *strings.Builder) {
	s := sb.String()
	t := strings.TrimRight(s, " ")
	if len(t) != len(s) {
		sb.Reset()
		sb.WriteString(t)
	}
}

// sortedCopy 供測試用。
func sortedCopy(in []float64) []float64 {
	o := append([]float64(nil), in...)
	sort.Float64s(o)
	return o
}

// foldRadicals 把「CJK 部首補充區」的字摺回常用字（ToUnicode 常把「西」寫成 ⻄ U+2EC4，搜不到）。
func foldRadicals(rs []rune) []rune {
	for i, r := range rs {
		var to rune
		switch r {
		case 0x2EC4:
			to = '西'
		case 0x2ED1:
			to = '長'
		case 0x2EE9:
			to = '黃'
		case 0x2EEC:
			to = '齊'
		}
		if to != 0 {
			out := append([]rune(nil), rs...)
			out[i] = to
			rs = out
		}
	}
	return rs
}
