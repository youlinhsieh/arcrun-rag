# 企業 RAG 產品化規劃（草案 v1，2026-07-07，leo 定三版架構＋總管定形）

> 🔴 **「LLM Wiki＋Graph＋vector 三模式」已推翻（2026-10-09，inkstone/Arcrun#294 c18277）**：Arcrun RAG 不是向量知識庫；向量只做 entity／關係詞排重，讀取走 graph → 子庫 index → 知識卡。以下為歷史原文。

> **一句話**：把現有這套（LLM Wiki＋Graph＋vector 三模式、KBDB/Arcrun on CF、Gitea 內容層、MCP 查詢）包成「**部署在客戶自己帳號裡的 self-hosted RAG 知識庫**」，賣給學員企業。賣的是**導入＋維護**，不是 SaaS——與 D21（當作 SaaS 不存在）、帳號＝環境模型完全同構。

## -1. 三版架構與 scope 定案（2026-07-07 leo 拍板方向）

**三版**：個人版（leo 原作＝dogfood 場，不賣）／企業雲端版（多人＋權限）／企業地端版（多人＋權限＋全地端）。

| 面向 | 個人版（原作） | 企業雲端版 | 企業地端版 |
|---|---|---|---|
| 定位 | dogfood，不賣 | **第一波主打** | 第二波，spike 陽性才賣 |
| 用戶/登入 | 1 人，owner secret＋static token（已上線） | 多人 CRUD＋OAuth2/帳密，員工打網址即搜 | 同左（內網） |
| 庫 | 個人庫混用 | **公司公用庫一座**（v1 刻意唯一） | 同左 |
| 庫級權限（財務/機密） | 不需要 | 第二波＋MCP token 綁庫 scope | 第二波 |
| 內容進入 | Syncthing＋git（已驗） | 知識資料夾＋轉檔 adapter | 同左（NAS 直掛） |
| Runtime/儲存 | CF＋D1（leo21c） | 客戶自己 CF 帳號＋D1 | workerd/miniflare＋SQLite＋sqlite-vec（§3.2.1 spike） |
| LLM | Claude（CC 本人） | **可換源**：預設 Gemini/Gemma（AI Studio API），Claude 選配 | Ollama 跑 Gemma（與雲端同模型，遷移平滑） |
| 個人筆記 | 核心 | **不進**（§-1.2） | 不進 |
| 收費 | — | 導入費＋年維護 | 導入費更高＋到場 |

### -1.1 Console 拆分（產品邊界就是這一刀）
現行 Mira 界面混四件事：①leo 個人管理（Projects/Todos）②Arcrun 準 n8n 操作界面 ③設定 ④知識總庫搜尋。歸屬：
- **④ → 獨立「搜尋 Portal」**＝RAG 產品的用戶面（Arcrun logo，#21 rebrand 順向）。企業員工只看得到這頁＋登入。**多用戶/權限只做在 Portal**。
- **②③ → Admin Console**＝維運者面（安裝者的 wow-factor），維持單人 owner secret，工程量砍半。
- **① → 留 leo 個人實例**，不進產品。

### -1.2 個人筆記 vs 公司庫（v1 硬切割，發布是顯式動作）
企業版 v1 **完全不碰員工個人筆記**（治理雷區：離職歸屬）。Obsidian/Logseq 掃描、專案管理、企業要求同步研究日誌＝**第二波「個人空間＋發布流」**：每人私庫 namespace，**精耕產出可顯式「發布」到公司庫**——原始筆記留私人、蒸餾知識進公司（LLM Wiki 的天然分界＝隱私模型，差異化賣點）；研究日誌合規＝私庫對主管開 ACL，不是倒進公用庫。

### -1.3 兩波功能
- **第一波（＝專案 scope，可賣）**：Portal 拆分＋用戶 CRUD/登入＋公司公用庫＋轉檔 adapter（docx/pdf/pptx；Excel pilot 驗）＋一條龍安裝＋MCP OAuth（已上線）＋golden questions 驗收。地端 spike 平行跑、不進承諾。
- **第二波（有付費客戶再排）**：庫級權限＋MCP scope、個人空間＋發布流、Obsidian/Logseq 掃描/專案管理、SSO/AD、地端版正式化。

## 0. 產品定位（最重要的一個判斷）

**不做 SaaS，做「產品化的 self-hosted 佈建」。** 每個客戶＝自己的 CF 帳號＋自己的 Gitea org，資料主權在客戶手上。這不是妥協，是**賣點**：
- 對「可接受雲端」的企業：資料在**他自己的** Cloudflare 帳號，不在你的伺服器——比一般 RAG SaaS 的資料主權故事強。
- 對你：零多租戶工程、零資料保管責任、零被 flag/被停帳號的單點（每客戶自己的帳號）、算力帳單客戶直接付 CF/Anthropic（「我不賺算力差價」是信任賣點）。
- 收入結構：**導入費（一次性，含既有資料首灌）＋ 年度維護訂閱（更新/監控/支援）＋ 選配顧問**。學員通路＝導入本身可以是課程/工作坊的延伸（course 事業協同）。

## 1. 客戶看到的東西（產品面，刻意極簡）

客戶是 low-code 企業，**他們永遠不該看到 Git/Gitea/wrangler/SDD/CLAUDE.md**。客戶表面只有三個東西：

1. **知識資料夾**：「要進知識庫的檔案丟這裡」——電腦上一個資料夾（Syncthing 同步）或 NAS 上一個共享資料夾。丟進去＝完事。刪掉＝知識庫標 deprecated（不物理刪，走 status slot，對齊 append-only 設計）。
2. **查詢控制台**：Web 頁（Pages），關鍵字/語意/圖 三模式查詢＋來源溯源。
3. **MCP 端點**：客戶自家的 AI（Claude、其他 MCP client）掛上來直接查——**PR #15 的 OAuth server 因此從內部需求升級成產品必要件**（客戶要把 MCP 掛進 claude.ai/企業 AI，沒有 OAuth 就是裸奔）。

Git/Gitea 是水管，藏在下面：Syncthing 推到收集端 → 伺服器自動 commit/push → 觸發 ingest。你已經在自己身上驗證這條鏈（Pixel→notes、Mac KB→kb 雙 Syncthing 鏈＋LFS）。

## 2. 架構（三層，對應你的現行規劃＋兩個新增層）

```
[客戶 AI / 用戶] ── MCP(OAuth) / Web 控制台 ←─ Workers + Pages（客戶 CF 帳號）
        │
[查詢層] 三模式：keyword / semantic(Vectorize+embeddings) / graph
        │
[知識層] KBDB（D1 萬用表）＋ LLM Wiki 精耕（可插拔 LLM）
        │
[ingest 層] 機械 ingest drainer（分片可續傳，零 LLM）★可攜
        │
[轉檔層]★新增  office/PDF/圖 → markdown（見 §3）
        │
[內容層] Gitea（客戶專屬 org＋LFS）← 伺服器自動 commit
        │
[收集層]★新增  知識資料夾（Syncthing / NAS watch folder）
```

現行核心（KBDB、三模式、機械 ingest、LLM Wiki）**不動**；產品化＝在前面加「收集層＋轉檔層」、在上面加「OAuth MCP＋控制台打磨」、外面包「一條龍安裝」。

## 3. 三個已知限制的處理（逐一）

### 3.1 混合格式（Word/Excel/PPTX/PDF/圖）
現有 pipeline 吃 markdown/text。解法＝**轉檔 adapter 放在 ingest 之前**，核心管線零改動：
- 文件類：pandoc / markitdown 系工具，docx/pptx/pdf → md。PPTX 取 slide 文字＋備忘稿。
- **Excel 是最難的一個**：表格→語意 chunk 的品質未知，要用客戶真實檔案 pilot 驗，別先承諾。
- 圖：VLM caption＋OCR（雲端 tier 用 Workers AI/Claude vision；成本要算進報價）。
- 大二進位原檔走 LFS 留底，知識庫只進轉出的 md＋指回原檔的連結（溯源）。

### 3.2 地端（on-prem）——誠實評估：先 spike，別先賣
- **workerd 裸跑不等於 CF**：D1/Vectorize/Workers AI 這些 binding 在 workerd 沒有官方地端版，miniflare 模擬不是生產級。「僅接受地端」的客戶**現階段不承諾**。
- **但可攜性地基已經打好**：KBDB 是 API-as-Wall（D6）——所有讀寫走 API 不走 SQL，代表儲存後端可以換（D1→SQLite/libSQL＋sqlite-vec；embeddings→Ollama bge-m3；runtime→workerd 換 binding 或 Node/Bun adapter）。**這面牆就是地端移植的可行性來源**，是架構紅利不是巧合。
- **銷售資格題先問**：很多企業說「地端」其實意思是「資料不能在供應商的雲」——**客戶自己的 CF 帳號＋不用於訓練的保證**常常就能滿足。真空氣隔離的才是 Tier B。先用這題把一半「地端需求」轉回雲端 tier。
- 排程：Tier B 排 Phase 2，且**先 spike 出陽性結果才進報價單**。

#### 3.2.1 離線版 spike 設計（2026-07-07 leo 拍板動工方向，總管定形）
- **新 repo＝組裝與 spike repo，不是第二份程式碼**：裝總管 harness、一鍵起整套（Gitea＋runtime＋Ollama＋收集端 watcher）、spike 記錄與離線版文件。**核心改動不 fork 進新 repo**——D1→SQLite、embeddings→Ollama 等接縫**改在 Arcrun 本體、做成 config 可切換 provider**，走 B 類 PR 上游化（否則＝自造 source-vs-live 漂移）。
- **Mira 不進來**：Mira 是 leo 個人實例非產品件。新 repo 把自己當「第一個離線客戶」從零裝起——裝的過程撞到什麼＝產品缺什麼（最好的 dogfood）。
- **儲存選型＝SQLite**（D1 本來就是 SQLite，schema/SQL 1:1 零翻譯）＋ sqlite-vec 取代 Vectorize；單檔備份、零額外服務。Postgres/pgvector 留到客戶明確要求（API-as-Wall 保證再換一次也是牆內的事）。
- **Runtime＝先 miniflare/workerd spike 出「牆在哪」**，不直接當生產。預判四面牆：① Workers AI embeddings→Ollama bge-m3 接縫 ② Vectorize→sqlite-vec 接縫 ③ cron/webhook 觸發在本地 runtime 的行為 ④ LLM 精耕離線化的品質降級量化（拿自己 wiki 當測資）。**KV 退休戰的紅利：要模擬的 KV 越少、移植面越小。**
- **轉檔層（Markitdown）不綁離線 repo**：混合格式是雲端 tier 一樣有的需求。位置在**收集端**：檔案進來→Markitdown 轉 md→原檔 LFS 留底、md 進 repo→ingest 管線零改動。LLM 只在圖 caption/OCR（可插拔 Claude/Ollama VLM）與精耕，Markitdown 本身是機械轉換。
- **Spike 驗收（過了才對客戶說有離線版）**：一台無 CF 帳號機器——Gitea 起→丟 docx/pdf/xlsx 樣本→轉檔→ingest→KBDB(SQLite)→三模式查詢全通→本地 MCP 掛 AI 查得到。時間盒住，撞死牆（如 cypher-executor 在 miniflare 跑不動 WASM 零件）＝回報轉向不硬解。

### 3.3 CC 專屬 → 通用化（範圍要切對）
關鍵切分：**這套系統裡真正需要 LLM 的只有兩處，其他都是機械的**：
- **機械 ingest（零 LLM）**：km_wiki_ingest_drain 已實證 arcrun-native、無 claude_api——**本來就可攜**，客戶端不需要 CC。
- **LLM Wiki 精耕**＋**圖萃取**：需要 LLM，做成**可換源 provider 接縫**（2026-07-07 leo 拍板）。**市場現實：leo 的客戶是非研發型企業，企業採購 Gemini 多、Claude 貴且屬高度導入的研發型企業**——預設 provider＝Gemini／Gemma（Google AI Studio API，便宜/有免費層），Claude 列選配、個人版照用 CC。**架構上換源＝換 recipe 不是換引擎**：外部 API 一條路（http_request＋recipe＋auth-recipe），Gemini 是一份 recipe＋credential（CF Secrets 機制），零新零件；要做的只是「精耕 runner 讀 provider 設定」這個接縫。**選 Gemma 的隱藏紅利：雲端 AI Studio 與地端 Ollama 跑同一個開放模型**，客戶雲端版→地端版精耕品質不突變（真空氣隔離客戶不可打 AI Studio，仍須 Ollama——AI Studio 只當「資料敏感但可出網」的準地端中繼）。品質差異用 golden questions 在 pilot 實測（Claude vs Gemini vs Gemma 同題比對），拿數據講話不猜。
- **查詢端本來就通用**：MCP 是開放協定，客戶用什麼 AI 都能掛。
- **不通用化的部分＝不給客戶**：CLAUDE.md/template/SDD/wiki-update 那套是「你的開發環境」，不是產品面。客戶拿到的是 §1 的三個東西，不是這全套。**別把自己的 dev 環境產品化，範圍會爆炸。**

## 4. 特色（賣點話術，對外）

1. **LLM Wiki 精耕**：不是「全部丟進向量庫」的堆填式 RAG——知識被蒸餾維護，檔案不無限膨脹，查詢命中的是「結論」不是「碎片」。（差異化主打，一般 RAG 沒有這層。）
2. **三模式一庫**：關鍵字＋語意＋知識圖譜，同一份資料三種問法。
3. **MCP-native**：你的 AI 直接查，不用換工具。
4. **資料在你自己帳號**：主權＋透明帳單。
5. **快且便宜**：CF edge＋D1，客戶月成本常在免費額度或個位數美元。

## 5. 產品化缺口清單（要補的工程，按優先）

| # | 缺口 | 現狀 | 動作 |
|---|---|---|---|
| 1 | **一條龍安裝** | acr init --self-hosted 有先例，但全套（kbdb+ingest+console+MCP+Gitea org）沒有 | 「丟網址給 AI 幫我裝」級的 installer，含驗收清單 |
| 2 | **OAuth MCP** | PR #15 審完待 merge | 產品必要件，優先收尾 |
| 3 | **轉檔 adapter** | 無 | pandoc/markitdown 包成 ingest 前置站，Excel/圖用 pilot 實測定品質 |
| 4 | **收集層** | 自用 Syncthing 鏈已驗 | 打包成客戶可裝（含 NAS：Synology/QNAP 有 Syncthing 套件）＋刪檔→deprecate 語意 |
| 5 | **控制台（企業版 GUI）** | console 已上線且**真身在 Arcrun repo**（cypher-executor console 路由），但品牌字樣誤寫 Mira→已交辦 Arcrun#21 rebrand；leo 實測 4 缺口 | 補缺口＋**企業版需求（leo 2026-07-07）**：① 多用戶——每個員工打網址進來就能 search ② OAuth2 登入 ③ **企業版只顯示公用庫**（個人筆記不混入；v1 簡化＝公司公用庫一座）④ **庫級查詢權限**——財務/機密庫非人人可查，Phase 3 ⑤ 權限同步套到 MCP：token 要帶「可查庫」scope（PR #15 OAuth token 已綁 namespace，未來擴成綁庫集合——地基已對）。安裝即有 GUI＝wow-factor，是賣點不是配件 |
| 6 | **首灌服務** | d1 import 踩雷階梯已有完整教訓 | 既有大量資料（NAS/電腦）首灌＝導入費內含的服務，用 drainer 分片可續傳跑 |
| 7 | **驗收機制** | 無 | golden questions：導入時和客戶共定 20 題，命中率當驗收與續約依據 |
| 8 | **更新機制** | template update 有先例（含漏 cards 教訓） | 客戶實例的版本升級要一鍵/代辦，別累積 N 個手工維護的分叉 |
| 9 | **支援流程** | Gitea issue label（user/support）機制已設計 | 直接沿用——內部交辦階段本來就在 dogfood 這條 |
| 10 | **地端 spike** | 未做 | Phase 2 前置，陽性才賣 |
| 11 | **LLM provider 接縫** | 精耕綁 Claude（claude_api 零件/CC） | provider 設定＋Gemini recipe/auth-recipe（走 credential 新機制）；pilot 跑 Claude/Gemini/Gemma 同題比對定預設 |
| 12 | **Portal PWA（leo 2026-07-07）** | Portal/console 是純 web 頁（cypher-executor HTML） | 搜尋 Portal 要能裝成 **PWA**：手機/桌面加到主畫面、standalone 像 app、離線殼（查詢仍需連線）。**做法＝在既有 web 頁加一層**（`manifest.json`＋service worker＋圖示），不重寫查詢邏輯。**時機＝Portal 拆分（缺口5/#24）之後**（Portal 這個頁存在了才有殼可包）。企業員工用手機查知識庫的體驗＝賣點。Mira console 同理（框架件，見 [[project_vm_console_pwa]]）。 |

## 6. 分期

- **Phase 0（現在）**：本規劃定稿 → 挑 1–2 家「接受雲端、文字為主」的學員企業做 **付費 pilot**（低承諾：百份文件、一週建好、golden questions 驗收）。用真實客戶檔案把 §3.1 的轉檔品質、成本數字跑出來。
- **Phase 1**：雲端 tier 產品化＝缺口 1–7。Pilot 轉正式＋第二批客戶。
- **Phase 2**：地端 spike → 陽性才開 Tier B（報價顯著高於雲端 tier，因為是真工程＋到場）。
- **Phase 3**：企業級追加（文件級 ACL、SSO、部門分庫）——**有客戶付錢要才做**。

## 7. 風險（誠實記錄，推銷時心裡有數）

- CF 單一依賴（Tier A）：客戶自有帳號緩解，但 CF 政策變動仍是系統性風險；API-as-Wall 是逃生門。
- Excel/圖的 ingest 品質未驗證——pilot 前不寫進承諾。
- 一人＋AI 團隊的支援量能：每客戶運維必須趨近零（缺口 8 是命脈）。
- 客戶 LLM 成本/授權：provider 可換源後大幅緩解（Gemini/Gemma 便宜、AI Studio 有免費層）；仍在報價講清「LLM 帳單客戶自付、透明」。品質降級風險改由 pilot 同題比對量化。
- 「地端」需求的真偽要先資格審（§3.2），別為了一家真空氣隔離客戶提前做 Tier B。

## 8. 下一步（待 leo 裁）

1. 本文審改定稿（品味/定價/命名都是你的閘——產品要不要掛課程品牌、導入費區間、pilot 挑哪兩家）。
2. 裁定後：缺口 1–3 開 SDD（頂層 3-specs 開跨專案件，實作交棒各 repo）。
3. PR #15 收尾 merge（產品必要件）。
