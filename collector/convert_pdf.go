// convert_pdf.go — PDF 抽文字（inkstone/Arcrun#669：文字轉換搬到 collector/pdftext，雲端零件與小幫手同一份）
//
// ⚠️ 2026-12-13 起：PDF「轉文字」不再用 PDFium——改走 pdftext（純 Go 抽字器＋版面還原），
// 雲端 pdf_text 零件編的是同一份原始碼，所以同一份 PDF 兩邊轉出逐字相同。
// PDFium（下面這段歷史說明）現在只剩一件事：把頁面畫成 PNG 給讀圖用（convert_pdf_render.go），那件事抽字器做不到。
//
// 以下是 PDFium 時代的說明，保留作為「為什麼 PDF 需要版面還原」的來歷：
//
// 為什麼 PDF 非要引擎不可（對照 docx/xlsx 只要 +0.31MB）：
//
//	PDF 是**印刷格式**——記的是「這個字畫在第 3 頁座標 (120,400)」，不是「第二段第五個字」。
//	要把散落的字元還原成通順文字，需要完整的排版還原邏輯。實測純 Go 的 PDF 套件
//	對「Chrome 列印出來的 PDF」直接吐整段亂碼（pdf-extraction-options.md §3），
//	而客戶最常丟的就是瀏覽器列印的 PDF。**把亂碼寫進知識庫比不收更糟**——
//	搜尋搜到垃圾、AI 讀到垃圾，而且用戶看不出來。
//
// 為什麼用戶不必裝任何東西（leo 2026-07-27 問「我的用戶可能不會自己裝 Python 環境」）：
//
//	PDFium 本體是 Google 的 C++ 引擎（Chrome 顯示 PDF 用的就是它），但我們用的是
//	**編譯成 WASM 的版本**，由 wazero（純 Go 的 WASM runtime）在本行程內跑。
//	`pdfium.wasm` 被 go:embed 進執行檔 ⇒ **用戶下載同一個 zip 解開就有**，
//	而且**我們自己也不需要 C/C++ 工具鏈**（CGO_ENABLED=0 編得過、Windows 交叉編譯一行成功）。
//
// 代價（實測，非估算）：collector 8.38 → 18.80 MB（+10.43 MB，壓縮後 +4.77 MB）。
// leo 2026-07-27 定調：「它全運作在客戶的電腦上，**就算肥一點跑的喘一點也沒事**」。
// 速度：1 頁 3–6 ms，15 頁 / 2.2 MB ＝ 134 ms。
//
// ⛔ **抽不出字的情況**：掃描件／翻拍的 PDF——PDFium **不做 OCR**，會回空字串。
// 這時回 ErrNoText 讓上層給用戶明確訊息，**絕不靜默當成空內容送出去**。
package collector

import (
	"fmt"
	"sync"
	"time"

	"arcrun-rag/pdftext"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/webassembly"
)

// 小幫手沿用的型別名（定義搬到 pdftext，雲端零件共用）。
type (
	PDFReadReport    = pdftext.PDFReadReport
	PDFTextTable     = pdftext.PDFTextTable
	PDFTextList      = pdftext.PDFTextList
	PDFTextParagraph = pdftext.PDFTextParagraph
	PDFImageTable    = pdftext.PDFImageTable
	VerbatimSection  = pdftext.VerbatimSection
)

var (
	pdfPool     pdfium.Pool
	pdfPoolOnce sync.Once
	pdfPoolErr  error
	// 同一時間只讓一個 goroutine 用 instance——pool 設定為單一 worker，
	// 而 daemon 可能併發處理多檔（scan 迴圈目前是循序，但別依賴那個假設）。
	pdfMu sync.Mutex
)

// initPDFPool 延後到第一次真的要讀 PDF 時才初始化。
//
// 為什麼不用 init()：WASM runtime 啟動要吃記憶體與時間，而**多數使用者的資料夾裡
// 可能一個 PDF 都沒有**。沒 PDF 就不該付這個代價。
// （注意：go:embed 的 wasm 位元組仍在執行檔裡，體積代價省不掉，省的是執行期記憶體。）
func initPDFPool() error {
	pdfPoolOnce.Do(func() {
		// inkstone/arcrun-rag#487：WASM 引擎第一次啟動要把 pdfium.wasm 編成機器碼；
		// 在慢機器或 ARM 版 Windows 的 x64 模擬上不知道要多久，所以記起訖時間並設時限，
		// 逾時就回錯（這個行程之後不再重試），不讓整輪卡在這裡。
		type res struct {
			pool pdfium.Pool
			err  error
		}
		ch := make(chan res, 1)
		t0 := time.Now()
		evLog("PDF 引擎（WASM）開始啟動")
		go func() {
			p, e := webassembly.Init(webassembly.Config{
				MinIdle:  1,
				MaxIdle:  1,
				MaxTotal: 1, // 單 worker 就夠：本用途是循序處理檔案，多開只是多吃記憶體
			})
			ch <- res{p, e}
		}()
		select {
		case r := <-ch:
			pdfPool, pdfPoolErr = r.pool, r.err
			evLog("PDF 引擎（WASM）啟動完成，花 %v，錯誤：%v", time.Since(t0).Round(time.Millisecond), r.err)
		case <-time.After(pdfInitLimit):
			pdfPoolErr = fmt.Errorf("PDF 引擎啟動超過 %v 沒完成", pdfInitLimit)
			evLog("PDF 引擎（WASM）啟動逾時：%v", pdfPoolErr)
		}
	})
	return pdfPoolErr
}

// pdfInitLimit：WASM 引擎啟動時限。Linux x64 實測約 2.3 秒；給 3 分鐘涵蓋慢機器與模擬環境。
const pdfInitLimit = 3 * time.Minute

func extractPDF(data []byte) (string, error) {
	txt, _, err := extractPDFDetailed(data)
	return txt, err
}

// extractPDFDetailed＝extractPDF，多回一份「讀不到什麼」的盤點（圖片表、大圖頁），
// 全文每頁前帶頁界〔PDF 第 N 頁〕（inkstone/arcrun-rag#253，見 pdftext/report.go）。
func extractPDFDetailed(data []byte) (string, *PDFReadReport, error) {
	return pdftext.ExtractDetailed(data)
}
