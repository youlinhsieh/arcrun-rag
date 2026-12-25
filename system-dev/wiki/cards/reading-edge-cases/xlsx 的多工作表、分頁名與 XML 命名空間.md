---
tags: [內容管線, 案例經驗]
---
# xlsx 的多工作表、分頁名與 XML 命名空間

- 狀態：已處理
- 類別：表格
- 來源：collector/convert_table.go（行 93、159 的「實測踩過」）
- 編號：xlsx-quirks
- Go判斷：extractXLSX
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
分頁名顯示成 sheet1 而不是用戶取的名字；有 namespace 前綴的屬性抓不到；關聯檔 Target 兩種寫法只吃得下一種。

## 真實樣本
openpyxl 與 Excel 產的 xlsx 寫法不同。

## 怎麼判斷是這一例
xlsx。

## 機器怎麼處理
用 workbook 的分頁名；屬性比對容忍 namespace；Target 兩種寫法都吃。

## 歷史
2026-07 xlsx 抽取器實作時踩到兩次（程式碼註解寫「實測踩過」）：屬性寫成 xml:"id,attr" 在有 namespace 前綴時抓不到；關聯檔 Target 有 openpyxl 與 Excel 兩種寫法。

## 對應測試
- 測試：collector/convert_table_test.go::TestXLSX_真Excel檔含多工作表
- 測試：collector/convert_table_test.go::TestXLSX_要用使用者取的分頁名而非sheet1
