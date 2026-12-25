---
tags: [內容管線, 案例經驗]
---
# 瀏覽器列印的PDF用純Go套件會讀成亂碼

- 狀態：已處理
- 類別：格式轉檔
- 來源：t73；system-dev/docs/3-specs/rag-wave1/pdf-extraction-options.md §3；collector/convert_pdf.go 檔頭
- 編號：pdf-chrome-print
- Go判斷：extractPDF
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
搜尋搜到垃圾、AI 讀到垃圾，用戶看不出來（比不收更糟）。

## 真實樣本
Chrome --headless --print-to-pdf 產出的中英混排 PDF；對照 cupsfilter、LaTeX 兩種產生器。純 Go 套件 ledongthuc/pdf 三種產生器只全對 0 個，瀏覽器列印那個整段全錯。

## 怎麼判斷是這一例
副檔名 .pdf 且文字層存在、但抽出內容不成句。不能靠肉眼判斷，要用三種產生器的真實 PDF 對照。

## 機器怎麼處理
引擎改用 PDFium（編成 WASM、由 wazero 在本行程跑，純 Go 無 CGo，用戶不必裝東西）；collector +10.43 MB 是已接受的代價（leo 07-27）。

## 歷史
2026-07-27 t73 可行性報告：leo 說「現在無法跑除了文字檔以外」。總管用三種產生器的真實 PDF（cupsfilter 中文、arXiv LaTeX 15 頁、Chrome 列印）比較純 Go 套件與 PDFium；純 Go 套件在 Chrome 列印那份全錯、另兩份部分錯，空白補不回來（套件回報字寬為 0，試過 GetTextByRow 座標補空白失敗）。選 PDFium，付 +10.43 MB，leo 當日定調「跑在客戶電腦，肥一點喘一點沒事」。

## 對應測試
- 測試：collector/convert_pdf_test.go::TestPDF_Chrome列印的中文PDF
