# docs-only 跳過可見性 ＋ 使用者覆寫逃生口——research（`inkstone/arcrun-rag#136`）

> **這不是 SDD**（無 `status:` frontmatter，不進 D35 單一活性計數）。
> **本檔是 research 階段產出，不是已核准的規格**——目的是給 leo 裁決要走哪個方案，
> 裁決後才依 SDD-LIFECYCLE 走正式規格層變更、開 tasks。
> 日期：2026-08-24　撰寫：InkStoneCo 總管派工的 research subagent（讀 code 產出，非猜測）
> 對應票：`inkstone/arcrun-rag#136`「身為 leo，我要知道 docs-only 模式跳過了哪些資料夾，我才不會以為東西憑空消失」

---

## 0. 票面紅線在 08-24 被 leo 追加一輪修正，本檔以修正後的為準

原票紅線寫「不要求改寬 `docDirCandidates` 白名單」，這點**沒變**——加名字進白名單仍是禁區，
理由不變（重新引入 `#104` 的套件洩漏問題，猜名字永遠猜不完）。

但 leo 08-24 04:55 在票上追加（原話）：

> 「這個過程表示辨識有問題，應該先要全掃一次，發現有哪些子資料夾，是否內含可轉文件，
> 如果認定不萃可以不萃，但看起來用戶沒有手動『這個一定要萃』的逃生口，
> 不可能每個人都來改原始碼」

⇒ 本檔的範圍從「只做可見性」擴大成**兩層**：① 使用者查得到「有哪些被跳過」
② 使用者不改原始碼就能覆寫機器的判斷。第 2、3 節分別處理這兩層。

## 1. 現況追根（讀 code 得到的關鍵事實，兩層方案的估工都基於這些）

### 1.1 可見性這一層：機制其實已經蓋到一半，斷在「App 讀狀態檔」那一步

`collector/ingestplan.go` 的 `PlanIngest`／`SkipsDirWhy` 在 docs-only 模式下，任何非
`docs`/`doc`/`documentation` 命名的子資料夾整棵跳過時，回傳理由字串
「這是一個開發專案，這次只讀文件區，不讀程式碼」（`ingestplan.go:426`）。

這個理由**不是丟進黑洞**——完整的資料鏈其實是：

```
SkipsDirWhy() 回傳 (skip, reason)
  → scan.go:332-336  Scan() 逐目錄呼叫，累積進 excludedDirs []ExcludedDir
    → scan.go:580-594 裝進 TriggerPayload.ExcludedDirs / ExcludedDirCount
      → direct.go:769-776 runDirectOnceRoot() 把它收進
        folderPlans[root] = FolderPlanStatus{Mode, Reason, ExcludedDirs, ExcludedDirCount, OtherWikiDirs}
        → sync_status.go SyncStatus.FolderPlans map[string]FolderPlanStatus
          → SaveSyncStatus() 寫進磁碟 ~/.arcrun-rag/status.json 的 "folder_plans" 欄位
```

**這條線每一步都真的有接上**——`pms_v1_legacy` 這次的 `SkipsDirWhy` 判斷結果，
理論上就在 `~/.arcrun-rag/status.json` 的 `folder_plans["<pms 的路徑>"].excluded_dirs` 裡
（除非撞到 `MaxExcludedDirsListed = 20` 的清單上限——`pms` 那類大型 monorepo 底下非文件
子目錄可能遠超過 20 個，`ExcludedDirs` 依 `filepath.WalkDir` 的走訪序截斷，不是依重要性排序，
`pms_v1_legacy` 排在哪個順位純粹看它的字母序/走訪序，很可能被砍在清單外——但
`ExcludedDirCount`＝總數，這個數字不受截斷影響）。

**斷在哪**：`collector/cmd/arcrun-app/app.go:83-113` 有一個 `syncStatus` struct，
註解自己寫明「對映 collector 寫的 status.json（**只取 UI 要的欄位**）」——這個 struct
逐欄位手動對映 `collector.SyncStatus`，而 `FolderPlans` **完全沒有被列進來**。
`GetState()`（app.go:469）讀的就是這個被裁切過的 `syncStatus`，前端 `frontend/src/`
底下對 `folder_plans`／`excluded_dirs`／`other_wiki_dirs` 這幾個 JSON key 的引用全部
**零筆命中**（已 grep 整個 `frontend/` 目錄確認，含 `.vue`/`.js`/`dist`）。

⇒ **這是同一份程式碼自己在 `FolderPlanStatus` 型別註解上已經記錄過的同款病**
（`sync_status.go:128` 附近）：「#104 第一階段的收工留言宣稱『…都經 TriggerPayload.Plan
走進 status.json』，但那從來沒有發生過」——那次修的是「collector → status.json」這一段，
這次撞到的是**下一段**「status.json → App 讀 → 前端畫面」沒有接上。是同一種故障模式
（東西做好了，但不在會被執行/顯示的那條路上）第三次出現在這支檔案的歷史裡。

**為什麼票面實測 collector.log 全文搜尋零命中，卻不代表「沒被走訪」**：`collector.log`
是程式的 stderr/stdout 輸出流，`ExcludedDirs` 這條資料鏈**從頭到尾沒有經過任何
`log.Printf`／`fmt.Fprintf(os.Stderr, …)`**——它只寫進 `status.json`（一個 JSON 檔，
不是 log）。`main.go:188-200` 的 CLI 模式確實會把 `ExcludedDirs`／`OtherWikiDirs` 印到
stderr，但那是**獨立的 CLI 入口**（`arcrun-collect` 命令列工具），App 真正在跑的
`RunDirectOnce`／`runDirectOnceRoot` 這條路徑**不呼叫 main.go 那段列印邏輯**，只呼叫
`SaveSyncStatus`。⇒ 總管實測「collector.log 零命中」是**正確的觀察**，但推論
「這條路徑從未被走訪」不成立——正確的說法是「這條路徑被走訪了，寫進了 status.json，
只是 status.json 不是 collector.log，而且 App 沒有讀 status.json 裡的這個欄位」。
（這點修正了票面背景一句話，不影響驗收條件與判準，但影響「證據要去哪裡撈」——
下一次要驗證同類問題，該讀 `~/.arcrun-rag/status.json` 的 `folder_plans`，不是 collector.log。）

### 1.2 已有的、完整端到端接通的姊妹機制：`SkippedDocs` / `UISkipped`（G-6.2）

與上面「斷掉的那條線」相對照，同一支 `app.go` 裡有一個**完整接通**的先例可以照抄形狀：

- collector 端：`scan.go` 把讀不懂副檔名的檔記進 `SyncStatus.SkippedDocs`／`SkippedDocCount`。
- `app.go:84-98`：`syncStatus` struct **有**把 `SkippedDocs`／`SkippedDocCount`／
  `SkippedOtherCount`／`SkippedOtherNames` 列進來（对照組：`FolderPlans` 没列进来）。
- `app.go:368` `buildSkipped(s syncStatus) *UISkipped`：把原始欄位轉成一張「講人話」的卡片
  （標題／說明／要不要動手／逐筆點名，超過上限只講「…等 N 個」）。
- `app.go:469` `GetState()`：`st.Skipped = buildSkipped(sync)`，掛進 `UIState.Skipped`。
- 前端（需求方沒要求本檔逐行讀 `.vue`，但 `UIState.Skipped` 的 JSON 形狀已經是前端消費的
  既定介面——`Skipped *UISkipped \`json:"skipped"\`` 註解明寫「沒有就是 null，前端不畫」，
  代表前端一定有一段「`if state.skipped` 才渲染」的邏輯，這正是待仿照的接點）。

**這就是要仿照的先例，比 `otherWikiDirs` 更貼切**：`otherWikiDirs` 本身也一樣卡在
`FolderPlanStatus.OtherWikiDirs`（同一個被裁掉的欄位），**目前也沒有被 App 顯示**——
票面background 說「otherWikiDirs 是既有先例」這點需要訂正：它在 collector 端做對了、
資料也躺在 status.json 裡，但**同樣沒有被 App 讀出來給使用者看**，本質上跟這次要修的
`ExcludedDirs` 是**同一個斷點的兩個受害者**，不是一個「已經在用」的對照組。真正端到端
可用、可抄的只有 `SkippedDocs`／`UISkipped` 這一組。

### 1.3 副檔名分類的既有材料（供「這個資料夾算不算文件」判準使用）

- `foldershape.go:81` `codeFileExts`：判「原始碼」的副檔名表（`.go`/`.ts`/`.py`…，刻意排除
  `.html`/`.css`/`.json`/`.xml`，因為筆記軟體匯出物也長這樣）。
- `scan.go:25` `allowedExt`：真的會被萃取進知識庫的文件副檔名
  （`.md`/`.txt`/`.docx`/`.pdf`/`.csv`/`.xlsx`/`.feature`/`.yaml`/`.yml`/`.org`/`.rst`）。
- `scan.go:62` `docLikeExt`：使用者明顯當文件、但目前還不支援萃取的副檔名
  （`.doc`/`.ppt`/`.pages`/`.numbers`/`.key`/`.rtf`/`.epub`/`.odt`…，見 `extLabel()`）。

這三張表合起來就是「文件 vs 程式碼」現成的判準材料，不需要新發明一套副檔名分類。

### 1.4 使用者宣告式覆寫的既有先例（供第 3 節設計覆寫機制參考）

- `ignorerules.go`：把使用者自己寫的 `.gitignore`**內容**當「他已經宣告過的排除清單」，
  支援 git 子集語法含 `!name`（反向、把排除救回來）。這是「檔案系統裡放一個宣告檔，
  機器讀它的內容當最高優先級判準」這個形狀的**現成先例**，且已經是 `SkipsDirWhy` 裡
  優先序最高的第一條規則（`ignorerules.go` 開頭註解：「使用者自己宣告過的，最有力的理由——
  他親手寫的，不是我們猜的」）。
- `accountCfg.RetiringFolders` / `AddFolder` / `RemoveFolder`（`app.go:63-68`, `668-761`）：
  「App 按鈕 → 寫進 `config.json` 的一個字串清單 → collector 下一輪讀取生效」的完整先例。
  `RemoveFolder` 甚至示範了「按下去立刻 `restartWatch()` + `SyncNow()`，不必等下一輪」
  的即時生效寫法，可以直接照抄。

## 2. 可見性層——設計提案

### 設計：延伸「已斷的那條線」，不是延伸 `otherWikiDirs`

修法分三步，全部是**接線**，不改任何判準邏輯：

1. `app.go` 的 `syncStatus` struct 補上
   `FolderPlans map[string]collector.FolderPlanStatus \`json:"folder_plans,omitempty"\`
   （原樣接住，同 `AccountDetails`／`Retiring` 的既有寫法，不重新定義一份會漂移的結構）。
2. 新增 `buildSkippedFolders(s syncStatus) []UISkippedFolder`（形狀仿 `buildSkipped`）：
   逐一走過 `s.FolderPlans`，只挑 `ExcludedDirCount > 0` 的資料夾，組出一張講人話的卡片
   ——「`<資料夾>` 這次只讀文件（`<Reason>`），有 `<ExcludedDirCount>` 個子資料夾被整棵跳過」，
   逐筆列出 `ExcludedDirs`（上限沿用 collector 端已經做好的 20 筆截斷，不必再截一次），
   超過的部分講「…等 N 個」（`ExcludedDirCount - len(ExcludedDirs)`，與 `buildSkipped` 处理
   `SkippedDocCount - len(SkippedDocs)` 同一個算法，照抄）。同時把 `OtherWikiDirs`
   一併放進同一張卡片（同樣是「刻意不收但要講」性質，沒有必要拆兩張卡）。
3. `UIState` 加一個欄位 `SkippedFolders []UISkippedFolder`，`GetState()` 裡補一行
   `st.SkippedFolders = buildSkippedFolders(sync)`。前端新增一段「有資料夾被跳過」卡片，
   排版可比照既有 `UISkipped` 卡片（同一頁、同一種「不驚動但講清楚」語氣）。

### 內容判準要多寬鬆——建議：可見性層不做內容判斷，覆寫層才做

leo 給的兩個選項裡，本檔建議選**「不做內容判斷，只要是被 docs-only 模式跳過的非標準命名
子資料夾就列出來讓使用者自己看」**，理由：

1. **`SkipsDirWhy` 目前是逐目錄呼叫、不進去看內容**（純粹靠名字比對），這是 #104 修完後
   刻意的效能設計——docs-only 模式的重點就是「不用打開子樹就能決定跳不跳」。要做「這個
   資料夾主要是不是文件」的內容判斷，勢必要多一次 `os.ReadDir`（至少淺層一層），這與
   `SkipsDirWhy` 現在「純名字比對、O(1)、不碰檔案系統」的設計前提不一致，會在每一輪同步、
   每一個非標準命名子資料夾上多一次 I/O——`pms` 這類大型專案很可能有幾百個這種子資料夾。
2. **不做內容判斷不代表誤導使用者**：卡片文案講的是「這是開發專案，這次只讀文件區」
   這個**已經算出來的事實**（`p.Plan.Reason` 本來就有），不是新宣稱「這裡面有文件」——
   使用者自己一眼就能判斷 `pms_v1_legacy` 裡有沒有東西要救，機器不需要幫他先篩一次。
3. **對稱於 `SkippedDocs`（G-6.2）的既有原則**：那個機制對「讀不懂的副檔名」也是**逐檔
   點名，不做語意判斷**——一樣的哲學這裡延續就好，不必為這一票另創一套判準。

若日後真的要做內容篩選（例如清單太長、想只挑「疑似真的有文件」的排在前面），第 1.3 節列的
`allowedExt`／`docLikeExt` 表可以直接拿來對淺層 `os.ReadDir` 结果算比例——但這是可選的
第二輪優化，不建議塞進這次的可見性修復裡（會把一個純接線的小改動變成要重新評估效能的改動）。

### 要動的檔案（可見性層估工）
- `collector/cmd/arcrun-app/app.go`：`syncStatus` 加 `FolderPlans` 欄位、新增
  `UISkippedFolder` 型別＋`buildSkippedFolders()`、`UIState` 加欄位、`GetState()` 補一行。
- `collector/cmd/arcrun-app/frontend/src/*`（實際檔名待前端 session 確認，`main.js` 一帶
  已知是首頁邏輯所在）：仿 `Skipped` 卡片的既有渲染邏輯，加一張「有資料夾被跳過」卡片。
- 既有測試：`app.go` 若有 `_test.go` 覆蓋 `GetState`／`buildSkipped`，比照補
  `buildSkippedFolders` 的單元測試（純函式，餵一份 `syncStatus` fixture 斷言卡片內容）。

**量級**：純接線＋一張新卡片，**天級**工作量，不動 `ingestplan.go`／`scan.go`／`direct.go`
任何一行（那三個檔的資料早就是對的，問題只在 App 這一層沒讀）。

## 2.5 Phase 0（leo 08-24 第三次追加，優先度高於第 6 節樹狀 UI）——放寬預設判準本身

> ⚠️ **這節的優先度是 leo 本人明講的，高於可見性（第 2 節）與樹狀 UI（第 6 節）**：
> 「這一節（預設判準放寬）務必要有，而且要說明為什麼不會重新引入 #104 的洞」
> （`inkstone/arcrun-rag#136#issuecomment-4078`）。**這也推翻了本票原始紅線**
> 「不要求改寬 `docDirCandidates` 白名單本身」——leo 08-24 第三次留言明講「請忽略那條」。

### 為什麼這節的優先度最高

前兩輪（第 2、6 節）修的都是「救援機制」——讓使用者查得到、救得回**已經被跳過**的資料夾。
但 leo 用 `pms_v1_legacy/pms-backup` 的 Finder 截圖指出一個更根本的問題：**這個資料夾整棵
（含巢狀的 `pms-backup`）完全不含程式碼——全是 PDF、MD、PNG 截圖、HTML、一份 SQL 備份、
一份 tar.gz——目前卻完全沒被萃取**。leo 原話：

> 「如果用戶用了，發現只萃了幾個資料夾，就覺得這系統很沒用。少數要自己手工加上就算了，
> 如果要加上很多，那就更覺得很煩，就會棄用。」

⇒ 若預設判準本身太窄（目前 `docDirCandidates` 只認 `docs`／`doc`／`documentation` 三個
死板名字），大多數非標準命名的文件夾都要靠使用者一個個手動救回——而**這件事發生在
使用者看到樹狀 UI、學會怎麼手動救援之前**，第一印象已經是「這系統把我的東西弄丟了」，
救援機制再好用也來不及了。**預設判準才是主力，樹狀 UI／手動覆寫只該處理少數例外。**

### 設計：不加名字，改用「內容組成」——零程式碼副檔名 ⇒ 預設當文件收

不採用「把 `pms_v1_legacy` 這種名字加進 `docDirCandidates`」的做法（leo 08-24 第三次留言
也明講不建議這樣，理由與本票原始紅線相同：猜名字永遠猜不完，加了 leo 這次撞到的名字，
下次換一個新專案又是別的名字，治標不治本）。改用**內容組成判斷**：

> 一個子資料夾如果**在它整棵子樹裡找不到任何程式碼副檔名**（`.go`/`.ts`/`.js`/`.py`…，
> 沿用 `foldershape.go:81` 既有的 `codeFileExts` 表，不重新發明一套），
> 且至少有一個文件類副檔名的檔案（沿用 `scan.go` 既有的 `allowedExt` ∪ `docLikeExt` 兩表，
> 見第 1.3 節），即使資料夾名字不叫 `docs`，也自動當成「文件目錄」收進去。

**為什麼要求「零程式碼」而不是「程式碼佔比低於某個門檻」**：leo 給的案例是 100% 非程式碼，
而如果改用比例門檻（例如「程式碼佔比 < 20%」），一個真正的原始碼目錄如果剛好文件寫得多
（例如 `scripts/` 資料夾裡 9 支 shell script 加 1 份很長的 README），仍然會被誤判成文件夾——
那正是要避免的方向。**零門檻**（一個程式碼檔案都不能有）雖然保守，但對 leo 給的真實案例
（`pms_v1_legacy`）與絕大多數「舊專案快照／備份／文件倉」這類非標準命名資料夾都成立，
而真正的程式碼目錄（`workers/`、`frontend/`、`src/`）幾乎必然含至少一個程式碼副檔名，
天然被擋在外——這與 leo 08-24 第三次留言裡自己給的方向完全一致（「這樣真正的程式碼目錄
因為程式碼副檔名佔多數，判準一樣能排除」，本檔用「零程式碼」把這句話寫成可執行的精確判準）。

**為什麼要求「至少一個文件類副檔名」而不是單純「零程式碼就收」**：避免把一個純粹裝二進位
（例如一堆 `.zip`／`.dmg`／圖庫裡全是使用者用不到的素材檔）、但恰好也沒有程式碼副檔名的
資料夾，誤判成「有文件」而拉進第 2 節的可見性卡片／使用者關注範圍——沒有正面證據（至少
一份看得懂的文件）就不必特別把它從「安靜跳過」升級成「有文件在裡面喔」，那樣只是製造噪音。

### 為什麼不會重新引入 `#104` 的套件洩漏洞（leo 08-24 第三次留言要求明講的部分）

`#104` 洩漏的具體案例是 `node_modules/undici/docs/` 這類**工具產生**的目錄被當成文件收進來
（9 分鐘跑出 27 張卡，16 張是套件文件）。這個新判準**不會**重新打開那個洞，因為：

1. **優先序不變，`toolOwnedDirNames` 仍然排在最前面**。`SkipsDirWhy` 的判斷順序是
   ①`.gitignore` → ②`toolOwnedDirNames`（`node_modules`／`__pycache__`…）→
   ③`ambiguousBuildDirNames`+`looksGenerated` → ④`templateOwnedDirNames` → ⑤linked worktree
   → ⑥nested repo → 最後才輪到 `IngestDocsOnly` 分支的通用判斷。**`node_modules` 這一步
   就已經被 ②攔下、整棵 `filepath.SkipDir`**——不管是走訪時逐目錄呼叫 `SkipsDirWhy`，
   還是本節建議的「`PlanIngest` 時做一次全樹掃描」，**都必須沿用同一組優先序**：
   掃描時遇到 `toolOwnedDirNames`／`ambiguousBuildDirNames`+`looksGenerated` 就直接
   `SkipDir`、不遞迴進去，新的內容判準**根本沒有機會看到 `node_modules` 底下的任何內容**，
   不管它裡面的副檔名組成長什麼樣。
2. **本節動的是 leo 明確區分開的「後者」**：leo 原話「`#104` 洩漏的是 `node_modules` 這種
   **工具產生**的目錄，跟使用者自己手寫但命名不標準的文件夾，判準上是可以分開的——
   `toolOwnedDirNames` 已經處理前者，這裡動的是後者」。本節的內容判準只套用在
   **通過前五道既有判準、沒有被任何一條攔下**的資料夾上，範圍上與 `#104` 的病灶完全不重疊。
3. **零程式碼這個條件本身也是一道防線**：即使某天 `toolOwnedDirNames` 漏收了一個新的
   套件管理器目錄名字（例如未來出現的新語言生態系），只要那個目錄底下混著至少一個
   程式碼副檔名的檔案（絕大多數套件目錄都有，不會是純文件），零程式碼這個條件就會讓它
   落回既有的「開發專案、只讀文件區」通用判準，不會被本節新增的分支誤收。

### 怎麼接進既有架構——重用兩個已經存在、不用改的機制

這是本節在讀 code 後發現的一個關鍵經濟性：**`SkipsDirWhy` 與 `KeepsFile` 都已經有
「檢查是否落在 `DocRelDirs` 清單裡」的邏輯**（`ingestplan.go:420-424` 與 `:449-453`，
用 `onPathTo`／`strings.HasPrefix(relSlash, d+"/")` 比對）。**只要把本節新判準找到的
非標準命名文件夾，一併塞進 `IngestPlan.DocRelDirs`（與 `docs`/`doc`/`documentation`
這三個固定名字平等對待），`SkipsDirWhy` 與 `KeepsFile` 完全不用改一行**——它們現有的
邏輯已經是「檢查是否在 `DocRelDirs` 清單裡」，不管清單裡的項目是固定名字比對出來的、
還是內容判準動態算出來的，對這兩支函式來說沒有差別。

⇒ 真正要改的只有 `existingDocDirs(absRoot)`（`ingestplan.go:308`）：現在它只做
「檢查 `docs`/`doc`/`documentation` 這三個固定路徑存不存在」，要擴充成**額外**做一次
全樹掃描，找出「通過前五道既有排除規則、且整棵子樹零程式碼副檔名、且至少一個文件類
副檔名」的資料夾，一併加進回傳的清單。

**這次全樹掃描可以與現有 `otherWikiDirs`（`ingestplan.go:330-362`）的那次全樹掃描合併**：
兩者都是「走一次監看根、套用同一組排除規則（隱藏目錄／`toolOwnedDirNames`／
`ambiguousBuildDirNames`+`looksGenerated`／linked worktree）、在沒被排除的節點上做判斷」，
差別只在判斷內容（`otherWikiDirs` 找名字叫 `wiki` 且有 `.md` 的目錄；本節找子樹零程式碼
且有文件的目錄）。合併成一次走訪、兩種判斷分開記錄，比另外新增一次獨立的全樹掃描更省
——避免每輪同步對同一棵樹重複走兩次。

**遞迴分類的效率設計**：對走訪到的每個候選目錄，判斷「這棵子樹是否零程式碼」時，
一旦在子樹裡的**任何深度**找到第一個程式碼副檔名，就可以立刻判定「不合格」並停止繼續
探測這棵子樹（不需要走完）——多數真正的程式碼目錄（`workers/`、`frontend/`、`src/`）
在子樹很淺的地方就會撞到程式碼檔案，這個早停機制讓大部分候選目錄的判斷成本很低。
若一個候選目錄判定「不合格」（含程式碼），外層走訪仍要**繼續遞迴進去它的子孫**——
因為一個大目錄底下仍可能巢狀著更深一層的純文件子資料夾（結構上與 `pms_v1_legacy`
巢狀 `pms-backup` 同一種情形，只是這次巢狀在一個含程式碼的父層底下）。若一個候選目錄
判定「合格」（零程式碼＋有文件），則不需要再往下探——它整棵都已經被納入 `DocRelDirs`，
子孫自然被 `onPathTo`／`HasPrefix` 的前綴比對涵蓋，不必個別再收一次。

### 要動的檔案（Phase 0 估工）
- `collector/ingestplan.go`：
  - `existingDocDirs`：改成同時做「固定三名字檢查」＋「新的內容組成全樹掃描」，
    或拆成兩支函式（`existingDocDirs` 保留舊行為，新增 `autoDetectedDocDirs`，
    `PlanIngest` 呼叫端把兩者合併進同一份 `DocRelDirs`）——後者對既有測試的影響面較小，
    建議優先考慮這個切法。
  - 可以與 `otherWikiDirs` 合併成一次走訪（見上），或先各自獨立實作、之後再視效能實測
    決定要不要合併——合併是優化選項，不是這次的必要條件。
  - `SkipsDirWhy`／`KeepsFile`：**預期不用改**（見上，重用既有的 `DocRelDirs` 檢查邏輯），
    但要補測試確認這個假設成立（餵一個新判準命中的目錄進去，斷言 `SkipsDirWhy` 回
    `false`、`KeepsFile` 對其中文件回 `true`）。
- `IngestPlan.Reason` 的文案：目前 docs-only 模式的 `Reason` 字串只提固定文件目錄名
  （`existingDocDirs` 回傳的清單），內容判準額外找到的資料夾也該出現在這句人話文案裡，
  讓使用者從 `Reason` 就看得出「連 `pms_v1_legacy` 這種名字我也認得出是文件」，
  而不必等到看第 2 節的可見性卡片才知道。
- 新增測試：至少涵蓋——① `pms_v1_legacy`／`pms-backup` 這種零程式碼巢狀案例會被收；
  ② `node_modules` 底下即使有零程式碼的子目錄也不會被收（驗證第 5 點的優先序防線）；
  ③ `workers/`／`frontend/` 這種真正含程式碼的目錄不受影響，仍走原本的 docs-only 通用跳過。

**量級**：**天級到週級之間**，比第 2 節（純接線）重，但比第 6 節（新查詢函式＋樹狀前端
元件）輕——核心改動集中在一支函式（`existingDocDirs`／新的 `autoDetectedDocDirs`）＋
一次全樹掃描（可與既有 `otherWikiDirs` 合併降低成本）＋測試，不涉及前端、不涉及 App 綁定、
不涉及跨 repo。**這節建議排在第 2 節（可見性接線）之前或與其平行做**——因為它直接決定
第 2 節卡片上「被跳過的資料夾」清單會有多長：這節做完，`pms_v1_legacy` 這類案例會直接
被正確收錄、不再出現在「被跳過」清單裡；沒做這節，可見性卡片只是把一個過度激進的跳過
判準的後果攤開給使用者看，使用者看了一樣會覺得系統很笨，只是從「不知道發生什麼事」
變成「知道了，但還是很煩」——這正是 leo 這次追加要糾正的方向。

## 3. 覆寫層——使用者不改原始碼就能救回一個被跳過的資料夾

> ⚠️ **本節寫於 leo 08-24 第一次追加之後、第二次追加之前。leo 第二次追加（見第 6 節）已經
> 拍板具體 UI 形狀是「樹狀結構本身就是操作介面」，取代了本節「標記檔 vs App 按鈕 vs 設定檔」
> 的三選一結論。** 保留本節是因為：① 覆寫的技術範圍判準（要卡在 `IngestDocsOnly` 分支，
> 不覆蓋 `toolOwnedDirNames`／`.gitignore` 等）在第 6 節仍然完全適用、被直接引用；
> ② 三個選項的儲存層分析（標記檔 vs config 清單）仍是第 6.1 節「App 按鈕」儲存層設計的
> 素材。**實際要採用的介面設計以第 6 節為準，本節當成技術選項的背景比較讀即可。**

### 三個選項的比較

| | 標記檔（如 `.arcrun-include`） | App 按鈕「強制收錄」 | 設定檔清單（使用者手動維護路徑） |
|---|---|---|---|
| **使用者怎麼操作** | 在該資料夾裡建一個空檔（或內容隨意），下一輪同步自動生效 | 在「被跳過的資料夾」卡片上點一下 | 手動編輯 `config.json` 加一個路徑字串 |
| **要不要碰「原始碼」** | 不用（碰的是自己資料夾裡的一個標記檔，跟 `.gitignore` 同等級） | 不用（點按鈕） | 技術上不用（`config.json` 不是原始碼），但體感門檻接近——非工程背景使用者仍需要知道 JSON 語法、正確路徑寫法、不能打錯逗號 |
| **前置依賴** | 無——`SkipsDirWhy` 已經在讀這個目錄，多一個 `os.Stat` 檢查同層有沒有這個檔案即可，不需要第 2 節的可見性卡片先做完 | **需要第 2 節先做完**（要有個地方顯示「這個資料夾被跳過了」，按鈕才有位置放） | 無，但使用者要先知道「有東西被跳過」才會想去改設定——沒有第 2 節，這條路一樣是使用者自己也不知道要不要用 |
| **實作成本** | 低：`ingestplan.go` 新增一個檢查函式（`os.Stat` 一個固定檔名），插進 `SkipsDirWhy` 的判斷順序最前面（比照 `.gitignore` 檢查的優先級） | 中：新增 `accountCfg` 欄位、新增 `App` 綁定方法（照抄 `AddFolder`/`RemoveFolder` 形狀）、`PlanIngest` 簽名要能吃這份清單、前端要加按鈕與呼叫 | 低（欄位早就有 `raw map[string]any` 保底機制，`loadCfg`/`saveCfg` 不會弄丟未知欄位），但沒有寫入路徑（沒人幫使用者寫這個清單），純粹是被動接受 |
| **好不好懂（使用者角度）** | 對熟悉「資料夾裡放一個特殊檔案代表什麼」的使用者（多數软件開發者，`.gitignore`／`.env` 都是這個心智模型）直覺；對完全不懂技術的使用者需要文件說明「建一個叫這個名字的空檔」 | 最好懂——所見即所得，看到卡片、點按鈕、完事，不需要理解檔案系統慣例 | 對非工程背景使用者最不友善——本質是「叫他去改設定檔」，恰好是 leo 08-24 追加指令裡明講「不可能每個人都來改」的那件事 |
| **會不會被誤用來繞過安全設計** | 風險低：使用者要*進入*那個特定子資料夾才放得了標記檔，等於他親自確認「這裡面是我要的東西」——不像加寬 `docDirCandidates` 白名單那樣一次放行所有同名資料夾 | 風險低：同上，是逐資料夾、逐次的動作，不是全域規則 | 同標記檔，風險低（一樣是逐路徑列舉） |

### 推薦：標記檔（Phase 1，這次就做）＋ App 按鈕（Phase 2，第 2 節可見性卡片做完後的自然延伸）

**理由**：

1. **標記檔沒有前置依賴、成本最低、且已經有 `.gitignore` 這個一模一樣形狀的先例可以照抄**
   （同一份 `ignorerules.go` 的解析邏輯甚至可能直接重用——不需要真的支援萬用字元語法，
   單純「這個檔存在＝這個資料夾要收」就夠，複雜度遠低於 `.gitignore` 的完整語法）。
   **這一項可以獨立於第 2 節先上線**，立刻解掉 leo 這次撞到的具體案例（在
   `pms_v1_legacy/` 裡放一個 `.arcrun-include`，下一輪就會被收）。
2. **App 按鈕的體驗更好，但它的「按鈕要放在哪」這個問題的答案就是第 2 節做出來的那張
   卡片**——沒有可見性卡片，按鈕沒有掛載點（總不能叫使用者去猜哪個資料夾可能被跳過，
   再手動輸入路徑按「強制收錄」，那樣還不如直接叫他去建標記檔）。所以按鈕**應該晚於**
   可見性卡片，而不是搶在前面做。且按鈕的底層可以直接呼叫「幫這個路徑建立標記檔」
   （或反過來：按鈕寫一筆進 `accountCfg.ForceIncludeDirs []string`，`PlanIngest` 同時
   認標記檔**與**這份清單兩種來源）——實作時再擇一或並存，不影響本次的優先順序判斷。
3. **設定檔清單單獨存在（沒有按鈕、只靠使用者手動編輯 JSON）不建議做**：它不比標記檔
   更好懂，寫入門檻對非技術使用者反而更高（`.arcrun-rag/config.json` 藏在使用者看不到
   的隱藏資料夾裡，比在自己熟悉的專案資料夾裡建一個檔案更難找到、更難教）。它的唯一
   價值是「App 按鈕背後的儲存層」，不建議當成獨立、給使用者手動編輯的方案推出。

### 覆寫的範圍要卡在哪一層判準（重要，避免重新打開 #104 的洞）

**覆寫只該蓋過 docs-only 模式的「非標準命名開發子資料夾」這一種跳過理由
（`SkipsDirWhy` switch 裡 `IngestDocsOnly` 分支、`ingestplan.go:420-427`）**，
**不該**蓋過同一支函式裡更早、優先序更高的三種跳過理由：

- `toolOwnedDirNames`（`node_modules`／`__pycache__`…）——名字本身就不是人話，標記檔
  放進 `node_modules` 沒有意義，也不該支援（真的要救某個套件裡的文件，該救的是他自己的
  資料夾，不是把整個依賴目錄打開）。
- `ambiguousBuildDirNames` 且 `looksGenerated`（`dist`／`build`…旁邊有專案檔時）——同理，
  這是建置產物，救出來的內容是機器生成物，不是使用者手寫的知識。
- `.gitignore` 宣告的排除——這是使用者**自己**寫的規則，覆寫機制不該打架過它；
  真要收回來，使用者自己在 `.gitignore` 加一行 `!name` 即可（既有語法已支援）。

⇒ 標記檔／按鈕的檢查應該**只插在 `IngestDocsOnly` 分支內部**（`ingestplan.go:420` 那個
`switch` case 裡），而不是插在 `SkipsDirWhy` 函式最前面——這樣可以確保覆寫的效力範圍
精準對應 leo 這次撞到的問題（「這是開發專案所以我只收文件」判斷得太粗），而不會意外
打開 #104 已經封起來的那個洞。

### 要動的檔案（覆寫層估工，標記檔版本）
- `collector/ingestplan.go`：新增一個常數（標記檔名，例如 `arcrun-rag#136` 拍板後定案的
  實際檔名）、一個 `hasIncludeMarker(absPath string) bool`（單一 `os.Stat`）、在
  `SkipsDirWhy` 的 `IngestDocsOnly` case 裡，回傳「跳過」之前先檢查這個標記，命中則
  `return false, ""`（不跳過，且不需要理由——使用者自己要求的，不需要對他解釋）。
- 對應單元測試：仿現有 `ingestplan_test.go`（若存在，需在動工前確認檔名）新增一組
  「同一個非標準命名子資料夾，有無標記檔兩種情況，SkipsDirWhy 回傳應該相反」的案例。
- 文件：`docs/` 或 App 內的說明文字要提到這個標記檔怎麼用（可以放在第 2 節新卡片的
  文案裡，例如卡片附一句「想收進來？在資料夾裡建一個叫 `.arcrun-include` 的空檔就行」，
  這樣可見性卡片與覆寫機制天然是同一次曝光，使用者不用另外查文件）。

**量級**：**天級**，比可見性層更小（一個函式、一個判斷分支、一則文案）。

App 按鈕版本（Phase 2，本次不建議一起做，量級供對照）：`accountCfg` 加欄位、新增
`App.ForceIncludeDir(accIdx int, watchRoot, relPath string) error`（照抄
`AddFolder`/`RemoveFolder` 的验证/写入/`restartWatch()`/`SyncNow()` 形狀）、`PlanIngest`
簽名要能吃這份清單（目前只吃 `absRoot`，需要新增參數或改成吃一個 options struct，
呼叫端 `direct.go`/`scan.go` 跟著改）、前端按鈕與呼叫。**週級以下、天級以上**——比純標記檔
多出「要改一個被多處呼叫的函式簽名」的擴散成本（`PlanIngest` 目前的呼叫點需要逐一確認
是否都有辦法拿到這份使用者清單）。

## 6. leo 08-24 第二次追加：具體 UI 方向——樹狀結構取代第 3 節的三選項，且範圍擴大到兩個介面

leo 看了 portal／daemon 兩張現況截圖後拍板（原話）：

> 「我有要你讓這個子庫不只是一張卡，而是呈現它的所有巢狀資料夾，這樣用戶就可以在這裡點選他
> 一定要萃的子資料夾。庫列表及庫展開有類似 windows 檔案管理員的樹，目的就是讓他很親切，
> 看到：1）系統知道你所有資料夾；2）系統萃了哪些、正在萃哪些、定義不萃哪些；
> 3）手動設定要/不要萃某個子資料夾。它應該放在 daemon 也看得到，因為這時用戶在桌面使用，
> 如果還要他打開網頁用就太遠了」

這則追加**取代**第 3 節「標記檔 vs App 按鈕 vs 設定檔」的三選一結論——leo 已經選了具體形狀：
**樹本身就是操作介面**，節點同時是狀態顯示與手動覆寫的入口（勾選／按鈕由收工方判斷，
不是逃生口三選一）。第 3 節的技術分析（覆寫範圍該卡在 `IngestDocsOnly` 分支、不該碰
`toolOwnedDirNames`／`.gitignore` 等更高優先序判準）仍然成立，只是「使用者操作的介面」
從「另外找個地方按按鈕／建檔案」變成「直接在樹上點」。

### 6.1 Daemon 側（本 repo）：資料層需要新增一支「只列舉不動作」的查詢函式

現有 `PlanIngest`／`SkipsDirWhy` 是**動作函式**：`Scan()` 走訪到某個目錄時才呼叫
`SkipsDirWhy` 問「要不要跳過」，問完就跳過、不遞迴進去——這是刻意的效能設計（docs-only
模式的重點就是不用打開子樹）。樹狀 UI 需要的是完全不同性質的東西：**乾跑、遞迴列舉整個
監看根底下所有真實存在的子資料夾，每個節點都標註狀態**（已萃取／正在萃取／判定不萃＋
`SkipsDirWhy` 算出的理由字串）——這是一個新的**查詢函式**，不是延伸現有的動作函式。

- 需要新增：一支遞迴走訪監看根、對每個節點呼叫等價於 `SkipsDirWhy` 判準但不觸發跳過動作
  （即使判定跳過也要繼續往下列舉子孫節點的狀態，因為使用者可能想覆寫，需要看到裡面有什麼）
  的探測函式；一個把結果序列化成樹狀 JSON 的型別；一個新的 `App` 綁定方法讓前端能拉整棵樹
  （現有 `GetState()` 是「首頁摘要」的形狀，這裡要的是「單一資料夾的完整子樹」，用途不同，
  建議另開一支方法，例如 `App.GetFolderTree(accIdx int, root string) (FolderTreeNode, error)`，
  懶载入：使用者展開某個節點時才對該節點再查一層，避免大型 monorepo 一次列舉全部造成畫面卡頓）。
- 手動覆寫的儲存層：延續第 3 節「App 按鈕」路線的技術選擇（config.json 一份使用者自己的
  決定清單，形狀比照 `RetiringFolders`），只是觸發介面從「一個獨立按鈕」變成「樹節點上的
  控制項」——底層寫入/讀取邏輯不變，變的只是前端怎麼呈現觸發點。
- 覆寫的生效範圍建議維持第 3 節的結論：只覆寫 `IngestDocsOnly` 分支內部「非標準命名開發
  子資料夾」這種理由，不覆寫 `toolOwnedDirNames`（`node_modules`…）／`ambiguousBuildDirNames`
  且判定為建置產物／`.gitignore` 宣告——避免使用者在樹上誤點，重新收進 #104 已經封掉的雜訊
  （這幾類節點在樹上仍然要顯示、要標理由，只是**不提供覆寫控制項**，或控制項顯示但點下去
  有二次確認講清楚「這通常是別人的套件／建置產物，你確定要收嗎」）。
- **量級**：比第 2 節大一截（新查詢路徑＋新前端樹狀元件，不是延伸既有卡片），估**週級**——
  主要成本在前端要換一種 UI 元件型態（列表 → 樹），以及「懶载入避免大型 repo 卡頓」這個
  效能設計需要另外驗證。仍然完全在本 repo 範圍內，不跨 repo。

### 6.2 Portal 側（跨 repo）：不是「多加一個介面」，是要新開一條資料通道——這是本次 research 最大的新發現

讀 `matrix/arcrun`（Arcrun 核心 repo）的 `cypher-executor/src/routes/portal-data.ts` 確認：
portal 現在的「庫」資料模型，是 KBDB 裡 entries 的 `metadata_json.library` 標籤過濾出來的
**知識卡集合**——portal 完全不知道使用者本機磁碟上有哪些資料夾存在，只知道「已經被萃取
進 KBDB 的卡片屬於哪個庫」。要在 portal 呈現「系統知道你所有資料夾」這件事，前提是
**這個資訊本身要先被送到雲端**，而目前：

- daemon 端 `collector/scan.go` 的 `TriggerPayload` 結構裡，`ExcludedDirs`／`ExcludedDirCount`／
  `Plan`（含每個節點的理由）全部標了 `json:"-"`，**程式碼裡的註解明確記載這是刻意的架構邊界**，
  不是遺漏：「被略過的檔案是給本機使用者看的，不是給雲端 ingest 的料」、
  「collector-trigger.v1.schema.json 頂層寫死 `additionalProperties: false`，多帶一個欄位
  上線就會被 schema 擋掉」。
- ⇒ **現在沒有任何管道把「使用者本機資料夾樹長什麼樣、哪些被跳過」送上雲端**。要讓 portal
  畫出這棵樹，等於要新增一整條資料流：daemon 定期把本機資料夾樹狀態（路徑＋狀態＋理由，
  不含檔案內容）回報雲端 → 需要新 schema、新的雲端儲存位置（不確定該不該借用 KBDB，還是
  另立一個機制）→ 新的 portal API → 新的 portal 前端樹狀元件。
- **這裡浮現一個本檔不代為拍板、但必須標出來的裁決點**：把使用者本機的資料夾路徑／名稱結構
  傳上雲端，即使不含檔案內容，本身就是一個資料範圍擴大的決定（資料夾名稱可能本身就帶敏感
  資訊，例如客戶名稱、專案代號）。這與現有「原文不離機」（daemon-beta 卷 §四步）的既有
  设计原則有沒有衝突、衝突到什麼程度可以接受，建議另外開一輪裁決，不在這次 research 隱含決定。
- **且這塊工程歸屬不在本 repo**：本 repo（`arcrun-rag`）CLAUDE.md 明文「Portal/用戶管理/
  provider 接縫…改 Arcrun 本體，走 B 類 PR（過 `docs/component-pr-review-standard.md` 審）」
  ——portal 端的樹狀 UI 与新資料通道，需要另外對 `matrix/arcrun`（Arcrun 核心）開票協調，
  不是這次 arcrun-rag repo 的收工方能單獨完成的範圍。
- **量級**：無法在本檔給出可靠估工（新架構決策未定案、且橫跨 repo），但明顯是**週級以上**，
  且與第 6.1 節的量級不是線性疊加關係——它牽涉一個新的雲端資料流設計，不是「把 daemon
  現有的樹搬到網頁上顯示」這麼簡單（daemon 端有本機檔案系統可以即時查，portal 端沒有，
  只能查雲端已經同步過的快照，兩者的「即時性」與「資料新鮮度」語意本來就不同）。

### 6.3 建議的分期（leo 08-24 第三次追加後更新——Phase 0 插到最前面，取代第 4 節的原推薦）

> ⚠️ **本節的 Phase 編號在 leo 08-24 第三次留言後往後推一位**：原本寫的 Phase 1（可見性接線）
> 現在排在 Phase 0（放寬預設判準，第 2.5 節）**之後**——leo 明講預設判準的優先度最高，
> 理由見第 2.5 節開頭。

0. **Phase 0**（第 2.5 節，**優先度最高**）：放寬預設判準本身——docs-only 模式改用「子樹零
   程式碼副檔名＋至少一個文件類副檔名」取代「只認 `docs`/`doc`/`documentation` 三個死名字」，
   讓 `pms_v1_legacy` 這類案例**預設就收對**，不需要使用者手動救援。**天級到週級之間**，
   無跨 repo 依賴，**建議最先做，甚至可以和 Phase 1 平行進行**（見第 2.5 節末段：沒做這節，
   Phase 1 的可見性卡片只是把一個過寬的跳過範圍攤開給使用者看，使用者一樣會嫌煩）。
1. **Phase 1**（第 2 節）：daemon 側把已經算出來的跳過理由接到 App 畫面，讓 Phase 0 判準
   之後仍然被跳過的少數例外（真正的程式碼目錄、`.gitignore` 排除的內容…）也查得到原因。
   **天級**，無跨 repo 依賴。
2. **Phase 2**（第 6.1 節）：daemon 側把 Phase 1 的「單層列表」升級成「遞迴樹＋節點手動覆寫」，
   這一步之後才是真正意義上的「救援機制」——處理 Phase 0 判準仍然判斷錯的個位數例外
   （leo 原話：「樹狀 UI 的手動覆寫只用來處理真正的少數例外，而不是使用者的日常操作」）。
   仍完全在本 repo 範圍。**週級**，可以是下一輪的獨立任務，不依賴 portal 側是否啟動。
3. **Phase 3**（第 6.2 節，跨 repo）：portal 側要不要做這棵樹、要不要為此新開一條「本機資料夾
   狀態回報雲端」的通道——建議另外開一張跨 repo 的裁決票，因為牽涉：①要不要把使用者本機
   檔案系統結構送上雲端（隱私／既有「原文不離機」原則的邊界）②需要全新的資料流與 schema
   設計，不是延伸既有 ingest 通道 ③實作歸屬在 Arcrun 核心 repo，不在本 repo。

**為什麼 Phase 0 排最前面**：第 2.5 節已述——預設判準太窄是「使用者棄用系統」的根因，
可見性與手動覆寫都只是在幫使用者「發現並修補」這個根因造成的後果，treat 症狀不如先
treat 病灶。**為什麼 Phase 1-2（daemon）與 Phase 3（portal）分期**：leo 的原話
「它應該放在 daemon 也看得到」本身已經暗示 daemon 是**當下就要能用**的那一面
（使用者人在桌面），portal 是「也要有」但沒有「現在人正在等」的急迫性；而 Phase 3
目前卡在一個連資料要不要送上雲端都還沒拍板的分岔點，若這次連同 Phase 0-2 一起送出去做，
Phase 3 的架構裁決會變成整批工作的進度瓶頸——分期可以讓 Phase 0-2（daemon 側，使用者
馬上有感）不被 Phase 3（portal 側，還需要先過一輪裁決）卡住。

## 4. 推薦與理由（原始推薦，範圍已被第 6.3 節的分期取代——保留在這裡供對照，實際排序看第 6.3 節）

**建議這次一起把兩層做完（可見性層 + 標記檔覆寫），App 按鈕留到下一輪：**

1. 兩層的驗收條件都能被滿足：可見性層解「使用者查得到有哪些被跳過」（票的原始驗收條件），
   標記檔解「使用者不改原始碼就能覆寫」（leo 08-24 追加的要求）。
2. 兩層合計仍是**天級**工作量，且互相獨立、不互相阻塞——可見性層改 `app.go`＋前端，
   覆寫層改 `ingestplan.go`，中間沒有共用的高風險程式碼路徑，出問題時互不牽連好排查。
3. **標記檔的文案天然掛在可見性卡片上**——這代表兩層一起做，實際上比分兩輪做更省事
   （不用等下一輪再回頭改一次卡片文案去提示標記檔的存在）。
4. App 按鈕（Phase 2）刻意不建議這次做：它的成本主要卡在「改 `PlanIngest` 的函式簽名，
   讓所有呼叫點都能傳入使用者清單」，這個擴散面在沒有先看到可見性卡片實際長什麼樣子、
   沒收到 leo 對「標記檔夠不夠好懂」的真實回饋之前先做，有可能做完發現使用者根本沒感覺
   要用到按鈕（標記檔對開發者取向的使用族群可能已經夠用）——留到下一輪，用真實回饋
   決定要不要投入，比這次預先蓋一條可能用不到的產線划算（呼應 daemon-beta 卷既有的
   `stage-prod-distinguishability-research.md` 對「方案 B」給出的同一種保守判斷）。

## 5. 紅線核對

- **`docDirCandidates` 白名單本身沒被改**（第 2.5 節的 Phase 0 沒有在這張表裡加任何新名字，
  仍然只有 `docs`/`doc`/`documentation` 三個），**但預設收檔範圍確實被放寬了**——
  這點誠實標註：本票原始紅線「不要求改寬 `docDirCandidates` 白名單本身」在 leo 08-24
  第三次留言被明確推翻（「請忽略那條」），第 2.5 節提案的做法是**不加名字，改用內容組成
  判準**（子樹零程式碼副檔名＋至少一個文件類副檔名）動態擴充 `DocRelDirs`——精神上仍然
  遵守原始紅線背後的理由（不猜名字），但預設會收的資料夾範圍比今天大。
- 未動 `IsSoftwareProject`／`looksGenerated` 的判準邏輯本身——那兩支管的是「這是不是軟體
  專案」這個更上層的問題，本檔所有方案都沒有動它們。第 2.5 節動的是專案內部「非標準命名
  子資料夾算不算文件」這個下層問題，且刻意設計成沿用 `toolOwnedDirNames`／
  `ambiguousBuildDirNames` 既有優先序，不會反過來影響 `IsSoftwareProject` 的判定。
- 第 3、6 節的覆寫機制範圍仍卡在 `SkipsDirWhy` 的 `IngestDocsOnly` 分支內部，
  不覆蓋 `toolOwnedDirNames`／`.gitignore` 等更高優先序判準——避免重開 `#104` 的洞。
- **只讀查看 `products/arcrun-rag`（含跨 repo 查看 `matrix/arcrun` 供 portal 側估工）**，
  未做任何 git 操作、未改任何現有檔案：確認遵守。
- **leo 08-24 第一次追加（逃生口，不需要碰原始碼）**：第 3 節已涵蓋技術選項比較，
  第 6 節的樹狀 UI 承接同一組判準（覆寫範圍卡在 `IngestDocsOnly` 分支）。
- **leo 08-24 第二次追加（樹狀 UI，daemon＋portal 兩介面）**：第 6 節已涵蓋，並標出
  portal 側牽涉的架構裁決點（本機資料夾結構要不要送上雲端）與跨 repo 歸屬邊界，
  未代為拍板，留待另一輪裁決。
- **leo 08-24 第三次追加（放寬預設判準，優先度最高）**：第 2.5 節已涵蓋，給出具體的
  內容組成判準（零程式碼＋至少一個文件類副檔名），並逐點說明為什麼不會重新引入 `#104`
  的套件洩漏洞（優先序防線＋範圍不重疊＋零門檻本身的保守性）。

## 附：本檔的修訂歷程（同一輪 research 內，非事後編輯）

1. 初版：涵蓋票面原始範圍（可見性層），第 1-2、4-5 節。
2. leo 08-24 04:55 第一次追加：紅線從「不用改」修正為「要有覆寫逃生口」，補第 3 節。
3. leo 08-24 05:01 第二次追加：覆寫的具體 UI 形狀定案為「樹狀結構」，且範圍擴大到
   portal＋daemon 兩介面，補第 6 節（取代第 3 節的結論，第 3 節保留作技術背景）。
4. leo 08-24 05:05 第三次追加（`inkstone/arcrun-rag#136#issuecomment-4078`）：
   優先順序修正，且推翻本票原始紅線「不要求改寬 `docDirCandidates` 白名單本身」——
   leo 用 `pms_v1_legacy/pms-backup` 的 Finder 截圖佐證，指出可見性／樹狀 UI 都只是
   「救援機制」，若預設判準本身太窄，使用者會在用到救援機制之前就先棄用系統。補第 2.5 節
   （Phase 0：放寬預設判準，用內容組成判斷取代死板名字白名單），優先度標為全檔最高，
   第 6.3 節分期已據此更新（Phase 0 排最前面）。**本檔最終推薦順序以第 6.3 節為準，
   第 2.5 節是本檔目前優先度最高的一節。**
