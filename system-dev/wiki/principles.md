# principles — 跨全局設計原則（push：CC 行動前必服從）

> 這個檔由 hook 在 session 開始**全文注入**，讓 CC 設計任何東西前都先看見這些準繩。
> 為什麼 push 而非寫成 card：原則是「會被遺忘的盲區」——沒推到眼前，CC 設計時很可能沒想到要服從就做了。
>
> 規則：**一行一條**，精煉成準繩（不是長篇論述）。≤15 條；超過代表某些該合併、或下放成 card。
> 發現新的跨全局原則 → append 一行。累積原則只改這個檔，**不必問用戶開新檔**。
> 區分：原則 = 反覆適用的準繩（這裡）；單次選擇 = 決策（寫成 card）；踩過的坑 = mistakes.md。

---

## 原則

- **禁 fork 核心**：撞到「非改核心不可」＝改 Arcrun 本體走 B 類 PR；停手回報總管開 issue，不在本 repo 複製一份改。
- **本 repo 只做組裝與交付**：安裝器、compose、轉檔 adapter、地端 spike、產品文件/SDD；Portal/用戶管理/接縫實作都在 Arcrun 本體。
- **產品規劃真相源＝`docs/1-vision/rag-product-plan.md`**：動工前對齊它，改方向先改它。
- **客戶永遠看不到水管**：low-code 企業客戶不該看到 Git/Gitea/wrangler/SDD/CLAUDE.md，產品表面只有知識資料夾／查詢 Portal／MCP 端點。
- **別把自己的 dev 環境產品化**：CLAUDE.md/template/SDD/wiki 那套是開發環境不是產品面，範圍會爆炸。
- **未驗證品質不寫進承諾**：Excel/圖 ingest、地端版都要 pilot/spike 陽性才對客戶說有。
- **外部 API 一條路**：http_request＋recipe＋auth-recipe；換 LLM＝換 recipe 不是換引擎。
- **KBDB API-as-Wall**：禁 SQL 直寫；長效資料→KBDB、KV 只留暫存。
- **部署繞開 GitHub**：Gitea 是真相源；禁輪詢與事件 fan-out。
- **品味/花錢/不可逆歸 leo**：定價、品牌、pilot 名單、產品要不要某功能是 leo 的閘；有判準的設計選擇自己裁、往前推。
- **範例與測試都只在 youlin**：uncle6 只放官方件（landing／安裝器／bundles，指向它們是對的），`rag-demo.arcrun.dev` 已退場；不拿 uncle6 當測試場、不當對照組、不 curl 探測。判準與全文在 `CLAUDE.md`「範例在哪、測試在哪」。
- **決策改變時，清的不是「文件」而是「所有會被讀到的地方」**：宣布新方向卻留著舊 README／舊腳本預設值／舊註解＝**死記錄＝錯誤方向信號**，下一個人（下一個 AI）照舊說法走。**預設值本身就是指令**——修結構（必填＋機械閘），不要修記性。
- **market 只賣配方，牆與零件不進 market**：workflow/recipe/template 走 artifact-sharing market；KBDB 引擎（牆本身）與零件（含 code 零件）永不進 market——零件走 arcrun-components PR 人審（rag-wave1 界線 B/C）。
