---
tags: [內容管線, 案例經驗]
---
# Word 同一段落被拆成多個 run

- 狀態：已處理
- 類別：格式轉檔
- 來源：collector/convert_docx.go（2026-07-27 POC）
- 編號：docx-runs
- Go判斷：extractDocx
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
同一句話被斷成碎片，詞被切開。

## 真實樣本
docx 的格式變化（粗體、字型）會把一段拆成多個 w:r。

## 怎麼判斷是這一例
docx。

## 機器怎麼處理
同段落的 run 相連後才換行；docx 純 Go 解 ZIP+XML，體積代價只有 +0.31 MB。

## 歷史
2026-07-27 docx POC：格式變化會把一段拆成多個 w:r，要相連後才換行；實測純 Go 解 ZIP+XML 只多 0.31 MB，所以不需要外部引擎。

## 對應測試
- 測試：collector/convert_test.go::TestExtractDocx_同段落多個run要相連
- 測試：collector/convert_test.go::TestExtractDocx_中文與段落
