# uncle6 帳號裝機前盤點（arcrun-rag demo site，T6-cloud 前置）

> 🪦 **這是沿革，不是現在該走的路（2026-08-08 補）**
> 本檔記錄的示範站（`rag-demo.arcrun.dev`）**已退場**，`uncle6` 現在只放**官方件**
> （arcrun.dev landing／install.arcrun.dev 安裝器／零件 bundles）。
> 🔴 **不得據本檔執行任何指令**（不重部、不當對照組、連 curl 探測都不要）。
> 現行決策：**範例與測試都只在 youlin**——判準見 repo `CLAUDE.md`「範例在哪、測試在哪」。

> 2026-07-14 唯讀盤點（零 deploy／零 delete／零 secret 操作）。
> 帳號＝uncle6（`58309bb90fd93ad6d0fe0aae99170e9d`，uncle6.me@gmail.com），憑證＝本機 wrangler OAuth。
> 目的：demo site 要用 `acr init --self-hosted` 裝上這個帳號，但帳上有**凍存的官方 Arcrun 部署**，裝機會同名覆蓋。leo 過目本清單、回「蓋」才動工。

---

## 一句話總結

帳上 65 個 Worker，裝機會**同名蓋掉其中 26 個**（全部是凍存的官方 Arcrun，別的都碰不到）；蓋掉大致可逆（repo 隨時可重佈官方版），但 **arcrun.dev 的 25 條官方網址會立刻改端出 demo 實例**——這是「官方 SaaS 門面實質換內容物」的動作。**建議：蓋**（改名共存目前技術上不支援）。

---

## 1. 裝下去會蓋掉的（26 個 Worker，逐個說人話）

`acr init --self-hosted` 會部署 27 個 Worker（名字寫死在 arcrun repo 各 wrangler.toml），其中 26 個與帳上現有同名 → **直接覆蓋**：

**引擎 4 個（核心）**：
| Worker | 這是什麼 | 蓋掉的後果 |
|---|---|---|
| `arcrun-cypher-executor` | 工作流執行引擎（官方 SaaS 的心臟） | `cypher.arcrun.dev` 從此端出 demo 實例（單租戶模式） |
| `arcrun-kbdb` | 知識庫 API | 官方 kbdb URL 改為 demo 的 |
| `arcrun-mcp` | MCP server（AI 接口） | `mcp.arcrun.dev` 改端 demo 的 MCP（官方 partner-key 路徑失效） |
| `arcrun-registry` | 零件註冊表 | `registry.arcrun.dev` 同上 |

**零件 22 個**（arcrun-array-ops / auth-oauth2 / auth-service-account / auth-static-key / claude-api / cron / date-ops / filter / foreach-control / http-request / if-control / kbdb-upsert-block / km-writer / merge / number-ops / platform-crypto / set / string-ops / switch / try-catch / validate-json / wait）——都是官方零件 Worker，蓋掉＝換成 repo 最新版，功能同族、無資料。

**可不可逆**：**大致可逆**。① CF 保留 Worker 版本歷史，可 rollback；② 官方部署的真相源在 arcrun repo，隨時能手動 wrangler 重佈官方組態。但官方自動部署線（deploy.yml）早已拆掉，「復原」＝人工重佈一輪，不是按個鈕。

**⚠️ 最大的行為變化——arcrun.dev 網址**：官方在 arcrun.dev zone 綁了 **25 條 route**（`cypher.arcrun.dev`、`mcp.arcrun.dev`、22 個零件網址…全部指向上面這些同名 Worker）。self-hosted 部署會把 toml 裡的 route 設定拿掉（strip），但 **wrangler 不會刪掉帳上既有的 route** → 蓋完後這些官方網址**還活著，只是內容物換成 demo 實例**。要讓官方網址下線得另外手動刪 route（不在裝機範圍，可之後再裁）。

**Secrets 不受覆蓋影響**：Worker 上掛的 secret 是 Worker 層的，deploy 不清 → demo 會繼承既有的那些（同屬 leo、可接受；要輪換是另一個動作）。
> 🔴 2026-08-20 訂正：原文點名的 `ENCRYPTION_KEY` **已廢除**（credential 全部住 CF Workers per-script Secrets ＋ D1 目錄，arcrun 不自管任何加密金鑰）。決策見 `wiki/agent-memory-archive-2026-08.md`；leo 2026-07-06 已要求全面刪除，本次補完殘留。

## 2. 裝下去會「共用」的（不覆蓋，但新舊資料混居）

`acr init` 對 KV／D1 是**按同名重用**，不另建隔離副本：

- **KV 6 個重用**：`WEBHOOKS`（工作流定義）、`CREDENTIALS_KV`（加密憑證）、`RECIPES`、`USERS_KV`、`SESSIONS_KV`、`EXEC_CONTEXT`——官方時代的舊資料都還在裡面，demo 會寫進同一批 namespace（key 前綴不同、可共存，但不隔離）。
- **D1 `arcrun-kbdb` 重用**：現況 3 張表、84KB（官方舊資料的 stale 副本，真資料已遷 leo21c）。demo 的知識庫資料會寫進這同一顆。
  - 處置建議：**裝機前不清**（清了才是真不可逆）；demo 若被舊資料干擾再議。

## 3. 裝下去會「新建」的（帳上沒有、零衝突）

- Worker `arcrun-code`（code 零件，quickjs 沙箱）
- KV 3 個：`ANALYTICS_KV`、`SUBMISSIONS_KV`、`OAUTH_KV`
- Vectorize index `arcrun-kbdb-embed`（768 維 cosine；開 semantic 搜尋才建）＋ kbdb 的 Workers AI binding

## 4. 裝機後變孤兒的（本來就是前代殘留，不動它）

- Worker `arcrun-builtins`、`arcrun-credentials`（部署集合已無此二者，蓋不到、也沒人再指向）
- 小寫 KV `arcrun-webhooks / arcrun-credentials / arcrun-analytics / arcrun-exec-context / arcrun-submissions`（更早一代）
- R2 bucket `arcrun-wasm`（self-hosted 部署會拿掉 R2 binding → 徹底沒人引用）

## 5. 明確保證碰不到的（裝機零接觸）

- **blog／個人門面**：Pages `kbcontent`（uncle6.me 主站）、`uncle6blog`、**`arcrun-landing`（arcrun.dev 首頁，是 Pages 不是 Worker，route 也不同）**
- **mira**：`mira-console-proxy`（mira.uncle6.me → leo21c console 的 proxy）、`mira-km-writer`
- **全部歷史專案 Worker**：inkstone-*（10 個，含 inkstone-mcp-squad）、u6u-*（3 個）、pms-*（10 個）、clinic-*（5 個）、uncle6-redirects、test/temp 4 個
- **資料**：D1 `inkstone-kbdb`（295MB 舊總庫）、`inkstone-*` 其他、`pms-guest-db`；Vectorize `inkstone-kbdb-vectors(-m3)`；KV `CONVERT_JOBS / COURSE_MATERIALS / DNA_STORE`
- **zone**：uncle6.me、finally.click、preproplan.com 的所有 route／domain 全不在裝機路徑上

## 6. 改名共存查證結果（誠實回報：不支援）

- `acr init --self-hosted` 的部署（cli `lib/deploy.ts`）**沒有 worker 名字前綴／改名能力**——名字寫死在 repo tarball 的各 wrangler.toml，deploy 只注入 KV id／D1 id／vars，不改 name。
- `products/arcrun-rag/install/install.sh` 是**本機 miniflare 版**（零 CF 帳號），與雲端裝機無關、也無前綴能力。
- 要共存＝得改 Arcrun 本體加「worker 名前綴」功能（新功能、走框架 issue），或手動 fork 全部 toml（違「不 fork 核心」紅線）。**現成路只有：蓋。**

## 7. OAuth scope 實測（裝機時要 leo 補什麼）

本機 wrangler OAuth 實測結果：

| 能力 | 實測 |
|---|---|
| Workers 列表／D1 列表＋metadata／KV／R2／Vectorize／Pages／zone／routes／custom domains **讀** | ✅ 全通 |
| Workers／KV／D1／AI **寫**（scope 有 write） | scope 在，裝機應可（未實測寫入，唯讀紅線） |
| **Vectorize 建 index** | ⚠️ 未實測（唯讀紅線）。scope 清單沒有 vectorize 專屬項但 list 通過 → 裝機第一步先試 `wrangler vectorize create`，失敗＝leo 重跑一次 `wrangler login` 補新版 scopes 即解 |
| DNS | ❌ 無 scope（已知；裝機不需要 DNS——demo 走 workers.dev） |
| D1 內容直查（`d1 execute --remote`） | ❌ 被本機權限閘擋（prod 庫直查要 leo 親見提示）；表數改用 API 拿到（3 表） |

另：wrangler 警告 token 缺 ai-search／email 等新 scopes——與本裝機無關。

---

## 8. 建議

**蓋。** 理由：
1. SaaS 現階段不推、官方部署凍存無流量，真相源在 arcrun repo 隨時可重佈＝可逆；
2. 改名共存無現成能力（§6），為 demo 加框架新功能不划算；
3. demo 定位就是「模擬客戶自有 CF 帳號」——客戶裝機就是原生同名，蓋掉反而最忠實。

**蓋之後兩個待裁小項**（不擋裝機，可之後裁）：
- ① arcrun.dev 25 條官方網址會端出 demo 實例——留（官方 URL 變 demo 門面）或刪 route（官方 URL 下線、demo 只走 `*.uncle6-me.workers.dev`）？
- ② D1／KV 舊資料混居——建議先不清（零不可逆動作），干擾 demo 再議。
