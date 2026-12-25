---
tags: [內容管線, 案例經驗]
---
# !N 與資料夾計數的口徑

- 狀態：部分（恆等式有測，0/0 資料夾口徑在分支）
- 類別：上傳與額度
- 來源：inkstone/arcrun-rag#246 c18621、c18681、c18745
- 編號：count-identity
- Go判斷：Errors
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
狀態列 43＋7＋7＝57 不等於 54 個可讀檔；資料夾 !1+!1+!5+!1＝8 不等於狀態列 !7；不在知識範圍的資料夾顯示 0 / 0。

## 真實樣本
leo 10-10 的 0.18.84，youlin 帳號。

## 怎麼判斷是這一例
同一份檔同時被算進兩處。

## 機器怎麼處理
恆等式：可讀檔 ＝ 已上傳 ＋ 待上傳 ＋ 出錯，三者互斥，所有 !N 只准用 Errors() 一個口徑；整個不在知識範圍的資料夾不寫 0 / 0（portal 已改，小幫手要同口徑）。

## 歷史
2026-10-10 leo 看 0.18.84（youlin）：「如果前面一個 !7 後面一個待上傳 7，加起來就不對了」，並給出恆等式。總管對帳 43＋7＋7＝57≠54、資料夾 8≠7。c18745 又補不在範圍資料夾不寫 0 / 0。

## 對應測試
- 測試：collector/progress_test.go::TestProgress_SumEqualsTotal
- 測試：collector/foldertree_test.go::TestFolderTree混合資料夾的兩個數字對得上
- 測試：collector/foldertree_test.go::TestFolderTreeDenominatorIsHandledFiles
- 缺測試：不在範圍資料夾的 0 / 0 口徑（分支 feat/246-big-pdf-goerr 內改動，未見獨立測試）
