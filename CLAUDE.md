# CLAUDE.md — arcrun-rag（企業 RAG 產品 repo）

> 🗣️ **回覆語言**：一律正體中文（技術名詞可英文）。

<!-- gitea-retired:begin（InkStoneCo#234 後立；正本在 InkStoneCo/CLAUDE.md，各 repo 同一段，改要一起改） -->
## 🛑 Gitea 已停用（2026-10-24 起）：票在 AHub，git 在 Artifacts

- **不要要求開 Gitea MCP，也不要等它**。ISEP 的 `plugin:isep:gitea` 連不上是正常的。不准往 `git.uncle6.me` 寫票或推 commit（它只是唯讀備援）。
- **票**：leo21c 的 AHub（namespace 在環境變數 `AHUB_NS_LEO21C`）。用 claude.ai 連線 `AR-Mira`（leo21c 實例）的 `arcrun_ahub_*` 工具：`list_issues`／`get_issue`／`comment`／`create_issue`／`update_issue`／`set_labels`／`list_milestones`。repo 名照舊寫 `inkstone/<repo>`，票號與 Gitea 時代相同。`AR-Geek` 是 geek6688 的 AHub，不是這裡。
  - 有 ISEP 0.37.1 以上的 session：`scripts/ticket`、`inbox list` 會經本機橋（`127.0.0.1:8787`）走 AHub。第一次呼叫約 40 秒，開場 hook 顯示「逾時」不代表沒票，重跑一次。
- **git**：Cloudflare Artifacts，`https://51a01bfa2665bd7bc3fd080dc40cf3e1.artifacts.cloudflare.net/git/InkStoneCo/<repo>.git`。clone／fetch／push 一律用 InkStoneCo 的 `system-dev/docs/4-guides/ops/cutover-234/artifacts-git.sh <git 子指令>`（用 `CLOUDFLARE_API_TOKEN_LEO21C_ARTIFACTS` 現換 1 小時 token，不落檔）。舊 clone 先 `git remote set-url origin <上面網址>`。
  - LFS（mira、content-pipeline、arcrun-rag）在 R2 `gitea-lfs`；clone 的設定寫在同目錄 `lfs-r2-agent.py` 檔頭。
- **還碰 Gitea 的只有這幾處**：（`arcrun-rag-bundles-staging` 已於 2026-11-02 搬走：版控在 Artifacts `InkStoneCo/arcrun-rag-bundles-staging`，下載的零件包與安裝檔在 youlin R2 `arcrun-stage-dist`，arcrun-rag#266；Gitea 那份唯讀保留當回退）；小幫手出貨寫 `arcrun-collector`（AHub `inkstone/InkStoneCo#249`）；ISEP plugin 仍從 Gitea 的 `inkstone/ISEP` 安裝（leo 2026-10-30 准它解封，只當發版站：出 ISEP 新版時推 Gitea main＋tag，其他事不碰）。
- 本 repo 其他文件寫「Gitea」「`ticket`／`tea`／Gitea API」的地方，都是切換前寫的：票讀成 AHub、git 讀成 Artifacts。工具寫死 Gitea 而失敗，就記下檔名，照上面的路把事做完，再在 AHub 對該 repo 開一張票回報。
- 依據：AHub `inkstone/InkStoneCo#234`；InkStoneCo wiki 卡 `cards/gitea-tickets-branches/2026-10-24正式切到AHub與Artifacts後的真身與禁忌.md`。
<!-- gitea-retired:end -->


## 上游約束（InkStoneCo 總管）

本 repo 受 InkStoneCo 頂層知識庫約束，動工前讀：
`git.uncle6.me/inkstone/InkStoneCo` 的 `CLAUDE.md` + `system-dev/docs/4-guides/arcrun-primer.md`（**必讀**：Arcrun 是什麼＋紅線）
關鍵鐵律：**Arcrun RAG 不是向量知識庫；知識正本是 wiki 卡，向量只做 entity／關係詞排重，外加一層「建在原稿上、可整批重建的召回層」**（2026-11-08 ADR inkstone/InkStoneCo#275 改了舊原則：敘述類原稿切段進向量層 `source_passage`，有人問到才沉澱成卡；**卡的 block 與三元組仍不嵌**；AI 讀取仍先走 graph → 子庫 index → 知識卡，卡不夠才回原稿段落；文案不得說成「語意搜尋你的文件」，依據 inkstone/Arcrun#294 c18277＋inkstone/arcrun-rag#296）／外部 API 走 http_request+recipe+auth-recipe 一條路／KBDB API-as-Wall 禁 SQL 直寫／長效資料→KBDB、KV 只留暫存／部署繞開 GitHub（Gitea 是真相源）／禁輪詢與事件 fan-out／**不浪費用戶額度**：會重複跑的查詢（每次請求、cron、tick、迴圈）成本要跟這次用到的列成正比，要大量掃描先找別的解法（輔助表／索引、縮範圍、快取、降頻），非掃不可要寫理由＋「每次列數 × 每天次數」（頂層 CLAUDE.md「額度鐵律」，inkstone/InkStoneCo#271）。

## 🔴 範例在哪、測試在哪——只有這一個說法（leo 2026-08-08 拍板）

> leo 原話：「已經確定了**要看範例只在 youlin 網站，不要去碰 uncle6**，為什麼又把它打開？」

**要看「產品跑起來長什麼樣」或做任何測試 → 只在 youlin（D37 stage）。**
`arcrun-rag-ui.arcrun-yuga3bse.workers.dev`／`arcrun-cypher-executor.arcrun-yuga3bse.workers.dev`
（帳號 `1129efd7df2e8899d537e9c8fbabb6cb`，憑證名見頂層 `wiki/credentials-map.md`）。

> 🔴 **子網域改過名**：youlin 的 CF 子網域從 `youlin-hsieh-dev` 換成 `arcrun-yuga3bse`
> （改名紀錄見 `inkstone/InkStoneCo#131`）。CF 子網域一旦設定就改不掉（`PUT` 回 409/10036，
> 見 `installer/oauth-prototype/cf-subdomain-contract.md` 結論 2）⇒ 已經有子網域的帳號不會被平台換名，
> 這次是 youlin 這台 stage 帳號自己的事。舊 `youlin-hsieh-dev.workers.dev` 現在 DNS 解析不到，
> 文件／腳本／`~/.arcrun-rag/config.json` 殘留的舊名都要換成 `arcrun-yuga3bse`
> （inkstone/InkStoneCo#202 c15701 實查）。

**uncle6 帳號底下有兩種東西，別混為一談：**

| | 是什麼 | 怎麼對待 |
|---|---|---|
| **官方件** | `arcrun.dev` landing／`install.arcrun.dev` 安裝器／零件 bundles／`git.uncle6.me`（Gitea） | 指向它們的設定**是對的，別亂改**；要**部署**它們＝出貨鏈，需 leo 開閘 |
| **`rag-demo.arcrun.dev`（舊 demo 實例）** | 2026-07-14 排練裝出來的展示站，**已退場** | 🔴 **任何文件／腳本／註解都不得再把人導向它**；不部署、不重部、不當對照組、**連 curl 探測都不要** |

**判準一句話**：這個預設值／連結指的是不是「它該指的東西」——
指官方件 ✅；指 demo 實例、或拿 uncle6 當測試場 ❌。

**為什麼寫在這裡**：2026-08-08 總管又跑去打 uncle6，根因不是沒記錄，是
**舊記錄沒清且住在更顯眼的位置**（README、客戶指南、腳本預設值都還在指路）。
這是「死代碼＝錯誤環境信號」的第三種變體：**死記錄＝錯誤方向信號**。
教訓全文：頂層 `wiki/mistakes.md`「腳本的預設值會把你引到錯的環境」＋`wiki/agent-memory.md` D37。

## 🔴 撞到讀檔新特例 ⇒ 先開卡＋測試，再修（leo 2026-10-10，inkstone/arcrun-rag#254）

轉檔／萃取遇到的每一種特例（掃描檔、亂碼、舊失敗字串、撞名、表格頁…）的家是
`system-dev/wiki/cards/reading-edge-cases/`：**一例一張卡＋一支回歸測試**。
撞到新的：①在那裡開卡（症狀／真實樣本／怎麼判斷／機器怎麼處理／對應測試）②在 `collector/edgecases.go` 加一列、掛進它的 `00-INDEX.md` ③才動手修。卡上要有編號／Go判斷／LLM萃取要求／歷史。
動讀檔相關程式前先查那份索引——別人已經踩過的不要再踩。規範見該目錄的《讀檔特例卡片規範》，
`collector/edgecase_cards_test.go` 會檢查卡片都掛得進索引、測試指到的函式真的存在。

## 🔴 正門規則：走捷徑可以，撞到正門斷掉必須當場開票（leo 2026-11-18，inkstone/Arcrun#461）

> leo 原話：「會有另一個這種事情明明斷了但每個人都抄捷徑都沒發現？這是正確的路，把意圖寫了去做出來不是嗎？」

**正門**＝只有 MCP 連線、沒有 repo、沒有 CLI 的 AI，照連線自帶說明的順序：`arcrun_get_skill('write_intent_workflow')` → 用 `>>` 寫意圖 → 查零件／`/cypher/search` 媒合 → `validate_yaml` → push → run → 看 verdict。
（inkstone/Arcrun#460：查零件三支工具壞了約兩個月，因為工人都走 `acr parts`、直接打引擎，wiki 09-22、09-25 撞到卻記成「既有缺口」沒開票。）

1. 開發除錯**可以走捷徑**（`acr`、直接打引擎）。但**撞到正門任何一環斷掉，必須當場開票**（AHub，`inkstone/Arcrun`），不准記成「既有缺口」「已知問題」放著。
2. **自稱 stage 驗收通過，要附正門那趟的實測輸出**：出貨線 `front-door` 站（`installer/scripts/front-door.mjs`，站表 `installer/ship.stations.yaml`）每次 stage `--confirm` 出貨會走一遍十一環並印出每環結果；任何一環斷＝這版不算 stage 驗過，出貨當場停。貼那段輸出，不是貼 200。
3. 站不要任何人另外放金鑰：它在執行當下用出貨環境已有的 Cloudflare 鑰匙，在 youlin 的 arcrun-mcp 上現寫一把一次性 `MCP_STATIC_TOKEN`、走完（含失敗）一定撤掉；該 Secret 已存在就不覆蓋也不撤，直接報錯。**沒有 skip 開關**，不准用跳過當出口（總管裁定 Arcrun#461 c1794996907844366）。
4. 新增一支 AI 會用的 MCP 工具、或改了連線自帶說明／skill 的指路順序，要同步想：正門那十一環有沒有該多一環。

## 本 repo 定位（越界就是做錯）

- **組裝與交付 repo**：安裝器、compose、轉檔 adapter（收集端 Markitdown）、地端 spike、產品文件/SDD。
- **禁止 fork 核心程式碼進來**。Portal/用戶管理/provider 接縫/D1→SQLite 接縫＝改 [Arcrun](https://git.uncle6.me/inkstone/Arcrun) 本體，走 B 類 PR（過 `docs/component-pr-review-standard.md` 審）。撞到「非改核心不可」＝停手回報總管開 issue，不在本 repo 複製一份改。
- 產品規劃真相源：`docs/1-vision/rag-product-plan.md`。動工前對齊它；改方向先改它。

## 三版一句話

企業雲端版（第一波，客戶自己 CF 帳號）／企業地端版（spike 中，workerd+SQLite+Ollama）／個人版＝leo 的 mira 實例（不在本 repo）。LLM 一律在雲端實例那端執行（CF 雲＝Workers AI、企業私有雲＝Ollama，同一條 `/portal/daemon/extract`），桌面小幫手只轉發、不持有任何 LLM 金鑰（inkstone/arcrun-rag#58，leo 2026-10-01）；換源＝換 recipe 不是換引擎。

---

## system-dev-template（1.13.0，2026-07-07 裝）

### 原始文件空間（raw source）

一般專案，raw source = `docs/`。整理 wiki／知識時原始文件一律從 `docs/` 讀，整理產物只寫 `system-dev/wiki/`，不搬動 raw source。

## 🔴 第一鐵律：wiki 是判準，不准跳過（2026-07-20/21 leo 兩度點破）

**要查任何東西之前，先照索引走：`system-dev/wiki/INDEX.md` → 下層 `00-INDEX.md` → 卡片。**

🔴 **2026-08-15 leo 糾正：本條原本寫的是「用 grep」，那是錯的。**
grep 是平面搜尋，它繞過索引，於是**索引永遠不會被驗證、也永遠不會變準**——
而 AI 又用「索引可能不準」當理由繼續 grep。這是自我實現的。
實測那天：`matrix/arcrun` 的 wiki 有 64 張卡，**只有 1 張走得到索引**
（唯一那張是 leo 手寫的；63 張機器產的卡從沒加入任何索引），
而 AI 從沒發現——**因為 grep 找得到，破損就永遠不會浮現。**

**grep 不是禁令，是異常訊號**：
1. 先照索引走
2. 索引走不到 → **那是索引壞了，先講出來**（哪一層缺、缺什麼）
3. 講完才准 fallback 用 `grep -rin "<關鍵字>" system-dev/wiki/`

⇒ 每一次 grep 都該留下一筆「索引缺陷」，而不是變成習慣。
（全面禁止 grep 也是錯的——索引壞掉那天 AI 會瞎掉，而且沒人知道。）

> leo：「花很多力氣去產生 wiki，最重要的就是要可以查詢，**結果要查的時候就跳過，那就白寫了**。」
> 「重點是你自己的記憶對嗎？而你有按照規定去切實讀 wiki 嗎？」

**三條硬規則**：
1. **wiki 與程式碼/歷史文件衝突 → 以 wiki 為準**。程式碼反映「還沒清乾淨」，不等於「還在用」。
2. wiki 寫「不可動／待廢除／進行中」→ **讀它的解除條件並逐條核對**。那是當時狀態，不是永久禁令。
3. 翻原文後得到新結論 → **回頭更新 wiki**（wiki 過時是債，要還）。

**動外部系統（部署／curl／wrangler／acr／gh）前**：先找 repo 有沒有**現成腳本或 README 部署段**，
別自創方法。（實例：2026-07-21 明明有 `npx wrangler deploy` 這條驗過的路，卻自己 curl 硬幹踩坑。）

> hook `wiki-first-search.sh` 會在你查 code／下高風險指令時自動推 wiki 命中行；
> **但機制只是提醒，判斷是你的責任**。


### Wiki 讀取順序（push：hook 開 session 自動注入）

| 檔案 | 時機 | 用途 |
|------|------|------|
| `system-dev/wiki/status.md` | session 開始第一件事 | 當前進度 |
| `system-dev/wiki/principles.md` | 設計任何東西前 | 跨全局原則，必服從 |
| `system-dev/wiki/mistakes.md` | 做新功能前 | 已知踩坑 |

### 絕對鐵律（SDD 生命週期）

全文：`system-dev/docs/3-specs/SDD-LIFECYCLE.md`（leo 2026-07-17 拍板，hook `sdd-guard.sh` 機械強制）。濃縮五條：

1. **單一活性**：任何時刻整個 repo 最多一份 `status: active` 的 SDD，所有開發任務唯一對應它的 tasks；找不到對應任務 → 停下來問。本 repo SDD 統一放 `system-dev/docs/3-specs/`（舊 `docs/3-specs/` 只留指針）。
2. **禁止自行建立 SDD**：CC 任何情況不得主動建新 SDD；任務層變更改現行 tasks 標日期原因，規格層變更走第 3 條。
3. **規格變更只有一條路**：change proposal（摘要＋觸發原因＋影響分析）寫入 `system-dev/docs/3-specs/pending-changes.md` 後**停止**，等使用者明說 confirm；沒 confirm 就繼續依現行 SDD 工作。
4. **開新 SDD 先搬任務再寫 code**：confirm 後先把舊 SDD 未完成任務逐條搬入新 SDD——這步做完前不准寫任何程式碼；舊 SDD 標 closed＋superseded_by 移入 archive/。
5. **session 開始回報三數字**：現行規格〈名稱〉＋未完成任務 N＋待裁決 proposal M，再開始工作。
