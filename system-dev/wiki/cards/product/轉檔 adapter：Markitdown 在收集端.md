---
tags: [內容管線, 架構設計]
gloss: 混合格式（docx/pdf/pptx/Excel/圖）在收集端用 Markitdown 系工具機械轉成 markdown 再進 ingest，核心管線零改動。
---
# 轉檔 adapter：Markitdown 在收集端

← [[product/00-INDEX]]

**來源**：`docs/1-vision/rag-product-plan.md` §3.1、§3.2.1、§5 缺口 3
**最後更新**：2026-07-07

## 摘要
現有 pipeline 只吃 markdown/text；解法＝轉檔 adapter 放在 ingest 之前的收集端，檔案進來→Markitdown 轉 md→原檔 LFS 留底、md 進 repo→ingest 管線零改動。

## 重點
- **位置在收集端、不綁離線 repo**：混合格式是雲端 tier 一樣有的需求。
- 文件類：pandoc / markitdown 系工具，docx/pptx/pdf → md；PPTX 取 slide 文字＋備忘稿。
- **Excel 是最難的一個**：表格→語意 chunk 的品質未知，要用客戶真實檔案 pilot 驗，**別先承諾**。
- 圖：VLM caption＋OCR——雲端 tier 用 Workers AI/Claude vision（成本算進報價），地端可插拔 Ollama VLM。
- 大二進位原檔走 LFS 留底，知識庫只進轉出的 md＋指回原檔的連結（溯源）。
- **Markitdown 本身是機械轉換**，LLM 只出現在圖 caption/OCR 與精耕兩處。
- 本 repo 職責：轉檔 adapter（收集端 Markitdown）是本 repo 的組裝件之一。

## 實體
- **轉檔 adapter**——ingest 前置站：把 office/PDF/圖機械轉成 markdown 的收集端元件。
- **Markitdown**——微軟開源的檔案轉 markdown 工具，本 adapter 的主力。
- **機械 ingest drainer**——零 LLM、分片可續傳的 ingest 管線（km_wiki_ingest_drain），已實證 arcrun-native。
- **LFS 留底**——大二進位原檔存 Git LFS，知識庫只進轉出 md＋溯源連結。

## 關聯
### 內文知識關係
- 轉檔 adapter >> 前置於 >> 機械 ingest drainer
- Markitdown >> 實作 >> 轉檔 adapter
- LFS 留底 >> 補充 >> 轉檔 adapter
### 卡片關係
- [[轉檔 adapter：Markitdown 在收集端]] >> 支撐 >> [[客戶介面極簡三件套]]
