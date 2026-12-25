# P1 地端 spike 報告 — miniflare 起 kbdb＋cypher → 機械 ingest → 三模式最小環

> 日期：2026-07-12｜執行：arcrun-rag CC（本機，macOS Apple Silicon / Node 22.21 / wrangler 4.98 / pnpm 11）
> 對應：rag-wave1 tasks P1；plan §3.2.1 四面預判牆
> 紅線遵守：全程零 CF 帳號、零 `wrangler login/deploy`、零打 leo21c/production（cypher 用 `--var WORKER_SUBDOMAIN:spike-local-offline` 保險，任何誤推導 URL 都打向不存在的域名）；未 fork 核心、未動 Arcrun 程式碼（`matrix/arcrun` working tree 還原乾淨）。
> 測試者可照做的版本＝`docs/manual/local-test-guide.md`（只含驗證過的指令）。

## 一句話結論

**陽性**。無 CF 帳號的本機（miniflare/workerd）能跑起 kbdb＋cypher-executor＋兩個 WASM 零件 worker，機械 ingest 與三模式查詢的最小環全鏈走通（semantic 如預期不可用、優雅降級不 crash）；`acr push` 指本機端點也通。地端版「牆在哪」已全部摸清，繞法都不需 fork 核心。

## 驗收環（5/5 完成）

| # | 環 | 結果 | 證據 |
|---|---|---|---|
| 1 | kbdb 本機起（schema seed＋health） | ✅ | `wrangler d1 migrations apply DB --local` 兩個 migration ✅；`GET /health` → `{"ok":true}`。零帳號、純本機 SQLite |
| 2 | cypher-executor 本機起 | ✅ | `GET /health` ok；`POST /init/seed` → 10 API＋26 auth recipes 進本機 KV。KV/D1 全 local 模擬 |
| 3 | 機械 ingest（樣本 md 走 API） | ✅ | ingest 腳本機械切塊 → `POST /entries`，README 4 blocks 全進本機 D1（API-as-Wall，零 SQL） |
| 4 | 三模式查詢 | ✅✅❌(降級✅) | keyword：LIKE 命中 ✅；graph：`GET /q/spike/graph_neighbors` 全鏈（cypher→http_request WASM→kbdb→code WASM BFS）2 跳 4 鄰居正確 ✅；semantic：回 `mode:keyword`＋`capability_hint`，不 crash ✅ |
| 5 | （加分）acr CLI 指本機 | ✅ | repo 版 CLI `push` → `/cypher/search`＋`/webhooks/named` 全打本機 201；`/q` 查詢回正確結果 |

## 四面牆逐一結論（plan §3.2.1）

### 牆① Workers AI embeddings — ❌ 本機不可用（實證），接縫明確
- `wrangler dev` 啟動即宣告 `env.AI AI remote`＋警告「Using Workers AI always accesses your Cloudflare account …will incur usage charges even in local development」——**AI binding 沒有本機模擬，一用就打真帳號、真計費**。
- kbdb base 不帶 AI/Vectorize binding（wrangler.toml 預設註解）→ `embedEnabled()` false → 行為正確。
- **繞法（上游化）**：embeddings provider 接縫（Ollama bge-m3），改在 Arcrun 本體 embed.ts 做 config 可切換——與 plan 預判一致，spike 證實非做不可。

### 牆② Vectorize — ❌ 本機未開（連帶牆①），降級行為正確
- 未測 Vectorize local 模擬（就算 miniflare 能模擬 index，embed 產生向量仍卡牆①的 AI binding → 無意義）。
- `mode=semantic` 回 `requested_mode:semantic / mode:keyword / capability_hint`——優雅降級、API 形狀不變，**不是 crash**。
- **繞法（上游化）**：sqlite-vec 接縫（與牆①同一個 provider seam 工程）。

### 牆③ cron/webhook 本地行為 — ⚠️ webhook 全通、cron 半通（手動觸發）
- webhook／named workflow／同步查詢 `/q`、`/webhooks/named/:name/query`：本機全通。
- cron：miniflare 明示「does not currently trigger scheduled Workers automatically」；`--test-scheduled` 起服務後 `GET /__scheduled?cron=*+*+*+*+*` → 200，log `[scheduled] tick … scanned 0 cron-idx entries`——handler 本身正常。
- **繞法**：地端版用系統排程（launchd/cron）打 `/__scheduled`，或接受手動；不是 blocker。

### 牆④ WASM 零件在 miniflare — ✅ 通（本 spike 最大陽性發現）
- **TinyGo WASI**（http_request）：本機執行 WASM 並經 wasi-shim host function 成功 fetch 本機 kbdb。
- **QuickJS sandbox**（code 零件）：本機執行 inline JS ✅（`{doubled:42}`、BFS 全對）。
- **邏輯零件**（if_control 抽測）：worker 本機起得來、WASM 執行到 Go struct 驗證層；且 wrangler **dev registry 自動連 service binding**（cypher 的 `SVC_IF_CONTROL` 從 `[not connected]` 自動變 `[connected]`）——13 個邏輯零件的本機起法＝各自 `wrangler dev`，零設定。
- **但有一個路由缺口**（見缺口清單 G1）：cypher 對 http-runner 類零件（http_request/code/auth_*）的 URL 推導寫死 `arcrun-{kebab}.{WORKER_SUBDOMAIN}.workers.dev`，本機無法指向 localhost。spike 繞法＝workflow config 用 `component: "http://127.0.0.1:<port>"`（component-loader 步驟 2 的外部 URL 路徑，合法、不改核心）——可用但要求每個本機 workflow 都改寫零件引用。

## 缺口清單（要上游化 Arcrun 本體的接縫）

| # | 缺口 | 一句話 | 建議歸屬 |
|---|---|---|---|
| G1 | `wasmWorkerUrl()` 寫死 workers.dev 域名 | 本機/地端無法把 http-runner 零件指向 localhost，需 `COMPONENT_BASE_URL` 類 override（或 dev 模式走 dev-registry service binding） | Arcrun B 類 PR（cypher-executor/component-loader） |
| G2 | embeddings 綁 Workers AI（remote-only） | 地端語意查詢需 Ollama bge-m3 provider 接縫（config 切換） | Arcrun B 類 PR（kbdb/embed.ts）＝plan 預判牆①落實 |
| G3 | 向量庫綁 Vectorize | 地端需 sqlite-vec 接縫（與 G2 同一個 seam 工程） | Arcrun B 類 PR |
| G4 | npm 發佈的 acr 1.3.13 落後 repo | 舊版還帶已移除的暴露 consent 閘，self-hosted 用戶 push 被卡死；repo dist 正常 → 需發新版 npm | Arcrun（發版） |
| G5 | cypher-executor lockfile 釘舊 workerd（1.20250906.0） | 本機 dev 一直 crash-restart（hang／503 worker restarted mid-request）；全域 wrangler 4.98 正常 → lockfile 該升 | Arcrun（依賴升版） |
| G6 | cypher-executor `npm ci` ERESOLVE | package-lock 內 @hono/zod-openapi@1.4.0 要 zod ^4 與 package.json zod ~3.23.8 衝突；pnpm 正常（repo 慣例）但 lock 檔互相矛盾＝新人第一步就撞 | Arcrun（lockfile 清理） |
| G7 | 本機一鍵起整套沒有現成腳本 | 4 個 `wrangler dev`＋migrations＋seed＋`--var` 覆蓋全靠手冊手動；產品化要包進本 repo `install/`（T6）的地端 profile | 本 repo（T6 吃進去） |
| G8 | （總管層，非 Arcrun）頂層 guard 白名單無 `products/arcrun-rag` | 本 repo CC 寫非 .md 檔被 `guard-cross-project.sh` 擋（白名單只有 mira/arcrun）；spike 腳本被迫嵌手冊 .md 內。要不要加白名單＝leo 放權決定 | InkStoneCo 頂層（leo） |

## 過程教訓（已寫進手冊 §5）

- 依賴安裝順序：`npm ci`/pnpm purge 抽換 node_modules 會把正在跑的 `wrangler dev` 弄成殭屍（占 port 不回應）→ 先裝完再起服務。
- cypher 啟動保險：`--var WORKER_SUBDOMAIN:spike-local-offline --var KBDB_BASE_URL:http://127.0.0.1:8787 --var GITEA_BASE_URL:` ——就算 workflow 誤用零件名，推導出的 URL 也打向不存在域名，物理上碰不到 production。

## 對 rag-wave1 的意義

- 地端版（Tier B）可行性從「未知」變「**架構陽性、剩工程**」：牆①②是同一個 provider seam（G2/G3），牆④（最擔心的 WASM）直接通過，牆③非 blocker。
- 「本機測試手冊」已可交真人測試者使用（`docs/manual/local-test-guide.md`），涵蓋：裝起整套、ingest、三模式查詢、acr push。
- G1–G6 建議由總管彙整開 Arcrun issue（本 repo 不 fork 核心）。
