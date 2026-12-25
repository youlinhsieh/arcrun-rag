# Stage／Prod 建置分辨——research（`inkstone/arcrun-rag#135`）

> **這不是 SDD**（無 `status:` frontmatter，不進 D35 單一活性計數）。
> **本檔是 research 階段產出，不是已核准的規格**——目的是給 leo 裁決要走哪個方案，
> 裁決後才依 SDD-LIFECYCLE 走正式規格層變更、開 tasks。
> 日期：2026-08-24　撰寫：InkStoneCo 總管（讀 code 產出，非猜測）
> 對應票：`inkstone/arcrun-rag#135`「身為 leo，我要一眼分辨 stage 與 prod 建置」

---

## 0. 先訂正票面背景裡一個會誤導設計方向的技術細節

票的背景寫「daemon 的『檢查更新』讀的是 `install.arcrun.dev/api/latest`」——**這點讀 code 後證實不準確**，而且這個差異會決定要改哪支程式：

- leo 在「版本與更新」頁看到的「目前版本／最新版本」，來自 `collector/cmd/arcrun-app/update_api.go` 的 `CheckUpdate()` → `selfupdate.go` 的 `fetchLatestRelease()`。它讀的是：
  ```go
  // collector/cmd/arcrun-app/selfupdate.go:62
  const manifestBase = "https://raw.githubusercontent.com/youlinhsieh/arcrun-rag-bundles/main/manifest.json"
  ```
  **寫死指向 prod 的 GitHub 鏡像 bundle repo，完全沒有 stage 分支。**
- `install.arcrun.dev/api/latest` 是另一支機制（`collector/cloud_latest.go`），回答的是「**雲端知識庫**要不要更新」（帳號的 `bundle_version` vs 雲端引擎的最新版），跟桌面小幫手自己的版本號是兩件不同的事，程式碼開頭註解自己也特別強調「不是同一把尺，不能混用」。

⇒ **leo 撞到的現象、驗收條件要修的，都是 `selfupdate.go`／`update_api.go` 這條線，不是 `cloud_latest.go`／`install.arcrun.dev`。** 下面兩個方案都以此為準。

## 1. 現況追根（讀 code 得到的關鍵事實，兩個方案的估工都基於這些）

1. **App 是 Wails（Go + 原生 webview），不是 Electron**。打包設定在 `collector/cmd/arcrun-app/wails.json`；Mac 用 `build-mac.sh` → `wails build` → ad-hoc 簽章成 `Arcrun.app`；Windows 用 `build-win.sh`/`build-msix.sh`；DMG 由 `build-dmg.sh` 包裝。
2. **App 名稱／Bundle ID／圖示目前是單一、寫死的**：
   - `build/darwin/Info.plist:15`：`CFBundleIdentifier = com.wails.{{safeBundleID .Name}}`，`.Name` 來自 `wails.json` 的 `"name": "arcrun-app"` → 固定是 `com.wails.arcrunapp`。
   - `build-mac.sh` 在建置前用 Python 把 `wails.json.info.productName` 硬寫成 `"Arcrun"`，建完還原（不進版控）。
   - 圖示只有一份來源 `build/appicon.png`，`gen-icons.py` 從它機械產生 Windows 的 `.ico`；托盤圖示 `build/trayicon.ico`／`trayicon.png` 也是同一份圖派生，並用 `//go:embed` 編譯進執行檔（`tray_windows.go:40`、`tray_darwin.go`）——**執行期不會去外部讀圖，圖是編譯時定死的位元組**。
3. **`~/.arcrun-rag` 是唯一、寫死的狀態目錄**，被至少 10 個檔案引用（`config.json`／`manifest.json`／`status.json`／卡片工作區／機器身分／更新暫存⋯）：`collector/direct.go`、`repoguard.go`（`workspaceRelDir = ".arcrun-rag"`）、`folderindex.go`、`inventory.go`、`extract.go`、`tidy.go`、`machineid.go`、`machinemark.go`、`sync_status.go`、`cmd/arcrun-app/app.go:48`、`selfupdate.go:169`、`supervise.go`。**沒有任何一處是「這個路徑可以按 channel 換」的參數化設計**，是同一個常數重複出現。
4. **stage 與 prod 已經是兩個獨立的 bundle 來源**（`installer/ship.targets.json`）：
   - stage：`git.uncle6.me/Leo/arcrun-rag-bundles-staging`，manifest 在 `https://git.uncle6.me/Leo/arcrun-rag-bundles-staging/raw/branch/main/manifest.json`，**確認匿名可讀**（登錄簿註解明寫）。
   - prod：`github.com/youlinhsieh/arcrun-rag-bundles`，manifest 走 jsDelivr／raw。
   - 但 selfupdate.go 的 `manifestBase` 只認得 prod 那顆——這正是第 0 節訂正的病灶。
5. **關鍵限制（決定 Plan A 該怎麼做，不能隨便加編譯期旗標）**：`ship.mjs` **不會重新編譯 daemon 二進位**。開發者本機用 `build-mac.sh`/`build-win.sh` 編一次，產物落在 `collector/cmd/arcrun-app/dist/`（`daemon-dist.mjs` 負責跨 worktree 找到它）；出貨線只是把**同一份、位元組相同**的 `.dmg`/`.exe` 分別上傳進 stage bundle repo 與（核准後）prod bundle repo——票本身也寫「stage 驗過的位元組直接晉升成 prod（不重新打包）」。`daemon-in-bundle-gate.mjs` 甚至機械驗證這件事（比對 sha256）。
   ⇒ **如果用「編譯時 ldflags 燒入 STAGE/PROD」來分辨，stage 驗過的位元組就不等於 prod 拿到的位元組**——直接打穿 leo 在 D65 反覆訂正、花好幾輪才定案的「對稱／同一份輸入永遠得到同一組動作／沒送達就不算成功」不變式。**這條路線在架構上是不允許的，不是選配。**
   ⇒ Plan A 的「怎麼分辨 channel」只能是**執行期判斷**，不能是編譯期旗標。

## 2. 方案 A（最小方案）——視覺標記 ＋ 分頻道版本比對，執行期判斷、單一二進位

### 設計
不新增第二個 App、不改 Bundle ID、不改 `~/.arcrun-rag`。同一份二進位，跑起來後**用網路查詢自己是誰**：

1. `selfupdate.go` 新增 `stageManifestBase`（指向 `arcrun-rag-bundles-staging` 的 raw manifest），與既有 `manifestBase`（prod）**兩者都抓**。
2. 判準：拿自己的 `version` 分別比對兩份 manifest 的 `daemon.version`：
   - `version == prod 的 daemon.version` → 標「正式版」
   - `version == stage 的 daemon.version` 但 `≠ prod` → 標「測試版（stage，尚未正式發佈）」
   - 都不等（開發機隨手編、或版本落後兩邊都不是）→ 沿用現有「查不到／非最新」邏輯，不新增誤導狀態
   這個判準不依賴「哪個安裝器頁面下載的」，只依賴「這個版號現在活在哪個頻道」——與現有 `EvalCloudUpdate`／`cmpSemver` 的「誠實查不到就說查不到」原則一致（`cloud_latest.go:81-105` 的既有慣例，照抄同一種誠實原則，不是新發明一套）。
3. **更新比對對象也跟著頻道走**：`checkForUpdate()`/`CheckUpdate()` 目前算 `Available` 只跟 prod manifest 比；改成先判出自己所在頻道，`Available` 只跟**同頻道**的 latest 比——直接解掉票面那個「stage 版號比 prod 版號、看起來像壞掉」的根因。驗收條件「prod 使用者的檢查更新行為完全不受影響」天然滿足：prod 版本走的路徑跟今天一模一樣，只是多一次比對分支。
4. **視覺標記要出現在「不用開設定頁」的地方**（票的驗收條件字面）：
   - 「版本與更新」頁（`frontend/src/main.js:322-336`）：加一行 channel 徽章——這個最便宜，但**不滿足驗收條件**（驗收明說「不用打開設定頁」）。
   - 選單列圖示（`tray_darwin.go`／`tray_windows.go`）：兩者都用 `//go:embed` 編譯期定死圖檔，**執行期已經有 API 可以重新設定圖示**（`systray.SetIcon()`／`createTray()`），所以做法是**編譯期多埋一份「帶標記」的圖示位元組**（例如右下角一顆小圓點或「S」角標，改一次美術素材即可），App 啟動後查完頻道，是 stage 就呼叫一次 `SetIcon` 換成帶標記版本。**不需要兩個 App、不需要兩個 Bundle ID**，只是同一支執行檔內建兩套圖、執行期選一套。
   - 「關於」視窗：同一頁補一行文字即可，沒有額外機制成本。

### 要動的檔案（估工）
- `collector/cmd/arcrun-app/selfupdate.go`：加 `stageManifestBase`、`fetchLatestRelease` 改成可查雙頻道、`newerThanCurrent` 改成吃「同頻道 latest」。
- `collector/cmd/arcrun-app/update_api.go`：`UpdateInfo` 加 `Channel string` 欄位，`CheckUpdate()`/`DownloadUpdate()` 帶出。
- `collector/cmd/arcrun-app/frontend/src/main.js`：`pageUpdate()` 顯示 channel 徽章。
- `collector/cmd/arcrun-app/tray_darwin.go`／`tray_darwin.m`／`tray_windows.go`：多嵌一份「stage 標記版」圖示位元組＋啟動後依 channel 呼叫一次換圖的邏輯。
- 美術：一份 badge 版圖示（appicon 衍生），`gen-icons.py` 之類的產生腳本可能要多一個輸出目標。
- `selfupdate_test.go`／`daemon-version.test.mjs` 之類既有測試檔：補頻道判斷的單元測試（純函式，好測，`cloud_latest_test.go` 已有同款先例可抄）。

**量級**：新增/改動集中在 3-4 個既有檔案＋1 份美術素材，全部是「多一個判斷分支＋多一次網路查詢＋多一次換圖」，沒有動到 `ship.mjs`／`ship.targets.json`／打包腳本／`~/.arcrun-rag` 任何一處。是**天級**工作量，不是週級。

### 風險/待決
- stage manifest（Gitea raw）目前是匿名可讀（`ship.targets.json` 註解自陳），但那份文件同時警告「若哪天它變成要憑證才讀得到會 404」——多一個常態網路呼叫也要確認不違反 D20（是匿名讀，讀公開 raw 端點，屬放行類別，不計次）。
- 「都不等」（開發機隨手編）那個分支目前 `newerThanCurrent` 用 `cur == "dev"` 特判，channel 判斷要延續同樣的保守處理，不要對 dev build 顯示錯誤的頻道徽章。

## 3. 方案 B（完整方案）——Stage／Prod 各自獨立的 App，可並存安裝

### 設計
兩個實體上不同的 App：不同 `CFBundleIdentifier`、不同 `productName`（例如 `Arcrun` vs `Arcrun Stage`）、不同圖示、**不同的 `~/.arcrun-rag` 對應資料夾**（例如 `~/.arcrun-rag-stage`），可同時裝在同一台機器、同時執行、互不覆蓋。

### 要動的檔案（估工，逐一對照第 1 節列出的事實）
1. **wails.json / Info.plist**：`name` 要能吃一個 channel 參數（`arcrun-app` vs `arcrun-app-stage`），`safeBundleID` 才會產生不同的 `CFBundleIdentifier`；`build-mac.sh` 現在用 Python 硬寫 `productName = "Arcrun"`，要改成依 channel 寫入不同名字。
2. **build-mac.sh／build-win.sh／build-dmg.sh／build-msix.sh**：四支腳本目前**全部假設只有一種產物**（沒有「幫我編 stage 版」這個概念——今天的 stage/prod 差別只在「上傳到哪個 bundle repo」，從沒有「編出不同東西」這件事）。要嘛四支各自接受一個 channel 旗標並輸出兩組產物，要嘛額外複製一組腳本——不管哪種都是新增一整條「daemon 要被編兩次、兩份不同身分的二進位」的產線，**這件事目前完全不存在**。
3. **圖示**：不是「多一份 badge 圖」，是**一整套獨立圖示**（appicon.png 等級的美術資產）＋ `gen-icons.py` 要能依 channel 輸出兩組 `.ico`。
4. **`~/.arcrun-rag` 常數**：第 1 節列出的 10+ 個檔案（`direct.go`／`repoguard.go`／`folderindex.go`／`inventory.go`／`extract.go`／`tidy.go`／`machineid.go`／`machinemark.go`／`sync_status.go`／`app.go`／`selfupdate.go`／`supervise.go`）全部要把寫死的 `.arcrun-rag` 改成可注入的常數，且要保證**兩個 App 的機器身分（`machineid.go`）、帳號 pairing 狀態不互相污染**——這是最容易漏改、最容易在「其中一份沒改到」時產生「兩個 App 互搶同一份資料夾」的資料損毀風險（machinemark.go 的自我標記機制、repoguard.go 的 `.gitignore` 慣例都要跟著分流，兩兩都要重新驗證）。
5. **`ship.mjs`／`ship.targets.json`／`daemon-dist.mjs`／`daemon-in-bundle-gate.mjs`**：現行出貨線的核心不變式是「daemon 二進位只編一次、位元組不變地搬去不同 bundle repo」（第 1 節第 5 點）。Plan B 直接打破這個前提——stage 與 prod 從此是**兩種不同內容**的產物，等於要新增一整組「這是 stage 專屬產物、那是 prod 專屬產物」的追蹤/驗證邏輯，`daemon-in-bundle-gate.mjs` 的 sha256 比對邏輯、`daemon-dist.mjs` 找檔案的規則都要重新設計「同一版號、兩種身分」怎麼配對，不是加一個欄位就能收工。
6. **安裝器／下載頁**：要讓封測者裝到「正確身分」的那個 App，下載頁與說明文案也要跟著分流（今天 stage 安裝器頁面給的就是 prod 那份圖示/名稱的 App）。

### 量級
橫跨打包腳本、圖示資產、狀態目錄、出貨管線核心不變式四個維面，且第 5 點直接牽動 leo 花多輪才定案的出貨對稱設計（D65），**改動前要先說服自己不會把那套機制的正確性打壞**。是**週級**工作量，且驗證成本（要在真機上驗證兩個 App 真的能同時裝、同時跑、資料不互踩）比程式碼改動本身更貴。

## 4. 推薦

**先做方案 A，方案 B 現在不做（除非之後出現「leo 需要同時開著 stage 與 prod 兩個 App 對照使用」這個具體且反覆出現的需求）。**

理由，基於讀到的程式碼而非直覺：

1. **票的驗收條件方案 A 就能完整滿足**：三條驗收（不開設定頁就分得出來／stage 檢查更新比對 stage 版號／prod 使用者行為不變）都是「執行期判斷＋顯示」層級的事，不需要兩個 App 身分。
2. **方案 B 的成本主要不是寫 code，是打破一個目前運作正常、且 leo 花了 D65 好幾輪才定案的不變式**（daemon 二進位不重編、位元組原樣晉升）。方案 A 完全不碰這條線；方案 B 必須新增一整條「daemon 現在要編兩種身分」的產線，而這條產線今天在整個出貨系統裡**完全不存在**，等於新增一個新的失敗模式（兩個身分之間漏改、漏測、互踩資料夾），對照 leo 過去在這條出貨線上反覆撞到「兩邊參數各自漂移」「只有一邊被驗到」這類問題（票的敘述裡就有現成的先例：D65 對稱不變式、`daemon-in-bundle-gate.mjs` 的「只在單邊執行是共同盲區」），**在還沒有具體需求驅動之前主動引入這個複雜度是不划算的**。
3. **真的需要「兩個 App 並存」的唯一理由**，通常是「同時要跑 stage 測試、又不想中斷手上的 prod 日常使用」——但 leo 目前的實際使用模式是「stage 建置直接覆蓋著用來測」（票的背景本身就是這樣描述現況），不是「兩個同時開」。如果哪天真的變成後者，那時候再回頭做方案 B，是有真實使用場景驅動的決策，而不是預先蓋一條可能用不到的產線。

## 5. 紅線核對（呼應票面要求，個別標出）

- **不改變 prod 使用者現有的檢查更新行為**：方案 A 的改動對 `version == prod latest` 的分支是「多判斷一次頻道、結果仍然一樣」，不新增步驟、不變慢、不需要額外設定——第 2 節已說明。
- **牽動花錢或需 leo 手動操作的步驟**：方案 A 完全不牽動出貨管線（不碰 `ship.mjs`／D20 開閘規則），是一般 code 變更，走現行 `s/todo → s/doing → s/stage → leo 蓋章 → D20 → prod` 流程即可，沒有需要額外裁決的步驟。方案 B 若日後啟動，**會**牽動 D20（新增一個要出貨的產物身分）與美術資源投入，屆時需個別列出。
