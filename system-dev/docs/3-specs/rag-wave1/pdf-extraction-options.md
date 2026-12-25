# PDF 轉檔可行性比較（tasks t73）— 三案窮舉＋實測

> **這是什麼**：leo 2026-07-27 交辦第②件「PDF 轉檔零件」的**可行性報告，不是施工**。
> 輸出＝三案比較＋推薦＋風險，**等 leo 裁定形狀後才動工**。
> **這不是 SDD**（無 `status:` frontmatter，不進單一活性計數）；同 `p1-spike-report.md`／
> `spike-local-workerd.md` 的定位＝ rag-wave1 底下的 spike 報告。
> 對應任務：頂層 `system-dev/docs/3-specs/daemon-beta/tasks.md` t73。
> 日期：2026-07-27　撰寫：InkStoneCo 總管

---

## 0. 一句話

**推薦第②案（daemon 端本地轉），但把引擎換成 PDFium-via-wazero，不要用純 Go 的 PDF 套件。**
代價＝daemon 二進位 +10.4 MB（壓縮後 +4.6 MB）；換來的是**三種真實 PDF 產生器全數正確、含正體中文**，
而其餘兩案（WASM 零件／雲端 workflow）**今天連 PDF 的位元組都拿不到**。

---

## 1. 先修正題目：現在不是「不能轉」，是兩個獨立的洞

leo 的症狀是「現在無法跑除了文字檔以外」。實查鏈路後，這句話底下其實是**兩個洞**，
不先分開會選錯方案：

| # | 洞 | 證據（檔案:行） | 意義 |
|---|---|---|---|
| **洞 A** | **ingest 端把非 `.md` 全濾掉** | `workflows/rag-ingest.yaml:113`　`function isDoc(p){ return /\.md$/.test(p) }` | PDF **早就被 collector 上傳到 R2 了**，是進 KBDB 前那一關被丟掉。連 `.txt` 也一起被丟（collector 收、ingest 不收）。 |
| **洞 B** | **雲端側拿不到二進位** | ①`registry/components/http_request/main.go:88`　`outBuf := make([]byte, 65536)` ②`.component-builds/http_request/src/index.ts:64`　`const text = await res.text()` ③`cypher-executor/src/lib/wasi-shim.ts:353-355`　host fn 邊界走 `TextDecoder`／`TextEncoder` | 零件↔host 之間**只走 UTF-8 文字**，且**單次回應上限 64 KB**。PDF 是二進位、動輒 MB → **今天的雲端路徑不可能把 PDF 原檔交到任何零件手上**。 |

**collector 那端其實已經準備好了**：`collector/scan.go:21-27` 的 `allowedExt` 早就含
`.pdf`／`.docx`／`.pptx`，會照常算 hash、照常上傳 R2。所以：

> **原檔已經在 R2，缺的只是「誰把它變成文字」以及「在哪一段變」。**

洞 B 是**選案的決定性約束**——它不是「難做」，是「現行框架下做不到」。

---

## 2. 怎麼測的（可重跑）

**環境**：本機 macOS arm64／Go 1.25.1／TinyGo 0.40.1／wasmtime 39.0.1／poppler `pdftotext` 26.03.0。
**測資＝三種不同產生器的真實 PDF**（這是本報告最關鍵的設計——單一測資會給出完全錯誤的結論）：

| 測資 | 產生器 | 代表什麼 |
|---|---|---|
| `en.pdf` / `zh.pdf` | macOS `cupsfilter`（純文字列印） | 最單純的 PDF，含正體中文 |
| `big.pdf` | arXiv 1706.03762v7，15 頁 / 2.2 MB | LaTeX 學術排版，字元逐一定位 |
| `chrome.pdf` | Chrome `--headless --print-to-pdf` | **瀏覽器列印**＝客戶最常見的來源（含中英混排） |

**對照組**＝poppler `pdftotext`（成熟 C++ 參考實作），用來證明「抽不出來是套件的錯，不是 PDF 的錯」。

---

## 3. 品質實測矩陣 ← **本報告最重要的發現**

| 抽取器 | `zh.pdf`（cupsfilter 中文） | `big.pdf`（LaTeX 15 頁） | `chrome.pdf`（瀏覽器列印） |
|---|---|---|---|
| **`ledongthuc/pdf`**（純 Go，唯一能進 WASM 的） | ◐ 抽得到，但 `石`→`⽯`(U+2F6F)、`二`→`⼆`(U+2F06)、`行`→`⾏`(U+2F8F)、`文`→`⽂`(U+2F42) 等**康熙部首變體**（24 個相異漢字中 4 個），搜尋會搜不到 | ◐ 抽得到，但**字間空白全失**：`Providedproperattributionisprovided,Google…` | ❌ **整段亂碼**：`$UFUXQ5$*FKURPHSULQWWHVW*$00$`（子集字型編碼未還原） |
| **PDFium via wazero**（`go-pdfium`，純 Go 執行期、無 CGo） | ✅ `硯石知識庫 PDF 轉檔測試 標記 BETA4482` | ✅ `Provided proper attribution is provided, Google hereby…`（空白正確） | ✅ 中英全對 |
| poppler `pdftotext`（對照組，C++） | ✅ | ✅ | ✅ |

**空白為什麼救不回來**：試過改走 `GetTextByRow()` 用座標補空白——**做不到**。
套件回報的幾何是 `X` 每列固定、`W=0.00`、`FontSize=0.00`（實測輸出），
沒有可用的字寬資訊；且切分點落在字中間（`comple` + `x`），硬接會變 `comple x`。
**這是套件層的缺陷，不是調參數能解的。**

> **結論：真正的風險不在「跑在哪」，而在「用哪顆引擎」。**
> 三個產生器裡純 Go 套件只全對 0 個、部分對 2 個、全錯 1 個——
> 而全錯的那個（瀏覽器列印）正是客戶最可能丟進來的檔。

---

## 4. 體積與速度實測（拿真的 collector 量，不是估的）

用 repo 現行 `collector/`（`CGO_ENABLED=0`）實際編譯三個版本：

| 版本 | mac arm64 | 壓縮後(gz) | windows amd64 | 壓縮後(gz) |
|---|---|---|---|---|
| 現況（無轉檔） | 8,376,786 B | 4,649,952 B | 8,832,000 B | 4,856,946 B |
| ＋`ledongthuc/pdf` | 8,725,810 B（**+0.35 MB**） | 4,805,934 B | 9,189,888 B（+0.36 MB） | 5,013,198 B |
| ＋PDFium(wazero) | 18,804,514 B（**+10.43 MB**） | 9,420,493 B（**+4.77 MB**） | 19,536,384 B（+10.70 MB） | 9,822,724 B |

> ⚠️ 量測陷阱：第一次量只漲 0.35 MB，因為**函式沒被呼叫→ linker 整包 dead-code 掉了**。
> 上表是加 `init()` 讓它從 main 可達後的真數字。

**速度**（PDFium/wazero，含引擎啟動）：1 頁 3–6 ms；**15 頁 / 2.2 MB ＝ 134 ms**。對本用途綽綽有餘。

**跨平台**：`CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build` **兩個版本都成功**，
產出 `PE32+ executable (console) x86-64`。→ **PDFium 這條路不需要 mingw／CGo 工具鏈，
不會加重 t72（Windows 版）的負擔**。（注意：這說的是 collector 本體；fyne 托盤 GUI 仍需 CGo，那是 t72 的另一半。）

---

## 5. 三案比較表

| | **① Arcrun WASM 零件** | **② daemon 端本地轉** ⭐ | **③ 雲端 workflow 轉** |
|---|---|---|---|
| **拿得到 PDF 原檔嗎** | ❌ **今天不行**——host fn 邊界是 UTF-8 文字＋64 KB 上限（洞 B）。要先改框架：加二進位/base64 通道、放大緩衝 | ✅ **檔案就在用戶硬碟上**，daemon 本來就在讀它算 hash | ❌ 同①，`fetch_raw` 走同一顆 `http_request` |
| **能用的引擎** | 只有純 Go 且 TinyGo 編得過的 → 實質只有 `ledongthuc/pdf`（品質見 §3）。PDFium 不可能（wasm 裡不能再跑 wazero；且 blob ~10 MB 遠超零件慣例 `max_size_kb: 2048`） | **不限**。實測 PDFium-via-wazero 純 Go、無 CGo、品質＝Chrome 級 | 同① |
| **技術可行性（實測）** | ◐ **證到一半**：TinyGo 0.40.1 編 `ledongthuc/pdf` **編得過**（1.53 MB 未最佳化），wasmtime 跑**抽得出字、輸出與原生 Go 位元組相同**。**但**這是 `-scheduler=none`（跳過 asyncify）建的；真零件要呼叫 async host fn＝**必須**帶 asyncify，該組合**未驗** | ✅ **全鏈實測通過**（品質、體積、速度、Windows 交叉編譯） | 同①，且多一層框架改動 |
| **體積代價** | 零件 ~1.5 MB（在 2 MB 慣例內），不影響 daemon | **daemon +10.4 MB**（壓縮 +4.8 MB）。現行 zip 21 MB → 約 26 MB | 零件端同① |
| **守「什麼都叫 Arcrun」** | ✅ 最貼合字面 | ◐ **需 leo 認定**——見 §7 | ✅ |
| **上架流程** | 重：`arcrun-components` fork→PR→**人審**→維護者編譯發 registry（README 明列，禁繞道） | 輕：本 repo 改 collector，自己編自己打包 | 中：改 workflow＋可能動框架 |
| **品質天花板** | ◐ 差（§3：瀏覽器列印全錯） | ✅ 好 | ◐ 差（同①） |

---

## 6. 推薦：② daemon 端，引擎用 PDFium-via-wazero

**三個理由，按份量排序：**

1. **①③今天走不通，不是難走**。洞 B 是框架級硬牆（文字通道＋64 KB）。選①③＝先開一張
   「改 Arcrun host fn 二進位通道」的框架級工單，**PDF 這件事被綁在框架排程後面**——
   而 leo 說的是「有客戶等著」。②不需要動框架任何一行。
2. **只有②放得下能用的引擎**。§3 證明純 Go 套件對「瀏覽器列印的 PDF」直接吐亂碼。
   把亂碼寫進 KBDB **比不收更糟**——搜尋搜到垃圾、AI 讀到垃圾，而且用戶看不出來。
3. **順帶對 t72 有利**：轉檔放 daemon 且無 CGo → Windows 交叉編譯照樣一行過（實測 PE32+ 產出）。

**形狀建議**（等裁定後才寫進 tasks）：
- 在 collector 掃到 `.pdf` 時**本地抽文字 → 產生對應的文字內容**，上傳 R2 的是**抽出的文字**；
  原檔 hash 仍作為 `source_hash` 保留追溯（維持 content-addressed 語意）。
- ingest 端 `isDoc` 相應放寬（洞 A），並讓 `.txt` 一併進來——它現在被誤殺。
- **必做的正規化**：抽出的文字一律過 **NFKC**，否則 §3 的康熙部首變體會讓中文搜不到。
  （PDFium 這關已乾淨，但 NFKC 是廉價保險，且對其他來源同樣有效。）

---

## 7. 風險與未驗（誠實界定）

**必須由 leo 裁的一題（品味／鐵律解釋）**
> ②把「轉檔」這個處理放在 daemon（Go），不是 Arcrun 零件（WASM）。
> 我的讀法：daemon 本來就是純 Go stdlib 在用戶機器上讀檔／算 hash／上傳，**它不是 workflow**，
> 「什麼都叫 Arcrun」管的是自動化編排那一層。**但這是鐵律的解釋，不是我能自己定的**——請 leo 裁。

**已驗但有邊界的**
- 三種產生器的實測結論**只涵蓋這三種**。掃描件（影像 PDF）**一定抽不出字**——
  PDFium 不做 OCR。→ 必須有「這個檔沒抽到文字」的**明示訊號**給用戶，不能沿用現在的靜默略過
  （靜默略過正是 leo 這次撞到的病）。加密／密碼保護 PDF **未測**。
- **64 KB 天花板仍在**：即使 daemon 轉好文字，ingest 的 `fetch_raw` 還是那顆 64 KB 的
  `http_request`。實測 15 頁 PDF 抽出 40 KB——**還在線內，但一份 25 頁以上的文件就會爆**。
  這是 `.md` 今天已經存在的舊限制，PDF 只會讓它更快撞到。**建議與 t73 一起處理，否則會出現
  「轉好了卻進不去」的第二種靜默失敗。**
- 授權：`go-pdfium` MIT、`ledongthuc/pdf` BSD（Go Authors）、PDFium 本身 BSD-3-Clause（Google）。
  **商用可行，但正式採用前建議把 PDFium 的授權條款原文再核一次**（我沒逐字讀完 blob 的授權檔）。

**沒驗到的（不宣稱）**
- ①的**完整零件**形態（asyncify＋async host fn ＋ PDF 套件同時存在）**沒驗**。我只證了
  「PDF 套件本身能在 wasm 裡跑」。若 leo 想走①，這是必須先補的一驗。
- 本機**沒裝 binaryen**（`wasm-opt` 缺），TinyGo 的最佳化步驟是用一支**只做複製的替身腳本**跳過的。
  → 1.53 MB 是**體積上界**，真正最佳化後會更小；同時也代表 **arcrun 現行的零件編譯腳本
  （`scripts/local-deploy.sh:199`、`deploy-logic-components.sh:55`）在這台機器上跑不起來**——
  這是順手撞到的、與 t73 無關的環境缺件，另記。
- 未觸碰任何 Cloudflare 帳號、未部署、未 push GitHub（D20）。所有實測都在本機與 scratchpad。

---

## 8. 回一個詞就能往下走

> **PDF 轉檔：我建議放 daemon 端、引擎用 PDFium（純 Go 無 CGo，Windows 也一行編得過），
> 代價是 daemon 從 21 MB 變約 26 MB，換到「瀏覽器列印的 PDF 也抽得對」。
> 回「PDFium」我就寫進 tasks 開工；想省體積回「純Go」（但瀏覽器列印的 PDF 會是亂碼）；
> 想堅持做成 Arcrun 零件回「零件」（那要先補框架的二進位通道，會慢一輪）。**
