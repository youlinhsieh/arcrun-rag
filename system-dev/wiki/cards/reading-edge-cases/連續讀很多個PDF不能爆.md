---
tags: [內容管線, 案例經驗]
---
# 連續讀很多個PDF不能爆

- 狀態：已處理
- 類別：格式轉檔
- 來源：collector/convert_pdf.go（pdfMu、單一 worker pool）
- 編號：pdf-serial
- Go判斷：pdfMu
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
資料夾一次丟入多份 PDF，WASM 實例被並發使用而當掉。

## 真實樣本
scan 迴圈目前循序，但不能依賴這個假設。

## 怎麼判斷是這一例
多檔連續呼叫 extractPDF。

## 機器怎麼處理
pool 設單一 worker 並用 pdfMu 序列化；pool 延後到第一次真的讀 PDF 才初始化（沒有 PDF 的資料夾不付 WASM 啟動成本）。

## 歷史
2026-07-27 PDFium 接入時：pool 設單一 worker，並加互斥鎖，因為 daemon 可能併發處理多檔，不能依賴 scan 目前循序這個假設。

## 對應測試
- 測試：collector/convert_pdf_test.go::TestPDF_連續多檔不爆
