# 用 Google 試算表 QUERY 複雜篩選 FILTER
## 一句話定義
利用 SQL 語法（SELECT/FROM/WHERE）在 Google 試算表中進行複雜的資料篩選與整理，取代傳統 FILTER 函數的不足。

## 要點
- 語法結構：`QUERY(範圍, "SELECT 欄 WHERE 條件", 標題列數)`，共 3 個引數。
- 資料邏輯：遵循「檔案 > 表 > 欄 > 列」的上下層級關係。
- 輸出特性：傳回「虛擬表」而非單一數值，可被其他函數讀取。
- 函數嵌套：支援 `QUERY` 包 `QUERY`，可
