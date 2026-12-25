---
tags: [內容管線, 案例經驗]
---
# 模型回的 JSON 夾了 bool、null 或單一字串

- 狀態：已處理
- 類別：萃取結果
- 來源：inkstone/arcrun-rag#240 c18241
- 編號：json-loose
- Go判斷：parseWikiExtractJSON
- LLM萃取要求：有：prompt 末段的 JSON 形狀；解析端容忍模型不照形狀

## 症狀（用戶看到什麼）
整份檔被擋 8 次，只因為清單裡多了一個 true。

## 真實樣本
錯誤碼手冊 126-011E：points 夾 bool，tags 夾 true。

## 怎麼判斷是這一例
parseWikiExtractJSON 對清單欄位遇到非字串。

## 機器怎麼處理
丟掉 bool／null，數字轉字串，單一字串包成一項；真壞的 JSON 仍報錯。

## 歷史
2026-10 #240 c18241：錯誤碼手冊 126-011E 的 points 夾了 bool，整份被擋 8 次。改成容忍並丟掉無效項，真壞的 JSON 仍報錯。

## 對應測試
- 測試：collector/extract_240_failures_test.go::TestParseWikiExtractJSON_PointsWithBoolTolerated
