# Mira 實例完整盤點 — 「leo 那份」由什麼組成、包要複製什麼（2026-07-12）

> 目的（leo 原話）：「Mira 裡我已經把引擎走完了：任何地方可以 wiki-init、推到 Gitea（手機筆記 Syncthing 推雲端、電腦筆記自動腳本 git push）、ingest 採集到 D1、MCP 和 GUI 可以查詢。**只是要把這些已經證實的複製過來**，修正 2-3 塊。」
> 本卷＝那個「已經證實的」的權威清單（唯讀盤點 `polaris/mira/` ＋頂層 wiki/journeys 交叉核實），每件標四類：
> **[引擎]**＝Arcrun 依賴，包拉進來不用管／**[內容物]**＝workflow/recipe/template/腳本＝包的本體，要移植／**[個人]**＝leo 的資料、credential 值、repo——包裡參數化或排除／**[手動]**＝leo 靠手做的環節，包必須自動化。
> 對應移植件見 `docs/manual/PACKAGE-STAGING.md`（$BUILD 對照表）；驗證證據見 tasks.md T6-local。

## A. 照搬項（leo 已證實的鏈，逐件溯源）

### A1. wiki-init / 知識庫初始化
| 件 | 原件在哪 | 分類 | 包裡對應 |
|---|---|---|---|
| KBDB schema（migrations 0001/0002） | `matrix/arcrun/kbdb/migrations/` | [引擎] | installer 步驟 2 自動 `d1 migrations apply --local` |
| recipe seed（10 API＋26 auth） | cypher `/init/seed`（能力在 API，薄殼原則） | [引擎] | installer 自動打一次 |
| KBDB templates：`triplet`/`entity`/`entity_pending`（三個「虛擬表」schema） | `matrix/kbdb-graph-plugin/src/lib/templates.ts`（ensurePluginTemplates，slots 全列） | [內容物] | `package/templates/ensure-templates.mjs`（slots 逐字對齊，走 API 冪等建立） |
| wiki-init（system-dev-template 的 wiki 結構初始化） | leo 在各 repo 手跑 `/wiki-init` | [手動] | 用戶版不裝 dev-template（principles：別把 dev 環境產品化）；知識庫側的「init」＝上面 templates＋migrations，installer 全自動 |

### A2. 多管道推 Gitea（內容進入層）
| 件 | 原件在哪 | 分類 | 包裡對應 |
|---|---|---|---|
| 手機筆記鏈：Pixel Logseq → Syncthing → Linode `/srv/notes` | Syncthing 設定（leo 裝置＋Linode）；journey `todo-to-mira.md` 環 1a | [個人]（裝置綁定） | 產品形態＝「知識資料夾」允許客戶用任何同步工具（Syncthing/NAS 共享）落到 collector 的 watch 資料夾；包不綁 Syncthing |
| 電腦筆記鏈：Mac KB → Syncthing → Linode `/srv/kb` | 同上，journey 環 1b | [個人] | 同上 |
| **自動 git push 腳本**：Linode cron 每 30 分 `notes-commit.sh`／`kb-commit.sh` commit+push → Gitea `Leo/notes`/`Leo/kb` | **真身在 Linode 伺服器**（cron＋腳本）；本機各 repo 無原始碼副本（找過 mira/tools、KB、頂層——只有 wiki/journey 記載其行為與 07-08 的順序 bug） | [內容物]＋[手動]（leo 自建自維護） | **修1**：包用 `collector/`（arcrun-rag T3/T4，watch→debounce→transform→commit/push，事件驅動非 cron）對等替代且升級：秒級、含 Markitdown 轉檔、含刪檔鏡像。⚠️ 若要逐字照搬 Linode 腳本，需總管/leo 撈 Linode——本機視野拿不到原件（見回報缺件清單） |
| Gitea org/repo/token/webhook 佈建 | leo 手動在 git.uncle6.me 點 | [手動] | installer 步驟 1 全自動（API 建 admin/org/repo/token/push webhook） |

### A3. ingest → D1（採集層，機械零 LLM）
| 件 | 原件在哪 | 分類 | 包裡對應 |
|---|---|---|---|
| `km_wiki_ingest_drain`（cron 一 tick 一卡，首灌形態）＋「§穩態變體」設計（Gitea push webhook 只吃 delta） | `matrix/arcrun/registry/examples/km-wiki-ingest/workflow.yaml`（含 lib/card-to-envelope.mjs 權威解析源） | [內容物]（範例層，非引擎核心） | `package/workflows/rag-ingest.yaml`＝穩態變體的落實：push payload→濾 `collected/**/*.md`→FOREACH 檔→抓 raw→機械切塊→FOREACH block→`POST /entries`＋每檔一條 triplet。卡片專用的 typed-edge/wikilink 解析（吃「精耕卡」格式）未搬——產品第一波吃的是一般文件非精耕卡，列誠實差距 |
| 無人值守 drainer worker `arcrun-km-wiki-drainer`（cursor＋cron＋webhook delta，Service Binding 解 1042） | Arcrun repo 分支 `feat/km-wiki-drainer`（部署 leo21c Version `56b8deed`） | [引擎]（獨立 worker，框架件） | 本機包不部署專用 worker；同語意由 rag_ingest workflow 承載（本機無 1042 問題）。地端正式版若要 drainer 形態＝上游件，不 fork |
| ingest 冪等（content_hash/source_uri、deprecated 標記） | drainer＋graph plugin（status slot） | [引擎]＋[內容物] | rag_ingest 帶 source 溯源；**刪檔→deprecated 未實作**（缺口 G9） |

### A4. MCP 查詢＋GUI 查詢（消費層）
| 件 | 原件在哪 | 分類 | 包裡對應 |
|---|---|---|---|
| 三模式查詢 API（keyword/semantic/graph） | kbdb `/entries/search`＋graph 鏈 | [引擎] | 本機驗：keyword ✅／semantic 誠實降級 ✅／graph 走 `graph_neighbors` workflow ✅ |
| Graph 讀 workflow（neighbors/traverse） | arcrun-rag `workflows/graph-{neighbors,traverse}.yaml`（T5-graph，canonical） | [內容物] | `package/workflows/graph-neighbors.yaml`（零件 URL 參數化版；traverse 同法可搬，本輪只驗 neighbors） |
| MCP server（OAuth，PR#15） | `matrix/arcrun/mcp/`（部署 leo21c `arcrun-mcp`） | [引擎] | 本機未起（miniflare 多 worker 未涵蓋 MCP，未驗證——不寫進承諾） |
| Admin Console（登入/駕駛艙/總庫搜尋/卡片詳頁/工作流/憑證/分流台/設定 8 頁） | `matrix/arcrun/cypher-executor/src/routes/console*.ts`（單檔 HTML 薄殼） | [引擎] | 本機 cypher 起來就有 `/console`；`CONSOLE_TENANT` 設包 namespace 即看包的庫。品牌仍 Mira 字樣（Arcrun#21 rebrand 未完） |
| `.arcrun.yaml`（mode/self-hosted、endpoint、kbdb_embed:true） | `polaris/mira/.arcrun.yaml` | [內容物]（形狀）＋[個人]（值） | 包不落 `.arcrun.yaml`（本機 acr 用 env vars）；雲端版安裝時由安裝器產生客戶值 |
| credential 清單（key 名） | `polaris/mira/.env`（只盤名不抄值）：CLOUDFLARE_API_TOKEN/ACCOUNT_ID、PRIVATE_KEY/CLIENT_EMAIL、NAMESPACE、NOTION_INTEGRATION_TOKEN、TELEGRAM_CHAT_ID/BOT_TOKEN、MCP_OWNER_SECRET/STATIC_TOKEN、GITEA_TOKEN/BASE_URL | [個人]（值）／[內容物]（清單） | `package/credentials/env.sample`（產品需要的子集＋用途註解；Notion 等 leo 個人服務不進包） |

### A5. Mira 檔案盤點的其餘件（不進包，逐件裁定）
| 件 | 原件 | 裁定 |
|---|---|---|
| `wiki_synthesis.yaml`（V3 multi-entity 精耕）＋`recipes/wiki_synthesis.json`＋`tools/wiki_synthesis_skill.md` | mira `arcrun/` | [內容物-歷史]：綁已退役零件（claude_api/kbdb_get/kbdb_create_block/comp_passthrough）＋寫死 leo 庫 block id，**不可照搬**；本質由修2 的 `rag_wiki_digest` 承接（見 B） |
| `mira_feed_watcher.yaml`／`wiki_giveup_scanner.yaml`／`project_detector.yaml`／`agent_feedback_weekly_review.yaml` | mira `arcrun/` | [內容物-歷史]：daemon/claude_api 時代 cron 件，現役鏈已不用；不搬 |
| `ingest_logseq.yaml` | mira `arcrun/` | 死件（打已蒸發的 mira.uncle6.me daemon）；不搬 |
| `workflows/inbox-receive.yaml`（Telegram→inbox）＋`notify-leo.yaml` | mira `workflows/` | [內容物]：個人助理面非 RAG 產品面；notify 參數化成 `package/workflows/notify-owner.yaml`（選配），inbox 不進第一波 |
| `arcrun/dashboard-watchdog/`＋`arcrun/mira-console-proxy/` | mira `arcrun/` | [個人] infra glue（leo 的死人開關/網域代理）；不進包 |
| `autonomy/`（routines/doorbell/cloud-dev-relay） | mira | [個人] leo 的自主化系統；不進包 |
| `leo-graph/`、`tools/backups/`、`ruvector.db` | mira | [個人] 資料；**絕不複製** |

## B. 修正項（leo 點名的 2-3 塊）

### 修1：推 Gitea 自動化（leo 手動/自建腳本 → 包內 collector）
- mira 現況：Linode cron 30 分一次 `notes-commit.sh`（07-08 曾斷鏈六天，順序 bug 未修）＋Syncthing 兩條鏈＝leo 自建自維護。
- 包：`collector/`（T3/T4 已有件）＝watch 資料夾→轉檔（md passthrough／docx·pptx·pdf 走 Markitdown）→commit/push（事件驅動、debounce 合批、刪檔鏡像）。installer 自動 clone repo、起 collector——**用戶零操作**。
- 本輪本機端到端驗證結果見 tasks.md T6-local。

### 修2：「到 Gitea 後叫起 AI 去讀」→ AI Studio Gemini（核心範圍，非加分）
- mira 現況這段是誰叫起 AI：**CC／Routine**——raw 筆記進 Gitea 後，由 Claude（/wiki-extract 萃取，總管排 Routine「早晚跑」但尚未排上）產出精耕卡，卡再被 drainer 機械 ingest。即「AI 讀」發生在 **ingest 之前、引擎之外**，靠 leo 的 CC 環境。
- 包（用戶沒有 CC）：`package/workflows/rag-wiki-digest.yaml`——ingest 之後對每頁 blocks 跑 Gemini generateContent（http_request＋body_json 顯式白名單，T5-provider 已驗模式）生成 wiki 摘要頁寫回 KBDB（entry_type=wiki）。換源＝換 recipe 不換引擎。
- 觸發環節提案（待總管/leo 裁）：
  a) **產品形態**：rag_ingest 尾端用 `trigger_workflow` 零件（mira_feed_watcher 同款 in-process 觸發）自動接 rag_wiki_digest，gemini key 走 `{{credential.gemini_api_key}}`（CF Secrets，T5 已驗）→ 全自動「丟檔案→長 wiki」。
  b) **本機 demo 形態（本輪實測）**：miniflare 無 credential 解密鏈 → digest 由呼叫端帶 key 顯式觸發（POST /query，key 不進 URL log）。
  - 與 mindset §2「工作流不回呼 LLM」的邊界：rag-wave1 design §5 已明文「精耕/圖萃取 workflow 用 http_request＋gemini recipe」＝這是產品規劃內的 provider seam，非 ai_transform 回潮；照 design §5 走。
- 誠實差距：V3 的 multi-entity classify／index-entry 維護／stub page／facet paragraphs 未移植（一檔一摘要頁）；品質靠 pilot golden questions 驗，不先承諾同等。

### 修3：GUI＝不收私人筆記＋CRUD 同仁帳號＋庫級查詢權限（leo 2026-07-12 拍板）
- 已寫進 `rag-wave1/design.md` §2/§3/§8 補記（同 commit）。
- 現狀誠實：用戶版 Portal（多人帳號發放＋庫級 access 權限）＝**上游缺口 Arcrun#24/#25 未實作**；包不自造登入/權限（禁 fork 核心）。本機 demo 以現有 Admin Console（單人 owner secret）頂展示，差距明標。
- 「不收私人筆記」：包的資料進入面只有知識資料夾（collector watch），天然不碰員工個人筆記（v1 硬切割，plan §-1.2 一致）。

## leo 手動步驟清單（差異一，逐條＋包內自動化狀態）

| # | leo 手動做的 | 包內 | 自動化狀態 |
|---|---|---|---|
| M1 | 各 repo 手跑 `/wiki-init` | 知識庫 init＝migrations＋templates＋seed | ✅ installer 自動 |
| M2 | Gitea 開 org/repo/token/webhook | installer API 全建 | ✅ 自動 |
| M3 | 自建 notes/kb-commit.sh＋cron（Linode） | collector watch→commit/push | ✅ 自動（事件驅動升級） |
| M4 | 手動觸發/排程 ingest（drainer secret、cron 開關過 leo 閘） | Gitea push webhook → rag_ingest 秒級自動 | ✅ 自動 |
| M5 | CC 萃取（/wiki-extract 產卡，Routine 未排） | rag_wiki_digest（Gemini） | ⚠️ 半自動：產品形態 a)（ingest 自動接）已提案未實作；本機驗的是顯式觸發 |
| M6 | `acr push` workflows（TTY） | installer 代跑（repo 版 CLI，consent 閘已移除） | ✅ 自動 |
| M7 | credential 逐條 `acr creds push` | env.sample 清單＋（雲端版）安裝器 seed | ⚠️ 未自動化（本機 demo 用不到；雲端版歸 T6 安裝器） |
| M8 | Console 首次設帳密 | /console 首次開引導設定 | ⚠️ 半自動（引擎內建流程，仍要人設一次——這是合理人閘） |

## 找不到原件、需要人的（回報用）
1. **notes-commit.sh / kb-commit.sh 原始碼**：真身在 Linode（cron），本機無副本。包已用 collector 對等替代；若 leo 要「逐字照搬那支」，需撈 Linode。
2. **feat/km-wiki-drainer 分支**：drainer worker 真身在 Arcrun repo 分支＋leo21c 部署；本機 checkout 在 main 看不到。包以 rag_ingest workflow 承載同語意；正式地端 drainer 形態要用時再從該分支上游化。
3. **/wiki-extract 萃取 prompt**（CC 端）：在 system-dev-template/總管 Routine 體系，非 mira repo 內；修2 用 Gemini digest 承接其產品角色，但「萃卡品質」對照需 pilot 實測。
