// Package officetext — .docx／.doc（舊版 Word）／.xlsx／.csv／.pptx → 純文字（Markdown）的「唯一一份」轉檔實作。
//
// inkstone/Arcrun#656（總監裁決 comment 1797136802890434）：
//
//	小幫手（collector）與雲端（Arcrun WASM 零件 office_text）轉同一份檔，必須轉出逐字相同的文字。
//	⇒ 兩邊不各寫一份，而是同一份原始碼：
//	    小幫手   ＝ 原生 Go 直接 import 本套件
//	    雲端     ＝ Arcrun 零件 registry/components/office_text 以 TinyGo 編成 WASM（本目錄原樣複製進去；
//	               scripts/check-office-text-sync.sh 比對兩邊每個檔的 sha256，不同就紅）
//	不准在別處再寫第二份 docx／xlsx／csv／pptx 的抽取邏輯。
//
// 限制（寫死在這裡，因為零件沙箱的限制是這個套件必須守的）：
//   - 只用 Go 標準庫＋x/text/norm；不碰檔案系統、網路、goroutine（零件沙箱禁止）。
//   - PDF 不在這裡：PDFium 5.2MB 放不進零件 2MB 上限（CONTRIBUTING-components.md），PDF 另案。
package officetext

import (
	"fmt"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// ErrNoText：檔案讀得到、格式也認得，但**抽不出任何文字**。呼叫端必須轉成使用者看得懂的訊息，
// 不准靜默略過（丟檔進去沒反應、用戶以為進去了其實是空的，是 leo 撞過的病）。
var ErrNoText = fmt.Errorf("檔案裡沒有可抽取的文字")

// ErrUnsupported：副檔名不在本套件負責的清單內。
var ErrUnsupported = fmt.Errorf("尚未支援的檔案格式")

// Exts 是本套件負責的副檔名（小寫、含點）。
var Exts = []string{".docx", ".doc", ".xlsx", ".csv", ".pptx"}

// Supports 回報副檔名（小寫、含點）是否歸本套件。
func Supports(ext string) bool {
	switch ext {
	case ".docx", ".doc", ".xlsx", ".csv", ".pptx":
		return true
	}
	return false
}

// ExtractDocx／ExtractXLSX／ExtractCSV／ExtractPPTX 是各格式的原始抽取（尚未做後處理正規化）。
func ExtractDocx(data []byte) (string, error) { return extractDocx(data) }
func ExtractDoc(data []byte) (string, error)  { return extractDoc(data) }
func ExtractXLSX(data []byte) (string, error) { return extractXLSX(data) }
func ExtractCSV(data []byte) (string, error)  { return extractCSV(data) }
func ExtractPPTX(data []byte) (string, error) { return extractPPTX(data) }

// MaxTableRows 是 csv／xlsx 表格的列數上限（超過會在輸出尾端明說截斷）。
const MaxTableRows = maxTableRows

// PptxNotesRe 的存在只為讓 collector 的「讀檔特例卡」（edgecases.go）找得到這個符號。
var PptxNotesRe = pptxNotesRe

// Convert：副檔名（小寫、含點）＋檔案位元組 → 模型可讀的文字。
//
// 後處理與小幫手 ConvertToText 完全同一條：
//   - docx／doc／csv／xlsx：抽完走完整 NormalizeText（含 NFKC）。
//   - pptx：抽取器自己在 XML CharData 層套完 NFKC，後處理只跑 NormalizeFormatting（避免全形「（備註）」被二次轉換）。
//
// 抽不出文字回 ErrNoText，副檔名不歸本套件回 ErrUnsupported——都不是「成功但空字串」。
func Convert(ext string, data []byte) (string, error) {
	switch ext {
	case ".pptx":
		txt, err := extractPPTX(data)
		if err != nil {
			return "", err
		}
		txt = NormalizeFormatting(txt)
		if strings.TrimSpace(txt) == "" {
			return "", ErrNoText
		}
		return txt, nil
	case ".docx", ".doc", ".csv", ".xlsx":
		var (
			txt string
			err error
		)
		switch ext {
		case ".docx":
			txt, err = extractDocx(data)
		case ".doc":
			txt, err = extractDoc(data)
		case ".csv":
			txt, err = extractCSV(data)
		default:
			txt, err = extractXLSX(data)
		}
		if err != nil {
			return "", err
		}
		txt = NormalizeText(txt)
		if strings.TrimSpace(txt) == "" {
			return "", ErrNoText
		}
		return txt, nil
	}
	return "", fmt.Errorf("%w：%s", ErrUnsupported, ext)
}

// NormalizeText 做兩件事，兩件都是實測後才加的：
//
//  1. **NFKC 正規化**：PDF 抽出的中文常出現「康熙部首」等相容字元變體
//     ——長得跟正常字一模一樣但碼位不同，會導致**使用者搜不到自己的檔案**。NFKC 把它們摺回正常字。
//  2. 去掉控制字元、統一換行、壓掉過量空行——抽出的文字常夾雜排版殘渣。
func NormalizeText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = norm.NFKC.String(s)
	return cleanup(s)
}

// NormalizeFormatting 與 NormalizeText 做同樣的格式清理，但**不**套 NFKC。
// 給「自己在 XML 文字片段上套完 NFKC」的抽取器（pptx）用，結構標記不被二次正規化。
func NormalizeFormatting(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return cleanup(s)
}

func cleanup(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		// 保留換行與 tab；其餘控制字元（\x00、\f 等）丟掉。
		if r == '\n' || r == '\t' {
			b.WriteRune(r)
			continue
		}
		if unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
	}
	// 連續 3 個以上換行壓成 2 個（保留段落感，去掉整頁空白）。
	out := b.String()
	for strings.Contains(out, "\n\n\n") {
		out = strings.ReplaceAll(out, "\n\n\n", "\n\n")
	}
	return strings.TrimSpace(out)
}
