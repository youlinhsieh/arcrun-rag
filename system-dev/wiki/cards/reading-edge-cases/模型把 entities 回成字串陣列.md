---
tags: [內容管線, 案例經驗]
---
# 模型把 entities 回成字串陣列

- 狀態：已處理
- 類別：萃取結果
- 來源：inkstone/arcrun-rag#256
- 編號：entities-as-strings
- Go判斷：normalizeObjectFields
- LLM萃取要求：有：prompt 末段的 JSON 形狀（entities 是物件陣列）；解析端容忍模型回字串陣列

## 症狀（用戶看到什麼）
檔案一直重試、最後掛著「萃取 JSON 解析失敗」，錯誤碼庫有 3 份卡在這。

## 真實樣本
`"entities":["錯誤碼"]`（該是 `[{"name":"錯誤碼","type":"…","desc":"…"}]`）。
訊息：cannot unmarshal string into Go struct field WikiConcept.concepts.entities of type collector.WikiEntity。

## 怎麼判斷是這一例
parseWikiExtractJSON 第一次解析失敗，正規化後再解一次。

## 機器怎麼處理
字串項轉成只有名字的實體（類型顯示「未分類」）；單一物件／單一字串包成一項；
relations 的字串項丟掉、facts 非陣列的列丟掉、純文字欄位回成數字或清單時收成字串、no_concept 回字串時轉 bool。
真的不是 JSON 才報錯。

## 歷史
2026-10-11 #256：geek 錯誤碼庫 manifest 3 份＋1.4.97 雲端第一輪 1 份撞到。
接續 json-loose（#240）的做法，把容忍從「清單欄位」擴到「物件清單與純文字欄位」。

## 對應測試
- 測試：collector/extract_240_failures_test.go::TestParseWikiExtractJSON_EntitiesAsStringsTolerated
