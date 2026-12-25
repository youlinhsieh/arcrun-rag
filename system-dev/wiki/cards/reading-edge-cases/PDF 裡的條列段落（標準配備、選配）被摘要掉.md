---
tags: [內容管線, 案例經驗]
---
# PDF 裡的條列段落（標準配備、選配）被摘要掉

- 狀態：已處理（文字層的條列；跨頁延續的條列尚未處理）
- 類別：表格
- 來源：inkstone/arcrun-rag#277（母票 #269）；inkstone/InkStoneCo#241 c21584（scout 只走 MCP 查 BOM）、arcrun-rag#277 c21598；collector/pdftext/list.go
- 編號：pdf-bullet-lists
- Go判斷：detectTextLists
- LLM萃取要求：無（條列由 Go 機械還原、逐字寫進文件卡「原文條列」段，不經 LLM；送 LLM 的原稿文字不變）

## 症狀（用戶看到什麼）
型錄 PDF 的「1.4.1 Standard Configuration」19 項、「1.4.2 Documents Along with Shipment」、「3 Optional Configuration」9 項收進知識庫後，只走 MCP 的小模型搜 `HR-520`、`NT-A3` 都是 0 筆，組不出「主機＋標準配備＋選配＋隨機文件」的 BOM。卡上只剩「具有多種選配功能，包括自動頂棚蓋、油霧收集器等」這種 AI 摘要句，型號原字串不存在於任何卡。

## 真實樣本
大前科技 CompactB-3020 Machine Features PDF：第 6 頁 1.4.1／1.4.2、第 19 頁 3 Optional Configuration（`pdftotext -layout` 讀得到）。客戶文件不進 repo；單元測試的夾具只有票上給的幾個原字串（HR-520、NT-A3、TC-60、HR-550），其餘是結構相同的補位行（FILL 開頭）。地端用真檔重收才是最終驗收。

## 怎麼判斷是這一例
標題行（「1.4.1 Title」點號編號一定是標題；「3 Title」單層數字，除非是接續目前這段的 1,2,3… 編號項目；「Title:」冒號結尾短行）＋連續 ≥3 行短行（每行 ≤120 字、平均 ≤70 字）。排除：句點結尾的行佔 ≥40%（散文）、多數行含該頁已還原成表的儲存格（讓給原文表格）、每頁都出現的頁首頁尾行、頁碼行。判準只看結構，不認領域詞。

## 機器怎麼處理
- 每份條列寫成文件卡「## 原文條列」下的標題段「PDF 第 N 頁・印刷頁 M的條列：<標題行原字串>」，每項「第 k 項｜原字串」，超過 40 項才切段。整份文件上限 600 項、20 段，超過明講。
- 這段與「原文表格」一樣不算進品質檢查的整段照抄比對。
- 已知限制：下一頁開頭沒有標題的延續項目不收；巢狀縮排的層級不保留；雙欄排版裡被插進條列中間的另一欄文字會混入（長句會截斷條列）。

## 歷史
2026-10-18 scout 用 AR-Geek MCP 查 BOM 發現標準配備／選配查無（InkStoneCo#241 c21584）；總管查證是萃卡那一步壓成摘要（#277 c21598）。#253 只替表格開了零 LLM 的原文路，本例補條列。

## 對應測試
- 測試：collector/pdftext/list_test.go::TestDetectTextLists_條列逐字且附頁碼
- 測試：collector/pdftext/list_test.go::TestDetectTextLists_編號項目不被當成標題
- 測試：collector/pdftext/list_test.go::TestDetectTextLists_散文與表格頁讓出
- 測試：collector/pdftext/list_test.go::TestExtractPDFDetailed_真PDF的條列進原文條列
