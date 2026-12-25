---
tags: [內容管線, 案例經驗]
---
# 用 claude -p 當萃取零件的兩個真機才現形的坑

- 狀態：已處理
- 類別：萃取結果
- 來源：system-dev/wiki/mistakes.md 2026-07-24
- 編號：claude-p-route
- Go判斷：claudeExtractTimeout
- LLM萃取要求：無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）

## 症狀（用戶看到什麼）
stub 測試全綠，真機卻萃不出卡，還回「已萃取（等待寫入權限確認）」看似成功。

## 真實樣本
skill /wiki-extract 第一步檢查 logseq/ 或 .obsidian/，一般資料夾必被拒；headless 沒人按核准，寫卡卡在權限確認。

## 怎麼判斷是這一例
叫起另一個 AI 當零件。

## 機器怎麼處理
daemon 專用 /rag-extract-file；加 --permission-mode acceptEdits（只放行檔案編輯）。通則：它跑完不等於它做到，至少一次真機 e2e 才算數。

## 歷史
2026-07-24 daemon claude 萃取路 e2e：stub 測試全綠，真機卻萃不出卡。兩個坑：skill 前置檢查拒非 vault 資料夾；headless 無人按核准導致寫卡卡住。

## 對應測試
- 缺測試：stub 測不出，只能真機 e2e（見 CRITICAL-PATH 使用規則 4）
