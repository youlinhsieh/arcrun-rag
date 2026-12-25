---
tags: [內容管線, 案例經驗]
---
# 同目錄同名不同格式（a.docx 與 a.md）只算一份

- 狀態：已處理
- 類別：重複與迴圈
- 來源：inkstone/arcrun-rag#240 c18620；collector/scan.go FormatDupOf
- 編號：format-dup
- Go判斷：FormatDupOf
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
同一份文件被萃兩次、分母多算。

## 真實樣本
用戶把 Word 另存成 md 放同一夾。

## 怎麼判斷是這一例
同目錄、同主檔名、不同副檔名。

## 機器怎麼處理
挑一個當本尊，其餘記 FormatDupOf，不進事件、不進分母；本尊消失時副本遞補。

## 歷史
2026-10 #240 c18620：同目錄 a.docx 與 a.md 被萃兩次、分母多算。

## 對應測試
- 測試：collector/scan_dedup_test.go::TestScan_FormatDuplicate_OnlyOneEventPerStem
- 測試：collector/scan_dedup_test.go::TestScan_FormatDuplicate_WinnerRemovedLoserPromoted
- 測試：collector/progress_test.go::TestProgressFormatDupAndUnprocessable
