# Arcrun 桌面小幫手（Wails）— 地端 build 說明

> 這份取代了原本 `wails init` 留下的英文樣板 README（那份只寫「用 `wails build`」，
> 而這裡真正的打包線是旁邊那四支腳本，不是裸的 `wails build`）。
>
> 🔴 **為什麼會有這份**（leo 2026-08-24，`inkstone/arcrun-rag#137`）：
> 「daemon 部分要傳給地端做，**或是你做好給它 build**」——採後者。
> 雲端只交**編得起來的 code**，安裝檔（DMG／exe／msix）由地端打，
> 因為那需要 macOS／Windows 環境與簽章，雲端沒有。

---

## 一、一次性前置（每台機器裝一次）

| 需要 | 怎麼裝 | 用來做什麼 |
|---|---|---|
| Go **1.25+** | `brew install go`（`go.mod` 寫 `go 1.25.0`；較舊的 Go 會自己抓 toolchain） | 編 App 與 collector |
| Node 18+ | `brew install node` | 編前端（Vite） |
| Wails CLI v2 | `go install github.com/wailsapp/wails/v2/cmd/wails@v2.13.0` | 打包 |
| mingw-w64 | `brew install mingw-w64` | **只有要打 Windows 版才需要**（WebView2 要 CGo 交叉編譯） |
| cmake、icu4c | `brew install cmake icu4c` ＋ `bash build-msix.sh --setup` | **只有要送 Microsoft Store 才需要** |

> `wails` 裝完記得 `export PATH="$PATH:$(go env GOPATH)/bin"`（四支 build 腳本自己也會補這行）。

## 二、打包：跑既有的腳本，不要自己下 `wails build`

```sh
cd collector/cmd/arcrun-app

./build-mac.sh      # → build/bin/Arcrun.app
./build-dmg.sh      # → dist/Arcrun-<版本>.dmg      （自己會先跑 build-mac.sh）
./build-win.sh      # → dist/Arcrun-<版本>.exe      （在 Mac 上交叉編譯，需 mingw-w64）
./build-msix.sh     # → dist/Arcrun-<版本>.msix     （送 Store 用；不必自購憑證）
```

### Arcrun Stage（測試版小幫手，inkstone/arcrun-rag#135）

同一份原始碼、同一個 commit，加一個參數就打出另一個 App，**可以和正式版同時安裝、同時開**：

```sh
CHANNEL=stage ./build-dmg.sh   # → dist-stage/Arcrun-<版本>.dmg（裡面是 Arcrun Stage.app）
./build-dmg.sh                 # → dist/Arcrun-<版本>.dmg      （今天的 Arcrun，一個位元都不變）
```

| | 正式版 | Arcrun Stage |
|---|---|---|
| App 名稱／bundle id | Arcrun／`com.wails.arcrun-app` | Arcrun Stage／`com.wails.arcrun-app-stage` |
| 資料目錄 | `~/.arcrun-rag` | `~/.arcrun-rag-stage` |
| 檢查更新讀哪 | GitHub bundle manifest | youlin R2 `dist/manifest.json` |
| 首次連線預填 | 空白 | youlin 實例網址 |
| 看得出是 Stage 的地方 | — | App 圖示右下橘色 STAGE、選單列 icon 旁「Stage」、視窗標題、邊欄 logo 旁橘牌 |

身分只在一處定義：`collector/channel/channel.go`（執行檔用）與 `channel-env.sh`（打包腳本用），
`channel_env_test.go` 比對兩邊；stage 座標與 `installer/ship.targets.json` 的 `targets.stage` 由
`channel/channel_test.go` 與 `installer/scripts/channel-coordinates.test.mjs` 比對。
出貨線依登錄簿 `targets.<目標>.daemonDist` 取檔（stage＝`dist-stage`、prod＝`dist`）。
已知限制：兩個 App 若監看**同一個資料夾**，會在那裡的 `.arcrun-rag/` 互寫知識卡——Stage 請監看測試用資料夾。

🔴 **版本號不要手打。** `daemon-version.py --stamp` 會從 `collector/CHANGELOG.md`
最上面那個「下一版（未發佈）」段落戳出版號並補上日期——四支腳本都已經呼叫它。
本次（`#137`）的 changelog 段落已經寫好，所以**這一版打出來會是 `0.18.35`**
（`./daemon-version.py` 唯讀查詢可以先確認）。

🔴 打包前若改過任何 `collector/` 底下的檔，指紋會變 ⇒ 同一個版號不准對應兩份原始碼，
腳本會擋下來並告訴你怎麼辦。那是刻意的閘，不要繞過它。

## 三、交貨前自己先驗（這三支都在本目錄，跑得很快）

```sh
go test ./...                       # 後端（含橋、快照、托盤面板、注入腳本在 node 裡的行為）
bash check-cis.sh                   # CIS 合規（色票／lockup；只剩連線前門那一頁）
bash check-text-budget.sh           # GetState 字串預算
```

> 🔴 inkstone/arcrun-rag#418：視窗**直接載入該帳號的 Portal**（沒有 iframe）。
> `frontend/` 只剩「前門」一頁（`index.html`＋`src/loader.*`）：啟動時決定去哪個網址，
> 沒有連過知識庫或憑證失效時才顯示三欄位連線卡片。以前的帳號列、頁簽、統計、聊天、知識卡畫面
> 與驗證它們的 `check-launcher*`／`check-render`／`check-usage`…都已移除——畫面改由 Portal 負責。
> 小幫手與 Portal 交資料的約定見 inkstone/Arcrun#619 第 3 則（v1）與 `helperbridge.go`／`helperstatus.go`。

### Mac 實機驗收（雲端沒有 macOS，這一步只能在 Mac 上做；#418）

打包：`./build-dmg.sh`（或 `CHANNEL=stage ./build-dmg.sh`），安裝後開啟。逐項確認：

1. Dock 有 Arcrun 圖示（以前沒有）。
2. 視窗左上綠色按鈕 → 進原生全螢幕、獨佔一個桌面；再按退出；全螢幕中按 × 不會留下空桌面。
3. 關窗後選單列圖示仍在；點圖示彈出面板（上傳進度、用量、打開 Arcrun、立即同步、匯出診斷檔、結束）；同步照跑；點 Dock 圖示視窗回來。
4. 視窗內容與瀏覽器打開同一個 Portal；網頁底部狀態列有資料（需 Portal 端 inkstone/Arcrun#619 上線；之前可在視窗的開發者工具用
   `window.__arcrunHelper.onMessage(console.log)` 看到狀態快照）。
5. 連線前門：把 `~/.arcrun-rag/config.json` 暫時改名後開啟 → 看到連線卡片；連好會進 Portal。


## 四、只有在真機上才驗得到的（雲端做不到，地端請補）

雲端這台沒有 GUI、也沒有 WebView，所以下面這些**沒有被驗過**，
打包完請在真機上走一次：

1. `wails dev`（或直接開打好的 `Arcrun.app`）能不能起來、視窗尺寸對不對。
2. 系統匣：Mac 是原生 `NSStatusItem`（`tray_darwin.m`）、Windows 是 `energye/systray`；
   點 icon 開窗、右鍵只有「結束 Arcrun」。
3. **App 分頁＝嵌入的 Portal**（inkstone/arcrun-rag#137，方向 A）：打開某個帳號的「App」分頁，
   要看到那個帳號的 Portal 九宮格（含知識庫、筆記），**不出現登入頁**；
   在 Portal 裡開知識庫、寫一則筆記、開一個 App；首頁釘選的 App 點下去要開到那個 App；
   把這個帳號的憑證弄壞後（或 Portal 回不認），畫面要變成「重新連線」。
   🔴 前提：Portal 那半（inkstone/Arcrun#611）已在該帳號的雲端上線；沒上線時框裡會是一般登入頁。
   WebView（macOS WKWebView／Windows WebView2）對 iframe 的行為（第三方 cookie／localStorage、
   彈出視窗）只有真機驗得到。
4. Windows：WebView2 有沒有裝、SmartScreen 會不會攔、Defender 會不會誤判。

## 五、平台檔案對照（改東西前先看這張）

| 檔 | build tag | 說明 |
|---|---|---|
| `tray_darwin.go` / `tray_darwin.m` | `darwin` | macOS 原生 NSStatusItem |
| `tray_windows.go` | `windows` | Windows systray |
| `tray_other.go` | `!darwin && !windows` | **no-op**。讓 `go build`／`go test` 在 Linux／CI 上跑得起來，對出貨零影響（Linux 不是出貨平台） |
| `dock_darwin.go` / `dock_other.go` | 同上 | Dock icon 隱藏 |

## 六、開發時的即時預覽

```sh
wails dev
```
Vite 熱重載；`http://localhost:34115` 可以用瀏覽器連進去，Go 方法一樣叫得到。
