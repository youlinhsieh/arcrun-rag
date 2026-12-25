---
status: closed        # active | draft | paused | closed（生命週期鐵律見 ../SDD-LIFECYCLE.md）
superseded_by: ""     # closed 且被取代時填接替的 SDD 資料夾名
---

# rag-wave1 — 設計（design）

> 原則：**核心改動上游化 Arcrun（B 類 PR），本 repo 只做組裝/交付**（CLAUDE.md 紅線）。本檔定「產品層設計＋歸屬切分」；框架內部細節在被交辦的 Arcrun issue/SDD 裡展開，不在此重寫。

## 0. 三條界線（先讀，避免又攪成一團）

這個產品＝**一個「包」（arcrun-rag）**：拉進 Arcrun 引擎＋零件當依賴（不改），加上本包自己的 workflow/collector/安裝器，推一下＝一座公司知識庫。三條界線界定「什麼放哪」：

### 界線 A：包拉的是「引擎＋零件」，不是「插件」
- 拉進來（依賴，不改）：Arcrun 引擎（cypher-executor/kbdb/mcp）＋ 21 內建零件 ＋ code 零件。
- 本包自己的：`collector/`（收集端）、`workflows/`（Graph/Ingest/精耕）、`install/`、`acceptance/`。

### 界線 B：讀/寫分界——什麼進 market workflow、什麼留引擎（★最關鍵，2026-07-07 leo 定）
「Graph/Ingest 變 workflow、不用當插件」**一半成立**，按讀/寫拆：

| 能力 | 現狀 | 目標歸屬 | 為什麼 |
|---|---|---|---|
| **Ingest**（機械解析→寫入） | 已是 arcrun-native workflow（km_wiki_ingest_drain） | **market workflow** | 本來就不是插件 |
| **Graph 讀**（neighbors/traverse） | kbdb-graph-plugin ＋ #28 已證可 workflow 化 | **market workflow**（code 零件 BFS＋http_request＋同步 `/q` trigger） | #28 merge 後成立；插件降級為「一組 workflow＋recipe」 |
| **KBDB/Graph 寫入與底層存取**（三元組落庫、embed、D1） | 引擎（KBDB worker） | **留引擎，不 workflow 化** | 它是 API-as-Wall（D6）那面牆本身；workflow 透過 API 用它，不能直接碰 D1 |

**鐵律**：market 賣的是「**怎麼用這面牆**」的配方（workflow＋recipe＋template），**牆本身（KBDB 引擎）不進 market**。誤把圖的底層存取搬進 workflow＝撞「workflow 不能碰 D1、只能走 API」的鐵律，白繞。kbdb-graph-plugin 從「要安裝的插件」→「market 裡的一組 workflow」＝這就是「不用當插件」的真正意思。

### 界線 C：market＝資料庫內容的分享（對應 Arcrun#27）
Graph/Ingest/精耕 這些 workflow、它們用的 recipe、template ＝ 都是「資料庫就能完成的開發物」，走 #27 的 artifact-sharing market（publish→拉回→更新，都是 KBDB 內修改）。零件（含 code）**永不進 market 傳輸**——走 arcrun-components 的 PR 人審（D29）。

## 1. 整體架構（一個客戶實例）

```
員工瀏覽器 ──► 搜尋 Portal（登入＋三模式查詢＋溯源）─┐
客戶自家 AI ──► MCP /mcp（OAuth，已上線）───────────┤ 客戶自己的 CF 帳號
admin ──► Admin Console（owner secret，現有 console）┤ （workers + D1 + Vectorize）
                                                    │
知識資料夾（Syncthing/NAS）──► 收集端（客戶 VM/NAS 或導入者代管）
   檔案 → 轉檔 adapter（Markitdown）→ md ＋原檔 LFS → git commit → 觸發 ingest（單一 repo，不輪詢）
                                                    │
                                    Gitea（客戶專屬 org，git.uncle6.me 或客戶自架）
```

## 2. Portal 拆分 [→Arcrun]

- 現狀：cypher-executor 的 console 路由（console.ts 等）混「admin 操作＋知識搜尋」。
- 目標：**新增獨立 Portal 面**（建議 `/portal` 路由或獨立 worker，Arcrun SDD 定）——只含：登入頁、三模式搜尋、結果溯源。Arcrun 品牌（#21）。
- Admin Console 維持現狀（owner secret），不動＝工程量砍半。
- Portal 查詢一律走既有查詢 API（cypher/kbdb），**不開新資料路徑**。
- **2026-07-12 leo 拍板**：用戶版界面＝**Arcrun RAG Portal（非 Mira console）**；第一波目標含**多人帳號發放（CRUD 同仁帳號）＋庫級 access 權限管理**（財務/機密庫非人人可查——原列第二波，提前進目標範圍），且全部用 Arcrun 既有機制做（KBDB 萬用表存 portal_user、KV TTL session、庫級 scope）。Portal 不收私人筆記（§-1.2 硬切割不變）。
- **2026-07-13 leo 拍板（頁面級範圍，收斂 #24/#25 工程量）**：
  - **一般企業用戶只要兩頁：搜尋頁＋設定頁**（自己的帳號設定）。
  - **主管（admin）帳號多兩件事：設定別人的帳號＋每個帳號的權限**（可查哪些庫）。
  - **工作流頁可以顯示**（產品實際用 Arcrun 工作流跑 ingest/精耕，顯示它是誠實的系統狀態）。
  - **Mira 專屬頁一律不進企業版**：駕駛艙、分流台/todo、專案管理、自動開發——那是 leo 個人實例的東西，本產品不做專案管理。
  - 含義：企業 Portal＝**大幅裁剪版 console**——比原 §2「登入/搜尋/溯源」多了設定頁、admin 帳號權限管理、工作流顯示；少了 Mira 生活面全部。

## 3. 用戶與認證 [→Arcrun]

- **用戶儲存**：KBDB 萬用表（entry_type=`portal_user`，template/slots 存 email/顯示名/狀態；密碼雜湊存 slot 或 CF Secrets 目錄——由 Arcrun SDD 定，鐵律：**零新 D1 表**〔D6〕、密碼永不明碼）。
- **登入**：第一波擇一起步——email＋密碼（自管，bcrypt/argon2）或 Google OAuth2（挾 PR#15 的 OAuth 基建經驗）。建議先 email＋密碼（不依賴客戶有 Google Workspace），OAuth2 做為 fast-follow。
- **Session**：短效 KV（帶 TTL）＝政策允許的暫存用途。停用用戶→刪 session。
- **MCP**：第一波不做 per-user token——全公司同一庫，沿用 PR#15 owner-namespace 模型；審計/scope 留第二波。
- **2026-07-12 leo 拍板（範圍更新）**：**庫級查詢權限從第二波提前納入第一波目標**——帳號要能綁「可查哪些庫」；實作仍在 Arcrun 本體（#24/#25 延伸），本 repo 不自造登入/權限（禁 fork 核心）。

## 4. 收集端＋轉檔 adapter [本repo]

- **收集端**＝一個常駐小服務（客戶 NAS/VM，或導入者代管的 VPS）：watch 知識資料夾 → 新/改檔觸發轉檔 → git commit/push → 打 ingest webhook（單一 repo、事件驅動，**不輪詢**）。
- **轉檔**：Markitdown（docx/pptx/pdf→md）；原檔進 LFS、md 進 repo、md frontmatter 記原檔路徑（溯源）。圖：第一波只 OCR/caption 進 md 的 alt 文字（provider 同精耕，可換源）；品質不承諾。
- **刪檔語意**：watch 到刪除 → commit 刪除 → ingest 對應 entry 標 deprecated（status slot，append-only 不物理刪）。
- 實作形態：本 repo `collector/`（Node 或 Go 單檔服務＋systemd/容器），**不是** arcrun workflow（它跑在客戶端機器、有檔案系統——arcrun 零件禁檔案系統，這是收集端當獨立服務的原因，不違「什麼都叫 Arcrun」：進了雲之後的流程仍全是 arcrun workflow）。

## 5. LLM provider 接縫 [本repo，recipe 層]

- 精耕/圖萃取 workflow 改用 `http_request`＋**gemini recipe**＋auth-recipe（credential 走 CF Secrets 新機制），不用 claude_api 零件 → **換源＝換 recipe，A 類工作，本 repo workflows/ 就能做**。
- provider 選擇＝workflow config 引用哪份 recipe；客戶實例裝哪份由安裝器參數決定。
- 撞到「非要新零件不可」＝停手回報（走 arcrun-components 紅線框），預期用不到。

## 6. 一條龍安裝器 [本repo]

- `install/` 目錄：安裝文件（AI 一條龍照走）＋腳本。步驟：客戶 CF 帳號 token → `acr init --self-hosted` 全套 → Gitea org＋repo＋LFS → 收集端佈署 → provider recipe/credential seed → Portal admin 帳號 → **驗收清單**（照 arcrun 慣例逐項 ✓/✗，含 US1-US6 的煙測指令）。
- 已知坑直接寫進安裝文件（來自 agent-memory/wiki）：wrangler 直推要手填 OAUTH_KV id＋註解官方 route、self-hosted seed drift 用 `POST /init/seed`、`.env` 帳號污染。

## 7. 驗收（golden questions）[本repo]

- `acceptance/golden-questions.md` 模板：導入時與客戶共定 20 題（含答案所在文件）；跑分＝逐題查詢記命中，人工判對錯，出報告。第一波人工跑即可，自動化排後。

## 8. 風險與回退

- Portal/認證是框架級新面積 → 最大不確定；交辦 Arcrun 後若排程過長，**降級方案**：第一波先用「共享唯讀連結＋IP 白名單」頂替登入（醜但可 pilot），用戶管理延後——此決定屆時回總管裁。
- **範圍擴大影響（2026-07-12 拍板後補記）**：庫級權限提前入第一波 → Arcrun#24/#25 的工程量上修（user↔庫 scope 模型、查詢面過濾、MCP token 綁庫集合），Portal 成為第一波最大單件；pilot 時程若被拖住，降級路徑同上（先單庫全員可查、權限後補），降級與否回 leo 裁。
- 轉檔品質（尤其表格）→ pilot 用真實檔案驗，報告寫進 golden questions 結果。
