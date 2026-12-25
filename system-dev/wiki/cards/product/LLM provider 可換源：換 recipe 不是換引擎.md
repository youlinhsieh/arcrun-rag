---
tags: [架構, 商業銷售, 決策, 架構設計]
gloss: 精耕與圖萃取的 LLM 做成可換源 provider 接縫——預設 Gemini/Gemma（AI Studio），Claude 選配；架構上換源＝換一份 recipe，不是換引擎。
---
# LLM provider 可換源：換 recipe 不是換引擎

← [[product/00-INDEX]]

**來源**：`docs/1-vision/rag-product-plan.md` §3.3、§5 缺口 11
**最後更新**：2026-07-07

## 摘要
整套系統真正需要 LLM 的只有兩處（LLM Wiki 精耕、圖萃取），其餘全是機械的；這兩處做成可換源 provider 接縫，2026-07-07 leo 拍板預設 Gemini/Gemma。

## 重點
- **需要 LLM 的範圍切對**：機械 ingest（km_wiki_ingest_drain）零 LLM、本來就可攜，客戶端不需要 CC；查詢端走 MCP 開放協定本來就通用。
- **市場現實**：leo 的客戶是非研發型企業，企業採購 Gemini 多；Claude 貴且屬高度導入的研發型企業——預設 provider＝Gemini/Gemma（Google AI Studio API，便宜、有免費層），Claude 列選配，個人版照用 CC。
- **架構上零新零件**：外部 API 一條路（http_request＋recipe＋auth-recipe），Gemini 就是一份 recipe＋credential（CF Secrets 機制）；要做的只是「精耕 runner 讀 provider 設定」這個接縫，改在 Arcrun 本體。
- **選 Gemma 的隱藏紅利**：雲端 AI Studio 與地端 Ollama 跑同一個開放模型，客戶雲端版→地端版精耕品質不突變。真空氣隔離客戶不可打 AI Studio 仍須 Ollama；AI Studio 只當「資料敏感但可出網」的準地端中繼。
- **品質用數據講話**：golden questions 在 pilot 實測 Claude vs Gemini vs Gemma 同題比對，拿數據定預設，不猜。

## 實體
- **provider 接縫**——精耕 runner 讀 provider 設定的抽換點，換 LLM 只換 recipe＋credential。
- **Gemma**——Google 開放模型：雲端走 AI Studio、地端走 Ollama，同一模型兩種部署。
- **LLM Wiki 精耕**——用 LLM 把原始文件蒸餾改寫成維護中的知識條目，而非原文全量進向量庫。
- **同題比對**——Claude/Gemini/Gemma 用同一組 golden questions 實測品質差異的方法。

## 關聯
### 內文知識關係
- provider 接縫 >> 服務 >> LLM Wiki 精耕
- Gemma >> 平滑遷移 >> LLM Wiki 精耕
- 同題比對 >> 校準 >> provider 接縫
### 卡片關係
- [[LLM provider 可換源：換 recipe 不是換引擎]] >> 支撐 >> [[地端 spike：workerd＋SQLite＋Ollama]]
