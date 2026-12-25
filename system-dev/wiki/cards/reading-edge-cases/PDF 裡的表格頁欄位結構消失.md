---
tags: [內容管線, 案例經驗]
---
# PDF 裡的表格頁欄位結構消失

- 狀態：已處理（文字層的表；圖片裡的表見〔表格貼成圖片的頁被靜默略過〕）
- 類別：表格
- 來源：inkstone/arcrun-rag#253（c20342 實例、c20343 派工）；#246 c18749；collector/pdftext/table.go
- 編號：pdf-table-pages
- Go判斷：detectTextTables
- LLM萃取要求：無（表格由 Go 機械還原、逐字寫進文件卡「原文表格」段，不經 LLM；送 LLM 的原稿文字不變）

## 症狀（用戶看到什麼）
工具機規格表（PDF 有文字層）收進知識庫後，客服機器人只靠 MCP 讀卡或搜尋，查不到任何一列的數值（X 軸行程、主軸轉速都問不到）。原因有二：萃取指示「禁止整句照抄原稿」把 40 列數值摘要掉；概念卡只落本機、雲端只收文件卡，所以連摘要後的概念也沒上雲。

## 真實樣本
大前科技 Machine Feature PDF（CompactB-3020，23 頁，Word 輸出）。第 3、4、7、8、16、17 頁是文字層的表；`pdftotext -layout` 抽得出整張表。客戶文件不進 repo（同 NRI 樣本）：測試讀 leo Mac 上的原檔 `ken_cnc/業務單位產品方案/CompactB-3020(Z1250)+K2 (A63)24K-Machine Features.pdf`，找不到就跳過；雲端用 23 頁原檔驗過的紀錄見 inkstone/arcrun-rag#253 c20357。

## 怎麼判斷是這一例
用 PDFium 字元座標：同一行內相鄰字元間隙大於字級 0.8 倍＝換儲存格；連續 ≥3 列有 ≥2 格＝表（中間可夾最多 2 列單格的分組標題，往上最多併 4 列短行的表頭）。排除：項目符號清單（符號＋整句）、儲存格平均超過 45 字的雙欄散文。判準只看結構，不認領域詞。

## 機器怎麼處理
- 還原成「列 × 儲存格」，每頁的表合成文件卡「## 原文表格」下的一個標題段（雲端一個 block），每列寫成「第 N 列｜項目｜單位｜數值」，超過 40 列才切段並重複表名與表頭。整份文件上限 800 列、20 段，超過明講。
- 跨行的單位片段（例：rpm 與 (360°/S) 垂直置中夾在數值列上下）併回最近的多格列。
- 這段不算進品質檢查的整段照抄比對（它本來就是機器逐字放的）。
- 有還原出表的頁不再當圖片頁讀圖（字已逐字在手，整頁再讀一遍只會多一份會出錯的複本）。
- 文字做 NFKC 正規化（與全文一致，例如 ㎡ 會變 m2）。
- 已知限制：合併儲存格不做欄位對齊（分組標題獨立成一列）；旋轉的表不處理；表很多的大文件超過上限的部分不收。

## 歷史
2026-10-10 leo 問大報告附原數據怎麼處理（#246 c18749）。2026-10-14 雲端總管實測：Machine Feature 規格表收進庫後客服機器人產不出 Spec（c20342）。第一版用 PDFium 的文字矩形模式，在字型切換處會重複吐字（T-T-slot、ToTorque），改用字元模式。

## 對應測試
- 測試：collector/pdftext/table_test.go::TestDetectTextTables_三欄規格表逐格還原
- 測試：collector/pdftext/table_test.go::TestDetectTextTables_單位片段畫在數值列上下方要併回那一列
- 測試：collector/pdftext/table_test.go::TestDetectTextTables_清單與雙欄散文不是表
- 測試：collector/pdftext/table_test.go::TestPDF真樣本_大前規格表每一列逐字進原文表格
- 測試：collector/pdftext_card_test.go::TestExtractWithWorkersAI_規格表逐字進文件卡且讀圖只送圖片頁
