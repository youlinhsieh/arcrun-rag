---
tags: [內容管線, 案例經驗]
---
# PDF抽出的中文帶康熙部首變體字

- 狀態：已處理
- 類別：格式轉檔
- 來源：pdf-extraction-options.md §3；collector/convert.go normalizeText
- 編號：kangxi-radicals
- Go判斷：normalizeText
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
用戶搜自己檔案裡的字搜不到：看起來一模一樣，但碼位不同。

## 真實樣本
石 變 ⽯(U+2F6F)、二 變 ⼆(U+2F06)、行 變 ⾏(U+2F8F)、文 變 ⽂(U+2F42)，一份測資 24 個相異漢字。

## 怎麼判斷是這一例
輸出裡有 U+2F00–U+2FDF 區段的字元。

## 機器怎麼處理
ConvertToText 對所有非 pptx 來源統一做 NFKC 正規化，把相容字元摺回正常字。pptx 在 XML CharData 層自己做（避免結構標記被二次正規化）。

## 歷史
2026-07-27 同一份 t73 實測發現：純 Go 套件抽正體中文時 24 個相異漢字變成康熙部首碼位。PDFium 也保留這個風險，所以在轉檔層統一做 NFKC，當作廉價保險。

## 對應測試
- 測試：collector/convert_test.go::TestNormalizeText_NFKC修康熙部首
