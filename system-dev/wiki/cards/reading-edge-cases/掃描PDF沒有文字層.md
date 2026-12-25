---
tags: [內容管線, 案例經驗]
---
# 掃描PDF沒有文字層

- 狀態：收集端已做（雲端讀圖入口等 inkstone/Arcrun#300）
- 類別：格式轉檔
- 來源：inkstone/arcrun-rag#251（leo 10-10：沒需求先不做）；#246 c18745、c18750；collector/convert_pdf.go
- 編號：scan-pdf-no-text
- Go判斷：isNoTextText
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）。將來做文字辨識時才需要 LLM／OCR 側要求，見 #251

## 症狀（用戶看到什麼）
用戶丟進掃描檔，畫面標「讀不出字」，要他自己去轉檔。

## 真實樣本
leo21c 的 KB/assets 兩份：20230922_095745_1-1.pdf、Annie_Dec_10_1702184648020_0.pdf。

## 怎麼判斷是這一例
PDFium 抽完是空字串 ⇒ ErrNoText（「檔案裡沒有可抽取的文字」）。PDFium 不做 OCR。

## 機器怎麼處理
- 0.18.90 起（arcrun-rag#246 c18750）：歸「不支援」，不進可讀檔、不進 !N、檔案不動；#251 文字辨識做了之後自動回到可讀檔。
main：回 ErrNoText，絕不當成空內容送出去；FixableKind 歸「讀不出字」進 !N。分支 feat/246-big-pdf-goerr：改歸「不支援」、不進 !N。文字辨識（OCR）尚未做，開工前要先在 #251 回答模型、每頁成本、1800 頁耗時、辨識不準時用戶怎麼知道。

## 讀圖（#251，leo 10-10 改裁「要做」）
- 抽不出字但有圖片頁：ConvertToTextReport 連同 ImagePageNums 一起回（ErrNoText 照舊），extractWithWorkersAI 把這些頁用 PDFium 畫成 110 dpi PNG，送自己雲端 /portal/daemon/read-image（契約待 Arcrun#300），讀一次存成文字，原稿裡標〔PDF 第 N 頁・圖片辨識〕。
- 每頁讀兩次（primary、check，雲端依此選不同模型）；數字對不上 ⇒ 頁界標「需人工確認」，文件卡寫明，不靜默入庫。
- 舊雲端（read-image 回 404）⇒ 退回舊行為：照舊 ErrNoText，不讓萃取失敗。
- 單檔上限 60 頁圖，超過的頁在文件卡明講。續讀書籤（大掃描檔跨日讀）尚未做。

## 歷史
最初 07-27 就預見：PDFium 不做 OCR，回空字串，所以立 ErrNoText 避免靜默送空內容。2026-10-10 leo21c 的 KB/assets 兩份掃描 PDF 被標「讀不出字」（#246 c18745）；leo 當日裁示 OCR「目前還沒需求先不做」，開 #251。c18750 另決定掃描檔歸「不支援」而非 !N（在分支 feat/246-big-pdf-goerr，未併）。

## 對應測試
- 測試：collector/convert_pdf_test.go::TestPDF_無文字PDF回ErrNoText
- 測試：collector/convert_wiring_test.go::TestWiring_抽不出文字要明確失敗不靜默
- 測試：collector/imageread_test.go::TestExtractWithWorkersAI_掃描PDF走讀圖
- 測試：collector/imageread_test.go::TestExtractWithWorkersAI_掃描PDF舊雲端仍回ErrNoText
- 待併分支：feat/246-big-pdf-goerr::TestNoTextScanIsUnsupportedNotError
