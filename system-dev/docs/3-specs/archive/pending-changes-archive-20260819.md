# Pending Changes（規格變更緩衝區）

> 規則來源：`SDD-LIFECYCLE.md` 第 3、4 條。
> 規格層變更（核心設計/方向改變）**只有這一條路**：CC 把 change proposal 寫進「待裁決」——
> 變更摘要與觸發原因＋影響分析（現行 SDD 哪些任務作廢/修改/不受影響/尚未完成）——然後**停止**，
> 等使用者明說「confirm」才依第 4 條開新 SDD；沒 confirm 就繼續依現行 SDD 工作。
> 多個 proposal 可並存，由人一次裁決。本檔不是 SDD，不掛 status。

## 待裁決

### P12｜B2 品質標準要補「內容有沒有落地」這一軸，且軟項現在無人接收（2026-08-16，InkStoneCo#44）

**觸發**：2026-08-16 實測——**同一個 220 bytes 的來源檔、同一個模型（workers-ai）、
同一個雲端版本（1.4.46）**，在 geek6688 上萃出四條全部追得回原文，在 youlin 上萃出八條、
其中四條（Windows／macOS／Linux／每 30 天）的關鍵詞在原文**零命中**——
**而那張假卡帶著真實存在的 `source_path`**。leo 這張票的原句是
「我要它真的答得出我問的問題並指出出處，我才敢相信它讀懂了我的東西」，
而實測結果是：**出處在，內容是編的；引用沒有阻止幻覺，反而讓幻覺更可信。**

本票已在 `collector/grounding.go` 落地 **H7（憑空指稱）／H8（宣稱通膨）** 兩個軟項
（純新增、不改任何既有判定，全套測試綠）。**下面三件動到既有硬標準或雲端形狀，
依 D35 ③ 寫成提案停下等 confirm，未自行改。**

#### ① 🔴 H6 的長度上限對薄原稿是反的——**它現在正在把忠實的卡打成照抄**

現規則：卡片字數 ≤ `min(4000, 原稿字數 × 60%)`。
220 字的原稿 ⇒ 上限 **132 字**，而一張規範形卡光機械骨架（frontmatter＋四段＋出處）就三百多字。

**實測（`collector/testdata/grounding/`，三張卡全中）**：

| 卡 | 卡片字數 | H6 上限 | 判定 |
|---|---|---|---|
| geek6688 **忠實**卡 | 469 | 132 | ❌ 誤標「疑似整段照抄」 |
| youlin **編造**卡 | 550 | 132 | ❌ 誤標（真正的病是 H7/H8，不是照抄） |
| 合理改寫（英→中） | 375 | 161 | ❌ 誤標 |
| 合理改寫（中→中換詞） | 349 | 33 | ❌ 誤標 |

⇒ **薄原稿上 H6 對「忠實」與「編造」給出完全相同的判定，等於沒有鑑別力，
而且把每一張卡都染成 `quality: low`——訊號被雜訊淹掉。**

**提案**：長度上限加下限 → `min(4000, max(原稿字數 × 60%, 600))`。
**不會放過真的照抄**：照抄由 8-gram 重疊率抓，那一項與長度無關
（實測：中文卡對英文原稿重疊 0%；逐字照抄仍是高重疊）。

**為什麼是規格層**：H6 是 B2 §1 硬標準之一，且 `TestLintH6LengthCapSoft`／
`TestLintH6OverlapSoft` 兩個既有測試就寫在現行行為上，改了要一併改測試。

#### ② 🔴 軟項現在**沒有出海口**——標了等於沒標

查證（本票複驗，非轉述）：
- `LintResult.SoftMessages()` 在非測試碼只有兩個消費點：
  `direct.go:1208`（**只在擋下時**進錯誤訊息）與 `direct.go:1230`（塞進 `cardBody`）。
- 而 `workflows/rag-ingest-card.local.yaml` 整份**讀了 7 個 input 欄位**
  （`card`／`card_content`／`page_name`／`path`／`library`／`blocks_body`／`triplets_body`），
  `quality`／`quality_warnings` **一個都沒讀**（`grep -c quality` = 0）。

⇒ **軟項不擋下時：雲端收不到、portal 看不到、使用者看不到、daemon 的回報也不顯示。**
⇒ 本票的目標「真的發生時，系統要知道，而不是靜靜寫進去」，**在軟項這條路上目前不成立**。

**提案（三選一，等裁）**：
- **(a) 寫進 `metadata_json`**：`post_block` 的 `metadata_json` 多帶 `quality`／`quality_warnings`
  ——不新增表、不新增寫入路徑，照既有的 KBDB API 牆走。
- **(b) 只落地端**：軟項寫進 `.wiki/manifest.json` 該筆 doc，portal 不變。
- **(c) 兩者都要**：地端可稽核、雲端可篩選。

🔴 **本票沒動這個檔的任何一行**，另有兩個理由：⑦ 的關聯正則修正正排在同一支 yaml 上、
且票上明記「雲端實際部署的那份 `rag_ingest_card` 是不是同一份，沒有人驗過」
——沒對真實例複驗前改它會踩同一個坑。

#### ③ H7 的盲區要不要補（方向題，非急件）

H7 只認**翻譯與改寫都帶不走的錨點**（拉丁專名、兩位數以上的數字）。
本案八條裡它抓到四條的其中四個錨點；**「系統必須記錄使用者操作日誌」「拒絕存取敏感資料」
這種純中文的憑空宣稱，H7 抓不到**（H8 從數量那一軸補到，但那是間接證據）。
真要補只有一條路＝**再過一次 LLM 做逐條回溯**，那是成本／隱私／可靠度的取捨
（又是一次機率性判斷），**屬品味方向，請 leo 裁**。

**影響分析（現行 SDD：`daemon-beta`，唯一 `status: active`）**
- **不受影響**：`t200`–`t217` 全部；萃取路徑、落卡形狀、上雲欄位一律未動。
- **已完成、不需裁決**：H7/H8 檢查本體＋回歸夾具（純新增軟項，既有測試零改動）。
- **等 confirm 才動**：①（改 `lint.go` 的 H6 上限＋兩個既有測試）、②（改 ingest 工作流或 manifest）。
- **等 leo 裁方向**：③。

---

### P11｜重裝/遷移到已有資料的帳號——依 leo 六步旅程重新設計（2026-08-10，改版）

> 🔄 **2026-08-10 二版**：leo 逐字改寫了旅程本身，並親自否掉第一版三處設計
> （安裝過程被遷移拖長／自製 CF 帳號選擇頁／拿 leo 個案當通例）。本節已依二版重寫。
> **提案主體＝旅程本身，設計原則降成註腳**——完整旅程、對照組、被否掉的三處設計全文見
> `system-dev/docs/3-specs/journeys/reinstall-existing-account.md`（頂層 InkStoneCo repo）。
> 本節只寫觸發原因、六步旅程摘要、與影響分析，細節不重寫一次。

**觸發**：leo21c 帳號 2026-08-10 重裝 1.4.29，四處綁定（D1／`CONSOLE_TENANT`／cypher 的 7 個
KV／workflow 寫死的 `owner_id`）被靜默指到新建的空資源，且**登入密碼被靜默丟棄**、
**MCP 認證世代沒跟著換代**（舊版代碼登入 vs 新版 Portal 帳密 OAuth）。leo 兩天內兩個入口
各壞一次：「昨天不能登入 portal，今天不能登入 mcp，**這根本就是一個問題**。」→
「這個遷移整個就不及格，你重新設計。」

**旅程主體（leo 原話，權威版本，六步）**：
1. 重新安裝 Arcrun RAG——**快、不多問、一定成功**，遷移不准拖長這一步
2. 完成後，系統告訴他有舊庫，問要不要回復／視為新安裝——**裝完之後**的獨立步驟，帳號身份
   只在 CF OAuth 那一屏讀，不再問第二次
3. 若要，接上舊庫，過程可見（含 MCP 認證世代跟著換代）
4. 接上有誤，嘗試修復——依賴「前置能力」（見下，獨立票 `#53`）
5. 修不了，**退回步 1 那個已經能用的新系統**，並附一份**給用戶自己的 AI 讀的遷移報告**
   （成功／失敗／差異／建議動作），這是「自動修不了」的正式出口
6. 恢復舊的 Arcrun Apps（終點，接 `mira-modernize.md` 步驟 3 的 App 協定）

**為什麼是規格層、必須停下等 confirm**（D35 ②③）：這牽動安裝流程本身的形狀（裝與遷移拆成
兩個階段）、cypher／kbdb／arcrun-mcp 三處綁定的種子與覆蓋規則、登入憑證的獨立存放位置、
以及一份新的「跨版本相容性記錄」能力——是安裝器的核心行為改變，不是一行 bug fix。

**影響分析（現行 SDD：`daemon-beta`，唯一 `status: active`）**
- **不受影響**：daemon-beta 現有全部 tasks（`t200`–`t217`，收集端/上傳節流/診斷檔等）
  談的是 daemon collector 產品化，與安裝器的帳號判斷／認證存放是不同的層，
  兩者互不依賴、可並行推進。
- **相關但不衝突**：`t207`（安裝驗收改成端到端，`w=8`，daemon-beta 未完成項）——
  它驗的是「daemon 裝完到能用」，本提案驗的是「安裝器裝完到帳號認得出舊資料」，
  範圍不同，**confirm 後開新 SDD 時兩者互不搬移**，各自獨立。
- **尚未完成、待搬移**（confirm 後才動）：本提案本身沒有現成 tasks 可搬——這是新發現的空白，
  confirm 後直接在新 SDD 建 tasks，不是從 daemon-beta 搬。
- **既有相關票**（不是本提案要重複開的，是提案落地後要一併關的症狀單／前置能力）：
  `Leo/arcrun-rag#48`（換人接手接不到舊庫）／`#49`（用戶不該懂 owner_id 才能自救）——
  兩者是本提案通案下的具體症狀，**本提案 confirm 後這兩張票的修法會被本設計統一收斂**，
  不是各修各的。`#53`（前置能力：release 相容性記錄＋可復現遷移鏈）——旅程步 4/5 依賴它，
  **獨立不併入主票**，leo 親自要求分開。

**驗法（走用戶真的會走的那條路，HTTP 200 不算）**：見 journey 卷「端到端驗收步驟」六條——
全新安裝要快、結果頁出現接舊庫的選項、接上過程可見、舊密碼登入查得到舊資料、MCP 走完整個
OAuth、以及刻意製造接不上的情境時**新系統仍可用＋收到 AI 可讀的遷移報告**。

**症狀單（等 leo 撈，非本提案本身）**：`Leo/arcrun-rag#52`（旅程主票，同時涵蓋「Portal 登不進」
與「MCP 連不上」，leo 已認定同根因，不拆兩張）／`#53`（前置能力，獨立）。

### P2｜萃取模型可切換（endpoint／金鑰／模型三件），且要能連地端 ollama（2026-08-07）

**觸發**：leo 08-07——「Gemma4 要可以切換的功能，**這個近期就要示範給客戶看**，
他打開看到 gemma 這麼慢就翻臉了⋯⋯重點是**要能連 ollama，因為用戶地端**。
現在 AI 功能設定這些都不行，例如我輸入 Gemini API Key，但**想切到 Gemini Flash 也不行**。」
封測者 Evan 同日獨立提出同一件事（「Gemma4 展示效果不佳⋯⋯至少有免費的 Mistral」）。

**現況核實（讀碼，非推測）**
- `collector/cmd/arcrun-app/frontend/src/main.js:179-182`：設定畫面**只有兩顆 radio**
  （雲端 AI／Google Gemini）＋一個金鑰欄
- **`llm_model` 在整個前端檔出現 0 次** ⇒ config 結構有 `LLMModel` 欄位、
  **畫面沒開出來** ⇒ 模型寫死 `gemma-4-31b-it`（`extract_gemma.go:26`）
  ⇒ **這就是「輸入 Gemini key 卻切不到 Flash」的根因：能力在，介面沒開**
- `extract_gemma.go:24` `gemmaBaseURL` 是**寫死的常數** ⇒ endpoint 不可換 ⇒ **ollama 接不上**
- 請求格式是 Google 專屬的 `/v1beta/models/{model}:generateContent`

**🔴 我先前的「關鍵設計判斷」是錯的，leo 08-07 當場更正——記在這裡免得再犯**

- ❌ 我寫過：「workflow 跑在 Cloudflare Worker，打不到 `localhost:11434`
  ⇒ 萃取必須留 daemon」
- 🔴 **錯在把「Cloudflare Worker」當成「Arcrun」**。leo 更正三點：
  1. **Arcrun 原本就設計為雲端／地端／邊緣端通用**（邊緣端指無人機那類）
     ——**用 wasm／TinyGo 就是為了這個情境**
  2. **daemon 用 wazero 就能直接跑 arcrun** ＝ 完全 dogfooding 的做法，是要達成的方向
     （現在沒這麼做只是趕時間先上）
     - ✅ **核實：wazero 已經在 daemon 裡了**（`collector/convert_pdf.go` 用它跑 PDFium WASM）
       ⇒ **runtime 已就位**，差的是把 arcrun 執行引擎接上，不是從零長一個
  3. **應該有個零件叫「呼叫 Arcrun Daemon」**，讓雲端工作流能驅動地端
- 🏆 **leo 的產品定位（這條比技術判斷重要，抄下來）**
  > 「這就是 **arcrun 強過 n8n 的地方，連地端都搞定**，n8n 跟地端完全斷開⋯⋯
  > 如果 n8n 用戶要連到本機，就要用 Google Drive、Dropbox 等，
  > 但我們提供一個零件，只要你裝了 Arcrun Daemon，
  > **你可以把你地端跟雲端整成一個工作流**，
  > 所以 **Daemon 是 Arcrun 雲到你的地的 tunnel**，
  > **這是 CF 所有方案沒解決的事，我們解決了。**」
- ⇒ **正解不是「萃取留 daemon」，是「做一個 daemon 零件，讓雲端 workflow 呼叫得到地端」**
- ⚠️ **實作要注意（總管補，非 leo 講的）**：daemon **沒有對外 HTTP server**
  （grep `ListenAndServe` ＝ 0），而且用戶在 NAT 後面
  ⇒ tunnel 必須由 **daemon 主動連出去**（long-poll／WebSocket／佇列），
  雲端不能主動打進來。這是零件設計的第一個約束。

**🎯 AI ＝ endpoint，要做通用的（leo 08-07）**
> 「AI 就是 endpoint，雲端也是、地端也是，**應該是做通用的**。
> 如果他是 Ollama，**我可以讓雲端動作都用地端 Ollama 跑嗎？
> 就是現在全面走 Workers AI，它就是全面走 Ollama？
> 這樣甚至雲端 Arcrun 都能用你地端 AI 了。**」

⇒ 這不是「萃取多一個選項」，是**整個系統的 AI provider 抽象成一個可切換的 endpoint**。

**⏳ 檔期切法（leo 08-07 定）**
> 「如果是難題，**現在可以不處理**，因現在 Arcrun 在做**私雲方案**，
> 如果 Ollama 完全另案處理，就未來開發**地端方案**時做，那時用 **Workerd、SQLite、Ollama**，
> 但**你要思考通用性，現在開發多 AI，到時候不用再多開發一套**。」

⇒ **現在做**：多 AI 切換，**介面與抽象設計成未來能容納 ollama／地端 endpoint**
⇒ **現在不做**：真的接 ollama、daemon 零件、雲端呼叫地端
⇒ **驗收這條的方式**：設計出來之後問一句——
「未來要把 provider 換成地端 ollama，需不需要改抽象層？」**需要＝設計沒過關。**

**🔴 範圍再收斂（leo 08-07 最終裁決，覆蓋下面那版「全系統一把金鑰」）**

> leo 原話：「好的 UX 應該是**要設什麼就在它那裡**，在**地端設 Gemma 切過來就立刻切換**，
> 如果雲端也要用，**點一下開啟 Portal 去雲端設定**。**分開是因為雲端只是 demo 對話，
> 而地端是萃取，可以用更強的模型才對**。」
> 「結論，**地端有對話視窗，雲端沒有也可，不需要花力氣做雲端切換模型，它只是 demo，
> 地端 AI Chat 才是重心**，而**切換模型可同時處理萃取和對話，都在地端切換非常合理**。」

**⇒ 本案的最終範圍＝只做地端，不做雲端切換**
- ✅ **要做**：daemon 的模型切換（網址／金鑰／模型），**同時服務地端萃取 ＋ 地端 AI Chat**
- ❌ **不做**：雲端 `/portal/daemon/extract`、`rag_chat` 的 provider 切換
  - **理由不是做不到，是不值得**：雲端聊天只是 demo；**地端才是重心**
- 🔑 **UX 原則（可推廣到別處）**：**設定要放在它作用的地方**——
  地端的設定在 daemon 裡改、立刻生效；雲端的設定就開 Portal 去改。
  **不要做一個「一鍵同步兩邊」的隱形機制**（那反而讓用戶搞不清楚自己改到哪一邊）
- 🔑 **分開的實質好處**：地端是萃取（吃品質）**可以用更強的模型**；
  雲端是 demo 對話（吃便宜）用內建的就好 ⇒ **兩邊本來就該用不同模型，不是同一把**

**連帶影響 P3／P4**
- **P3（portal chatbot）降級**：仍可改介面，但**不是重心**，不必為它做模型切換
- **P4（進站儀式）的第 4 步改落在 daemon 的 AI Chat**，不是 portal 的
- ⇒ **新的重點項目：daemon 內建 AI Chat 視窗**（原本掛在 P3 底下，現在它是主角）

---

<details><summary>📜 已被上面覆蓋：08-07 稍早那版「全系統一把金鑰」（保留備查，別照做）</summary>

**🔴 範圍更正（leo 08-07 再澄清）：這是「全系統一把金鑰」，不是「daemon 多一個選項」**
> leo 原話：「我是說像 Evan 這種，**現在整套機制雲端本地都走 Workers AI，如果爆了**，
> 他申請 AI Studio 的 API Key，**又可以用 Gemma、Gemini… 等其他 AI 運作整套**，
> **而不是只運作本地 daemon**？因為**原本不用 Workers AI 時，CF 裡的也是用 Gemma**，
> 就是，**他有一個別的 API Key，就整套靠它跑，而不是只跑地端**。」

**現況核實（08-07 讀碼，證明 leo 說的沒錯而且更糟）**
- 雲端有**兩個** AI 使用點，**兩個都綁死 Workers AI**：
  - `matrix/arcrun:cypher-executor/src/routes/portal.ts:785`
    ——`/portal/daemon/extract` **寫死** `@cf/meta/llama-4-scout-17b-16e-instruct`
  - `arcrun-rag:workflows/rag-chat.local.yaml:34` 註解自陳
    ——「生成端由 Gemini `gemma-4-31b-it` **改走 Workers AI**（`workers_ai_chat` recipe，
    **auth: binding**）」
- 地端一個使用點：`collector/extract_gemma.go`（Gemini）／`extract_workersai.go`（Workers AI）
- ⇒ **用戶就算貼了 Gemini 金鑰，也只有地端萃取用得到；雲端聊天照樣走 Workers AI**
  ⇒ **Workers AI 額度一爆，聊天整個掛，換金鑰救不了**
- 🔑 **而正解的寫法我們自己寫過**：`workflows/gemini-generate.yaml` 走
  `http_request` ＋ `{{credential.gemini_api_key}}`，該檔註解白紙黑字寫著
  **「換源＝換 config 裡的 url/credential，不是換引擎」**
  ⇒ **這正是 leo 要的設計，我們寫對過，後來改成 binding 把它綁死了**

**⇒ 提議的規格（範圍從「daemon 設定」擴大到「全系統 AI provider」）**
- **一個設定點，三處遵循**：用戶設一次（**服務網址／金鑰／模型**），
  ① daemon 本地萃取 ② 雲端萃取 `/portal/daemon/extract` ③ 雲端聊天 `rag_chat`
  **全部跟著換**
- **預設仍是 Workers AI（免金鑰）**——「裝完立刻能用」的保證不動
- **貼一把金鑰 ＝ 整套切過去** ⇒ 這同時是**韌性出口**：
  Workers AI 額度爆了、或品質不滿意，一把金鑰救回整個系統（不是只救地端）
- 雲端那兩處改回 `http_request` ＋ `{{credential.…}}` 的寫法
  （照 `gemini-generate.yaml` 既有做法，**不新增第二套**——守 D36 與「外部 API 只有一條一致的路」）
- ⚠️ **`auth: binding` 不能整個拿掉**：免金鑰路要靠它；
  要的是**兩條路並存且可切換**，不是換掉一條

**順帶解掉關 7 的張力**：關 7「聊天免金鑰」與 Evan 要的「多 provider」先前被我當成互斥
——其實是**免金鑰當預設、自帶金鑰當出口**，兩者同一套機制的兩個檔位。

</details>

**daemon 設定畫面（這才是本案要做的本體）**
- 把「AI」從**兩顆 radio** 改成三個欄位：**服務網址（endpoint）／API Key／模型**
- 這一組設定**同時管地端萃取與地端 AI Chat**（leo：「切換模型可同時處理萃取和對話」）
  - 附常用預設清單（ollama 本機／Gemini／OpenAI／Mistral／Groq），選了自動帶入 endpoint
  - 記住輸入過的組合，之後下拉直接切換（Evan 原話：「會幫你記憶輸入資料」）
- 請求格式統一改走 **OpenAI 相容**（`POST {endpoint}/v1/chat/completions`）
  - 一套格式同時吃 ollama／OpenAI／Mistral／Groq；Gemini 也有相容端點
  - ⚠️ **待查證**：Gemini 相容端點的實際路徑與限制（動工前查官方，不拿記憶寫規格）
- 「雲端 AI（免金鑰）」保留為**預設**，不因此拿掉——它是「裝完立刻能用」的保證

**影響分析（對現行 active SDD `daemon-beta`）**
- 🔴 **範圍已擴大到 `matrix/arcrun` 共用框架**（`portal.ts:785` 那個寫死的模型），
  不再只是 arcrun-rag 私有 ⇒ 動工前確認對非 rag 用途無害
- **不受影響**：收卡 `rag_ingest_card`、單檔一卡的契約
- **需修改**：`extract_gemma.go` 整支（baseURL 寫死＋Google 專屬格式）→ 改為可設定＋OpenAI 相容
- **需修改**：`direct.go` config 的 `Extractor` 值域（現為 `workers-ai`／`gemma`），
  以及帳號層覆蓋邏輯（t126）
- **需修改**：daemon 設定畫面（`arcrun-app/frontend/src/main.js`）
- **新增**：預設清單、輸入記憶、連線測試（按一下確認這個 endpoint＋金鑰＋模型真的能用）
- **不變**：**原文不出機**的隱私邊界（走 ollama 時原文連機器都不出，比現在更強）

**⚠️ 檔期風險**：leo 說「近期就要示範給客戶看」，這是**有時間壓力的**。
若要壓縮，最小可交付＝**只開「模型」一個欄位**（解掉 Gemini Flash 切不到），
endpoint／ollama 那半留到第二批——但那樣**不解 ollama 這個主要訴求**，需 leo 裁範圍。

---

### P3｜Portal 的 AI 問答改成真正的 chatbot（右側浮動），且模型「兩個都要」（2026-08-07）

**觸發**：leo 08-07——「現在 Portal 的 chatbot **長得很不像 Chatbot**，改成在右邊 float
可以叫出或固定在右邊⋯⋯**這個用戶已經熟悉，立刻就知道這是 AI 對話框**。」
根本理由（leo）：「**能連 MCP 的 AI 服務只有 claude，要不就是要 OWUI，這種用戶太少了**，
結果辛苦做完無法體驗。」

**現況核實**：`matrix/arcrun:console-ui/public/portal/index.html:280-283`
——AI 問答的實作是**搜尋頁裡一個輸入框＋一顆「問 AI」按鈕**，
無對話串、不浮動、無任何「這是 AI 對話」的視覺線索 ⇒ **leo 的判斷屬實**

**提議的規格**
- 右側浮動面板，可**叫出／固定**；有對話串（記得上一句），不是一問一答就清空
- 模型**兩個都要**（leo 08-07 定，覆蓋先前「免金鑰 vs 自帶金鑰」的二選一提問）：
  - 內建 Workers AI 免金鑰＝預設，「裝完立刻能用」
  - **同時**能接用戶自己的 Gemini／ChatGPT ＝「內建不夠好用時的出路」
- 答案附出處、可回搜尋驗證（保留現行設計哲學）

**影響分析**
- **需修改**：`matrix/arcrun`（共用框架，**慎改**）的 `console-ui/public/portal/index.html`
  ⚠️ 這是**全人共用框架**不是本 repo 私有 ⇒ 動工前要確認改動對非 rag 用途的 portal 無害
- **關聯**：關 7「聊天免金鑰」的產品論述要跟著改（不再是「只有免金鑰」）
- **依賴**：P4 的 welcome 儀式第 4 步落在這個 chatbot 上 ⇒ **P3 沒做，P4 走到第 3 步就斷**

---

### P4｜進站 welcome 儀式：一條旅程，不是一個彈窗（2026-08-07）

**觸發**：leo 08-07——「進站的 welcome 儀式，要有規劃，**就是個旅程，表示他裝好了，
不然裝好後傻住**。」封測者 Oscar 同日獨立提出同一件事
（「裝完要幹什麼？這是一般用戶的疑惑」）。

**為什麼是規格層不是文案**：CP 成功標準寫的是
「一個沒聽過我們的人，從看到 demo 到**用自己的 AI 問到自己丟的檔**」——
Oscar 裝完了卻沒有任何東西告訴他下一步 ⇒ **成功標準的最後一段沒有載體**。

**leo 08-07 補的定調：儀式 ＝ wow factor，不是教學**
> 「儀式是 **wow factor**，**跳出「裝好了」**，告訴他**現在去哪裡丟個資料**，
> 要不然**我們提供幾個 demo 文件**，他**旅程完畢就可以刪除**，
> 最終是他可以在 **portal、daemon 的 chatbot** 問到正確內容。」

**提議的旅程（五步，前四步是必經）**
1. **跳出「裝好了」**——明確的完成宣告，不是靜靜跳回桌面
2. **告訴他去哪裡丟資料**——**我們附幾個 demo 文件**（不要求他自己想拿什麼試）
3. **看，它變成知識卡了**——讓他**親眼看到那張卡**
4. **現在問問看**——在 **portal 或 daemon 的 chatbot** 當場問到剛丟的內容
   ⇒ 🔑 **這一步是 wow factor 的落點**
5. **旅程完畢可以刪掉 demo 文件**——留一個乾淨的起點給他自己的資料
   （leo 明講「他旅程完畢就可以刪除」⇒ demo 檔要**可一鍵移除且不留殘骸**）

**影響分析**
- **依賴 P3**：第 4 步是 wow factor 的落點，**沒有 chatbot 就斷在第 3 步**
- **新增**：demo 文件本體（幾份、什麼內容、放哪）＋**一鍵刪除且不留殘骸**
  ⚠️ 呼應 principles「不要把開發者的東西塞進使用者空間」（leo 08-06 立）
  ——demo 檔進了用戶資料夾就是我們的東西塞在他家，**必須能乾淨拿走**
- **需修改**：daemon 首次啟動流程／portal 首次進站
- **關聯 CP**：這是關 9 之後的「第五關」——現行 CP 沒有這一關，
  ⇒ confirm 後要在 `rag-beta.md` 補一關（用戶旅程的最後一段）
- **不變**：不新增用戶要理解的內部概念（旅程本身就是為了消除那個負擔）

---

### P5｜檢修孔：不打擾用戶也能查到問題（2026-08-07，規劃先行、實作可延後）

**觸發**：leo 08-07——「你要考慮**越來越多非技術用戶**，所以要有**他什麼都不做我就可以幫他查到問題**的能力，
就像他的系統要有一些**檢修孔**，我需要時可以去打開修理，**但在他同意之下**。
你現在可以不做，但**不可以不規劃**。」

**已驗證的雛型（08-07 總管實跑，證明這條路可行）**
匿名讀 Oscar 的公開端點，**他一根手指都沒動**，一次查出四件事：
UI／cypher 版本（`/__version`、`/health` 皆 1.4.16）、apiBase 指向、
`/portal/daemon/extract` route 在不在、AI binding 通不通（回 200 且真的萃出卡）。

**提議的規格：分兩層**
- **免授權層**（不含任何用戶內容，任何人拿網址就讀得到）
  - 版本（UI／cypher／daemon）、管線健康（embedding 生不生得出來）、
    卡數統計、最近失敗次數
  - ⚠️ 設計紅線：**一個字的用戶內容都不能出現在這層**
- **同意後才交**（用戶按一下）
  - 完整執行紀錄、失敗原因、`app.log`
  - 需要明確的同意介面與「交了什麼」的清單（讓他看得到自己交出什麼）

**影響分析**
- **前置**：`ANALYTICS_KV` 搬 D1（CP 關 2 的 2.1）——執行紀錄要查得到，這層才有東西可交
- **關聯 P6**：閉環量測需要同一批資料

---

### P6｜閉環量測：把「報名／裝完／在用／卡在哪」分開量（2026-08-07）

**觸發**：leo 08-07——「後面要做閉環讓我們知道**推廣狀況，沒有過程如何分析**。」

**現況核實（08-07 實查 uncle6 landing `SIGNUPS` KV）**
- `email:` 前綴共 **19 筆**；扣掉 8 筆 `@example.com` 測試、`support@arcrun.dev`、
  leo 3 個 gmail、uncle6、youlin、geek6688 ⇒ **真正外部人約 3 位**（Evan／Oscar／Ted）
- 🔴 **只有「報名」有記**——裝完幾個、在用幾個、卡在哪一關**全部沒量**
- ⇒ **最該知道的數字（多少人裝到一半放棄、卡在哪一步）現在是零可見度**

**提議的規格**：四個分開的數字＋漏斗
報名 → 開始安裝 → 安裝完成 → 丟了第一個檔 → 搜到第一次 → 問了第一次
⇒ 每一段的流失率就是「卡在哪一關」的答案

**影響分析**
- **依賴 P5 的免授權層**（那層本來就要回報「這個實例活到哪一步」）
- ⚠️ **隱私邊界要先定**：漏斗只記「有沒有跨過這一步」，**不記內容、不記檔名**
- **不變**：守「不輪詢」紅線——量測走實例主動回報或人發起的 refresh，不掛排程掃全部實例

---

### P7｜執行紀錄 ＝ 稽核資料（完整內容・保留期可設定・企業可付費永久）（2026-08-07）


> ✅ **2026-08-08 leo 裁決：通過，要完成。**（原話：「P7/ P8 要完成」）
> 依 D35，本 proposal 自此離開「待裁決」，實作照下方規格走；
> 規格若在實作中需要再變更，另寫新 proposal，不得就地改這份。
**觸發**：leo 08-07——
> 「**n8n 會把每一個 executions 都記錄下來，不是寫一筆，是完整記錄它讀了什麼吐出什麼**，
> 一方面**企業需要稽核**，另一方面**它的計費是用 executions 計算**。
> 所以寫在 KV 要**揮發性**是不對的，我可以寫在 D1，**預設可以永久保存**，
> 但我設定**每 3 個月把超過的刪掉**，從企業審計角度，**他應該可以設定**，
> **我願意花很多錢保存，不要刪除**，所以**寫在 KV 是錯的**。」

**🔑 這條把「搬 D1」的理由整個換掉（比我原本的理由根本）**
- 我原本的理由＝**省額度**（KV 1,000／日 vs D1 100,000／日）
- leo 的理由＝**資料性質**：執行紀錄是**稽核資料**，
  稽核資料**不能放在會過期、會被額度打斷的地方**
- ⇒ 就算 KV 額度無限，**放 KV 還是錯的**
- 📌 這其實是 leo **2026-06-29 就立過的三層鐵律**（`decisions-summary`：KV ＝暫存、
  非長期真相源）**第二次被違反**——上次違反的是 credential，這次是稽核紀錄
  ⇒ 判準補丁已入 `INDEX.md:61`＋`mistakes.md`：**看會不會累積，不看 binding 名字**

**🔴 更正（leo 08-07 當天稍後）：不要對齊 n8n 的記錄量，要少記**
> 「**我不是 n8n，他靠 Execution 計費，我不是**，所以我要記的應該沒它這麼多，
> **你思考少記錄一點**，因為對 n8n 來說，它的付費版用 executions 當計費單位，
> 也就是 **executions 這筆 log 就是他的貨**，但**我真的只是記錄用來統計**。」

- ❌ 我上一版寫「對齊 n8n、完整記錄每個節點的 in／out」——**錯了**
- 🔑 **判準：那筆 log 是不是你的貨？**
  - n8n：**是**（用 executions 計費）⇒ 必須記完整，那是計費憑據
  - 我們：**不是**（只用來統計與診斷）⇒ **記到夠統計、夠診斷就停**
- ✅ **順帶解掉一個張力**：我上一版擔心「完整記 in／out 會讓 D1 變成新的短板」
  ——**少記就沒這個問題**，P7 與 P8 不再互相拉扯

**提議的欄位（記最少夠用的）**
- **一定要**：時間、workflow 名、verdict、duration、**錯誤訊息**
- **要**：**處理的是哪一個檔**（page_name／path）
  ——用戶問「哪些檔沒進去」時要答得出來，這是檢修孔的核心用途
- **不記**：每個節點完整的輸入／輸出（那是 n8n 的貨，不是我們的）
- **不對稱**：**失敗時多記一點**（錯誤上下文足以診斷），**成功時記最少**
  ⇒ 正常運作幾乎不長資料，出事時證據夠用

**提議的規格**
- **儲存**：D1（不是 KV），**預設永久保存**
- **保留期可設定**：預設每 3 個月清超期的；**企業用戶可設為不刪**
  （leo：「我願意花很多錢保存」⇒ 這是**付費理由**不是成本負擔）
- **內容**：見上方「提議的欄位」——**少記**，並設單筆大小上限與截斷策略
- **計費關聯**：n8n 用 executions 計費 ⇒ 這張表同時是**未來計費的依據**
  ⚠️ 但**現階段不做計費**，只要資料結構別把未來計費堵死

**影響分析**
- **需修改**：`matrix/arcrun:cypher-executor/src/actions/execution-logger.ts`
  （⚠️ **全人共用框架**，慎改）＋新增 D1 migration
- **需修改**：讀取端 `portal-data.ts:566`（現在從 KV list）、
  MCP 的 `list_recent_executions`／`get_execution_trace`
- **關聯 P5 檢修孔**：這張表就是「同意後才交」那層要交的東西
- **關聯 CP 關 2 的 2.1**：2.1（搬 D1）是**修缺陷**、照排 CP 不等 confirm；
  **本 P7（完整內容＋保留期＋稽核定位）是規格層，等 confirm**
  ⇒ 兩者不衝突：**2.1 先把家搬對，P7 再把內容補完整**
- ✅ **容量不再是風險**（因為改成少記）：每次執行約 1 row，
  對照 D1 免費 100,000 rows／日 ⇒ 不會變成新的短板

---

### P8｜短板齊平：免費層要「均勻耐用」，不能有早夭的板（2026-08-07）


> ✅ **2026-08-08 leo 裁決：通過，要完成。**（原話：「P7/ P8 要完成」）
> 依 D35，本 proposal 自此離開「待裁決」，實作照下方規格走；
> 規格若在實作中需要再變更，另寫新 proposal，不得就地改這份。
**觸發**：leo 08-07 的調校車論——
> 「現在我們不是在造車，**是在調校車**。我可以去宣傳『CF 每天免費 10 萬次』，
> 結果被 **KV 1000 次**搞掛了，這表示**這台車馬力很強，但跑 2 圈轉向系統就掛了，
> 結果永遠死在最短的短板**。」
> 「我要讓它平常開都沒問題、甚至爬山都可以，**但用了很久它掛了，它覺得很划算了，應該付費**，
> 就像 **Toyota**。而 **Peugeot** 就是跑很快，但跑不久引擎腳斷，要花上萬，
> **這種毛病沒有優化，就永遠是個缺憾。**」

**🔴 盤點結果（總管 08-07 依官方數字算，全文見頂層 `agent-memory §3.8.2`）**
換算成同一個單位「**一天能處理幾個檔**」：

- **雲端 AI（免金鑰）路**：Workers AI **10,000 neurons／日** ÷ 每檔約 95 neurons
  （`llama-4-scout` 24,545／M in ＋ 77,273／M out）⇒ 🔴 **約 105 個檔／日 ＝ 最短的板**
- **自帶 Gemini 金鑰路**：LLM 不吃 CF ⇒ 短板＝KV write 1,000／日 ⇒ **約 1,000 個檔／日**
- D1 rows 100,000／日 ÷ 每檔約 10 rows ⇒ **約 10,000 個檔／日**
- Worker requests 100,000／日 ⇒ **約 20,000-30,000 個檔／日**

**這張表當場對上兩個封測者**
- Evan 走 Gemini ⇒ 短板 KV 1,000 ⇒ 實測 **1,070 爆掉**，吻合
- Oscar 走雲端 AI、47 檔 ⇒ 還沒到 105 ⇒ 沒爆，吻合
  ⚠️ **預言：Oscar 再丟約 60 個檔就會撞 Workers AI 額度**

**🔴 最刺的一條**：我們**主推的「免金鑰」路，天花板只有 105 檔／日**，
**比叫用戶自己去申請 Gemini 金鑰還低 10 倍。主推的那條反而最早掛。**
⇒ 而且 **CP 關 2 的 2.1（搬 D1）對這條路完全沒幫助**——它解的是 KV，
免金鑰路的短板是 neurons。

**🔴 目標值由 leo 08-07 定調——不是「試用版」，是「社群版」**
> 「n8n 會被很多人用，其中一件就是，雖然他有企業版，**但社群版就很好用**，
> **如果社群版用用就掛了，逼你用企業版，那它一定不會紅。**
> 很多人有**幾千篇筆記**，**光是個人使用就不能是 8 篇掛掉。**」

⇒ **這覆蓋我原本寫的「用了很多、值得付費才撞牆」**——太寬鬆了。
正確的線是：**個人使用（幾千篇筆記）根本不該撞牆；撞牆的應該是超出個人規模的用法。**

**用「個人 3,000 篇筆記初次匯入」當基準線試算**
- 免金鑰路（**105 檔／日**）⇒ **29 天** ❌ 荒謬
- 自帶 Gemini 金鑰（現況 KV 卡在 1,000／日）⇒ **3 天** ◐ 勉強
- 自帶 Gemini ＋ 搬 D1 後（10,000／日）⇒ **當天跑完** ✅
- 🔴 **免金鑰路要當天跑完需要 3,000 檔／日 ＝ 約 285,000 neurons，
  但免費層只有 10,000 ⇒ 差 28 倍**
  - 換 `granite-4.0-h-micro`（input 便宜 16 倍）粗估可到**千級**，
    **仍不足**，且**品質未實測**
- ⇒ **誠實結論：免金鑰路在 CF 免費層上，物理上撐不起「幾千篇筆記」的初次匯入。**
  這不是調校問題，是**額度天花板本身就不夠**。

**🔑 所以 ollama 不是「多一個選項」，是這個短板的結構解**
- 用戶自己電腦跑 ollama ⇒ **不吃任何雲端額度** ⇒ 幾千篇筆記可以整批跑完
- ⇒ 這**直接接上 leo 講的「地端方案」（Workerd＋SQLite＋Ollama）與 D37 daemon tunnel**
- ⇒ **P2（多 AI 切換）與 P8 是同一件事的兩半**：
  P2 給用戶接 ollama 的路，P8 說明為什麼非接不可
- ⚠️ 但**初次匯入 vs 日常增量要分開看**：
  日常一天新增十幾篇，免金鑰路（105／日）**綽綽有餘**；
  **卡的是「第一次把既有筆記全丟進來」那一刻**——而那正是用戶對產品的第一印象

**提議的規格：把「一天能處理幾個檔」當成一個要守的產品數字**
- 目標值：**個人規模（數千篇）初次匯入不撞牆**，日常增量遠低於此
- 選定一個目標值後，**所有資源都要撐得住它**
- 免金鑰路要達標的候選做法（擇一或並用，**需實測品質才能定**）
  - 換便宜模型：`@cf/ibm-granite/granite-4.0-h-micro` ＝1,542 neurons／M in，
    **比 scout 便宜 16 倍** ⇒ 可拉到千級
    ⚠️ **但萃取品質要實測**——Evan 抱怨「Gemma4 展示效果不佳」就是同一類問題
  - 或維持品質，**老實標示**「免費版一天約 100 份，要更多請升級（$5/月）」
- **撞牆時的體驗**（這才是 Toyota 與 Peugeot 的差別）：
  降速而非失敗、說人話、告訴他還剩多少／幾點恢復／升級能得到什麼

**驗收判準（leo 的話翻成可執行的）**
> **免費版是「社群版」不是「試用版」——個人使用（幾千篇筆記）不該撞牆。
> 所有免費層資源換算成同一單位（幾個檔），最短的板要拉到跟其他齊平——
> 不齊平就是缺憾，不是取捨。**
> 撞牆時機只能是「明顯超出個人規模」，且撞牆體驗要是降速＋說人話，不是失敗。

**🎁 撞牆體驗：把「掛了」變成「成就 ＋ 出口」（leo 08-07 定，三句話）**
> 「WorkersAI **已經幫你跑了 100 個檔了**，如果掛了，告訴你**可以考慮用其他模型或付費 CF**，
> 這是『**Arcrun 已經做了很多了**』，而且**給我一個出口**，
> **如果你不花錢，明天會再給你**。」

訊息骨架（三句缺一不可）：
- **① 成就**：「今天已經幫你整理了 **100 份**」——先講做到了什麼，不是先講失敗
- **② 出口**：「可以換一個模型，或升級 Cloudflare（$5／月）」——**給選擇，不是死路**
- **③ 保證**：「**不花錢也沒關係，明天早上 8 點額度會自動恢復，會接著跑**」
  - ⚠️ 時間要講對：CF 免費額度 **UTC 午夜**重置 ＝ **台灣時間早上 8:00**
  - ⚠️ 「會接著跑」是承諾 ⇒ **必須真的接著跑**（斷點續傳，不是要用戶重丟）

**📥 大批量的消化策略：新的優先，舊的背景慢慢掃（leo 08-07 定）**
> 「如果他有幾千筆，第一次會說**你有 5000 筆**，**第一天 xxx 筆，慢慢消化**，
> 但**新的筆記會很快入帳**，策略，**先把近期的搞定，再慢慢去掃舊的**。」

- **兩條佇列，優先級不同**
  - **高優先＝新增／修改的檔**：即時處理，**用戶剛寫的東西馬上查得到**
  - **低優先＝初次匯入的存量**：背景慢慢消化，用剩下的額度
- **額度優先留給高優先佇列** ⇒ **存量沒掃完不影響日常使用**
- **開場就講清楚節奏**（不要讓他猜）：
  「找到 **5,000 份**，今天會先整理 **N 份**，之後每天繼續；
  **你新寫的筆記會優先、馬上就能查到**」
- 🔑 **為什麼這條這麼關鍵**：它把「額度不夠」從**產品缺陷**變成**合理的消化節奏**，
  而且**保護了最有價值的那個體驗**——剛寫的東西馬上查得到
- ⚠️ 需要：進度可見（還剩幾份／預計幾天）＋斷點續傳＋重開機不從頭來

**影響分析**
- **需要一份「額度預算表」**當成規格文件（每個功能吃哪些資源、每次吃多少）
- **關聯 P7**：完整執行紀錄會**增加 D1 消耗**，可能把 D1 那塊板變短 ⇒ **兩案要一起算**
- **關聯 P2**：多 AI 切換讓用戶能自帶金鑰繞開 neurons 天花板 ⇒ **P2 也是短板解法之一**
- **不變**：不為了省額度犧牲萃取品質而不告訴用戶——**要換小模型就要實測並講清楚**

---

### P9｜物理隔離 KBDB：拿掉 cypher-executor 的 D1 binding（2026-08-07）🔴 leo 指定方向

**觸發**：leo 08-07 連問三次，一次比一次根本——
> 「確認執行記錄在 D1 是**用 template 不是建表**？」
> 「**KBDB 本來就只能用 API，如果他用 SQL 就是錯，現在居然還能建表，如何鎖住？**」
> 「**最簡單的方法是像 supabase 那樣，限制 subagent 被層層套住完全碰不到表，物理隔離。**
> 現在我已經把它做成 API，你還是要它去建表，那就把權限設定成**禁止寫入**，
> **Subagent 沒有 D1 寫入權限，但可以呼叫 API**？」

**🔑 這條的價值：hook 是「把紀律機械化」，物理隔離是「沒有那個物件可用」**
——前者可繞、有偽陰；後者寫了也編不過。leo 要的是後者。

**現況核實（08-07 讀碼，證明牆早就立了、只是被繞過）**
- ✅ **API 牆真的存在**：`cypher-executor/src/routes/kbdb-proxy.ts` 檔頭白紙黑字——
  「本檔是 proxy，純轉發到 KBDB 基本盤 HTTP API，**無業務邏輯、不寫 SQL、不建表、不直連 D1**」
  「**KBDB 鐵律（leo 2026-06-14）：只暴露 template/record/query/search，不開建表/SQL**」
- 🔴 **但旁邊有三個 D1 binding 直接繞過去**
  - `cypher-executor` `CREDENTIALS_DB` → `database_name = arcrun-kbdb`
  - `cypher-executor` `ANALYTICS_DB` → `arcrun-kbdb`（同一顆，08-07 這批新加的）
  - `kbdb` worker 的 `DB` → `arcrun-kbdb`（**這個合法，kbdb 就是那面牆本身**）
- ⇒ **同一個 repo 裡，一個檔守著牆，另外幾個檔從旁邊繞過去**
- 實際在繞的位置：`credentials.ts:64,207,275,278,302,317`／`auth-dispatcher.ts:66`／
  `portal.ts:1173`／`execution-logger.ts:88,133`／`portal-data.ts:566`／`executions.ts:168`

**❌ 先回答 leo 問的「設成禁止寫入」——Cloudflare 做不到**
- 官方查證（`developers.cloudflare.com/d1/worker-api/`）：**D1 binding 沒有唯讀模式，
  也沒有 per-binding 權限**。只能**全有或全無**。
- ⇒ **物理隔離的唯一做法＝把 binding 拿掉**。有 binding 就能下任意 SQL，包含 DDL。

**提議的規格：一顆 D1 只有一個 Worker 綁得到**
- **只有 `kbdb` worker 綁 `arcrun-kbdb`**（它是牆本身）
- **`cypher-executor` 兩個 binding 全部拿掉** ⇒ 執行期物理上碰不到那顆 D1
- 它要資料 → 走 kbdb 的 HTTP API（`kbdb-proxy.ts` 已經有現成慣例）
  或 **Service Binding**（worker→worker，不走公網；本 repo 已有六個 `[[services]]` 前例）
- ✅ **`CREDENTIALS_DB` 子題：leo 2026-08-07 已裁 ＝ 選 A**
  - leo 原話：「**A，你建一顆新的 D1，以後就會偷偷溜去那裡建表。**」
  - 🔑 **這個理由比我的推薦更尖銳，抄下來當判準**：
    > **任何「另闢一條路」的解法，都會變成未來的逃生門。**
    > 開一顆新 D1 不是隔離，是**多發一把鑰匙**——今天說好只放 credential，
    > 明天就會有人「順手」把別的東西也放進去，而且完全合規。
  - ⇒ **A（credential 目錄走 kbdb API，用 template + record）是唯一選項**，
    B（另開一顆 D1）**作廢，不要再提**
  - ⚠️ 與 D36 不衝突：值仍住 Workers Secrets、目錄仍只存 `secret_ref`，
    **只是把「怎麼存取目錄」從直接 SQL 換成透過牆**

- 🔴 **實查結果：確實有一張違規的新表（leo 08-07 問「現在有建新表？全部搬」的答案）**
  ```
  kbdb/migrations/0001_base.sql            → entries / templates / entry_values   ← 三張核心表
  kbdb/migrations/0002_credentials.sql     → credentials                          ← 🔴 第四張，違規
  kbdb/migrations/0003_library_map.sql     → 零建表，只 seed 一列 template         ← ✅ 正確範例
  kbdb/migrations/0004_execution_log_...   → 零建表，只 seed 一列 template         ← ✅ 正確範例
  ```
  - `0002` 的註解自陳「同一顆 D1（與 KBDB base 共用 arcrun-kbdb），**不新建第二顆**」
    ⇒ 當時**避開了「開新 D1」（對），卻改成在 KBDB 裡加表（錯）**
    ——正好是 leo 說的那條逃生門的另一種形態
  - ⇒ **要搬的就是這一張**：`credentials` 表 → 改成 template + record
  - ✅ **現成的搬法範本就在同一個目錄**：`0003_library_map.sql`（同樣是「新資料類型」的需求，
    零 CREATE TABLE，只 `INSERT OR IGNORE INTO templates` 一列）

**三層防護的分工（L0 是這一案，L1/L2 已於 08-07 當天裝上）**
- **L0 物理（本案）**：拿掉 binding ⇒ **寫了也沒有那個物件，編不過**
- **L1 開發期權限**（✅ 已裝，**雙向實測過**）：頂層 `.claude/settings.json` 的 `permissions.deny`
  擋住對 `cypher-executor/wrangler.toml` 與 `kbdb/wrangler.toml` 的 Edit/Write
  ⇒ **subagent 不能自己把 binding 加回來**
  ```
  Edit cypher-executor/wrangler.toml   → 「File is in a directory that is denied
                                           by your permission settings」  ← 擋住
  Edit cypher-executor/src/<不存在的檔> → 「File does not exist」          ← 放行
  ```
  ⇒ 第二個測試證明**沒有過度封鎖**：同目錄下的正常開發不受影響，只鎖那兩個 `wrangler.toml`
- **L2 機械閘**（✅ 已裝，**兩個分支都雙向驗過**）：`.claude/hooks/kbdb-api-wall-guard.sh`
  - **Write/Edit 分支**：擋 DDL／對 KBDB binding 下 `.prepare/.exec/.batch`／
    新增 `arcrun-kbdb` binding
  - **Bash 分支**（leo 08-07 第 1 條「封鎖**所有**寫表的路」補的）：
    擋 `wrangler d1 execute … arcrun-kbdb`——**只擋寫檔是不夠的，命令列一樣建得出表**
  - 實測 6 項：正向 2 擋（建表命令／任何對 arcrun-kbdb 的 execute）；
    反向 4 放行（別顆 D1／一般 Bash／`kbdb-sql-ok` 豁免／Write 分支回歸仍擋）
- ⇒ **L0 沒做之前，L1+L2 是目前唯一的防線**，但它們擋的是「寫」不是「能」

**影響分析**
- 🔴 **動的是 `matrix/arcrun` 全人共用框架**，且牽涉 credential 存取路徑 ⇒ **要 leo 裁**
- **需修改**：上面列的 12 處直接 SQL；`wrangler.toml` 兩個 binding
- **需驗證**：self-hosted 安裝器注入 D1 id 的那條路（`cli/src/lib/deploy.ts`）跟著改
- **風險**：credential 讀寫改走 API 會多一跳；要量測延遲是否可接受
- **不變**：D36 金鑰鐵律（值在 Workers Secrets、目錄只存 ref）不受影響，只換存取路徑

---

### P10｜stage 與 prod 真正分離（2026-08-07）🔴 leo 提，且已有污染實證

**觸發**：leo 08-07——
> 「**不能每次放行直接放到 prod**，前次有 stage，但**看起來跟 prod 很像**⋯⋯
> prod、stage 的網址應該不同，**後面機制都 2 套**，就算從 gitea 和 github 拉也要是獨立的⋯⋯
> **整套 stage 要分離，做到嗎？因為我上次看到的 stage 前端似乎完全沒有分離。**」

**⇒ leo 的印象是對的。實查盤點（08-07 總管親跑）**

- 安裝器 worker 名：prod `arcrun-installer`／stage `arcrun-rag-installer-staging` — ✅ 分離
- 安裝器 KV：`2ff9a845…`／`750c23fa…` — ✅ 分離（且互設唯讀 peer）
- 安裝器**網址**：prod `install.arcrun.dev`（custom domain）／
  stage **只有 `…-staging.uncle6-me.workers.dev` 預設網域** — ◐
- bundle 來源：prod jsDelivr(GitHub)／stage Gitea — ◐ 分離了，**但系統不同**（見下）
- 🔴 **設定方式：prod 寫死在 `worker.js:49,69` 的常數，stage 走 `[env.staging.vars]`**
  ⇒ **同一件事兩套機制，必然漂移**（同 leo 07-29 立金鑰鐵律時的病）
  ⇒ 副作用：**prod 換 bundle 要改程式碼**（CP 記的「換釘子」動作）
- 🔴 **landing 前端：`landing/wrangler.toml` 只有 `name = "arcrun-landing"`，沒有任何 env**
  ⇒ **完全沒有 staging**
- 🔴 **報名名單 KV `SIGNUPS ab7b1520…` 只有一顆，prod／stage 共用**

**🔴 污染實證（不是推論，是今天數用戶數時撞到的）**
- stage 的設定寫著 `LANDING_BASE = "https://rag.arcrun.dev"` ⇒ **stage 直接打 prod 的前端**
- ⇒ stage 測試的辨識碼申請與報名**全部寫進 prod 的 `SIGNUPS`**
- ⇒ 08-07 實查：prod 報名 **19 筆裡有 8 筆 `@example.com`**
  ⇒ **我們的用戶數字已經被自己的測試污染，而且今天才被看見**

**📊 bundle 來源的量測（08-07 總管實跑，這組數字推翻了總管原本的推薦）**
```
Gitea raw   HTTP 200  17,193 bytes  cache-control: public, max-age=21600
            **無任何 CDN 標頭**（無 cf-cache-status／無 age／無 server: cloudflare）
            三次取用 0.389s / 0.223s / 0.393s ← 沒有快取加速，直打源站
jsDelivr    HTTP 200   4,947 bytes  cache-control: max-age=31536000, immutable
            x-cache: MISS,MISS  age: 62803  server: cloudflare ← 多層 CDN
            三次取用 0.035s / 0.037s / 0.031s
```
- ⇒ **Gitea raw 沒有 CDN，是單點源站，比 jsDelivr 慢 7-10 倍**
- ⇒ ❌ **總管原本傾向的「prod 也改走 Gitea」不成立**——單點掛掉＝所有人裝不了

**提議：四件，前三件是修缺陷，第四件要 leo 裁**

1. **建 staging landing worker ＋ 獨立報名 KV**（純新增、不動 prod、**免費**）
   —— 直接解掉污染
2. **兩個 staging 專屬網址**（`staging-install.arcrun.dev`／`staging-rag.arcrun.dev`）
   —— DNS 記錄，**免費**；且 stage 從此不再是「僅預設網域」
3. 🔑 **prod 的設定從寫死常數改成 vars**（最重要）
   —— 兩邊同一套機制，否則永遠漂移；順帶解掉「prod 換 bundle 要改 code」
4. 🔴 **bundle 來源要不要一致（要 leo 裁）**
   - **現況的壞處**：stage 走 Gitea、prod 走 jsDelivr ⇒ **stage 測不到 prod 真正走的那條路**
     （jsDelivr `@main` 別名快取、GitHub raw fallback 都測不到；08-02 就吃過這個虧）
   - **A**：stage 也用 GitHub ⇒ 運送鏈一致，**但每次 stage 出貨都要 arm** ⇒ 違背自主化
   - **B**：維持現狀 ⇒ 不用 arm，**但把「stage 測不到 CDN 那段」明列成已知死角**
   - ~~**C**：prod 也走 Gitea~~ **量測後作廢**（Gitea 無 CDN、單點）
   - 🆕 **D（總管新推薦）**：**把 `git.uncle6.me` 的 `/raw/` 路徑掛到 Cloudflare proxy ＋ cache rule**
     - 實測顯示它現在**不在 CF 後面**（回應無 `server: cloudflare`）
     - commit-pinned 的內容可以設**永久快取**，等價 jsDelivr 的 immutable
     - ⇒ 同時解掉「運送鏈不一致」與「每次出貨都要 arm」，且對齊去 GitHub 化
     - ⚠️ **要先驗**：Gitea 掛 CF proxy 後 git push／LFS 大檔會不會撞 CF 上傳限制
       ⇒ 建議只讓 `/raw/` 走快取，git 操作走原路或另一個子網域

**影響分析**
- 1、2、3 都是**新增或修正既有缺陷**，不改變產品行為 ⇒ 總管可自裁施工
- 4 牽涉部署通路與 D20 ⇒ **要 leo 裁**
- ⚠️ **做完 1 之後，prod 的用戶數字要重新盤**（把 8 筆測試資料標記或清掉），
  否則 P6 閉環量測從第一天就建立在髒資料上

**✅ 08-07 施工進度（同日稍晚，收工方 CC）**

1. ✅ **landing-staging 已建並部署**——`arcrun-landing-staging`
   （`landing/wrangler.toml [env.staging]`），獨立 KV `SIGNUPS_STAGING`
   （`8a19ffe38ae246929c563b530e5eb5f7`），與 prod `SIGNUPS`
   （`ab7b1520e25b4438a7e782cbfae22429`）物理分離。
   實測：`POST /api/request-code` 在 landing-staging 上寫入自己的 KV；
   prod SIGNUPS 的 `email:`/`code:` 筆數全程 19/19 不變（唯一浮動的
   `rl:` 是 60–120s TTL 的速率限制鍵，非報名資料）。
2. ◐ **staging 網址仍是預設 workers.dev 網域**——
   `arcrun-rag-installer-staging.uncle6-me.workers.dev` /
   `arcrun-landing-staging.uncle6-me.workers.dev`，可完整使用；
   要換成 `staging-install.arcrun.dev` / `staging-rag.arcrun.dev`
   **需 leo 手動加 DNS**（本機 wrangler 登入態沒有該 zone 的 DNS 權限）。
3. ✅ **prod 頂層加 `[vars]`**（`installer/oauth-prototype/wrangler.toml`）：
   `LANDING_BASE`/`BUNDLE_BASE`/`BUNDLE_BUILT` 三個值與 worker.js 原本
   的 `DEFAULT_*` 常數**完全相同**，`wrangler deploy --dry-run` 確認零行為
   改變。**⚠️ 尚未真的部署 prod**（那是不可逆動作，留給總管/leo 決定何時上）；
   部署後就跟 staging 同一套機制——換 bundle 來源只改 toml，不必動程式碼。

   **意外收穫**：原本擋住 staging 直連 landing-staging 的 CF 1042
   （worker→同帳號 workers.dev 的 fetch 被當 self-fetch 擋），wiki 已有
   現成解法（`compatibility_flags = ["global_fetch_strictly_public"]`，
   credential-primitives-wasm Phase 7／cypher-executor 同款）。加了之後
   staging 完全不必繞去 prod 網域，也不必等 DNS 才能跑通——**已用真碼
   端到端實測**（`curl .../auth/start?code=<landing-staging 專屬碼>`
   直接拿到 CF OAuth 302，而不是 `error=code_unreachable`）。只加在
   staging，未動 prod 的 `compatibility_flags`。

   commit：`b9edcb2`（本 worktree）。

**還缺什麼（誠實列，不算「完全分離」）**：
- 2 的 DNS 仍待 leo：見下方清單。
- prod 的 `[vars]` 只 dry-run 過，**真正部署 prod 待總管/leo 拍板時機**。
- P10 提案本文開頭列的「prod 報名 19 筆裡 8 筆 @example.com」歷史污染
  資料**還在 prod SIGNUPS 裡沒清**（本次任務只擋住「新的」測試資料流
  進 prod，不含追溯清理——清理是刪 prod 資料，留給總管/leo 決定）。
  候選 8 筆：`acceptance-test@example.com`／`deploy-verify@example.com`／
  `nobody-test-9x7@example.com`／`v2-accept-test-20260720@example.com`／
  `walkthrough-test@example.com`／`wrangler-verify@example.com`／
  `zz-probe-0724@example.com`／`zz-probe-0727@example.com`。
- 4（bundle 來源要不要一致）仍未裁，原提案照舊。

**leo 要加的 DNS 清單（只有這兩筆，且只有想要好記網址才需要）**：
1. `staging-install.arcrun.dev` → custom domain 指到 worker
   `arcrun-rag-installer-staging`（account `58309bb90fd93ad6d0fe0aae99170e9d`）
2. `staging-rag.arcrun.dev` → custom domain 指到 worker
   `arcrun-landing-staging`（同帳號）
   做法同 prod 現有的 `install.arcrun.dev`／`rag.arcrun.dev`：CF Dashboard
   → Workers & Pages → 該 worker → Settings → Domains & Routes → Add
   Custom Domain。**不加這兩筆，staging 現在就能用**（workers.dev 網域，
   已實測全通）；加了只是網址好記+更貼近生產拓樸。

---

### P1｜Windows 交付形態：leo 已取得 Microsoft Store 開發者帳號（2026-07-27）

**觸發**：leo 07-27 口述「我剛剛已經申請了 microsoft store 的開發者，所以可以包成 windows 安裝檔」。
**現行規格的假設被推翻**：`rag-wave1/windows-build-and-os-split.md` §4 全篇建立在
「**封測期先省下簽章這筆錢**」→ 交付物＝**裸 zip**，文案教用戶點「更多資訊→仍要執行」繞過 SmartScreen。
有了 Store 開發者身分，這個前提不再成立，**交付形態與文案都要改**。

**⚠️ 先講清楚一件事（避免規格照錯的期待寫下去）**：
Microsoft Store **開發者帳號本身不等於「SmartScreen 就不擋了」**。要分三條不同的路，
代價與效果差很多——**這需要 leo 裁，因為牽涉花錢與交付通路（四題命中「花錢」）**：

| 路 | 做什麼 | SmartScreen | 代價 | 適合 |
|---|---|---|---|---|
| **A. 走 Store 上架**（`.msix`） | 打包成 msix 上架，用戶從 Store 安裝 | **完全不擋**（Store 是信任來源） | 個人開發者帳號約 **US$19 一次性**（leo 已付）；但**要過 Store 審查**、更新走 Store 步調；且 daemon 這類「常駐＋選本機資料夾」的程式**有 Store 政策風險** | 想要「一鍵、最像正規軟體」 |
| **B. 買程式碼簽章憑證**（OV/EV） | 自己簽 `.exe`／`.msix`，仍從我們的網址下載 | OV 需**累積信譽**才逐漸不擋；**EV 立即不擋** | **每年** 約 US$200–400（EV 更貴）＝**經常性支出**，與 Store 帳號無關、要另外買 | 不想被 Store 綁、要自主發佈 |
| **C. 現狀＝裸 zip 不簽** | 照現行施工圖 | 會擋，教用戶點兩下繞過 | 0 元 | 封測期 |

→ **Store 開發者帳號解的是 A 這條；它不會讓 B、C 的 SmartScreen 行為改變。**
（本表是我依規格常識整理的**待核實**資訊，**尚未查證 Microsoft 現行條款與價格**——
若 leo 選 A 或 B，我會先去查準現行條款與實際步驟再動工，不拿猜測讓 leo 試錯。）

**影響分析（對現行 SDD `rag-wave1` 的 t72）**
- **不受影響（仍有效）**：§0–§2 交叉編譯實測（mingw 產出 PE32+、`build-windows.sh` 實跑通過、
  13.9MB 在 jsDelivr 20MB 內）——**編譯這段與簽不簽章無關，已完成的部分不用重做**。
- **需修改**：§4 SmartScreen 文案（若走 A 或 B，「教用戶點仍要執行」整段作廢或降為備援）。
- **需修改**：§3 下載頁 OS 分流——若走 A，Windows 那條連結指向 **Store 頁**而非 zip，
  `cfg.daemonBase` 的「檔名由 OS 決定」設計要多一種「不是檔案而是外部連結」的形態。
- **新增任務**：打包 `.msix`（A）或接簽章流程（B）；A 還要 Store 審查往返時間，**會影響「有客戶等著裝」的檔期**。
- **不變**：**真 Windows 機器驗托盤/選資料夾/中文字型仍是硬需求**——簽章只解「被擋下」，
  不解「跑起來對不對」。t72 的剩餘工作**不因此縮短**。

**我的推薦（附理由，供 leo 一詞裁定）**
→ **短期 C 不動、同時走 B 的 OV 或直接評估 A**，理由：
① 現在的瓶頸是「**有客戶等著裝**」＝**時間**，而 Store 審查往返是不可控的等待，
擋在客戶與軟體之間反而更慢；② 封測客戶是**你直接接觸**的人，教他點兩下的成本遠低於等審查；
③ daemon「常駐＋讀本機資料夾」在 Store 政策上有被打回的風險，**封測期不值得拿檔期賭審查**。
→ 但若 leo 的目標是「**看起來就像正規軟體、不要教客戶繞過警告**」（品味/商譽考量，這是 leo 的主觀取捨），
那 A 值得做，只是**要接受檔期變長**。

**回一詞即開工**：「**A**」＝走 Store msix／「**B**」＝買簽章／「**C**」＝封測維持現狀先出貨。

## 已裁決

### ✅ confirmed 2026-07-24｜封測版 daemon 改「情境 1：本地萃卡」（leo 對話拍板）

**變更摘要（leo 07-24 深夜四步定稿，取代本段稍早版本）**：daemon 存在的唯一原因＝**一般用戶不會 git**；它要填掉「要會 git、要另起雲端 Gitea」的洞。四步：
1. **在指定資料夾安裝現有 template**（daemon 內建 template 快照、不走 git clone；測過很多次的東西改由 daemon 代勞鋪 `system-dev/wiki/` 結構）
2. **發現改動或定時啟動**（現有 hash 差異偵測沿用＋timer）
3. **萃取器可插拔**：`gemma4`（HTTP，用戶自己的 key）**或叫起用戶自己的 claude 訂閱**（daemon 執行 `claude -p` 跑 template 既有 `/wiki-capture`——萃取流原樣重用、prompt 都不用搬、用戶訂閱我們零成本）
4. **確定萃完 → ingest 上 D1**（卡片直送；唯一雲端小改＝ingest 加「收 inline 卡片內容」變體，不再去 Gitea 拉檔）
**不用 Gitea、原文不離機、不存 R2。**wiki 卡落地用戶資料夾＝人類可讀、本地就看得到。

**觸發原因**（leo 2026-07-24 三問）：情境 2（現行 upload/sync=R2 存原文；direct=內容過境）下——①原文備份/隱私/air-gap 全撞 ②wiki 只存 KBDB 資料列、無人類可讀檔 ③用戶只能經 portal 看 wiki。情境 1 三問全解，且＝template 已驗證做法（由 daemon 下令 capture）。
**leo 07-24 補強**：「Mira 就是配合 template 來執行，我們測試成功的就是本地萃卡；唯一非本地萃卡的只有手機/電腦的 Logseq（雲端 Routine 萃）。所以這是**改變最小**的寫法」——daemon 產品化＝把已驗證主線的「人/CC 手動萃」換成「daemon 自動萃」，雲端半邊與卡片格式一寸不動。
**leo 07-24 定稿白話（產品一句話）**：「你的原檔案夾放原文，我幫你建一個 wiki 檔案夾幫你萃好，你就可以在本地看到你的東西。我不需要增加雲端儲存成本，**保持啟動免費的承諾**——萃上去就是丟進 D1。」→ 經濟面理由：不存原文＝零雲端儲存成本，免費起步承諾成立（直接回應 CP2-F「免費層跑不動」的成本焦慮：D1 只收輕量卡片與三元組）。

**影響分析**：
- **作廢/降級**：collector `upload`/`sync`（R2 鏈）→ 降為企業雲端版未來選配，封測不用；R2 bucket/token 需求消失。
- **修改**：collector `direct` 模式 → 改為「本地萃＋落地＋推卡」三步；`rag_ingest_direct` 雲端萃取職責移除（或退化為純收卡）；A5 daemon 產品化（多資料夾＋托盤 LSUIElement）照此架構實作。
- **不受影響**：卡→ingest→KBDB 管線、portal 搜尋、graph、demo 站（leo：demo 權宜脫鉤照舊，不跟走）。
- **待開新 SDD 時逐條搬**：ingest-hash-trigger（頂層）未完成任務按本方向重排。

## 舊已裁決

（無）


## 提案：企業多人模型——個人裝置令牌為主樑（2026-07-28，總管代擬，等 leo confirm）
**觸發**：leo 07-28 兩問（同仁怎麼上傳不共享帳密／離職知識保留）＋實查缺口：
ingest 走 namespace 層級，卡不記貢獻者（provenance 缺）。
**主樑**：/portal/daemon/config 改簽發「用戶×裝置」令牌，上傳全帶它——
一個原語同解：署名（卡記 contributed_by）／撤銷（停用=全裝置斷）／裝置管理（列+踢）／
下架權限（只能下架自己貢獻的；他人貢獻需管理員確認）。
**掛在主樑上的**：按庫寫入權（複用 B5 讀權結構）→ 審核流（status=pending 待審，
沿用 G9 status slot）→ 稽核（KBDB audit template）→ 用量報表（先統計不設限）。
**已成立不用做**：同仁自帳密連線（portal.ts:758 實查）／停用≠刪資料語意／t104 個人+公司同機。
**影響分析**：改 daemon 連線流程＋cypher 令牌簽驗＋ingest payload 加欄位；
不動 KBDB schema（contributed_by 走 metadata/values）；老 daemon 相容期＝令牌與帳密雙軌一版。
**建造順序**：主樑 → 寫入權 → 審核流（要不要做看 leo 對總圖品質的要求）。

### 提案補遺（07-28 17:1x，leo 追問離職資料連續性）
**事實糾正**：雲端有 wiki 卡全文（整卡切塊入 blocks），非只一句話+三元組；只在 B 機的＝原文＋卡的 .md 檔。
**cards 住在看守資料夾內** ⇒ 資料夾＝完整交接包（原稿+wiki 一起）。
**真洞（實查）**：庫身分＝路徑雜湊（t89）⇒ 資料夾交接到 A 機＝路徑變＝被當新庫，
舊庫孤兒＋全量重萃重傳。
**解法＝庫身分證檔**：首次登記在資料夾寫 `.arcrun-library`（庫 ID），跟著資料夾走；
接手機讀到＝同庫，內容雜湊比對只補差異。同解「換機」「交接」「同庫識別」三題。
**原文上雲**：改全域＝動搖 D-daemon-not-Drive 定位；設計成**每庫開關**
「原文備份到組織自己的 CF（R2 ~US$0.015/GB/月）」——企業庫開、個人庫預設關。

### 交接 SOP 定稿（07-28 17:3x，leo 確認的正確順序）
**鐵則：先斷開、再交接、才清空。**
① B 斷開（托盤「刪除這個知識庫」＝只移出清單不下架；或 A 在 portal 停用 B 帳號＝伺服器端拒收，最保險）
② 資料夾整包複製給 A（原稿＋wiki cards 同在）
③ B 清空電腦（此時 daemon 已斷，本地刪除不會傳成雲端下架）。
反序＝災難：看守中清空＝daemon 如實同步＝整庫下架（現靠 deprecate 軟刪兜底可救回）。
此 SOP 應寫進未來的企業版說明文件；裝置令牌（主樑提案）讓①更硬。

## 提案：安裝流程改用 Cloudflare Workflows（2026-07-29，leo 提示方向，總管查證後成案）
**觸發**：t137 一天內卡死四次，根因全是同一個——**把長工作丟進 `ctx.waitUntil` ⇒ 自我囚禁在 30 秒**。
**官方查證（含出處）**：
- `waitUntil` 30 秒 **免費與付費相同**（developers.cloudflare.com/workers/platform/limits/）
  ⇒ **升級付費無用**（leo 問過「是免費版上限嗎」，答案：不是）
- **Cloudflare Workflows**（developers.cloudflare.com/workflows/）＝官方為「長流程、多步驟、
  自動重試、狀態持久」而生，**免費版即有**：
  | 項目 | 免費 | 付費 |
  |---|---|---|
  | 每工作流步數 | **1,024** | 10,000（可調 25,000）|
  | 每步牆鐘 | **無限** | 無限 |
  | 每步 CPU | 10ms | 30 秒（可調 5 分）|
  | 並行實例 | **100/帳號** | 50,000 |
  | 完成狀態保留 | 3 天 | 30 天 |
  （等待中的實例不佔並行額度）
**我們的用量**：6 大步 × 27 顆 ≈ 35 步、封測期並行 < 10 ⇒ **免費版綽綽有餘**。
**改動範圍**：只動 `installer/oauth-prototype`（uncle6 一支 worker），不跨 repo。
把 runInstall 拆成 Workflow steps（每顆零件一步），**刪掉**：分輪接力、DEPLOY_BUDGET、
牆鐘護欄、stall 偵測、前端停滯自動接力、被砍保底狀態——**這些全是繞 30 秒的補丁**。
**收益**：①不再有「後端做完前端沒收到」②CDN 抖動由平台重試③斷了自動從那步接
④前端只需輪詢實例狀態，邏輯大幅簡化。
**風險**：①每步 CPU 免費版仍 10ms（我們是等 API 的 I/O 不是算 CPU，應無礙——**需實測驗證**）
②Workflows 是較新產品，需確認 wrangler 部署方式與現行 OAuth token 流程相容。
**建議**：封測期先用現有補丁撐（已修到能自動接力），**這個改動排在封測告一段落後做**——
現在動架構會讓正在測的人再撞一輪新 bug。

## [proposal] credential 走 n8n 模式（金鑰只帶名稱，執行時解析）— 2026-07-29

**提出者**：leo（07-29）
> 「不是應該像 n8n 那樣，金鑰都放在 credential 裡，任何人帶金鑰都只帶名稱，
> 執行時才抓金鑰真身送出？因為文件數量大的時候，每一萃都是兩倍執行量？」

**觸發原因**：t143 討論「workflow 怎麼帶 kbdb 金鑰」時，總管提的 proxy 方案（workflow → 中繼 → kbdb）
被 leo 指出**多一跳＝執行數量 2 倍**，文件量大時成本翻倍。n8n 模式沒有這個問題。

**現況為何 502（07-29 二次實查，推翻同日稍早的錯誤結論）**：
`POST /credentials` 回「缺 CF_SECRETS_API_TOKEN / CF_ACCOUNT_ID」。
稍早我判為「寫入端未就緒、要等零件」——**錯的**。實讀 `credential-store-migration.md`：
**T1-T10 已全數完成（07-20 收尾），T3 於 07-03 完成 ⇒ 機制是通的**，
四項 spike 皆實證（動態寫入免重部署／`env[ref]` 動態讀取／14 把未觸上限／重部署後存活）。
502 的真正原因＝**我們的安裝器建實例時漏把那兩個值設進 cypher worker**。

**而且權限本來就夠**（07-29 實查 OAuth scope）：安裝器已持 `workers-scripts.write`，
寫 secret 的 `PUT /accounts/{id}/workers/scripts/{script}/secrets` 正落在這個 scope。
⇒ **不需要用戶多授權、不需要多拿一把金鑰**（不違反「拿一把就很難了」原則）。

**影響分析**：
- 要動的：`acr init/update` 要能取得並存放 CF_SECRETS_API_TOKEN + CF_ACCOUNT_ID 到 cypher worker env
- 安裝流程要多一步「請用戶授權建立 API token」（或由 OAuth scope 換發）＝**多一道用戶操作**，
  與「拿一把金鑰就很難了」的產品原則衝突，需設計繞法
- 好處：workflow 不再內嵌金鑰、重裝不需重推 workflow、零額外執行量

**暫行方案**（t143 三修，已上線）：workflow 仍帶 `__KBDB_TOKEN__`（安裝時替換），
但金鑰改為**跟著實例走**（INSTALLER_KV `kbdbtok:<accountId>`）⇒ 重裝不再重生金鑰，
原始 401 病根已解，只是沒有 n8n 模式漂亮。

**⏸ 等 leo confirm 才動**（依 SDD 生命週期鐵律第 3 條）。

---

### 📌 07-29 追加：leo 指出「這些應該寫在同一個 credential、存 CF secrets」——證實為正解

**leo 原話**：「這些東西應該寫在同一個 credential 裡，儲存在 CF secrets 裡吧？」

**證實**：`credential-store-migration.md` §2.3 正是此設計——密文存 **CF Workers per-script
secrets**（`PUT /accounts/{id}/workers/scripts/{script}/secrets`），D1 只存目錄與 `secret_ref`，
不存值；管理 API 唯寫（讀不回值），保持 D19「不擁有內容物」。

**今日事故正好證明現行做法的結構性缺陷**：
`KBDB_INTERNAL_TOKEN` 目前是**塞進 multipart 上傳 code 的 bindings**（與程式碼綁在一起送）
⇒「程式碼沒變 → 跳過上傳 → **secret 也跟著沒送**」⇒ t145 金鑰永久錯開。
且同一把鑰匙存三份副本（kbdb／cypher／workflow），**沒有單一真相源**。

**改用獨立 secrets API 的根本好處**：不改 code、不重上傳、寫完下次呼叫立即生效
⇒ **「跳過部署」與「金鑰同步」徹底解耦**，t145 這類 bug 從根上不可能發生
（今日補丁是「讓兩顆永不跳過」＝繞過症狀；此案是拔根）。

**要做的事（範圍明確、不需新權限）**：
1. 安裝器建實例時，把 `CF_SECRETS_API_TOKEN`（或改用 OAuth token）+ `CF_ACCOUNT_ID` 設進 cypher
2. `KBDB_INTERNAL_TOKEN` 改走 credential（單一真相源，三方只帶名稱）
3. 金鑰寫入改用獨立 secrets API，脫離 code 上傳路徑
4. 完成後可回收 t145 的「兩顆永不跳過」補丁（那是繞法，非正解）

**⏸ 等 leo confirm 才動**（依 SDD 生命週期鐵律第 3 條）。**建議做**——它同時解掉
t145 的根、消除金鑰副本、且不增加任何用戶操作。


---

## P?. 知識卡要有「門牌」——記住它從哪台電腦、哪個資料夾來的

**提出者**：leo，2026-08-06
> 「雲端不同來源資料夾要顯示電腦或是名稱或是什麼方式，**這就像門牌，讓它以後還能找到原文在哪裏**」

### 觸發原因（實際發生的事）
同一個知識庫現在同時被**兩台機器**餵（leo 的 Mac ＋ Windows VM），Portal 的庫目錄管理
只看得到資料夾名（`youlinhsieh-test1`／`win-on-mac-test2-youlin`…），
**看不出哪個庫來自哪台電腦**。搜到一張卡之後，也無從回頭找原始檔案在哪台機器的哪個路徑。
庫一多（leo 目前已 5 個，其中還混著早期測試殘留）就分不清誰是誰。

### 影響分析
- **資料面**：知識卡需要新增來源欄位（機器識別 ＋ 看守資料夾絕對路徑 ＋ 相對路徑）。
  這是 **KBDB 的 slot 層變更**，不是 daemon 單邊改得完的 ⇒ 牽 cypher/ingest workflow。
- **daemon 端**：要有一個穩定的「機器名」。候選：
  ① 主機名（`os.Hostname()`）——直覺，但改機器名就斷
  ② 首次啟動產生的 UUID 存在 `.arcrun-rag/machine.json`＋使用者可命名
  ③ 帳號 `instance_name` ＋ 主機名組合
  **推薦 ②＋使用者可改的顯示名**：穩定、可讀、換機器名不會斷，且能在 Portal 上重新命名。
- **Portal 端**：庫目錄管理每個庫顯示來源機器；知識卡詳情顯示完整原始路徑。
- **隱私**：路徑會洩漏使用者名稱（`C:\Users\leo21\…`）⇒ 需確認是否只存相對路徑＋機器名，
  或讓使用者選擇。**這一項要 leo 裁**。
- **相容**：既有卡片沒有這些欄位 ⇒ 顯示「來源不明（舊資料）」，不回填。

### leo 2026-08-06 補充，**已把設計釘死**（原文）
> 「能夠讀到總庫的人原本就應該可以讀到什麼在哪裡，我知道我的圖書館的原書放在哪一棟、
> 哪一層、哪一個書架，**不然就找不到原書了**。」
> 「如果沒權限的人他就看不到那個資料夾…或許 **owner 可以決定我連有那個庫都保密，
> 企業版可以有這個選項**。」
> 「如果有一個庫由 A 管理，A 離職了，現在改由 B 管理，所以**同步的電腦變了，這是同一件事**。」
> 「用 UUID 加暱稱，到後面可能會找不到，因為**人不會自己加暱稱**，
> 可以他不加不填寫也**自動產生能辨識的資訊**？有 UUID 當唯一沒問題。」

**⇒ 我原本列的三個問題，兩個已被回答，而且我想錯了一個方向：**

1. **機器識別** → ✅ 定案：**UUID 當唯一鍵**＋**自動產生的可讀標籤**
   （例：`Leo 的 MacBook Pro（macOS 15）`，由主機名／OS／使用者推導）。
   🔴 **不得要求使用者填暱稱**——leo：「人不會自己加暱稱」。可改，但不填也要認得出來。
2. **絕對路徑／隱私** → ✅ **不是隱私問題，是核心價值**：
   「讀得到總庫的人本來就該知道書在哪一棟哪一層」。
   隱私靠**權限**解、不靠藏路徑：沒權限的人**連那個庫都看不到**；
   owner 甚至可連「這個庫存在」都保密 ⇒ **企業版選項**（本波不做，schema 要留得下）。
3. 🔴 **我想錯的方向**：我把門牌設計成「**機器的屬性**」。
   leo 的交接情境（A 離職 → B 接手 → 同步的電腦換了）證明那是錯的——
   **門牌屬於「庫」，機器只是它現在的所在地**。
   ⇒ 資料模型：庫 has **current source**（機器 UUID＋標籤＋路徑）
     ＋ **source history**（何時由哪台機器接手）。
     這樣 A 的電腦 → B 的電腦是**同一本書換書架**，不是兩本書。

### 仍待裁決
- **優先序**：Windows 封測（CP 關 9）仍 ❌／◐、線上還停在 v0.18.8。
  **我的判斷是先收完關 9 再做門牌**（門牌是加值，關 9 是「能不能用」）。
  ⇒ **沒有反對就照這個順序**，不另外問。

**狀態**：設計已定案（上面三點），**等關 9 收完再動工**。
