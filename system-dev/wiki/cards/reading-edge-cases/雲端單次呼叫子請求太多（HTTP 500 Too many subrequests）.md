---
tags: [內容管線, 案例經驗]
---
# 雲端單次呼叫子請求太多（HTTP 500 Too many subrequests）

- 狀態：已處理
- 類別：上傳與額度
- 來源：inkstone/arcrun-rag#196、#159；雲端 1.4.64 修
- 編號：subrequest-196
- Go判斷：isSubrequestLimitText
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
雲端修好後，之前記滿 8 次而暫停的檔不會自己動。

## 真實樣本
geek6688 帳本 13 份掛著這種暫停（testdata/196_geek6688_paused.json）。

## 怎麼判斷是這一例
last_error 含 Too many subrequests，且雲端版本已含修正。

## 機器怎麼處理
雲端確認有修正才解除暫停；仍然太大的維持暫停。

## 歷史
2026-09-17 #196：雲端 1.4.64 修掉這面牆，但修之前記滿 8 次的檔不會自己動；geek6688 帳本實查有 13 份。2026-08-28 #159 另見 14 份每份都在失敗重試而畫面只說「同步中」。

## 對應測試
- 測試：collector/subrequest_resume_196_test.go::TestDirect196_SubrequestPausedResumesAfterCloudFix
- 測試：collector/subrequest_resume_196_test.go::TestDirect196_StillTooBigOnFixedCloudStaysPaused
- 測試：collector/subrequest_resume_196_test.go::TestCloudHasSubrequestFix196
