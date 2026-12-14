// doc.go — 舊版 Word（.doc，OLE2／複合文件）抽文字，純 Go、零外部依賴。
//
// inkstone/arcrun-rag#449：舊版 .doc 報價單原本在畫面標「⊘ 讀不了」。
//
// 結構（[MS-CFB]＋[MS-DOC]）：
//
//	.doc ＝ 一個迷你檔案系統（OLE2）。裡面有 WordDocument 串流（內文位元組）與
//	0Table／1Table 串流（FIB 的旗標選一個）。文字不是連續存放，而是由 CLX 裡的
//	「片段表（piece table）」說每一段的字元位置（CP）在檔案哪個位移、是 8 位元還是 UTF-16。
//
// 與 docx／xlsx 同一個套件（唯一一份實作，雲端 WASM 零件 office_text 編同一份原始碼，Arcrun#656）。
//
// 範圍：只取主文（ccpText）。頁首頁尾、註腳與文字方塊略過（與 docx 的取捨一致）。
// 加密、Word 6/95 以前（沒有片段表）的格式：Word 6/95 走簡單路徑，加密直接回清楚的錯。
package officetext

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"strings"
	"unicode/utf16"
)

var cfbMagic = []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}

const (
	cfbEndOfChain = 0xFFFFFFFE
	cfbFreeSect   = 0xFFFFFFFF
)

// cfbFile＝讀進記憶體的複合文件。
type cfbFile struct {
	data       []byte
	sectorSize int
	miniSize   int
	miniCutoff uint32
	fat        []uint32
	miniFAT    []uint32
	miniStream []byte
	dirs       []cfbDirEntry
}

type cfbDirEntry struct {
	name  string
	typ   byte
	start uint32
	size  uint64
	left  uint32
	right uint32
	child uint32
}

func (c *cfbFile) sector(id uint32) ([]byte, error) {
	off := (uint64(id) + 1) * uint64(c.sectorSize)
	end := off + uint64(c.sectorSize)
	if end > uint64(len(c.data)) {
		return nil, fmt.Errorf("doc 損壞：區段 %d 超出檔案", id)
	}
	return c.data[off:end], nil
}

func (c *cfbFile) chain(start uint32, table []uint32) ([]uint32, error) {
	var ids []uint32
	seen := map[uint32]bool{}
	for id := start; id != cfbEndOfChain; {
		if id == cfbFreeSect || int(id) >= len(table) || seen[id] {
			return nil, fmt.Errorf("doc 損壞：區段鏈中斷")
		}
		seen[id] = true
		ids = append(ids, id)
		id = table[id]
	}
	return ids, nil
}

func openCFB(data []byte) (*cfbFile, error) {
	if len(data) < 512 || !bytes.Equal(data[:8], cfbMagic) {
		return nil, fmt.Errorf("不是舊版 Office（OLE）檔案")
	}
	le := binary.LittleEndian
	c := &cfbFile{data: data}
	shift := le.Uint16(data[0x1E:])
	if shift < 7 || shift > 16 {
		return nil, fmt.Errorf("doc 損壞：區段大小不合理")
	}
	c.sectorSize = 1 << shift
	c.miniSize = 1 << le.Uint16(data[0x20:])
	c.miniCutoff = le.Uint32(data[0x38:])
	numFAT := le.Uint32(data[0x2C:])
	dirStart := le.Uint32(data[0x30:])
	miniStart := le.Uint32(data[0x3C:])
	numMini := le.Uint32(data[0x40:])
	difStart := le.Uint32(data[0x44:])
	numDif := le.Uint32(data[0x48:])

	// FAT 區段清單：標頭 109 個＋DIFAT 鏈
	var fatSecs []uint32
	for i := 0; i < 109; i++ {
		v := le.Uint32(data[0x4C+4*i:])
		if v != cfbFreeSect {
			fatSecs = append(fatSecs, v)
		}
	}
	perSec := c.sectorSize / 4
	for d, id := uint32(0), difStart; d < numDif && id != cfbEndOfChain && id != cfbFreeSect; d++ {
		sec, err := c.sector(id)
		if err != nil {
			return nil, err
		}
		for i := 0; i < perSec-1; i++ {
			v := le.Uint32(sec[4*i:])
			if v != cfbFreeSect {
				fatSecs = append(fatSecs, v)
			}
		}
		id = le.Uint32(sec[4*(perSec-1):])
	}
	if uint32(len(fatSecs)) > numFAT && numFAT > 0 {
		fatSecs = fatSecs[:numFAT]
	}
	for _, id := range fatSecs {
		sec, err := c.sector(id)
		if err != nil {
			return nil, err
		}
		for i := 0; i < perSec; i++ {
			c.fat = append(c.fat, le.Uint32(sec[4*i:]))
		}
	}

	// 目錄
	dirBytes, err := c.readChain(dirStart, c.fat, c.sectorSize, 0)
	if err != nil {
		return nil, err
	}
	for i := 0; i+128 <= len(dirBytes); i += 128 {
		e := dirBytes[i : i+128]
		nameLen := int(le.Uint16(e[64:]))
		if nameLen > 64 {
			nameLen = 64
		}
		var u []uint16
		for j := 0; j+1 < nameLen-1 && j+1 < 64; j += 2 {
			u = append(u, le.Uint16(e[j:]))
		}
		c.dirs = append(c.dirs, cfbDirEntry{
			name:  string(utf16.Decode(u)),
			typ:   e[66],
			left:  le.Uint32(e[68:]),
			right: le.Uint32(e[72:]),
			child: le.Uint32(e[76:]),
			start: le.Uint32(e[116:]),
			size:  le.Uint64(e[120:]),
		})
	}
	if len(c.dirs) == 0 || c.dirs[0].typ != 5 {
		return nil, fmt.Errorf("doc 損壞：找不到根目錄")
	}

	// mini FAT 與 mini stream（小於門檻的串流住在這裡）
	if numMini > 0 && miniStart != cfbEndOfChain {
		mb, err := c.readChain(miniStart, c.fat, c.sectorSize, 0)
		if err != nil {
			return nil, err
		}
		for i := 0; i+4 <= len(mb); i += 4 {
			c.miniFAT = append(c.miniFAT, le.Uint32(mb[i:]))
		}
		root := c.dirs[0]
		c.miniStream, err = c.readChain(root.start, c.fat, c.sectorSize, root.size)
		if err != nil {
			return nil, err
		}
	}
	return c, nil
}

// readChain 依鏈串起位元組。size==0 表示不截斷。
func (c *cfbFile) readChain(start uint32, table []uint32, unit int, size uint64) ([]byte, error) {
	ids, err := c.chain(start, table)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(ids)*unit)
	for _, id := range ids {
		var b []byte
		if unit == c.sectorSize {
			b, err = c.sector(id)
			if err != nil {
				return nil, err
			}
		} else {
			off := uint64(id) * uint64(unit)
			if off+uint64(unit) > uint64(len(c.miniStream)) {
				return nil, fmt.Errorf("doc 損壞：mini 區段超出範圍")
			}
			b = c.miniStream[off : off+uint64(unit)]
		}
		out = append(out, b...)
	}
	if size > 0 && uint64(len(out)) > size {
		out = out[:size]
	}
	return out, nil
}

// stream 依名稱（根目錄底下）取串流內容。
func (c *cfbFile) stream(name string) ([]byte, bool, error) {
	for _, e := range c.dirs[1:] {
		if e.typ != 2 || !strings.EqualFold(e.name, name) {
			continue
		}
		if e.size < uint64(c.miniCutoff) {
			b, err := c.readChain(e.start, c.miniFAT, c.miniSize, e.size)
			return b, true, err
		}
		b, err := c.readChain(e.start, c.fat, c.sectorSize, e.size)
		return b, true, err
	}
	return nil, false, nil
}

// ExtractDoc＝舊版 .doc → 純文字。
func extractDoc(data []byte) (string, error) {
	cf, err := openCFB(data)
	if err != nil {
		return "", fmt.Errorf("讀不了這份舊版 Word：%w", err)
	}
	wd, ok, err := cf.stream("WordDocument")
	if err != nil {
		return "", err
	}
	if !ok || len(wd) < 0x20 {
		return "", fmt.Errorf("這個 OLE 檔裡沒有 Word 文件內容（可能是舊版 Excel／PowerPoint 改了副檔名）")
	}
	le := binary.LittleEndian
	if le.Uint16(wd[0:]) != 0xA5EC {
		return "", fmt.Errorf("doc 格式不認得（wIdent=0x%04X）", le.Uint16(wd[0:]))
	}
	nFib := le.Uint16(wd[2:])
	flags := le.Uint16(wd[0x0A:])
	if flags&0x0100 != 0 {
		return "", fmt.Errorf("這份舊版 Word 有加密（需要密碼），讀不了")
	}

	var raw string
	if nFib < 0x00C1 {
		// Word 6/95：沒有片段表，文字連續放在 fcMin..fcMac，8 位元。
		fcMin, fcMac := le.Uint32(wd[0x18:]), le.Uint32(wd[0x1C:])
		if fcMin > fcMac || uint64(fcMac) > uint64(len(wd)) {
			return "", fmt.Errorf("doc 損壞：文字範圍不合理")
		}
		raw = decodeCP1252(wd[fcMin:fcMac])
	} else {
		raw, err = docPieceText(cf, wd, flags)
		if err != nil {
			return "", err
		}
	}
	return cleanDocText(raw), nil
}

func docPieceText(cf *cfbFile, wd []byte, flags uint16) (string, error) {
	le := binary.LittleEndian
	if len(wd) < 0x1A6 {
		return "", fmt.Errorf("doc 損壞：檔頭太短")
	}
	ccpText := int(le.Uint32(wd[0x4C:]))
	fcClx, lcbClx := le.Uint32(wd[0x1A2:]), le.Uint32(wd[0x1A6:])
	tblName := "0Table"
	if flags&0x0200 != 0 {
		tblName = "1Table"
	}
	tbl, ok, err := cf.stream(tblName)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("doc 損壞：找不到 %s", tblName)
	}
	if uint64(fcClx)+uint64(lcbClx) > uint64(len(tbl)) || lcbClx == 0 {
		return "", fmt.Errorf("doc 損壞：文字片段表位置不合理")
	}
	clx := tbl[fcClx : fcClx+lcbClx]
	// 跳過 Prc（0x01），找 Pcdt（0x02）
	i := 0
	for i < len(clx) && clx[i] == 0x01 {
		if i+3 > len(clx) {
			return "", fmt.Errorf("doc 損壞：CLX 截斷")
		}
		i += 3 + int(le.Uint16(clx[i+1:]))
	}
	if i+5 > len(clx) || clx[i] != 0x02 {
		return "", fmt.Errorf("doc 損壞：找不到片段表")
	}
	lcb := int(le.Uint32(clx[i+1:]))
	plc := clx[i+5:]
	if lcb > len(plc) {
		lcb = len(plc)
	}
	plc = plc[:lcb]
	n := (len(plc) - 4) / 12 // n+1 個 CP（4 位元組）＋ n 個 PCD（8 位元組）
	if n <= 0 {
		return "", ErrNoText
	}
	var sb strings.Builder
	for k := 0; k < n; k++ {
		cpStart := int(le.Uint32(plc[4*k:]))
		cpEnd := int(le.Uint32(plc[4*(k+1):]))
		if cpStart >= ccpText {
			break
		}
		if cpEnd > ccpText {
			cpEnd = ccpText
		}
		if cpEnd <= cpStart {
			continue
		}
		pcd := plc[4*(n+1)+8*k:]
		fc := le.Uint32(pcd[2:])
		count := cpEnd - cpStart
		if fc&0x40000000 != 0 {
			off := int((fc &^ 0x40000000) / 2)
			if off < 0 || off+count > len(wd) {
				return "", fmt.Errorf("doc 損壞：文字片段超出範圍")
			}
			sb.WriteString(decodeCP1252(wd[off : off+count]))
		} else {
			off := int(fc)
			if off < 0 || off+2*count > len(wd) {
				return "", fmt.Errorf("doc 損壞：文字片段超出範圍")
			}
			u := make([]uint16, count)
			for j := range u {
				u[j] = le.Uint16(wd[off+2*j:])
			}
			sb.WriteString(string(utf16.Decode(u)))
		}
	}
	return sb.String(), nil
}

// cp1252High＝Windows-1252 的 0x80–0x9F（其餘位元組與 Latin-1／Unicode 同碼位）。
// 手寫表而不 import x/text/encoding/charmap：零件沙箱（TinyGo）只准標準庫＋x/text/norm。
var cp1252High = [32]rune{
	0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
	0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178,
}

func decodeCP1252(b []byte) string {
	var sb strings.Builder
	sb.Grow(len(b))
	for _, c := range b {
		if c >= 0x80 && c <= 0x9F {
			sb.WriteRune(cp1252High[c-0x80])
		} else {
			sb.WriteRune(rune(c))
		}
	}
	return sb.String()
}

// cleanDocText 把 Word 的控制字元轉成純文字：
// \r 段落→換行；\a 表格儲存格／列尾→tab（列尾連續兩個 \a 當換行）；\v 與 \f 換行；
// 欄位 \x13 指令 \x14 結果 \x15：留結果、丟指令；其餘控制字元丟棄。
func cleanDocText(s string) string {
	var sb strings.Builder
	rs := []rune(s)
	depth := 0 // 欄位巢狀
	inInstr := []bool{}
	for i := 0; i < len(rs); i++ {
		r := rs[i]
		switch {
		case r == 0x13:
			depth++
			inInstr = append(inInstr, true)
		case r == 0x14:
			if len(inInstr) > 0 {
				inInstr[len(inInstr)-1] = false
			}
		case r == 0x15:
			if len(inInstr) > 0 {
				inInstr = inInstr[:len(inInstr)-1]
				depth--
			}
		case len(inInstr) > 0 && inInstr[len(inInstr)-1]:
			// 欄位指令（HYPERLINK、PAGE 等）略過
		case r == '\r', r == 0x0B, r == 0x0C:
			sb.WriteByte('\n')
		case r == 0x07:
			if i+1 < len(rs) && rs[i+1] == 0x07 {
				sb.WriteByte('\n')
				i++
			} else {
				sb.WriteByte('\t')
			}
		case r == '\t', r == '\n':
			sb.WriteRune(r)
		case r == 0x1E:
			sb.WriteByte('-')
		case r == 0x1F, r == 0xA0:
			if r == 0xA0 {
				sb.WriteByte(' ')
			}
		case r < 0x20:
			// 圖片 \x01、繪圖物件 \x08 等：丟棄
		default:
			sb.WriteRune(r)
		}
	}
	_ = depth
	return sb.String()
}
