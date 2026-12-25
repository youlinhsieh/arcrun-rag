---
tags: [內容管線, 案例經驗]
---
# PDF 字級回報失真，版面文字被拆成單字元的「表」

- 狀態：已處理
- 類別：表格
- 來源：inkstone/arcrun-rag#274（母票 #269 c21334）；collector/pdftext/table.go
- 編號：pdf-shattered-text
- Go判斷：normalizeRectSizes
- LLM萃取要求：無（Go 機械還原，拆碎的表直接標「無法逐字抽取」，不經 LLM）

## 症狀（用戶看到什麼）
文件卡「原文表格」段出現 `第 1 列｜D｜b｜l｜C｜l｜H｜i｜h…` 這種一個字母一格的亂碼。業務若引用會把錯的規格報給客人。

## 真實樣本
Saber 型錄 `06-Saber Brochure_20250606.pdf`（InDesign 輸出）。業務以為是「直排表格」，實查不是直排：
1. 這份 PDF 每個字元 PDFium 都回報字級 1.0，字框其實 8–12 點高（字型矩陣縮放）。儲存格斷開門檻是「字級 × 0.8」＝0.8 點，字母之間 1–2 點的間隙全超過，整頁每個字元各自成格，橫排的內文被認成表。
2. 「-」「•」「,」等標點字框只有 1–3 點高，字級 1.0 不觸發失真條件，會把同一行切成兩列。
3. 第 1 頁有 x 為負的隱藏文字（頁外）。
4. 第 9 頁是沿弧線／斜排的圖上標籤（Aircraft High Speed…），本來就不是表，也沒有逐字的可能。

## 怎麼判斷是這一例
- 字級小於字框高度的 60%（`normalizeRectSizes`）：失真，改用本頁字框高度第 75 百分位 × 1.3 當字級；失真頁上小於估值 40% 的字級（標點）一併改。
- 還原出來的表有 ≥12 格且單字元格 ≥35%（`tableShattered`；實測真規格表最高 25%，圖上標籤 37–70%）：判為拆碎。
- 字框完全落在頁面外（`offPage`）：丟掉。

## 機器怎麼處理
修字級後正常橫排的字不再被拆；拆碎的表不輸出任何列，改在文件卡寫一段「無法逐字抽取的表格：PDF 第 N 頁疑似有表格，但文字層的字被拆成單字元，無法逐字抽取，請查原檔」。已知限制：刻意字距很寬的標題（例 `Application For`）仍可能帶多餘空白。

## 歷史
2026-10-18 #269 c21334 那輪工人回報 Saber 的「原文表格」是亂碼；#274 查出根因是字級失真而非直排。不破壞 #253 已驗過的 CompactB 橫排表格。

## 對應測試
- 測試：collector/pdftext/shatter_test.go::TestDetectTextTables_字級失真的真規格表仍逐格還原
- 測試：collector/pdftext/shatter_test.go::TestNormalizeRectSizes_字級失真時不把每個字母拆成儲存格
- 測試：collector/pdftext/shatter_test.go::TestNormalizeRectSizes_標點的字級也一併修
- 測試：collector/pdftext/shatter_test.go::TestTableShattered_大半單字元的表不輸出原字串
- 測試：collector/pdftext/shatter_test.go::TestVerbatimSections_拆碎的表明標無法逐字抽取而不輸出亂碼
- 測試：collector/pdftext/shatter_test.go::TestPDF真樣本_Saber型錄不再吐單字元亂碼
