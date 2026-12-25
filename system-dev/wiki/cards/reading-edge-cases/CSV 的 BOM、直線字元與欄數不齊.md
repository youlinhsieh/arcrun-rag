---
tags: [內容管線, 案例經驗]
---
# CSV 的 BOM、直線字元與欄數不齊

- 狀態：已處理
- 類別：表格
- 來源：leo 2026-07-27；collector/convert_table.go
- 編號：csv-quirks
- Go判斷：extractCSV
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
第一個欄名多了看不見的字元而對不上；表格被欄位內的 | 撐壞；某列欄數不同就整份失敗。

## 真實樣本
Excel 另存 CSV 幾乎一定帶 UTF-8 BOM。

## 怎麼判斷是這一例
csv 副檔名。

## 機器怎麼處理
去 BOM；欄位內 | 跳脫；欄數不齊不整份失敗；轉成 Markdown 表格（LLM 對它的理解優於 CSV，且 token 比 JSON 少約一半）。

## 歷史
2026-07-27 leo：「企業的 excel 通常不會 1 萬行……你可以轉結構資料丟進去」，推翻先前「CSV 會變數字牆先不做」的判斷。實測 60 列×6 欄的維修紀錄表，JSON 6,872 字元 vs Markdown 3,341，故選 Markdown 表格。

## 對應測試
- 測試：collector/convert_table_test.go::TestCSV_去BOM
- 測試：collector/convert_table_test.go::TestCSV_欄位含直線要跳脫
- 測試：collector/convert_table_test.go::TestCSV_每列欄數不同不該整份失敗
- 測試：collector/convert_table_test.go::TestCSV_轉成Markdown表格
