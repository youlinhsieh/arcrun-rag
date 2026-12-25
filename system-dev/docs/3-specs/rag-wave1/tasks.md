# rag-wave1 — 任務（tasks）

> **本檔是第一波唯一進度真相源**，做完即時更新。歸屬標記：[本repo]＝arcrun-rag／[→Arcrun]＝開 issue 交辦 Arcrun repo（框架級，走 PR）／[leo]＝人閘。

| # | 任務 | 歸屬 | 依賴 | 狀態 | 備註 |
|---|---|---|---|---|---|
| T0 | pilot 客戶挑選（1–2 家，接受雲端、文字為主）＋產品命名/定價區間 | [leo] | — | ⬜ | 品味/錢，Phase 0 前置 |
| T1 | Portal 拆分：獨立搜尋面（登入殼＋三模式查詢＋溯源），Arcrun 品牌 | [→Arcrun] | #21 rebrand | 🔄已交辦 [Arcrun#24](https://git.uncle6.me/Leo/Arcrun/issues/24) | Arcrun 出自己的 SDD 總管審 |
| T2 | Portal 用戶管理＋認證：user CRUD（KBDB entry_type=portal_user）、email＋密碼登入、session（短效 KV） | [→Arcrun] | T1 | 🔄已交辦 [Arcrun#25](https://git.uncle6.me/Leo/Arcrun/issues/25) | 零新 D1 表（D6）；OAuth2 列 fast-follow |
| T3 | 收集端服務 `collector/`：watch 知識資料夾→轉檔→commit/push→ingest webhook；刪檔→deprecated | [本repo] | — | 🔄 | design §4；事件驅動不輪詢。骨架已寫+scratch環境驗過（commit `a77fb03`），端到端（真實NAS/Gitea remote/systemd）待本機，詳 arcrun-rag#3 |
| T4 | 轉檔 adapter：Markitdown（docx/pptx/pdf→md）＋原檔 LFS＋frontmatter 溯源；圖=OCR/caption 盡力不承諾 | [本repo] | T3 骨架 | 🔄 | Excel 明確不在第一波承諾。已驗（commit `406d185`）：markitdown CLI 轉檔+原檔進 assets/originals/+`.gitattributes` LFS 宣告；LFS 真實生效待本機（sandbox 無 git-lfs），詳 arcrun-rag#3 |
| T5-graph | Graph 讀 workflow 化：graph-neighbors.yaml（1-hop）＋graph-traverse.yaml（逐層BFS） | [本repo] | #28/#29 | 🔄 | workflow 已寫完+push（commit `7b9278e`）、validate 過；卡 `acr push` 人類確認閘（非框架缺口），詳 arcrun-rag#1 |
| T5 | LLM provider 接縫：gemini recipe＋auth-recipe＋精耕 workflow 換源（A 類，workflows/） | [本repo] | — | 🔄 | design §5；`acr run` 端到端驗過（200+生成文字），卡 `acr push` 人類確認閘，詳 arcrun-rag#2 |
| T6 | 一條龍安裝器 `install/`：全套步驟文件＋腳本＋驗收清單（含已知坑） | [本repo] | T1-T5 可分批入 | ⬜ | design §6；先寫骨架、隨任務完成補驗收項 |
| T7 | golden questions 驗收框架 `acceptance/` | [本repo] | — | ✅ | 模板先行，pilot 時與客戶共定 20 題——`acceptance/golden-questions.md` 已寫（commit `3d44f0a`） |
| T8 | 首灌 playbook：客戶既有資料（NAS/電腦）批量進庫（drainer 分片可續傳） | [本repo] | T4 | ⬜ | 沿用 d1-import/subrequest 教訓 |
| T9 | pilot 執行：安裝→首灌→golden questions 跑分→報告 | [leo]+[本repo] | T0,T6 | ⬜ | 過了才擴第二家 |
| P1 | （平行）地端 spike：miniflare 起 kbdb+cypher→機械 ingest→三模式最小環 | [本repo] | — | ✅ 2026-07-12 | **陽性**，兩階段：① [cloud-worker] 07-08 時間盒（sandbox 兩引擎離線起＋keyword 端到端，`spike-local-workerd.md`）② 本機完整版 07-12——**graph 全鏈也通**（cypher→http_request WASM→kbdb→code WASM BFS，triplet 用萬用表 template 即可、免 separate repo）＋semantic 如預期降級不 crash＋repo 版 acr push 指本機 ✅。四面牆結論＋缺口 G1–G8 見 `p1-spike-report.md`；測試者手冊 `docs/manual/local-test-guide.md` |
| T6-local | **產品包＋本機一鍵安裝（leo 2026-07-12 工單「把 Mira 那份完整的做一份讓別人可以裝」）** | [本repo] | P1 | ✅ 2026-07-12 | ① Mira 實例盤點（A/B 表＋leo 手動步驟清單＋四類標記）→ `mira-instance-inventory.md` ② 包內容物移植：rag_ingest（km_wiki_ingest 穩態變體）／rag_wiki_digest（**修2：Gemini 精耕**，wiki_synthesis 本質移植）／graph_neighbors／notify_owner／templates（graph-plugin 同 schema）／env.sample——staging 在 $BUILD，對照表 `docs/manual/PACKAGE-STAGING.md`（G8 未放行，repo 只落 .md）③ install.sh 一鍵裝完 Gitea 容器＋引擎 4 worker＋templates＋workflows＋collector，**本機端到端實測全通**：丟 md/docx→collector（首次真本機端到端 ✅）→Gitea→webhook→rag_ingest→D1→keyword/graph 查得到、semantic 誠實降級、Gemini 精耕寫回 wiki entry、console 可搜 ④ 手冊 v2 `docs/manual/product-install-guide.md`。**新缺口 G9-G12** 見手冊 §6＋下註 |
| T10 | **Portal PWA**（leo 2026-07-07）：既有搜尋 Portal 加 `manifest.json`＋service worker＋圖示→可加到主畫面、standalone、離線殼 | [→Arcrun] | T1（Portal 存在才有殼可包） | ⬜ | 缺口12；不重寫查詢邏輯＝加一層。手機查知識庫的體驗＝賣點。**時機＝T1 Portal 拆分之後**，非第一波首批 |
| T6-cloud | **demo site 裝上 CF uncle6 帳號（雲端安裝流程首次排練；leo 核准「蓋」2026-07-14）** | [本repo] | T6-land, P1 | ✅ 2026-07-14（**8/8 煙測全過**；晚間收尾詳行尾） | `acr init --self-hosted`（repo CLI 1.3.14，源 Gitea main `52dbd31` 含 portal-auth P1-P4）**24/24 worker 全綠**＋Vectorize index＋**4 metadata index（含 library）**＋reindex backfill remaining=0。**semantic 首次雲端實測 ✅**：語意命中（「出差住旅館的花費限制」→住宿費 blocks）＋**library `$in` 線上真跑**（general 命中／finance 0）＝P1 部署清單「線上實跑」銷帳。keyword／graph（/q 同步查詢 2 鄰居）／console（Arcrun RAG 品牌＋rag profile 搜尋落地＋setup/login 通）／MCP OAuth discovery 200 全過；**G11 自動精耕雲端真跑**（Gemini 生成 wiki 頁，keyword 直接命中精耕內容）。**兩個待 leo**：① `CF_SECRETS_API_TOKEN` 權限閘（creds 新機制卡這，一條指令可解）② **PBKDF2 600k＞CF 上限 100k**（bootstrap/login 500；miniflare 測不出，**leo21c 部署必同撞**——上游需可配置或降常數，格式自帶迭代數驗證相容）。3 項手工複刻注入（cypher 品牌 vars／mcp owner ns=demo／http_request `global_fetch_strictly_public`＝Arcrun#33 同族 1042 解）。**07-14 晚收尾**：PBKDF2 修復（Arcrun main `1e85dfb`，600k→100k）重部 cypher＋http_request（flag 已進上游 toml 免手補）→ **portal admin bootstrap 200＋/portal 登入 role=admin ✅**（待 leo ② 銷帳）；回歸五項（keyword／semantic／graph／console 品牌／portal data search enforce）全綠；1042 零件直測＋rag_ingest e2e 重跑（200、25s，blocks/triplet/G11 精耕全寫入）皆通、測後重複已清（deploy-record §9）。全記錄＋重跑指引 `docs/manual/uncle6-deploy-record.md` |
| T6-land | **包落地 repo＋G9/G11 實裝＋端到端重驗（G8 放行後）** | [本repo] | T6-local | ✅ 2026-07-13 | ① 照 PACKAGE-STAGING 對照表落地 `install/`＋`workflows/`，$BUILD 絕對路徑全參數化（repo 相對＋env 覆蓋）、機敏值零殘留（.env/install/state 全 gitignore）② G11 自動接鏈實裝（見 G11 行）③ G9 removed 分支實裝（見 G9 行）④ repo 版 install.sh **全新重裝端到端重驗**：4 舊檔自動補精耕頁；丟新 md「差旅費報支要點」**15 秒零手動**出 `wiki-差旅費報支要點`（00:43:19 丟→00:43:34 出）；刪檔 **13 秒** 5 blocks＋wiki entry＋triplet 全 `status=deprecated`（原 metadata 保留＋`deprecated_reason:source_removed`）、graph_neighbors 即刻略過該節點（4 active 鄰居不含被刪頁）⑤ AUTO_DIGEST=false 剝除路徑驗證（sed 後 trigger_digest 零殘留）。手冊 §2/§5/§5.5 更新 |
| T-pack-v2 | **v2 萃取鏈落 repo（單一 CF 安裝路徑最後工程；leo 2026-07-18「現在就開始補上」）** | [本repo] | T6-land | ✅ 2026-07-18 | ① `rag-extract.local.yaml`（dispatcher）＋`rag-extract-one.local.yaml`（per-file 直鏈）＋`rag-ingest-cards.local.yaml`（cards v2：三元組行解析＋source_uri＋removed 雙比對）落 repo＝即日起真相源（demo KV 讀不回問題終結）② 病根破案：foreach 內 code 輸出餵 http/trigger 不展開（四寫法實證→dispatcher＋one 架構；上游 Arcrun#64）＋ **gemma-4-31b-it 是 thinking 模型**（parts[0]=thought 草稿，改讀最後一個非 thought part；live rag_chat 同步修復重推）③ packtest 隔離 e2e 全綠後清場（9 支測試 workflow＋fixtures 全刪）④ `push-demo-workflow.sh` 擴充 GITEA_*/DOCS_PREFIX/CARDS_DIR/INDEX_PATH/NAME_OVERRIDE ⑤ cf-install-guide §4 ⚠️ 缺口關閉（三支部署指令＋雙 webhook 接線＋前置）。誠實殘餘：多檔同批 INDEX race（單檔無虞）；demo ns 的 extract/ingest 仍是 07-17 KV 版（行為同 repo 版，不重推＝避免嵌 Leo 全寫 token） |
| t168 | **landing 換裝 CIS 橫式 lockup（leo 親驗指出前一輪只換色票沒換 logo）**：leo 原話「頁面有好幾個……色彩、字形、favicon 都沒改對，**在寬廣的頁面用 `arc >>run`，在 favicon 用 `a>>`**」——hero 的 `<div class="brand">Arcrun RAG</div>` 是純文字（0 個 `<svg>`），不是 lockup。改用既有 `LOGO_SVG` 同源的 chevron geometry（`M5 5 L12 12 L5 19`／`M12 5 L19 12 L12 19`）內嵌組成 `.lockup`：`<span>arc</span>`＋雙 chevron `<svg currentColor>`＋`<span>run</span>`，inner gap=0／side gap=.11em／tracking=-.04em／單色 `var(--ink)`，40px（hero 尺寸，符合 CIS scale「≥40px 舒適」）。favicon（`a>>` icon 變體）前一輪已對，本輪未動。**已 `wrangler deploy`＋線上 `rag.arcrun.dev` 實測（cache-bust 後）**：`<svg>`=1、`class="lockup"`=1、舊 `class="brand">Arcrun RAG`=0、CIS 7 色 hex 命中 6、舊雜色/CDN=0；favicon 三件套 HTTP 200（svg 367B／ico 1573B 3尺寸／apple-touch 1884B 180×180，`file` 指令核實真格式非空殼）；DNS 解析正常（CF anycast）；hero CTA 按鈕連結核實指向 `install.arcrun.dev`（非 workers.dev 殘留）；headless Chrome 截圖核對視覺（單色、chevron 相接、置中）。commit `61df020`。install 側同批一起改（見 install 分支 `fix/t75-remove-config-card` 的 tasks.md t168，同編號跨分支對應同一件事——install 只到 ◐，待 leo 跑 Workers Builds）；portal 真身在 Gitea `arcrun-rag-bundles`，不在本 repo，需另案授權 | 本repo | ✅ 2026-08-01 已部署已線上驗證 |

### T6-local 新缺口（續 G8 編號）

| # | 缺口 | 歸屬 | 狀態 |
|---|---|---|---|
| G8 | 頂層 guard 只准本 repo 寫 .md（工程件被迫 staging 在 scratchpad） | 總管（guard 白名單） | ✅ 2026-07-13 放行（`AUTODISPATCH_ALLOW` 加 products/arcrun-rag）→ T6-land 落地完成 |
| G9 | 刪檔→deprecated：collector 鏡像刪除但 rag_ingest 未處理 removed[] | 本 repo（rag_ingest 補 removed 分支） | ✅ 2026-07-13 實裝＋實測（entries PATCH＋triplet status slot）。**07-18 補完關帳**：主詞≠卡名的內容邊逃過下架（恐龍殘影實例）→ rag-ingest-cards v2 給 triplet 記 source_uri、removed 分支「subject==卡名 **或** source_uri==本卡」雙比對，packtest 實測刪卡 6/6 全下架。殘餘：keyword search 不過濾 deprecated（上游 Arcrun#46） |
| G10 | workflow 內引用 Gitea token／Gemini key＝安裝參數/呼叫端注入，非 credential 機制（本機 miniflare 無 credential 解密鏈） | 本機限制記錄＋雲端版走 `acr creds push`（已驗 T5） | 開（本機妥協如故；G11 的 GEMINI key 同款 sed 注入） |
| G11 | 精耕自動接鏈：rag_ingest 尾端自動觸發 rag_wiki_digest | 本 repo | ✅ 2026-07-13 **leo 拍板：開**。實裝＝`trigger_workflow` 內建零件 in-process 接鏈（arcrun 原生機制，非 workflow 回呼 LLM 判斷；Gemini 呼叫仍在 digest 內走 http_request）。**預設開、可關**：installer `AUTO_DIGEST=true` 預設，false 時 sed 剝標記段；無 GEMINI_API_KEY 自動降級關＋誠實告知。成本記手冊 §5（每檔一次 Gemini 呼叫，量大客戶關掉改手動/批次） |
| G12 | cypher 本機 log 週期性 `Uncaught Error: internal error`（背景件打向 `--var` 保險域名的失敗噪音；執行結果不受影響、trigger 均 200） | 觀察記錄；若上游要修＝G1 同族（URL 推導） | 開（已隨 G1 報上游，見下） |
| （續）| console「關聯」視圖依賴 kbdb-graph-plugin worker（本機未起→誠實 502）；node 引用形狀：code 節點輸出要用 `{{node.data.欄位}}`（`{{node.欄位}}` 不展開，實測撞過） | 手冊/包註解已記 | — |

### 上游 issue 對照（缺口 → 已開 issue，2026-07-13 記）

| 缺口 | 上游 issue |
|---|---|
| G1（wasmWorkerUrl 寫死 workers.dev，零件名本機解不開）＋G12（保險域名噪音，G1 同族） | Arcrun#43 |
| G2/G3（地端 semantic：Ollama／sqlite-vec 接縫） | Arcrun#44 |
| G5/G6（self-hosted 部署/引擎面缺口） | Arcrun#45 |
| Portal 拆分／用戶認證拍板 | Arcrun#24/#25（已留言） |

## 依賴現況（第一波唯一真正卡框架的＝Portal/#24#25）

**已就緒（不用等）**：MCP OAuth（#15 部署驗收）｜三模式查詢（07-06 驗通）｜機械 ingest（km_wiki_ingest，arcrun-native 零 LLM）｜credential 新機制（CF Secrets）｜**code 零件＋同步查詢 `/q` trigger（#28/#29 今日 merge 上 leo21c）＝Graph 讀能 workflow 化的地基**。
**還在等框架**：Portal 拆分（#24）、用戶認證（#25）——第一波唯一未回的卡點。
**我這邊可自走（不卡框架）**：T3 collector、T4 轉檔、T5 provider recipe＋Graph 查詢 workflow 化、T7 golden questions。

## 已完成的前置（不重做）

- ✅ MCP OAuth server（Arcrun PR#15，已部署 leo21c 驗收全過）
- ✅ MCP 工具 rename arcrun_*（PR#20）；console rebrand 交辦中（#21）
- ✅ 機械 ingest（km_wiki_ingest_drain）＋三模式查詢（07-06 驗通）
- ✅ credential 新機制（CF Secrets＋D1 目錄）
- ✅ 同步查詢 trigger（#28）＋ code 零件進部署（#29）＝Graph 讀 workflow 化＋一次性邏輯的地基
- ✅ 零件貢獻分離（D29，arcrun-components）——本專案撞到「想做零件」＝走那邊紅線框，預期用不到
- ✅ artifact-sharing market SDD（#27）＝Graph/Ingest/精耕 workflow 的分享機制（界線 C）

## 交辦紀律

- [→Arcrun] 任務：開 issue 於 Arcrun repo（附本 SDD 對應段落連結），實作走 B 類 PR＋component-pr-review-standard 審＋總管 review→gated 部署。
- 動工順序建議：T3/T4/T5/T7 不依賴框架可先行；T1/T2 立即交辦讓 Arcrun 排程；T6 隨進度累積。
