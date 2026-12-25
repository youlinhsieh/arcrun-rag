# Windows 版：交叉編譯實測＋下載頁 OS 分流＋SmartScreen 文案（tasks t72）

> **對應任務**：頂層 `system-dev/docs/3-specs/daemon-beta/tasks.md` t72（leo 07-27：「有客戶等著裝」＝最高優先）。
> **這不是 SDD**（無 `status:` frontmatter，不進單一活性計數）。
> 日期：2026-07-27　撰寫：InkStoneCo 總管

---

## 0. 最重要的一件事：**先前的假設是錯的，fyne 在 Mac 上編得出 Windows 版**

任務板上一直寫著「**fyne GUI 沙箱編不了 CGo+GL → 歸屬＝本機/真機**」
（sprint 07-21 cloud-worker 的誠實界定，被沿用成 t72 的歸屬判斷）。

**本機實測推翻了它的一半**：裝一個 `mingw-w64` 就交叉編譯成功，
不需要 Windows 機器、不需要 Docker、不需要 `fyne-cross`。

```
CGO_ENABLED=1 GOOS=windows GOARCH=amd64 CC=x86_64-w64-mingw32-gcc \
  go build -ldflags "-H windowsgui -s -w" -o arcrun-tray.exe .
→ PE32+ executable (GUI) x86-64, for MS Windows   ✅
```

**該修正的說法**：不是「編不出來」，是「**編得出來、但驗不了**」。
編譯是機器的事（Mac 就能做）；**跑起來對不對是真 Windows 機器的事**。這兩件之前被混成一件。

**已交付**：`collector/cmd/arcrun-tray/build-windows.sh`（feat/daemon 分支）——
腳本**實跑通過**，一鍵產出 zip；內含實測基準值與驗法。

---

## 1. 三條路實測比較（為什麼選 mingw）

| 路徑 | 本機實測結果 |
|---|---|
| `CGO_ENABLED=0`（不用 CGo） | ❌ `github.com/go-gl/gl: build constraints exclude all Go files`——fyne 的 GL 綁定沒有 non-cgo 實作 |
| `CGO_ENABLED=1` 但無交叉編譯器 | ❌ 退回 host clang → `unsupported option '-mthreads' for target 'arm64-apple-darwin'` |
| **`mingw-w64`** ⭐ | ✅ **成功**（`brew install mingw-w64`，~1.5 GB，一次性） |
| `fyne-cross`（Docker） | 未試——本機 Docker 有在跑，是可行備案，但要拉 GB 級 image，mingw 已夠 |

> **順帶**：`collector` 本體是純 stdlib，`CGO_ENABLED=0` 就能交叉編譯（Mac/Windows 皆實測過）。
> 只有**托盤 GUI** 需要 mingw。

---

## 2. 體積實測（決定要不要走 jsDelivr 的關鍵數字）

| 產物 | 大小 |
|---|---|
| `arcrun-tray.exe`（未加 `-s -w`） | 40,753,603 B（~40.8 MB） |
| `arcrun-tray.exe`（**加 `-s -w`**） | 23,492,096 B（~23.5 MB） |
| `arcrun-collector.exe`（`-s -w`） | 6,530,048 B（~6.5 MB） |
| **兩者 zip -9 合計** | **13,917,141 B（~13.9 MB）** |

**→ Windows 版 zip 在 jsDelivr 的 20 MB 上限內**（Mac 版 21 MB 超標才被迫走 GitHub raw）。
t72 原本擔心的「zip >20MB 要走 GitHub raw，別再踩一次」——**Windows 版不會踩到**。

> 💡 **附帶建議**：Mac 版的 `build-mac.sh` **沒有加 `-s -w`**。Windows 版光加這兩個 flag 就從
> 40.8 MB 掉到 23.5 MB（省 42%）。**Mac 版很可能也能靠同一招掉到 jsDelivr 線內**，
> 值得試一次（未驗，只是同一原理的合理推論）。

---

## 3. 下載頁 OS 分流（施工圖，可直接照做）

**現況**：寫死 Mac，四個地方。真身＝`matrix/arcrun` repo 的
`console-ui/public/portal/index.html`（commit `d7fab7c` 為準）：

| 行 | 現況 |
|---|---|
| 340 | `<a class="btn3" id="st-daemon-dl" …>下載 Mac 版</a>`（設定頁常駐入口） |
| 675 | 預設網址 `…/daemon/ArcrunRAG-mac-unsigned.zip` |
| 722 | 同上，另一處 `var daemonUrl = cfg.daemonDownload \|\| '…mac-unsigned.zip'` |
| 734 | `'<a href="…" id="sc-daemon">下載 Mac 版</a>'`（安裝清單卡片） |
| 738 | `'封測期由我們直接寄給你安裝檔（Mac 版）；…'` |

**建議做法（一個小函式，四處共用）**：

```js
// 依瀏覽器 UA 判 OS，給對的檔與對的說明。判不出來＝兩個都給，別替用戶猜。
function daemonPick(cfg) {
  var base = (cfg && cfg.daemonBase)
    || 'https://raw.githubusercontent.com/youlinhsieh/arcrun-rag-bundles/main/daemon/';
  var ua = navigator.userAgent || '';
  var isWin = /Windows NT/i.test(ua);
  var isMac = /Macintosh|Mac OS X/i.test(ua) && !/Windows/i.test(ua);
  if (isWin) return { os: 'win', label: '下載 Windows 版',
                      url: base + 'ArcrunRAG-win-unsigned.zip', hint: HINT_WIN };
  if (isMac) return { os: 'mac', label: '下載 Mac 版',
                      url: base + 'ArcrunRAG-mac-unsigned.zip', hint: HINT_MAC };
  return { os: 'unknown', label: '選擇你的版本', url: null, hint: HINT_BOTH };
}
```

**三個注意**：
1. **判不出來時給兩個連結**，不要預設 Mac——現在的寫死就是這個病。
2. `cfg.daemonDownload`（單一網址）語意上已不夠用，建議改成 `cfg.daemonBase`（目錄），
   檔名由 OS 決定；**保留舊 key 相容**免得既有部署壞掉。
3. UA 只用來**排版預設**，頁面上仍要留「不是這個系統？」的另一版連結——UA 會判錯，
   判錯時用戶要有路可走。

---

## 4. SmartScreen 白話指引文案（對應 Mac 的「右鍵→打開」）

> ⚠️ **2026-07-27 前提可能作廢，動工前先看**：leo 當日口述已取得 **Microsoft Store 開發者帳號**
> → 本節「封測期先省下簽章這筆」的前提被推翻，交付形態（裸 zip vs `.msix` vs 買簽章）**待 leo 裁**。
> proposal＝`system-dev/docs/3-specs/pending-changes.md` **P1**（含三條路的代價比較與我的推薦）。
> **裁定前不要照本節文案定稿**；§0–§2 的交叉編譯成果不受影響、仍有效。

### 4.0 「沒簽章到底會怎樣」＝三件事（leo 2026-07-27 夜問）

> ⚠️ **可信度界定**：以下是**規格知識，沒在真 Windows 上看過**。
> 這正是要請第一位 Windows 使用者回報的第 ④ 項。

| # | 現象 | 為什麼危險 |
|---|---|---|
| ① | **SmartScreen 藍色視窗**「Windows 已保護您的電腦…**可能會讓您的電腦處於風險中**」 | **預設只有「不執行」一個按鈕**——「仍要執行」藏在「更多資訊」底下，不點開看不到。**多數非技術用戶到這裡就放棄** |
| ② | **瀏覽器直接砍檔**（Edge/Chrome 顯示「無法安全地下載」並自動刪除） | **比 ① 更早發生**——他可能連檔案都拿不到。要去下載清單按「保留」 |
| ③ | **防毒軟體隔離**（尤其公司電腦的企業防毒） | 未簽章＋零下載信譽的 exe 可能被直接刪，**且不一定通知使用者** |

**根因＝SmartScreen 看的是「信譽」不是「有沒有簽章」**：
| 方案 | 效果 | 代價 |
|---|---|---|
| 不簽（現況 C） | **永遠被擋**（每個新檔案從零信譽開始） | 0 |
| **OV 憑證** | ⚠️ **要累積下載量才慢慢不擋，剛買的頭幾個月照樣擋** | 約 US$200–400/年 |
| **EV 憑證** | **立即不擋** | 更貴＋要實體 USB token |
| **上架 Store（A 案）** | **完全不擋** | 帳號費 leo 已付；但要過審查、daemon 常駐+讀本機資料夾有政策風險 |

🔴 **最容易誤判的一點**：很多人以為「買了憑證就不擋」——**OV 不是**，它要累積信譽。
**要立即見效必須買 EV**。做 B 案採購決定前務必分清 OV/EV，否則會花了錢卻沒解決問題。

**對交付的實際影響**：
- **同事/工程師測試**：不是問題，講一聲就好。
- **非技術客戶**：⚠️ **真風險**。看到「可能會讓您的電腦處於風險中」很可能不敢裝或打電話問。
- ⇒ **C 案要可行，關鍵在「在他下載之前就先講」**——先講＝有心理準備；後講＝他已經被嚇到了。
  故下面的文案必須跟著下載連結一起給，不能等他撞上才解釋。

---

**現行 Mac 文案**（同檔 341 行，維持同一個語氣）：
> 封測版未簽章，第一次請右鍵→打開。裝好第一次開啟時，貼上這個網址＋你的帳號密碼就連上了。

**Windows 版建議文案**（同長度、同語氣、白話、不講「憑證/簽章」的行話）：

> 封測版還沒買微軟的簽章，Windows 第一次會跳藍色視窗擋下來——**點「更多資訊」→「仍要執行」**就好。
> 裝好第一次開啟時，貼上這個網址＋你的帳號密碼就連上了。

**若要更完整的展開版**（放說明頁／寄信給客戶用）：

> **Windows 會擋一下，這是正常的**
> 第一次打開時會跳出藍底的「Windows 已保護您的電腦」。
> 這不是防毒警告，是因為我們還沒跟微軟買程式簽章（封測期先省下這筆）。
> **怎麼過**：點視窗裡的「**更多資訊**」→ 下面會出現「**仍要執行**」→ 按下去就開了。
> 只有第一次要這樣，之後正常打開。
> 如果整個檔案被 Edge／Chrome 直接刪掉，到瀏覽器的下載清單按「保留」再解壓縮。

> ⚠️ 上面的按鈕字樣（「更多資訊」／「仍要執行」）是繁體中文 Windows 的**標準字樣**，
> **但我沒有在真的 Windows 上看過這一版的實際畫面**——請 leo 或第一位 Windows 客戶
> 對一次字樣再定稿。**這是文案，不是驗證過的行為。**

---

## 5. 誠實界定：什麼做完了、什麼沒有

**✅ 這台機器上驗過的**
- mingw 交叉編譯成功，產物是 `PE32+ executable (GUI) x86-64, for MS Windows`
- `build-windows.sh` **實跑通過**，產出 13.9 MB zip
- collector 純 stdlib，`CGO_ENABLED=0` 跨 Mac/Windows 都編得過
- 三條交叉編譯路線的失敗訊息（§1）都是實際跑出來的，不是查來的

**⛔ 沒驗、也不宣稱**
- **Windows 上跑起來對不對**：托盤 icon 會不會出現、選資料夾對話框、supervisor 起子行程、
  中文字型顯示——**全部要真 Windows 機器**。這是 t72 真正的剩餘工作。
- **SmartScreen 實際攔截行為與字樣**（§4 文案待真機對字）
- **OS 分流未動工**：§3 是施工圖，**沒有改 `matrix/arcrun` 任何一行**
  （那是全人共用框架 repo，守職責邊界）。
- 未觸碰 Cloudflare 帳號、未 push GitHub（D20）。
- 本機**新裝了 `mingw-w64`**（brew，~1.5 GB，可 `brew uninstall mingw-w64` 還原）。

**下一步的順序建議**：①leo 或客戶的 Windows 機器跑一次 zip → 確認托盤真的出得來
②同時對 SmartScreen 字樣 ③再做 OS 分流（要等 Windows zip 真的發佈到 bundles repo 才有東西可指）。
