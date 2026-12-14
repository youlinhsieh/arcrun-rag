// convert_office.go — .docx／.xlsx／.csv／.pptx 的轉檔入口（薄殼）。
//
// 轉檔本體在 officetext 套件（collector/officetext，**唯一一份**）。
// inkstone/Arcrun#656：雲端的 Arcrun WASM 零件 office_text 用 TinyGo 編同一份原始碼，
// 所以同一份檔丟給小幫手或傳到雲端知識庫，轉出的文字逐字相同。
// 不准在這裡（或任何別處）再寫第二份這四種格式的抽取邏輯。
//
// 下面這些符號保留原名，因為「讀檔特例卡」（edgecases.go 的 Detector）與既有測試都用這些名字找人。
package collector

import "arcrun-rag/officetext"

func extractDocx(data []byte) (string, error) { return officetext.ExtractDocx(data) }
func extractDoc(data []byte) (string, error)  { return officetext.ExtractDoc(data) }
func extractXLSX(data []byte) (string, error) { return officetext.ExtractXLSX(data) }
func extractCSV(data []byte) (string, error)  { return officetext.ExtractCSV(data) }
func extractPPTX(data []byte) (string, error) { return officetext.ExtractPPTX(data) }

// maxTableRows：csv／xlsx 表格列數上限（定義在 officetext）。
const maxTableRows = officetext.MaxTableRows

// pptxNotesRe：pptx 備註頁的檔名樣式（定義在 officetext）。
var pptxNotesRe = officetext.PptxNotesRe
