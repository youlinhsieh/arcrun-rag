---
tags: [地端, 架構設計, 風險]
gloss: 企業地端版的可行性驗證——用 workerd/miniflare＋SQLite/sqlite-vec＋Ollama 撞出四面牆，驗收全通才對客戶說有離線版。
---
# 地端 spike：workerd＋SQLite＋Ollama

← [[product/00-INDEX]]

**來源**：`docs/1-vision/rag-product-plan.md` §3.2、§3.2.1
**最後更新**：2026-07-07

## 摘要
「僅接受地端」的客戶現階段不承諾——先 spike、陽性才進報價單；可攜性地基是 KBDB 的 API-as-Wall（D6）：所有讀寫走 API 不走 SQL，儲存/embeddings/runtime 都能換。

## 重點
- **誠實評估**：workerd 裸跑不等於 CF——D1/Vectorize/Workers AI 這些 binding 沒有官方地端版，miniflare 模擬不是生產級。
- **銷售資格題先問**：很多企業說「地端」其實是「資料不能在供應商的雲」——客戶自己的 CF 帳號＋不用於訓練的保證常常就能滿足，先用這題把一半地端需求轉回雲端 tier；真空氣隔離的才是 Tier B。
- **儲存選型＝SQLite**（D1 本來就是 SQLite，schema/SQL 1:1 零翻譯）＋ sqlite-vec 取代 Vectorize；單檔備份、零額外服務。Postgres/pgvector 留到客戶明確要求。
- **預判四面牆**：① Workers AI embeddings→Ollama bge-m3 接縫 ② Vectorize→sqlite-vec 接縫 ③ cron/webhook 觸發在本地 runtime 的行為 ④ LLM 精耕離線化的品質降級量化（拿自己 wiki 當測資）。KV 退休戰的紅利：要模擬的 KV 越少、移植面越小。
- **本 repo＝組裝與 spike repo，不是第二份程式碼**：D1→SQLite、embeddings→Ollama 等接縫改在 Arcrun 本體、做成 config 可切換 provider，走 B 類 PR 上游化——否則＝自造 source-vs-live 漂移。Mira 不進來；本 repo 把自己當「第一個離線客戶」從零裝起，裝的過程撞到什麼＝產品缺什麼（最好的 dogfood）。
- **Spike 驗收（過了才對客戶說有離線版）**：一台無 CF 帳號機器——Gitea 起→丟 docx/pdf/xlsx 樣本→轉檔→ingest→KBDB(SQLite)→三模式查詢全通→本地 MCP 掛 AI 查得到。時間盒住，撞死牆（如 cypher-executor 在 miniflare 跑不動 WASM 零件）＝回報轉向不硬解。

## 實體
- **API-as-Wall**——KBDB 的 D6 決策：所有讀寫走 API 不走 SQL，儲存後端因此可換，是地端移植的可行性來源。
- **sqlite-vec**——SQLite 的向量檢索擴充，地端取代 Vectorize 的選型。
- **workerd**——Cloudflare 開源的 Workers runtime，地端 spike 的候選執行環境。
- **Ollama**——本地 LLM 執行器，地端跑 Gemma 與 bge-m3 embeddings。
- **Tier B**——真空氣隔離客戶的地端報價層級，顯著高於雲端 tier。
- **Workers AI embeddings**——CF 雲端的 embeddings binding，地端沒有官方版、需接縫換掉。
- **Spike 驗收**——無 CF 帳號機器上「轉檔→ingest→三模式查詢→本地 MCP」全通的判準。

## 關聯
### 內文知識關係
- API-as-Wall >> 允許換入 >> sqlite-vec
- workerd >> 承載 >> API-as-Wall
- Ollama >> 取代 >> Workers AI embeddings
- Spike 驗收 >> 解鎖 >> Tier B
### 卡片關係
- [[地端 spike：workerd＋SQLite＋Ollama]] >> 驗證 >> [[三版架構定案（個人版／企業雲端版／企業地端版）]]
- [[地端 spike：workerd＋SQLite＋Ollama]] >> 依賴 >> [[LLM provider 可換源：換 recipe 不是換引擎]]
