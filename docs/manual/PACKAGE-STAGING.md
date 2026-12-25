# PACKAGE-STAGING — $BUILD 包內容物 ↔ repo 目標路徑對照表

> **已落地 ✅（2026-07-13 G8 放行）**：guard 白名單加 `products/arcrun-rag` 後，下表全數複製進
> repo 並完成路徑參數化（`$BUILD` 絕對路徑全改 repo 相對定位＋環境變數覆蓋）；落地版加上
> G11 自動精耕接鏈（預設開、AUTO_DIGEST 可關）與 G9 removed→deprecated 分支，並用 repo 版
> install.sh 全新重裝端到端重驗（丟新檔 15 秒自動出 Gemini wiki 頁；刪檔 13 秒 entries/triplet
> 全 deprecated、graph 略過）。本表轉為歷史對照（血統紀錄仍有效）。
>
> 原背景：頂層 guard 曾只准本 repo 寫 `.md`（缺口 G8），工程主體先建在 scratchpad `$BUILD`；
> 若要考古重建，照 `mira-instance-inventory.md` 的血統欄（每件都寫了原件在哪、改了什麼）。

## 對照表（$BUILD 相對路徑 → repo 目標路徑）

| $BUILD 內 | → repo 目標 | 內容一句話 | 血統（原件→改了什麼） |
|---|---|---|---|
| `install.sh` | `install/install.sh` | 本機一鍵安裝：前置檢查→Gitea 容器（API 建 admin/org/repo/token/webhook）→Arcrun 四 worker（miniflare）→templates→workflows（acr push）→collector。冪等 | 新作（T6/G7）；引擎啟動段逐字沿用 `docs/manual/local-test-guide.md` §3（P1 spike 驗證過的指令＋`--var` 保險） |
| `teardown.sh` | `install/teardown.sh` | 一鍵全拆（停程序、刪容器、清 state） | 新作 |
| `package/workflows/rag-ingest.yaml` | `workflows/rag-ingest.yaml` | Gitea push webhook→濾 collected/*.md→FOREACH 抓 raw→機械切塊→寫 entries＋每檔一條 triplet | `matrix/arcrun/registry/examples/km-wiki-ingest/workflow.yaml` §穩態變體的落實；切塊邏輯＝local-test-guide §4.2；零件引用參數化（`__HTTP_REQ_URL__`/`__CODE_URL__`，G1 繞法）；`__NAMESPACE__`/`__KBDB_BASE__`/`__GITEA_BASE__`/`__GITEA_TOKEN__` 佔位 |
| `package/workflows/rag-wiki-digest.yaml` | `workflows/rag-wiki-digest.yaml` | LLM 精耕（修2）：撈頁 blocks→Gemini 摘要→寫回 entry_type=wiki | mira `arcrun/wiki_synthesis.yaml` 的本質移植（V3 綁退役零件不可照搬）；Gemini 呼叫＝repo `workflows/gemini-generate.yaml` 同款（http_request＋body_json）；本機 key 由呼叫端注入、生產改 `{{credential.gemini_api_key}}` |
| `package/workflows/graph-neighbors.yaml` | `workflows/graph-neighbors.local.yaml` | 圖查詢（BFS N 跳），零件 URL 參數化版 | repo `workflows/graph-neighbors.yaml`（canonical）＋ local-test-guide §4.4 的 body 容忍；加 status=deprecated 過濾 |
| `package/workflows/notify-owner.yaml` | `workflows/notify-owner.yaml` | 管理員 Telegram 通知（選配） | mira `workflows/notify-leo.yaml`，chat_id 參數化 `__TELEGRAM_CHAT_ID__` |
| `package/templates/ensure-templates.mjs` | `install/ensure-templates.mjs` | KBDB templates 冪等建立（triplet/entity/entity_pending） | `matrix/kbdb-graph-plugin/src/lib/templates.ts` 的 slots 逐字對齊，改走 HTTP API |
| `package/credentials/env.sample` | `install/env.sample` | credential key 清單（名＋用途，無值） | mira `.env` key 盤點的產品子集 |
| `state/`、`logs/` | （不落 repo） | 執行期資料（SQLite/KV/token/pid/log） | — |

## 安裝參數（install.sh 環境變數可覆蓋）

`ARCRUN_REPO`（引擎 checkout）／`NS`（namespace，預設 demo）／`GITEA_PORT`（3300）／`GITEA_ADMIN`/`GITEA_PASS`／`WATCH_DIR`（預設 `~/arcrun-rag-demo/knowledge-inbox`）。

## 已知的包內妥協（誠實清單，對應缺口編號見 tasks.md T6-local；2026-07-13 落地時更新）

1. 零件引用寫 URL 佔位而非零件名——上游 G1（`wasmWorkerUrl` 寫死 workers.dev）未修前的唯一合法繞法。
2. rag_ingest 的 Gitea token 以 sed 代入 workflow config（本機 KV）——生產應走 credential 機制。
3. ~~刪檔→deprecated 未實作（G9）~~ → **已實作並驗證（2026-07-13）**：removed 分支標 entries＋triplet deprecated；殘餘＝keyword search 不過濾 deprecated（KBDB base 能力）。
4. ~~ingest 自動接 digest 待裁~~ → **G11 leo 拍板開（2026-07-13）**：trigger_workflow in-process 接鏈，AUTO_DIGEST 預設 true 可關；GEMINI key 本機同 2. 的 sed 妥協，生產改 `{{credential.gemini_api_key}}`。
