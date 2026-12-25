# uncle6 帳號 arcrun-rag demo site 部署記錄（T6-cloud）

> 🪦 **這是沿革，不是現在該走的路（2026-08-08 補）**
> 本檔記錄的示範站（`rag-demo.arcrun.dev`）**已退場**，`uncle6` 現在只放**官方件**
> （arcrun.dev landing／install.arcrun.dev 安裝器／零件 bundles）。
> 🔴 **不得據本檔執行任何指令**（不重部、不當對照組、連 curl 探測都不要）。
> 現行決策：**範例與測試都只在 youlin**——判準見 repo `CLAUDE.md`「範例在哪、測試在哪」。

> 2026-07-14 執行。leo 已核准覆蓋（原話「蓋」）：蓋 26 個凍存官方 Arcrun worker、官方 route 留不動、D1/KV 舊資料不清。
> 前置盤點＝`uncle6-deploy-inventory.md`（紅線硬邊界）。本檔＝實際發生了什麼、與盤點預測的差異、重跑指引。
> 帳號 `58309bb90fd93ad6d0fe0aae99170e9d`（uncle6）；部署源＝Gitea `Leo/Arcrun@main`（commit `52dbd31`，含 portal-auth P1–P4）。

---

## 1. 部署結果總表

| 步驟 | 工具/路徑 | 結果 |
|---|---|---|
| Vectorize index `arcrun-kbdb-embed`（768/cosine） | **wrangler OAuth**（API token 無 Vectorize scope，盤點預測命中；OAuth 建 index 實測放行，不需 leo 補 scope） | ✅ |
| 4 個 metadata index（owner_id/entry_type/source/**library**） | wrangler OAuth `create-metadata-index`（async enqueue，數分鐘生效） | ✅ 全上（`list-metadata-index` 證實） |
| 27 worker 部署 | `acr init --self-hosted`（**repo build CLI 1.3.14**，非 npm 版；`yes y |` 餵 embed 問題）——實際部署物 **24 個**（22 零件中 3 個「錯做成零件」wasm 未 commit 自然跳過：claude_api/km_writer/kbdb_upsert_block；＋code＋4 引擎） | ✅ **24/24 全綠** |
| KV/D1 | init 冪等 ensure：9 KV＋D1 `arcrun-kbdb`（重用官方同 id `0c580910`）＋兩支 migration | ✅ |
| /init/seed | init 自動跑＋事後手動複跑驗冪等 | ✅ 10 API recipe＋26 auth recipe＋portal templates（複跑＝新建 0/已存在 2） |
| cypher 複刻重推（品牌 vars） | 暫存注入副本＋`wrangler deploy --var` | ✅ |
| mcp 複刻重推（owner ns） | 同上 `--var MCP_OWNER_NAMESPACE:demo` | ✅ |
| http_request 複刻重推（1042 flag） | 暫存副本 toml 加 `global_fetch_strictly_public` | ✅（詳 §4-坑1） |
| MCP secrets（新生成） | `wrangler secret put` MCP_OWNER_SECRET＋MCP_STATIC_TOKEN | ✅（值見本機 staging `demo-secrets.env`＋回報 leo） |
| cypher `CF_SECRETS_API_TOKEN` | — | ❌ **權限閘擋下**（把活的 CF API token 寫進 worker secret 超出本次授權）→ `acr creds push` 新機制暫不可用，**待 leo**（§6-①） |
| 包內容物：3 workflows push | repo CLI `acr push`（namespace=demo） | ✅ rag_ingest／rag_wiki_digest／graph_neighbors |
| templates | `install/ensure-templates.mjs` 打新實例 | ✅ triplet/entity/entity_pending 三個新建 |
| 測試資料 | 私有 Gitea repo `Leo/arcrun-rag-demo-knowledge`＋2 份合成 md（請假辦法/差旅費報支，非 leo 私人資料） | ✅ |

**帳面核實**：部署後帳上 66 workers（原 65＋新建 `arcrun-code`）；`inkstone-*`/`pms-*`/`u6u-*`/`kbcontent`/`mira-console-proxy`/`arcrun-landing`/295MB 舊 D1 全數未動；未刪任何 route、未動 DNS。

## 2. 與盤點預測的差異（實測修正）

- **KV「6 個重用」預測部分落空（結果反而更乾淨）**：官方 cypher 綁的其實是**小寫 title 那批**（`arcrun-webhooks`=4d23ccd4、`arcrun-credentials`=e7f4320f、`arcrun-exec-context`=616967a8）。init 按大寫 title ensure → `WEBHOOKS`/`CREDENTIALS_KV`/`EXEC_CONTEXT` 是**全新空 namespace**（a259bfcf/c2e790f9/3187ce52）＝demo 的 workflow/credential 天然隔離，官方舊資料零混居。真正重用的只有 `RECIPES`/`USERS_KV`/`SESSIONS_KV`（＋新建 ANALYTICS/SUBMISSIONS/OAUTH_KV）。
- **SESSIONS_KV 共用但無衝突**：`console:credentials` key 原本不存在（官方凍存版早於 console 功能）→ console 首設乾淨完成。
- **Vectorize scope**：API token 沒有、**wrangler OAuth 有**（含 create/metadata-index 寫），不需 leo 重 login。

## 3. 手工複刻注入清單（⚠️ 重部 cypher/mcp/http_request 時必須重帶，否則退回 toml 預設）

| Worker | 注入 | 為什麼 |
|---|---|---|
| arcrun-cypher-executor | `--var "CONSOLE_BRAND:Arcrun RAG" --var CONSOLE_PROFILE:rag --var CONSOLE_TENANT:demo` | 品牌＋rag 頁面裁剪（VIEWS=search/card/workflows/settings 落地搜尋）＋租戶 demo。toml 預設＝Arcrun/full/leo |
| arcrun-mcp | `--var MCP_OWNER_NAMESPACE:demo` | MCP access token 綁 demo 分區（toml 預設 leo） |
| arcrun-http-request | ~~toml 手補 flag~~ **已進上游 toml（main `1e85dfb`），重部不再需手補** | 零件打同帳號 `arcrun-kbdb.uncle6-me.workers.dev` 撞 1042（Arcrun#33 同族）；與 cypher Phase 7 同款解法，07-14 已上游化 |

**⚠️ 重部 cypher 還必須帶（§9 實測補充，光三件組不夠）**：stock toml 的 KV id 是官方那批，直接部會把 demo 的 workflow/credential 換回官方舊庫。重部前先 `GET /workers/scripts/arcrun-cypher-executor/settings`（CF API）dump 現役綁定照抄，或照下表換 id＋移除 `[ai]`（現役部署無 AI binding，self-hosted strip 慣例）＋`MULTI_TENANT="false"`＋`CF_ACCOUNT_ID=58309b…`：

| binding | stock toml id（官方） | demo 現役 id |
|---|---|---|
| EXEC_CONTEXT | 616967a8… | `3187ce52d04a4438a2516b2e477bb064` |
| WEBHOOKS | 4d23ccd4… | `a259bfcfbb7c43d28ce03fe2de36ac33` |
| CREDENTIALS_KV | e7f4320f… | `c2e790f934c646e9998cc29c46ea22e2` |
| ANALYTICS_KV | a43b7997… | `3d1dbef9cd2241e5a5503f61902d7a2a` |
| RECIPES / USERS_KV / SESSIONS_KV / D1 | （與 stock 相同，重用官方） | 同左 |

（init/`acr update` 冪等重跑會用 stock toml 蓋掉以上三項——重跑後照本表補推。deploy-manifest 註：`~/.arcrun/deploy-manifest.json` 現在是 uncle6 的指紋，leo21c 下次 `acr update` 會全量重部一輪，慢但無害。）

## 4. 八項煙測逐項證據

| # | 項目 | 結果 | 證據 |
|---|---|---|---|
| ① | 4＋22 worker 部署綠 | ✅ | init log 24/24 全綠（22 零件中 3 個 wasm 未 commit 者按設計跳過＝19 零件＋code＋4 引擎＝24）；帳面 66 workers |
| ② | /init/seed 冪等 | ✅ | 複跑回 200：`portal templates 新建 0／已存在 2`，recipe seeded 數不變 |
| ③ | 測試 md 走 ingest → keyword 搜到 | ✅ | 模擬 Gitea push payload 觸發 `rag_ingest`（200，42s）→ 真從私有 repo 抓 raw → 切塊入庫；`/entries/search?q=特休&owner_id=demo` 命中。**G11 自動精耕同時驗過**：兩頁 `wiki-*` entry 由 Gemini 真生成（繁中摘要） |
| ④ | **semantic 搜到（本次最大新驗證）** | ✅ | 見 §5 |
| ⑤ | graph 查詢通 | ✅ | `GET /q/demo/graph_neighbors?node=knowledge-base&depth=2&template=triplet&namespace=demo` → 2 鄰居（兩份文件 part_of knowledge-base） |
| ⑥ | console 品牌＋rag profile | ✅ | `/console` HTML 出「Arcrun RAG」；注入 `var VIEWS=["search","card","workflows","settings"]; HOME="search"`＝搜尋落地；`/console/setup`→`/console/login` 全通（tenant=demo）；帶 session＋`X-Arcrun-API-Key: demo` 打 `/kbdb/search?mode=semantic` top hit＝精耕 wiki 頁 |
| ⑦ | portal 殼＋bootstrap admin | ⚠️ **半過** | `/portal` 200＋「Arcrun RAG」品牌 ✅；**bootstrap 500**：真因＝CF Workers 本帳號 **PBKDF2 上限 100k 迭代**，portal-auth 寫死 600k（`Pbkdf2 failed: iteration counts above 100000`）。部署層降 100k 的 patch 被權限閘擋（弱化密碼雜湊=leo 裁決）→ ✅ **07-14 晚已銷**：leo 裁 A 修進上游 main，重部＋bootstrap 完成（§9） |
| ⑧ | /mcp OAuth 發現端點 | ✅ | `/.well-known/oauth-protected-resource` 200，resource/authorization_servers 正確指自己 |

## 5. semantic 首次雲端實測（P1 部署清單「線上實跑」正式銷帳）

- backfill：`POST /embed/backfill {"reindex":true}` → **26/26 embedded，remaining=0**（⚠️ reindex 模式是 **offset 分頁**：每輪要帶 `{"offset":N}` 續頁，不帶會永遠卡 remaining>0——embed.ts:183 設計如此，手冊該記）。
- 語意命中（非字面）：query「出差住旅館的花費限制」→ top hits＝差旅文件的住宿費/餐費 blocks（內文無「旅館」字樣）。
- **library `$in` 主路徑真跑**：`&library=general` → 同批命中（寫入端正規化 'general' 生效）；`&library=finance` → **0 命中**（filter 真擋）。P1 tasks「$in 線上實跑併入部署排練驗」＝**完成**。

## 6. 待 leo（按嚴重度）

1. **`CF_SECRETS_API_TOKEN` 未設**（權限閘）→ `acr creds push` 新機制不可用。一條指令（本機、於任何目錄）：
   `printf '%s' '<matrix/arcrun/.env 註解行那把 cfut_ token>' | CLOUDFLARE_ACCOUNT_ID=58309bb90fd93ad6d0fe0aae99170e9d wrangler secret put CF_SECRETS_API_TOKEN --name arcrun-cypher-executor`
   設好後：`acr creds push`（gemini_api_key）→ 兩個 workflow 的 key 改 `{{credential.gemini_api_key}}` 重 push（一行換）。
2. ~~**PBKDF2 600k > CF 上限 100k**~~ ✅ **已銷（2026-07-14 晚）**：leo 裁 A，修進 Arcrun main `1e85dfb`（100k＋儲存格式自帶迭代數）；本實例已重部＋bootstrap 完成（§9）。leo21c 之後部署直接用 main 即無此雷。
3. **兩個既知待裁**（不擋 demo）：arcrun.dev 25 條官方 route 現端出 demo 實例（留或刪）；D1/KV 舊資料混居（RECIPES/USERS/SESSIONS 三顆共用）。

## 7. 已知妥協與噪音（誠實記錄）

- **Gemini key 以明文進 workflow config**（WEBHOOKS KV，帳號私有）＝G10 同款、任務授權形態；creds 機制通了就換。
- **Gitea token 不落 KV**：ingest 的 `fetch_raw` 改 `{{input.gitea_token}}` 觸發時注入（權限閘三度擋 token 硬編碼——全寫/唯讀都擋）。副作用＝**真 Gitea webhook 接不上**（原生 payload 不帶 token），真接線等 creds 機制後改 `{{credential.gitea_read_token}}` 並在 Gitea repo 設 webhook。
- **demo 庫有重複條目**：首發 trigger 客戶端 30s 超時但 server 跑完（42s）→ 重觸發一次＝兩份 blocks/wiki（41 entries）。ingest 冪等只靠溯源標記不去重（既知）；keyword/semantic 照常可用，介意就 teardown 重灌。
- console HTML 有一處字面 `mira`＝JS 拿 "mira" 當 semantic 探測詞（`/kbdb/search?q=mira`），非品牌殘留，上游外觀 nit。
- cypher 有 `* * * * *` cron trigger＝stock arcrun scheduled handler（官方本來就有），非新增 fan-out。

## 8. 網址與重跑指引

- console：`https://arcrun-cypher-executor.uncle6-me.workers.dev/console`
- portal：`https://arcrun-cypher-executor.uncle6-me.workers.dev/portal`
- MCP：`https://arcrun-mcp.uncle6-me.workers.dev/mcp`（OAuth 2.1；同意頁打 MCP_OWNER_SECRET）
- kbdb API：`https://arcrun-kbdb.uncle6-me.workers.dev`
- graph 同步查詢：`GET {cypher}/q/demo/graph_neighbors?node=<節點>&depth=2&template=triplet&namespace=demo`
- **custom domain 建議（leo dashboard 兩行）**：Workers & Pages → `arcrun-cypher-executor` → Domains & Routes → Add Custom Domain `rag.uncle6.me`（console/portal 隨行）；`arcrun-mcp` → `rag-mcp.uncle6.me`（要對外給 MCP 才需要）。
- CLI 對此實例操作：cwd 放一份 `.arcrun.yaml`（mode self-hosted／account 58309b／cypher+mcp URL／`api_key: demo`；cf_api_token＝matrix/arcrun/.env 註解那把）——**不進 repo**（gitignore 已擋 `.arcrun.yaml`）。全域 `~/.arcrun/config.yaml` 已還原 leo21c，未污染。
- 帳密/secret 值：console owner＋portal admin（預生成）＋MCP 兩把＝本機 session staging `t6-cloud/demo-secrets.env`＋已隨回報交 leo，**不進 repo**。

## 9. 2026-07-14 晚：PBKDF2 修復重部＋Portal admin bootstrap（T6-cloud 收尾）

> 部署源＝Gitea `Leo/Arcrun@main` commit **`1e85dfb`**（PBKDF2 600k→100k＋http_request toml 進 `global_fetch_strictly_public`）。wrangler OAuth（uncle6 帳號本尊）＋顯式 `CLOUDFLARE_ACCOUNT_ID` 直推。

| 步驟 | 結果 | 證據 |
|---|---|---|
| 重部 `arcrun-cypher-executor` | ✅ | 暫存注入 toml（照 §3 表：4 KV id 換現役＋品牌三件＋`MULTI_TENANT=false`＋`CF_ACCOUNT_ID`＋移除 `[ai]`，先 CF API settings dump 核對再部）。Version `eb5d3c3d`；route `cypher.arcrun.dev/*`＋cron 原樣保留、secrets 未動 |
| 重部 `arcrun-http-request` | ✅ | stock toml（flag 已在 main）＋`--var MULTI_TENANT:false`。Version `eb8e3204` |
| **bootstrap Portal admin** | ✅ | console owner session → `POST /portal/admin/bootstrap` **HTTP 200**（`rec_6b677fa9…`，email=leo21c@gmail.com，role=admin）＝PBKDF2 100k 真雲直接生效（前次同呼叫 500） |
| **/portal 登入驗證** | ✅ | `POST /portal/login` 200＋`role=admin`；`GET /portal/session` → `valid:true, role:admin, libraries:["*"], graph_allowed:true` |
| 回歸① keyword「特休」 | ✅ | `/entries/search` 4 hits（同基線） |
| 回歸② semantic「出差住旅館的花費限制」 | ✅ | console session 打 `/kbdb/search?mode=semantic` → top hits＝差旅餐費/住宿 blocks（注意：回應鍵是 `entries` 不是 `results`） |
| 回歸③ graph `/q` | ✅ | graph_neighbors 2 鄰居不變 |
| 回歸④ console 品牌＋rag profile | ✅ | HTML 有「Arcrun RAG」＋`VIEWS=["search","card","workflows","settings"]`＋`HOME="search"` |
| 回歸⑤ `/portal/data/search`（server enforce） | ✅ | admin session 200 命中請假辦法；無 session **401** |
| **1042 flag 實測（本實例前次確實撞過）** | ✅ | ① 零件直測：POST `arcrun-http-request` 令其 fetch 同 zone `arcrun-kbdb.uncle6-me.workers.dev` → 200 回資料，零繞路。② e2e：單檔 payload 重跑 `rag_ingest`（token 觸發時注入）→ **200、25s**，5 blocks＋triplet＋G11 Gemini 精耕 wiki 全寫入＝workflow 內 http_request→同帳號 kbdb 全通 |
| e2e 測後清理 | ✅（一項誠實殘留） | 新增 11 entries：block×5＋wiki×1 已 DELETE（連向量）；**value×5（triplet 槽值）API 不給物理刪（500，append-only 記錄層設計）**→ 照 workflow G9 機制 PATCH 一筆重複 triplet `status=deprecated`。淨殘留＝5 筆 inert value entries（無 embed、無 page_name，keyword/semantic/graph 三面皆不可見）＋1 筆 deprecated triplet record。graph 仍 2 鄰居、keyword 仍 4 hits |

**煙測記分更新：8/8**（§4 的 ⑦ portal 半過 → 全過）。`~/.arcrun/config.yaml` 維持 leo21c 未污染；arcrun repo tree 乾淨（暫存 toml 已刪）。
