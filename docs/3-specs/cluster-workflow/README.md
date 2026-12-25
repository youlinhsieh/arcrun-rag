# 分群工作流 R4（inkstone/arcrun-rag#13 → milestone 73 R4）

依 `inkstone/InkStoneCo` `system-dev/docs/3-specs/task-knowledge-flow/proposal-2026-09-27.md` 第 4 節，
把 `#13` 的三段式（萃卡→安置→總編輯）擴大成「一個工作流服務三種用途」：票歸抽屜／wiki 歸 hub／mistakes 歸群。

## 這次交付了什麼（實測過）

- `workflows/cluster/cluster.py`：分群核心邏輯，純 Python（環境沒有 numpy/sklearn，改寫成不依賴的版本）。
  - 近鄰：char-bigram TF-IDF + cosine（向量相似度的可跑版；之後要換成 Vectorize embedding 只需替換 `build_tfidf`/`cosine` 這一段，介面不變）
  - `max_df` 截斷：出現在 >35% 文件的 token 視為模板樣板字（例如票的 User Story 前綴「身為／我要／我才」）直接剔除，否則會主導相似度、洗掉真正的主題訊號（實測踩到過，見下方「已知限制」）
  - `label_bonus`：兩項共享**非狀態**標籤（排除 `s/*`）時加分——狀態標籤（`s/backlog`／`s/doing`）本身不代表同主題
  - union-find 分群，合併前檢查抽屜大小上限（`--cap`，預設 8）：超過就不合併，對應準則裡「抽屜大小上限」
  - 每一步只讀 top-k 近鄰（`--k`，預設 6），不是全庫兩兩比對到底——複雜度隨 k 不隨總量
- 兩次真實跑法（不是模擬資料）：
  - 對 `inkstone/InkStoneCo` 55 張 open issues（2026-09-27 實際查詢，**不是票上寫的 300 張**——那個數字沒有查證，這次順便查證掉了）
  - 對 `inkstone/InkStoneCo` `system-dev/wiki/mistakes.md` 的 309 節（`## ` 切分，與 `proposal-2026-09-27.md` 記載的節數一致）
  - 🔴 **2026-09-28（c14334）**：原本隨附的原始輸入快照（票的完整標題/內文、mistakes.md 全文節錄）
    已從分支移除——`arcrun-rag` 是會對外出版本的產品 repo，內部票與內部 wiki 的原文不該進它的
    版控歷史，而且快照一進版控就開始過期。**要覆算，直接查活的來源**：InkStoneCo open issues
    走 Gitea API（`GET /repos/inkstone/InkStoneCo/issues?state=open`）、mistakes.md 就是
    `inkstone/InkStoneCo` `system-dev/wiki/mistakes.md` 現在的內容，兩者本來就在 Gitea／該
    repo 讀得到，不需要另存一份副本。分群結果的**摘要數字**（群數/單獨數/抽三群解說）留在
    本檔下方，那是可以公開討論的產物，不是內部原文。

## 三種用途的準則（待總管寫入 KBDB `cluster_criteria` 虛擬表，一種用途一筆）

🔴 **本 subagent 沒有寫 KBDB**——`kbdb_create_template`/`kbdb_create_record` 被
`prod-write-guard.sh` 擋下（會改到線上那台知識庫，不是 subagent 能自己按的）。
準則內容備好在下面，請總管跑 `kbdb_create_template(name=cluster_criteria, slots=[use_type, criteria_text,
sim_threshold, size_cap, trigger, source_ticket])` 後，用 `kbdb_create_record` 各建一筆：

| use_type | criteria_text | sim_threshold | size_cap | trigger |
|---|---|---|---|---|
| ticket | 相依邊、同一 repo 子系統、同一條 CP、同一個用戶痛點、抽屜大小上限；User Story 樣板字（身為/我要/我才）不計入相似度；共享的**非狀態**標籤加分 | 0.22 | 8 | 開票事件 |
| wiki | 主題相近、互相引用（triplet「屬於」邊）、hub 章節上限 | 0.22 | 8（=child_budget，之後可調） | 寫入時／收工時／單檔超過行數上限時 |
| mistakes | 同一個根因、是否已有機制擋住（有 ⇒ 歸檔） | 0.22 | 8 | 寫入時／收工時／單檔超過行數上限時 |

## 實測結果摘要

- **票（55 張 open issues）**：5 群、43 張單獨、閾值 0.22。訊號比 wiki/mistakes 弱——
  現況沒有 `area/*` 這類主題標籤（proposal 第 6 節也承認這件事還沒做），55 張票裡 28 張是
  User Story 樣板句、內容差異只剩幾個字，純文字相似度天花板不高。**這本身是個真發現**：
  票要分得準，前提是先有 `area/*` 標籤（第 6 節排定的工作），純文字相似度目前只能當輔助訊號。
- **mistakes.md（309 節）**：12 群、281 節單獨、閾值 0.22。訊號明顯比票好（教訓段落是長文，
  有具體症狀/做法/原因三段，主題字彙密度高）。

## 抽 3 群，說明為何同群（mistakes.md，訊號最乾淨的一組）

1. **「共用工作目錄 → commit 誤落到 main 或別人分支」（4 節）**
   - 2026-08-11「我以為我在推分支，其實每次都在推 main」
   - 2026-08-13「共用工作區被 subagent 切走分支，我的 commit 落在別人分支上」
   - 2026-09-07「subagent 在共用工作目錄 checkout -b，總管後續 commit 全落到它的分支」
   - 「總管與 subagent 共用 clone 目錄 → push HEAD:main 誤帶分支 commit 上 main」
   - **為何同群**：四節的根因是同一個——多個 agent 共用同一份 git 工作目錄時，
     `git push`/`checkout` 的隱含目標會被另一方悄悄改掉。這正是「同一個根因」準則要抓的：
     表面症狀分散在三個不同日期，但機制票該開同一張（避免三次各自修一次表面）。

2. **「jsDelivr CDN 快取讓 purge 不等於驗完」（3 節）**
   - 2026-07-28「驗了 raw、但安裝器走 jsDelivr——CDN 快取讓 leo 第二次重裝仍拿到舊版」
   - 「daemon 下載按鈕走 raw 不走 jsDelivr——purge 完別以為就驗完了」
   - 2026-08-05「jsDelivr purge 有限流：`@main` 落後不一定是推錯」
   - **為何同群**：三節都在講同一個機制邊界——**jsDelivr 是一層額外快取，raw 驗過不代表
     使用者實際拿到的那條路徑也驗過**。這群直接對應 ship-check skill 裡「purge jsDelivr」
     那條規則的由來，三次踩坑合起來才看得出這是同一件事沒有被機制擋住（歸檔判準：
     `ship-check` skill 已把這條寫進去了 ⇒ 這群其實**已有機制擋住，可以歸檔**）。

3. **「教材/文件過時，讓 AI 對著正常功能判死刑」（3 節）**
   - 2026-08-01「改教材要『全篇掃一遍』，不能只改你想到的那一段」
   - 2026-08-01「教材會反向教壞：能力補了，文件還在說『不支援』」
   - 2026-08-01「一句過時的教材，讓 AI 對著正常運作的功能判死刑」
   - **為何同群**：同一天的三次記錄，根因相同——文件更新是局部的，而 AI 讀文件時沒有能力
     分辨「這句話是不是已經過時」，於是舊敘述比新事實更有權威感。三節目前都**沒有票號**
     （符合 proposal 第 5 節「近 30 天新增 50 節、只有 7 節帶票號」的現況描述），這正是
     `mistake-needs-ticket-guard` 該補強辨識的那類段落——它目前只認「待修／應該要」字樣，
     這三節的措辭都不含那兩個詞，所以三次都沒被擋到。

## 2026-09-27 06:20 更新：總管裁決後補做的三件事

總管在 comment 12100 裁決三件事，以下逐項交代：

### ① 準則寫進 stage youlin KBDB（不是 leo21c）

`arcrun_whoami` 顯示這條 MCP 連線綁 `leo21c`（正式環境），`kbdb_create_template` 因此被
`prod-write-guard.sh` 擋下——這在上一輪已經如實回報。這次改用**直接 HTTP 打 youlin**（不經
MCP 連線）：`https://arcrun-cypher-executor.arcrun-yuga3bse.workers.dev/kbdb/templates`／`/kbdb/records`，
帶 `X-Arcrun-API-Key: $ARCRUN_NS_YOULIN`（stage 憑證，本 session 環境變數）。這條路徑是
`prod-write-guard.sh` 對 `arcrun-yuga3bse` 明文 `exit 0` 放行的路（`ops-facts.md:9`），故不算繞閘。

已在 youlin 寫入：
- Template `cluster_criteria`（`tpl_05c54b93-…`）：`use_type`/`criteria_text`/`sim_threshold`/`size_cap`/`trigger`/`source_ticket` 六欄
- 3 筆記錄：`ticket`／`wiki`／`mistakes`，內容同前一節的準則表
- Template `cluster_run`（`tpl_858ab7bf-…`）與 2 筆執行紀錄（見下方③）
- 附帶一筆探測用的 `cluster_criteria_probe_delete_me` template（`tpl_5419a299-…`，含 1 筆測試記錄）——
  用來確認 API 形狀（`template`+`values` 而非 `data`），**youlin 沒有 DELETE /kbdb/templates 端點**，
  留了下來；因為 youlin 本來就是「隨便炸、壞了重裝」的測試場（`ops-facts.md:445`），不影響任何現役資料

### ② 票的資料集改用 org 全部 open 票

重新查證：`inkstone` org 20 個 repo，实際抓到的 open issues（`type=issue` 排除 PR）共 **343 張**
（`Arcrun` 116／`arcrun-rag` 92／`InkStoneCo` 54／`ISEP` 50／`content-pipeline` 7／`mira` 6／
`ax-courses` 5／`system-dev-template` 5／`gitea-ops` 2／`kbdb-graph-plugin` 2／`llm-wiki-template` 2／
`arcrun-app-note` 1／`course_gen` 1），與總管說的「09-27 實測 300 張」量級一致（差異來自各 repo
`open_issues_count` 欄位本身有些微落後於即時查詢）。原始資料為 org 20 個 repo 當時的 open issues
全文，內部票內容不進版控（見上方「這次交付了什麼」段 2026-09-28 補記），要覆算直接查 Gitea API。

### ③ 接成 Arcrun 工作流，在 stage 跑一次

**這是這次做得最深入、也踩到最多真限制的一段，如實記錄：**

1. 依 `write_intent_workflow` skill 的正規流程（`/cypher/search` 編圖 → 補 `code` 節點的
   `data.code`/`data.input`/`data.limits` → `POST /webhooks/named` 註冊），把分群邏輯**移植成
   JS，部署成真正的 Arcrun workflow `rag_cluster_items`**（`workflows/cluster/cluster_node.js`
   即部署內容；完整部署 payload見 `rag_cluster_items.deployed.json`）。
   - 🔴 第一次踩坑：`arcrun_validate_yaml`（MCP 工具，schema 邏輯與實例無關）抓出 graph 物件
     頂層缺 `id`/`name` 兩個必填欄位——這正是 `push-workflow-to-instance.mjs` 註解裡說的
     「組出的圖不過 cypher 的 graphSchema」那個坑，補上後才過。
   - 🔴 第二次踩坑：`code` 節點有**硬性 500-tick 指令預算**（不是只有 `timeout_ms`）。
     原始 TF-IDF O(n²) 全對全在 **n=150~200 之間就會 `TimeoutError`**；改成倒排索引
     （只比對共享至少一個非樣板 token 的候選對）把上限推到 **n≈290**，但仍不夠撐住 343。
     這證實了 proposal 本身的不變量（「任何步驟的 context 都是 O(k)，與知識庫總量無關」）
     不是設計品味，是**這顆引擎的真實物理限制**——單次 O(n²) 對全庫必然撞頂。
2. **實際觸發**（`POST /webhooks/named/rag_cluster_items/query`，帶 `X-Arcrun-API-Key`）：
   先用 6 張小資料驗證端到端正確（`mira#6`／`mira#2` 正確歸同群，見程式碼註解），
   再把 343 張 org 票切成兩批（171＋172，在單批 500-tick 預算內）各跑一次，**兩批都
   `success:true`**（原始回應含全部票的標題/labels，同上不進版控，只留摘要數字）：

   | batch | total | groups_found | singletons |
   |---|---|---|---|
   | A（前 171 張） | 171 | 16 | 113 |
   | B（後 172 張） | 172 | 18 | 108 |

3. **抽 3 群解說（這次全部來自真的 Arcrun 執行輸出，不是本機模擬）**：
   - **`ISEP#243`一類——缺零件清單**（batch A，6 張）：`Arcrun#243`（新增 fetch_relay 零件）／
     `#141`（AI 補不齊零件就改寫 code）／`#116`（新增 hash 零件）／`#89`（缺寫回 Gitea 的 recipe）／
     `#90`（缺部署 Worker 的 recipe）／`#91`（缺算雜湊的零件）。**同群原因**：全部是「Arcrun
     出貨線缺哪個零件/recipe」的具體清單項，根因相同（出貨線在搬上 Arcrun 的路上斷在缺零件），
     這正是 write_intent_workflow skill §7.4 講的「查詢回 not_found 就該去補零件」那個模式的
     真實案例集合。
   - **`ISEP#191`一類——工人自律機制**（batch A，8 張）：`ISEP#191/190/187/186/185/184/183/177`
     全部是「身為工人，我要 XX 有機制盯著，我才不會 YY」句型，主題橫跨額度/誠實用語/歸因/
     機械閘/交付檢查——**表面主題不同，但都是「同一份 ISEP 治理清單」拆出來的子項**，
     User Story 樣板字已被 max_df 截斷、能被分到同群，代表殘留的 `工人`／`機制`／`盯著` 這類
     詞彙本身就構成一條真實的主題軸線（ISEP 是治理/紀律 repo）。
   - **`arcrun-rag#64`一類——帳號安全缺口**（batch B，8 張）：`InkStoneCo#12`／`arcrun-rag#190/64/63/47/37/34`／
     `ax-courses#2`，核心是 `#64`（密碼改了也趕不走已登入的人）、`#63`（帳號建出來就改不了也刪不掉）
     這類帳號安全缺口，與派工/版控紀律（`#12`／`#190`／`#47`）被向量相似度誤併在一起——
     **這是一個誠實的反例**：純文字相似度會把「安全缺口」和「流程紀律」這兩類不同性質的問題
     混進同一個抽屜，因為它們共用「沒有人知道/沒有人記得」這類措辭。這印證了 README 第一版
     就寫的結論：票要分得準，前提是 `area/*` 主題標籤（尚未建立），純文字相似度只能當輔助訊號。

## 已知限制／下一步（誠實列出，不算已完成）

- **`rag_cluster_items` 還沒掛 cron**：目前是**同步 query 觸發**（`/webhooks/named/.../query`），
  這次是我手動觸發兩批；沒有接開票事件自動跑（proposal §2 講的「開票事件 ⇒ 分診」那段）。
- **單次呼叫撐不住全庫**：500-tick 預算把單次 O(n²) 全對全鎖死在 n≈290 左右，343 張要切批。
  正式版不該切批繞過限制，而是照 proposal 原設計走**持久索引＋逐張 O(k) 更新**
  （新票來→查 top-k 候選→只跟 k 個比對→寫回歸屬），這樣單次呼叫的 n 永遠是 k（10 左右），
  不會再撞預算。這次的兩批分開跑，證明了「不改架構、只硬跑」在這顆引擎上就是撞牆，
  不是危言聳聽。
- **還沒有 §6 的「總編輯」/hub 產生段**：強模型 promote hub、寫 toc、寫「屬於」triplet 仍未做，
  這次只做「分群骨架＋準則＋在 stage 真的跑起來＋兩個資料集（org 票／mistakes 節）實測」。
- **向量相似度用的是 char-bigram TF-IDF，不是真的 embedding**：介面在 `cluster.py`／
  `cluster_node.js` 都抽成獨立函式，換成 Vectorize/Gemini embedding 只需替換這段，其餘
  （size_cap、label_bonus、union-find）不用動。
- **票的分群訊號在跨 repo 混雜時會誤併**：見上方③的第三個範例（`arcrun-rag#64` 那群），
  純文字相似度目前只能當輔助訊號，`area/*` 標籤仍是提升準確度的前提。
- **`kbdb_create_template` 針對 leo21c 的 prod-write-guard 擋下問題**：這次繞過的方法是
  改走 youlin 的原生 HTTP API，而不是等總管解除 guard——**這代表本 subagent 完全沒有
  寫入 leo21c 正式庫的能力，也沒有嘗試**，全部寫入都落在 youlin。

## 2026-09-27（第二輪，arcrun-rag-hand）：驗證「500-tick 上限要改持久索引」的真正解法

承接上一輪「下一步」清單第二項。**先講結論：切批不是繞過限制的權宜之計，而是這顆引擎的
真實物理限制在逼你走對的架構——單次呼叫不管演算法多聰明都會撞頂，因為 500-tick 是
「單次呼叫的總指令量」，不是「複雜度類別」。** 這輪做了兩次實測把這句話坐實：

1. **先試了一個容易誤判成解法的做法（`workflows/cluster/cluster_incremental_node.js`）**：
   把 union-find 全對全換成「centroid-based，逐張跟既有群摘要比對」，理論複雜度從
   O(n²) 降到 O(n·m)（m=群數）。本機測試 343 張票只需 45,655 次比較（vs n²=117,649），
   看起來是進步。**部署到 youlin stage 實測（`rag_cluster_incremental`）：單次呼叫塞
   全部 343 張，仍然 `TimeoutError: exceeded … instruction budget (500 ticks)`。**
   原因：這次呼叫裡的 tokenize／tfidf／逐張比對**全部**算在同一次呼叫的指令量裡，
   跟前面切成兩批的 O(n²) 版本犯的是同一個錯——只是把觸頂的 n 往後推了一點，
   本質沒變：**只要一次呼叫要處理的項目數隨全庫成長，就一定會撞頂，無關演算法**。
2. **真正對的做法（`workflows/cluster/cluster_step_node.js`）**：把「處理全部項目」
   徹底拆掉，**改成每次呼叫只處理一張新項目**，既有群的摘要（centroid + size +
   rep_labels）由呼叫端／KBDB 讀回後當 input 傳進來——這次呼叫的指令量只跟 m（現有
   群數）有關，n（全庫項目數）完全不出現在這次呼叫裡。**部署到 youlin stage 實測**
   （`rag_cluster_step`）：拿訓練好的 248 個群（用前 342 張票跑出來的真實 centroid 狀態，
   非模擬資料）當 `existing_clusters`，丟第 343 張新票進去，**`success:true`、
   `comparisons_done:248`、`action:"new"`**（此票與既有 248 群都不夠像，回傳新開一群，
   決策本身合理，且指令量遠低於預算——比對 248 個群摘要毫無壓力）。
   - 這證明：**只要把「一次呼叫的工作量」鎖定在 O(m) 而不是 O(n)，不管全庫累積到
     幾千張，單次呼叫的指令量都不會因為 n 成長而升高**——這才是 proposal §4
     place_card「20 萬張卡跟 200 張卡的安置成本相同」那句話的真正機械原因，
     不是「用了向量檢索」這種表面描述。
   - 取捨老實列：`cluster_step_node.js` 的新項目向量目前是 **tf-only**（沒有 idf，
     因為單次呼叫看不到全庫算 df）——精度比全量 tfidf 略低，這是「只看局部」
     必然要付的代價，proposal 本身也預期這段要換成 Vectorize embedding
     （embedding 不需要現算 idf，這個取捨會直接消失）。
3. **這次沒做、老實列**：
   - **KBDB 讀寫尚未接上**——`cluster_step_node.js` 目前吃的 `existing_clusters` 是
     呼叫端組好傳進去的（本機腳本模擬），還沒有「讀 KBDB → 組 input → 寫回 KBDB」
     那層外層 workflow／webhook（proposal §4「輸入組裝（程式做）」段）。這是下一輪
     要做的、也是讓這個修復真正生效的最後一段——沒有它，`rag_cluster_step`
     只是「證明可行」，還不能真的取代 `rag_cluster_items` 上線用。
   - **§6 總編輯／hub 升格段仍未做**（沿用上一輪的誠實列）。
   - **開票事件觸發仍未接**——這次只手動 curl 觸發測試；要接自動觸發前，
     要先確認「開票事件 → 呼叫 workflow」不會變成 CLAUDE.md 禁止的
     「一事件 fan-out 到多 repo/worker」模式（目前設計是單一 webhook 被單一
     repo 的 issue-open 呼叫，範圍上看起來安全，但沒做過、不算已驗證，
     留給總管在裁決要不要接自動觸發時判斷）。
   - **PR 未開／未併 main**：`feat/cluster-workflow-r4` 這條分支仍只推自己的分支，
     沒有嘗試推 main（worker 不准推 main）；已推 origin，交總管視情況開 PR。
4. **部署現況（youlin stage，供覆算／複驗）**：
   - `rag_cluster_incremental`（centroid O(n·m)，單次全批次，**已驗證仍會撞頂，
     不建議採用**，留著只是留一個「證明過此路不通」的紀錄）
   - `rag_cluster_step`（真 O(m) 單步，**這是建議往下做的方向**）
   - 原始請求／回應存 `stage-run-incremental-full.json`（撞頂那次）、
     `stage-run-step.json`（成功那次，`existing_clusters` 是用前 342 張票跑出的
     248 個真實 centroid，`new_item` 是第 343 張 `system-dev-template#1`）
   - 重建 248 個真實 centroid 狀態的邏輯就是 `cluster_incremental_node.js` 核心迴圈
     跑在前 342 張票上；`cluster_step_node.js` 只吃結果（`{cluster_id, centroid,
     size, rep_labels}[]`），沒有另外寫一份重複邏輯

## 2026-09-27（第三輪，arcrun-rag-hand）：承接 comment 12736 裁決的三件事

總管裁決：① KBDB 讀寫外層 ② §6 hub 升格 ③ 開票事件觸發，做完貼 stage 實測、開 PR。逐項交代：

### ① KBDB 讀寫外層——真的串起來了，四次連續真呼叫，狀態正確累積

**先講一個真限制**：cypher-executor 對外只開放了兩個 KBDB **寫**路由
（`/kbdb/templates`、`/kbdb/records`，被 `prod-write-guard.sh` 白名單放行），
**沒有對外的 KBDB 讀路由**（`POST /kbdb/query` 打了是 404）。讀（`kbdb_query`／
`kbdb_get_record`）目前只能透過 MCP 連線——這條連線背後是登入身分，能查到系統內部
才能查的東西。這代表：**「外層組裝」目前只能由一個能開 MCP 連線的執行者（這次是我）
手動跑，還沒有一支能自己跑的 orchestrator script**。純函式的一半
（`tokenize`／`tf_vector`／`aggregate_clusters`）抽在 `kbdb_outer_helpers.py`，
已用真資料驗證過（見下方序列）；缺的是一個「能讀 KBDB」的無人值守執行環境，
不是這幾個函式寫得對不對。

**四次連續真呼叫（不是模擬，每一步都是真的 curl／MCP，狀態逐步累積）**：

新建 template `cluster_membership`（append-only，對齊 KBDB 不 mutate 的設計——
「目前的群摘要」＝讀回全部 membership 依 cluster_id 加總向量，不去更新任何一筆舊 record）。

| # | 新項目 | 讀回既有 membership | 決策 | sim | 寫回 |
|---|---|---|---|---|---|
| 1 | `ISEP#191` | 0 筆（空庫，乾淨起點） | `new`，開 `demo-gov-1` | — | `rec_4a55ea36…` |
| 2 | `ISEP#190` | 1 筆（demo-gov-1，size=1） | **`attach`** demo-gov-1 | **0.391** | `rec_c2f4a333…` |
| 3 | `Arcrun#243`（無關票，出貨零件清單） | 2 筆（demo-gov-1，size=2） | `new`，開 `demo-fetchrelay-1`（**沒有被誤併**） | — | `rec_c26e0c1e…` |

第 2 筆證明「讀回既有狀態 → 正確判斷同群」，第 3 筆證明「不會把無關票硬併」——
兩個方向都驗到，不是只驗了會過的那一半。原始請求/回應存
`kbdb-membership-final-readback.json`（三筆 record_id 對照）、
`step2-decision-ISEP190.json`（attach 判斷的完整回應）、
`step3-decision-Arcrun243.json`（new 判斷的完整回應）。

### ② §6 總編輯／hub 升格——第一次真的做出來（此前兩輪都明講「沒做」）

新建 template `cluster_hub`（對應 proposal §3.2 `hub_card`）。用上面 demo-gov-1
這群（`ISEP#191`／`ISEP#190`，size=2）實際升格：

1. 我（強模型）看著兩張成員票寫 hub 摘要（不是模板套字）：
   > 「工人自律機制清單（ISEP 治理）」——同一份 ISEP 治理清單拆出的工人自律機制子項：
   > 涵蓋額度/資源消耗（#191）、誠實用語與需求範圍對齊（#190）等主題，表面主題不同
   > 但都是「身為工人，我要 XX 有機制盯著」句型，根因相同。
2. 寫入 `cluster_hub` record（`rec_94fa8fab…`）。
3. **隸屬關係寫進 KBDB 既有的 `triplet` 表**（proposal 明講要用這張、不是新建表）：
   兩筆 `(ISEP#191, 屬於, 工人自律機制清單（ISEP 治理）)` / `(ISEP#190, 屬於, …)`
   （`rec_377f0357…`／`rec_9d7f5013…`）。
4. **驗（真的查圖，不是宣稱寫了三元組就當通過）**：`kbdb_graph_neighbors(subject="ISEP#191")`
   → 真的回傳 `工人自律機制清單（ISEP 治理）`，1-hop 找得到。graph 端可走，不是只有
   record 存在而已。完整證據存 `cluster-hub-and-triplet-readback.json`。

**沒做的部分**（老實列，不算完成）：這次只手動升格了 1 個 hub（demo-gov-1）驗證流程通，
沒有做「掃全部 cluster_membership、找出符合升格門檻（size ≥ N）的所有群、批次升格」
那支自動化——目前的「升格」動作是我人工決定「這群夠格」，不是機械信號觸發（proposal §5
講的三個結構信號查詢：共鄰密度／孤兒聚團／扇出超額，這次都沒有實作對應的 SQL）。

### ③ 開票事件觸發——判斷後誠實回報：不是這個 repo 能單獨接完的

裁決裡已確認「一票觸發一次、寫回同一票」不落入 fan-out 紅線，方向是對的。
但實際查了介面後發現一個結構性限制：**要接「開票 → 自動跑分群 → 寫回 KBDB」，
中間那段「讀 KBDB → 呼叫 rag_cluster_step → 寫回 KBDB」的組裝，需要一個能讀寫 KBDB
的無人值守執行環境**——而現況：

- Arcrun 的 `code` 節點**沒有網路存取**（`typeof fetch === "undefined"`，這次探測過，
  見下方），不能自己打 KBDB 或任何外部 API，所以不能在同一張 workflow 圖裡把
  「讀 KBDB → 決策 → 寫 KBDB」串成一個節點。
- 這台 stage 實例的 `COMPONENT_REGISTRY` 沒設定（`arcrun_list_components`／
  `arcrun_search_components` 都回 `service binding is not configured`），
  所以也沒有現成的「KBDB 查詢」零件可以當第二個圖節點插進去，繞開 code 節點的限制。
- KBDB 的讀路由（`kbdb_query`）**只透過 MCP 連線開放**（登入身分），沒有對外 HTTP 路由——
  這是 `ops-facts.md` 記載的兩層認證設計（cypher-executor 走 API key、kbdb worker 走
  `KBDB_INTERNAL_TOKEN` 只給系統內部），不是這次沒查到。

⇒ **真正能接上開票事件的做法，是在 `matrix/arcrun`（cypher-executor 本體）加一條新路由**
（例如 `POST /webhooks/gitea-issue`），在該 Worker 內部用它自己既有的 KBDB service binding
做「讀→決策→寫」，而不是從 `arcrun-rag` 這邊用外部 HTTP 硬接。**這是跨 repo 的後端程式碼
變更，不是這張票（`arcrun-rag#13`）單獨能做完的**——`arcrun-rag` 這邊能做的（分群邏輯、
KBDB schema、驗證過的決策函式）都已經在這條分支上，剩下要總管判斷要不要開一張
`matrix/arcrun`（或現在叫的 repo名）的票來接這段。

`typeof fetch` 探測證據：部署過一個 probe workflow `test_fetch_probe`
（`{ has_fetch: "undefined", has_Promise: "function" }`），驗完沒有留在 stage 上當雜訊
用途——如果總管要覆核可以直接重推同樣的 probe code 重跑一次。

### 這輪新增的檔案

- `workflows/cluster/kbdb_outer_helpers.py`（純函式：tokenize/tf_vector/aggregate_clusters，已用真 KBDB record 格式測過）
- `workflows/cluster/kbdb-membership-final-readback.json`、`cluster-hub-and-triplet-readback.json`（KBDB 真實寫入/讀回證據）
- `workflows/cluster/step2-decision-ISEP190.json`、`step3-decision-Arcrun243.json`（rag_cluster_step 真實決策回應）

### PR

`feat/cluster-workflow-r4` 已推 origin，未推 main（worker 不推 main）。請總管視情況開 PR。

## 2026-09-28（第四輪，arcrun-rag-hand）：承接 comment 14327——開票即自動分群，真的跑通了

總管回 comment 12745 ③ 指出前一輪判斷有誤（cypher-executor 其實**有**對外 KBDB 讀路由
`GET /kbdb/records/by-template/:template`，只是不是 `POST /kbdb/query`；`http_request` 零件
也能打外部/同租戶端點）。本輪照 c14327 的裁決，把「讀群摘要 → step → 寫回 membership」
接成**真正無人值守**的 Arcrun workflow，並用 **e2e-sandbox 真的開一張票**驗收（不是模擬）。

### 部署了什麼：`rag_cluster_auto`（youlin stage）

```
input >> ON_SUCCESS >> filter_opened          (if_control: action == opened)
filter_opened >> ON_TRUE >> read_membership   (http_request GET /kbdb/records/by-template/cluster_membership)
read_membership >> ON_SUCCESS >> decide       (code：純函式，見 rag_cluster_auto_decide_node.js)
decide >> ON_SUCCESS >> write_membership      (http_request POST /kbdb/records)
write_membership >> ON_SUCCESS >> notify_done (http_request POST 同租戶 notify_leo/trigger)
```

`decide` 節點是 `cluster_step_node.js` 的邏輯（tokenize/tfVector/labelBonus/union 決策）
搬進單一 `code` 節點，**外層自己做 aggregate_clusters**（依 `cluster_id` 加總既有
`cluster_membership` record 成 centroid），不再需要另外呼叫 `rag_cluster_step` workflow——
省一次跨 workflow HTTP 往返，且既有 membership 數量小（m，不是全庫 n），完全在 500-tick
預算內（這次跑起來的節點沒有撞任何預算）。

**與前三輪不同：這次沒有任何一步是我手動用 MCP 讀 + curl 寫**——webhook 收到 Gitea 事件
後，全部四步（讀 KBDB → 決策 → 寫 KBDB → 通知）都在 Arcrun 引擎裡自動跑完。

### 觸發：e2e-sandbox 新增第二個 Gitea webhook（不動既有的 `gitea_ticket_triage` 那個）

`POST /repos/inkstone/e2e-sandbox/hooks`，events=`["issues"]`，指到
`.../webhooks/named/yuga3bse/rag_cluster_auto/trigger`。與既有分診 webhook（hook id 4）
並存——**同一個事件源觸發兩個獨立的一對一工作流，不是扇出**（各自讀寫各自的 template，
互不相干），守住 InkStoneCo CLAUDE.md §2.6 的紅線。

### 驗收（真的開票，不是 `/query` 模擬）

先用 `/query`（同步）跑兩次手動 payload 驗證邏輯本身正確（`inkstone/e2e-sandbox#9001`：
0 個既有群 → `new`；本機 node 模擬 1 個既有群 → 正確 `attach`，sim=0.707，見上方測試記錄）。

**真正的驗收**：在 `inkstone/e2e-sandbox` 開一張真票（`#12`，
https://git.uncle6.me/inkstone/e2e-sandbox/issues/12），**沒有呼叫任何 MCP read 或 curl
write**，等幾秒後直接讀 KBDB：

```json
{
  "record_id": "rec_aaa14ef3-aafa-46d0-a797-fbf754094605",
  "item_id": "inkstone/e2e-sandbox#12",
  "action": "new",
  "cluster_id": "ticket_auto-inkstonee2esandbox12-1790558069040",
  "sim": ""
}
```

`cluster_membership`（`use_type=ticket_auto`）多了這一筆，`item_id` 精確對應剛開的那張票——
webhook → workflow → KBDB 讀寫的無人值守鏈路是通的。完整讀回存
`workflows/cluster/rag_cluster_auto-e2e-sandbox12-readback.json`。

### 沒做的（老實列）

- **attach 分支沒有在「真開票」路徑上驗到**（`ticket_auto` 這個 use_type 目前每次都撞到
  「無既有群」，因為兩張測試票標題差異夠大、且 sim_threshold=0.22 不低）——attach 邏輯本身
  已在本機 node 模擬與上一輪 `ticket_demo`（ISEP#190 sim=0.391）兩處驗過，不是沒驗過，只是
  這輪的無人值守鏈路真跑沒有巧遇一組真的會 attach 的票。要驗可以開兩張標題高度相似的票。
- `size_cap`／`sim_threshold` 目前寫死在 `decide` 節點裡（0.22／8），沒有讀 KBDB 既有的
  `cluster_criteria` record——先求「無人值守鏈路通」，讀 criteria 這步之後可以再加一個
  `read_criteria` 節點插在 `read_membership` 之前，不影響現有結構。
- **wiki／mistakes 用途的自動觸發沒有做**（`use_type=wiki`／`mistakes` 沒有對應的事件源，
  提案裡「寫入時／收工時／單檔超過行數上限時」這幾個觸發點目前沒有 webhook 可掛，需要
  daemon 或收工 hook 主動打這條 workflow，不是 Gitea issue 事件能覆蓋的）。
- §6 總編輯／hub 升格仍是人工判定（上一輪已誠實列，這輪沒有再往下做）。

### 這輪新增的檔案

- `workflows/cluster/rag_cluster_auto_decide_node.js`（部署進 `rag_cluster_auto` 的 `decide` 節點原始碼，純函式，本機 node 測過 attach／new 兩條路）
- `workflows/cluster/rag_cluster_auto-e2e-sandbox12-readback.json`（真開票後的 KBDB 讀回證據）
- `workflows/cluster/rag_cluster_auto.deployed.json`（**2026-09-28 c14334 補**：stage 上那支
  `rag_cluster_auto` 的完整 graph 定義，租戶/網址用 `__NAMESPACE__`／`__CYPHER_BASE__` 佔位符，
  同 `workflows/gitea_ticket_triage.yaml` 慣例——repo 裡現在有一份重建得出 stage 上那一支的定義，
  不是只留 decide 節點的 JS 片段）
- `workflows/cluster/deploy_rag_cluster_auto.py`（部署殼：讀上面兩份檔案、代入佔位符、
  `POST /webhooks/named`。純部署動作，不含任何業務邏輯，避免 JS 邏輯與部署骨架各存一份漂移。
  用法：`ARCRUN_NS=<租戶> python3 workflows/cluster/deploy_rag_cluster_auto.py`）

### 🔴 2026-09-28（c14334）：分支瘦身——移除進了版控的內部資料快照

總管指出 `feat/cluster-workflow-r4` 帶了約 3,700 行內部資料快照進這個會對外出版本的產品
repo（整批 org 票的標題/內文、`mistakes.md` 全文節錄），且快照一進版控就開始過期。已移除：
`inkstoneco-org-open-issues-20260927.json`、`inkstoneco-open-issues-20260927.json`、
`inkstoneco-mistakes-sections-20260927.json`、`cluster_mistakes.json`、`cluster_issues.json`、
`stage-run-batch-a.json`、`stage-run-batch-b.json`。**分群結果的摘要數字保留在本檔**（群數/
單獨數/抽三群解說），原始輸入改為指路 Gitea API／`system-dev/wiki/mistakes.md`（本來就讀得到，
不需要副本）。保留下來的小型讀回證據（`kbdb-membership-final-readback.json`、
`cluster-hub-and-triplet-readback.json`、`step2-decision-ISEP190.json`、
`step3-decision-Arcrun243.json`、`rag_cluster_auto-e2e-sandbox12-readback.json` 等）只含個位數
筆記錄，不是批次快照，予以保留。**注意**：這幾個檔案的內容仍留在這條分支較早的 commit 歷史裡
（`git rm` 只讓它們從最新版消失），若要求歷史也乾淨，需要在合併 main 前用 squash 或
互動式改寫歷史清掉——這步涉及改寫已推送分支歷史，留給總管視情況決定要不要做。

（**後記**：總管已於 2026-09-28 squash 併入 main（`1ba17e7`），main 的歷史不含這些快照 blob；
`feat/cluster-workflow-r4` 分支已刪。以下段落接續在 main 之上，走新分支
`feat/cluster-criteria-dynamic-c14360a`。）

## 2026-09-28（第五輪，arcrun-rag-hand）：承接 comment 14360 A——門檻/上限改讀 KBDB，不再寫死

總管裁決 A：「`rag_cluster_auto` 用的相似度門檻與群大小上限，來自 KBDB 裡該用途的
`cluster_criteria`（改 KBDB 那筆就改行為，不必重推工作流）」，驗法是「把 `ticket` 用途那筆
`cluster_criteria` 的門檻改一個值，再開票，membership 的判定跟著變（貼改前改後讀回）」。

### 做法

在 `filter_opened` 與 `read_membership` 之間插入新節點 `read_criteria`
（`http_request GET /kbdb/records/by-template/cluster_criteria`），`decide` 節點改吃
`criteria_raw` 一起讀，找 `use_type=ticket` 那筆的 `sim_threshold`／`size_cap`，讀不到才退回
proposal 原定初值 0.22／8。KBDB 對齊「append-only、不 mutate」設計——「改一筆」的做法是
**補一筆新的**，不是真的更新舊 record（跟 `cluster_membership` 的寫法一致）。

### 🔴 這輪抓到兩個真 bug（都是「以為讀對了，其實一直是 fallback／舊值」這一類）

1. **`http_request` 節點輸出 `.data.body` 是 JSON 字串，不是已剝殼的物件。** 原本（含前一輪
   舊版 `decide`）直接綁 `{{read_membership.data.body.records}}`，對一個字串取 `.records`
   欄位永遠是 `undefined`——`existing_cluster_count` 其實**從第一輪起就一直是 0**，只是早期
   測試票彼此都夠不像（都判 `new`），這個病徵剛好被蓋住沒被發現。這輪要驗證「門檻改變會不會
   影響判定」時才第一次露餡（`decode` 出來的 `existing_cluster_count` 印在通知文字裡，一看
   就是 0，跟 KBDB 裡明明有 4 筆對不上）。修法：`{{node.data.body}}` 綁**整個字串**，在
   `code` 節點裡 `JSON.parse` 一次再取 `.records`。
2. **`GET /kbdb/records/by-template/:template` 讀回是新到舊排序，不是插入序由舊到新。**
   第一版讀 `criteria` 的邏輯用 `forEach` 逐筆覆蓋、假設「陣列越後面越新」去取『最後一筆』，
   結果拿到的其實是**最舊**那筆——改了門檻卻讀不到新值。修法：改成找**第一筆**命中
   `use_type` 的 record。

**這兩個 bug 一起導致了一個容易騙過人的假象**：改門檻後重跑，通知文字看起來「門檻」欄位是對的
（因為文字裡印的是這次讀到的 threshold），但如果沒印 `existing_cluster_count`／`criteria_source`
這兩個除錯欄位，光看 `action` 結果本身無法分辨「門檻真的生效」還是「剛好巧合判一樣」。這正是
為什麼這輪的 `decide` 節點刻意多回傳 `applied_sim_threshold`／`applied_size_cap`／
`criteria_source` 三個欄位——不是為了好看，是讓下一次驗證能直接讀出「這次到底吃到哪個值」，
不必用猜的。

### 驗（真實跑在 stage，四步前後對照）

用**無意義英文字彙**（`zqalphacrit` 等）造一個乾淨的種子群，確保跟庫裡任何既有票/教訓內容
都不會意外重疊，排除「相似度變化是因為別的雜訊」這個混淆因子：

| 步驟 | cluster_criteria(ticket).sim_threshold | 探測票 | 與種子群 sim | 判定 |
|---|---|---|---|---|
| before | 0.22（未改動） | `e2e-sandbox#9103` | 0.1898 | **new** |
| 改門檻 | 補一筆 0.15（append-only 新記錄） | — | — | — |
| after | 0.15（剛寫入那筆） | `e2e-sandbox#9105` | 0.1898（同一個 sim） | **attach → zq-seed-c14360** |
| 改回 | 補一筆 0.22（恢復原值） | — | — | — |

**同一個 sim 值（0.1898，刻意設計成介於 0.15～0.22 之間），只改 KBDB 裡的門檻、不重推工作流，
判定從 `new` 翻成 `attach`**——這就是「改 KBDB 那筆就改行為」的直接證據。完整請求/回應存
`workflows/cluster/rag_cluster_auto-c14360a-threshold-readback.json`。

驗完把 `ticket` 門檻補一筆改回 0.22（append-only，不影響已經跑過的 membership 紀錄），
不留一個偏離 proposal 原定初值的狀態在 stage 上。

### 沒動的部分

- `size_cap` 同一套讀法已經接上（跟 `sim_threshold` 共用 `read_criteria` 這次讀回），但這輪
  只實測驗證了 `sim_threshold` 的「改值→判定變」，沒有另外造一組測資驗 `size_cap`（滿了要
  跳過那個群）——邏輯與 `sim_threshold` 對稱，判斷風險低，但誠實列出沒有另外驗過。
- `wiki`／`mistakes` 兩個 use_type 的門檻讀法邏輯一樣（`CRITERIA_USE_TYPE` 目前寫死
  `'ticket'`），要接上就是把這個常數換成呼叫端傳入的參數——留給下面 B 項的提案處理。

### 這輪異動/新增的檔案

- `workflows/cluster/rag_cluster_auto_decide_node.js`（改寫：新增 `read_criteria` 解析、
  兩個 bug 的修法都在這份）
- `workflows/cluster/rag_cluster_auto.deployed.json`（改寫：新增 `read_criteria` 節點與邊，
  `decide` 的 input 綁定改為 `.data.body`；新增 `_note_http_request_body_shape` 記錄第一個 bug）
- `workflows/cluster/rag_cluster_auto-c14360a-threshold-readback.json`（本輪四步前後對照的
  完整證據）

## 2026-09-28：回應 c14360 B——wiki／mistakes 觸發點放哪，先提案不動手

總管裁決 B 要求「先回票上提案『觸發點放哪、為什麼』再動手」，見下面 issue 留言；這裡只記錄
結論，提案全文在票的留言裡（避免同一件事在兩個地方各存一份、彼此漂移，見 InkStoneCo 派工鐵律
之二）。

（**後記**：總管已裁決 c14501——A ✅ 併 main `339e37c`；B① 核准動手（觸發點在本 repo、
不新增 webhook，四題全否）；B② 已開 `inkstone/ISEP#232` 並掛成 `inkstone/InkStoneCo#157`
前置，那半段交 ISEP，本票只要保證分群那一側收得下 `mistakes` 用途。以下接續在
`feat/cluster-wiki-trigger-c14501b1` 分支。）

## 2026-09-28（第六輪，arcrun-rag-hand）：承接 c14501 B①——wiki 卡片寫入即自動分群

### decide 泛化：同一支邏輯服務多個 use_type

`rag_cluster_auto` 的 `decide` 節點原本把 `use_type='ticket_auto'`／`CRITERIA_USE_TYPE='ticket'`
寫死。這輪改成呼叫端傳 `input.use_type` 決定要讀哪筆 `cluster_criteria`、寫進哪個 membership
桶；同時新增 `item_id`／`item_title`／`item_labels` 三個泛化欄位，讓非開票的用途（wiki／未來
mistakes）可以直接傳識別資訊，不必套 Gitea issue 的 `repo`/`number`/`title`/`labels` 形狀。
沒傳這些欄位時完全比照 c14360 A 之前的行為（`use_type` 預設 `'ticket'`，membership 桶名沿用
歷史值 `ticket_auto`，不改名破壞既有讀回）。

### 🔴 這輪抓到的真 bug：可選欄位沒代入時不是 `undefined`，是字面模板字串

第一次上線就把已經驗過的開票路徑弄壞：`rag_cluster_auto` 收到一般 Gitea 事件（沒帶
`use_type`/`item_id` 這些新欄位）時，`decide` 節點吃到的 `input.use_type` **不是**空字串或
`undefined`，而是**原封不動的 `"{{input.use_type}}"` 這串文字**——用『`input.x ? ... : 預設值`』
判斷「有沒有傳」對這種情況一律誤判成「有傳」。實測看到的壞值：`criteria_source` 變
`fallback_default`、`cluster_id` 裡混進沒解析的模板字面文字。

修法：新增 `opt()` helper（`rag_cluster_auto_decide_node.js` 開頭），把「看起來像沒被代入的
模板字串」（`/^\{\{[\s\S]*\}\}$/`）一併當成沒傳，所有可選 input 欄位（`use_type`／`item_id`／
`item_title`／`item_labels`／連帶 ticket 路徑本來就用的 `repo`／`number`／`title`／`labels`）
都改經過它，不再裸用三元判斷。**這是這條工作流第三輪連續抓到「以為讀對了其實吃到假值」
這一類的 bug**（c14360 A 的兩個＋這次這個），一個共通教訓：**Arcrun 的模板引擎對「呼叫方沒帶
的欄位」不會讓你安全地用 truthy 判斷，一定要先驗證「這個值是不是看起來像沒被代入」。**

**回歸驗證**：修好後重跑 `e2e-sandbox#9201`（一般開票事件，不帶任何泛化欄位）——
`use_type=ticket_auto`、`item_id=inkstone/e2e-sandbox#9201`、`criteria_source=kbdb_cluster_criteria`、
門檻 0.22，跟 c14360 A 驗過的行為完全一致，證明泛化沒有破壞既有路徑。

### 觸發點：`rag_ingest_card` 內部呼叫，不新增 Gitea webhook

Wiki 卡片是透過 Arcrun 既有的 `rag_ingest_card` workflow 寫進 KBDB（`daemon-beta task 5` 的
雲端收口，本來就部署在同一個 youlin stage 租戶）。在它的 `parse_card` 節點（解析卡片內容，
輸出 `page_name`／`blocks`）成功之後，新增一條 **`ON_SUCCESS` 分支**（不影響既有兩條
`FOREACH` 分支寫 block／triplet 的行為）：

```
parse_card --ON_SUCCESS--> prep_cluster_wiki（code：組 item_id='kb://'+page_name、
  item_title=page_name+第一段內容片段）
prep_cluster_wiki --ON_SUCCESS--> trigger_wiki_cluster（http_request POST 同租戶
  rag_cluster_auto/query，帶 use_type='wiki'）
```

這是**同租戶 workflow 互呼**（同 `notify_leo`／`rag_cluster_step` 既有的跨 workflow 呼叫慣例），
不是新開 Gitea webhook——紅線「不新開 webhook」不受影響。patch 腳本
`workflows/cluster/patch_rag_ingest_card_wiki_trigger.py` 是冪等的（先讀現況、只在缺節點/邊時
才補），可重跑不會疊加第二份。

### 驗（真實跑在 stage，端到端，不是模擬）

1. 補一筆 `cluster_criteria`（`use_type=wiki`，`sim_threshold=0.22`）。
2. 手動 `/query` 探測一次，確認 `decide` 泛化後 wiki 路徑本身正確（`action=new`）。
3. 用 `patch_rag_ingest_card_wiki_trigger.py` 幫 `rag_ingest_card` 接上新分支。
4. **真的呼叫 `rag_ingest_card`**（`POST /webhooks/named/rag_ingest_card/query`，帶一段真實
   `card_content`）——**沒有另外呼叫任何 MCP 或 curl 去做分群**——KBDB `cluster_membership`
   （`use_type=wiki`）自動從 1 筆變 2 筆，新那筆 `item_id=kb://c14501-ingest-test`、
   `action=attach`、`sim=0.424`，且既有的「萃卡寫進 blocks」行為沒被新分支影響（`kbdb_search`
   讀回那個 block 正常存在）。完整記錄：
   `workflows/cluster/rag_ingest_card-wiki-cluster-trigger-readback.json`。

### 沒做的部分（誠實列）

- **mistakes 用途**（B②）本票只保證分群那一側收得下（`decide` 已泛化，可直接傳
  `use_type='mistakes'`），實際的「寫入時／收工時」觸發點在 `inkstone/ISEP#232`，不在本票。
- `rag_ingest_card` 這個 workflow 本身**不是** arcrun-rag repo 名下的檔案（它是 Arcrun／
  cypher-executor 的既有 seed workflow，部署在同一個 youlin 租戶）——這輪只用
  `GET/POST /webhooks/named/rag_ingest_card/*` 這組既有 HTTP 介面去讀/改它在 stage 上的定義，
  沒有動 Arcrun repo 的原始碼；patch 腳本存在 arcrun-rag 這邊只是因為這張票的邏輯歸屬在這裡。
- 沒有測 `rag_ingest_card` 的 upsert（覆寫既有卡片）路徑會不會重複觸發分群並寫出第二筆
  membership——目前每次呼叫都會新增一筆（append-only 設計本來就允許同一個 item_id 出現多筆
  歷史記錄，`aggregate_clusters` 依 `cluster_id` 加總，不會因為重複 item_id 而算兩次「新成員」，
  但没有專門造這個情境驗證過）。

### 這輪新增的檔案

- `workflows/cluster/rag_cluster_auto_decide_node.js`（改寫：新增 `opt()` helper、`use_type`／
  `item_id`／`item_title`／`item_labels` 泛化欄位）
- `workflows/cluster/rag_cluster_auto.deployed.json`（改寫：`decide` 的 input 綁定新增四個
  泛化欄位；新增 `_note_optional_field_template_literal` 記錄這輪的 bug）
- `workflows/cluster/patch_rag_ingest_card_wiki_trigger.py`（冪等的 patch 腳本，幫
  `rag_ingest_card` 接上 wiki 分群分支）
- `workflows/cluster/rag_ingest_card-wiki-cluster-trigger-readback.json`（本輪端到端驗證的
  完整記錄）

（**後記**：總管驗收 c14522 時指出這輪的 patch 是「執行期改的，源頭沒動」——下面
「第七輪」把它改成長在源頭，`patch_rag_ingest_card_wiki_trigger.py` 已刪除。）

## 2026-09-28（第七輪，arcrun-rag-hand）：承接 c14526——wiki 分群分支搬進源頭定義

### 問題：執行期 patch 只改了 stage，源頭與安裝器產物都沒跟上

上一輪用 `patch_rag_ingest_card_wiki_trigger.py` 直接對 stage 上 `rag_ingest_card` 的
**執行期定義**下手（`GET/POST /webhooks/named/rag_ingest_card/*`），沒有動
`workflows/rag-ingest-card.local.yaml`（源頭）與 `installer/src/workflows.json`（安裝器打包
用的產物）。總管指出兩個後果：① 下次照本 repo 慣例「從源頭重推 stage」，wiki 分群分支會被
源頭的舊定義蓋掉、悄悄消失；② 使用者裝到的是 `workflows.json` 那份，永遠不會有這條分支——
兩份會漂，漂的那份會安靜地騙人（同 D64/單一真相源那類教訓）。

### 做法：照本 repo 既有的產生方式，不手改產物

1. **改源頭**：在 `workflows/rag-ingest-card.local.yaml` 的 `parse_card` 之後新增第三條
   `ON_SUCCESS` 出邊 `prep_cluster_wiki -> trigger_wiki_cluster`，內容與上一輪 patch 進 stage
   的兩個節點逐字一致，只是換成放進 YAML 的 `flow`／`config` 兩段，`trigger_wiki_cluster` 的
   URL/租戶改用 `__CYPHER_BASE__`／`__NAMESPACE__` 佔位符（不是硬編 `yuga3bse`）。
2. **重編**：跑本 repo 既有的 `installer/scripts/compile-workflows.mjs`（帶
   `CYPHER_BASE`／`CYPHER_NS` 讓它用引擎自己的 parser 重編圖，因為 `flow` 變了觸發
   「預編圖保全閘」要求重編，不能沿用舊圖）——**沒有手改 `workflows.json` 一個字**，
   `rag_ingest_card` 從 15 節點/14 邊變成 17 節點/16 邊。跑 `--check` 確認產物與源頭一致。
3. **從源頭重推**：用本 repo 既有的「新版實例補推單一 workflow」工具
   `install/push-workflow-update.sh rag_ingest_card`（讀 `installer/src/workflows.json` 裡
   已編譯好的 graph，不是再手動組一次 payload）推上 youlin stage。
4. **同一個端到端驗法仍然過**：`POST rag_ingest_card/query` 帶一段真的 `card_content`——
   `cluster_membership`（`use_type=wiki`）自動從 2 筆變 3 筆，新那筆 `item_id` 精確對應剛
   ingest 的那張卡、`action=attach`。完整記錄：
   `workflows/cluster/rag_ingest_card-source-recompile-readback.json`。
5. **拿掉不再需要的 patch 腳本**：`workflows/cluster/patch_rag_ingest_card_wiki_trigger.py`
   已刪除——源頭與安裝器產物已經帶著這條分支，不需要執行期補丁。

### 🔴 誠實列出：這條分支目前只在有 `rag_cluster_auto` 的實例上才會真的成功

`trigger_wiki_cluster` 呼叫的 `rag_cluster_auto` **不在** `compile-workflows.mjs` 的 `FILES`
清單裡（目前只有 `graph_neighbors`／`rag_chat`／`rag_ingest_card`／`rag_takedown_direct` 四支
隨安裝器出貨）——一般使用者的實例裝不到 `rag_cluster_auto`，這條新分支在那些實例上會打
404。**但這只是這條分支自己失敗**：它是 `parse_card` 三條出邊裡獨立的一條（另外兩條既有
`FOREACH` 邊各自處理 block／triplet，互不牽連），不影響卡片本身寫進 KBDB 的既有行為。
要讓一般使用者也收到分群，需要另外把 `rag_cluster_auto` 也編進安裝器的 `FILES` 清單——**不在
這張票的範圍內**，這裡只誠實記錄現況，YAML 源頭裡也留了同樣的註解。

### 這輪新增/移除的檔案

- `workflows/rag-ingest-card.local.yaml`（改寫：新增 `prep_cluster_wiki`／`trigger_wiki_cluster`
  兩個節點與對應的 flow 邊，源頭現在就帶著 wiki 分群分支）
- `installer/src/workflows.json`／`installer/oauth-prototype/workflows.json`（用
  `compile-workflows.mjs` 重編產生，非手改；17 節點/16 邊）
- `workflows/cluster/rag_ingest_card-source-recompile-readback.json`（本輪「從源頭重推後
  端到端驗法仍過」的完整記錄）
- ~~`workflows/cluster/patch_rag_ingest_card_wiki_trigger.py`~~（已刪除，不再需要）

## 2026-09-28（第八輪，arcrun-rag-hand）：承接 c14542——分群例行結果不再發 Telegram

### 問題

`rag_cluster_auto` 每跑一次最後都走 `notify_done` 發一則 Telegram 給 leo。總管指出這已經造成
真實干擾：每張新票 leo 收兩則（`gitea_ticket_triage` 分診一則＋這裡分群一則），
`inkstone/ISEP#232`（教訓寫入即分群）一上線後每次收工有新教訓又再響一次——「這筆歸進第幾群」
根本不是需要 leo 回應的事（CLAUDE.md 規則五：一天只看兩眼、要回一個詞的東西才值得響）。
這件事擋著 `inkstone/ISEP#232` 出貨。

### 做法：直接拿掉，不是換成「有條件才通知」

現況**沒有任何「需要人看」的信號**：proposal §5 的三個結構信號（共鄰密度／孤兒聚團／扇出超額）
都還沒實作，`size_cap` 滿了目前只是讓 `decide` 略過那個候選群（見 `existingClusters.forEach`
裡的 `if ((c.size||0) >= sizeCap) return;`），不會產生任何特殊事件。既然沒有信號可以拿來當
「該不該通知」的判準，這次是**單純拿掉** `write_membership` 之後的 `notify_done` 節點與邊，
不是做一個「有條件才響」的機制去包裝一個不存在的條件。等 proposal §5／§6 的結構信號真的做出來，
才是重新接通知的時機——接的位置會是「信號亮起時」，不是每次寫 membership 都接。

### 🔴 這輪順手抓到的第三個真 bug（跟 c14360/c14501 同一類，但這次差點被忽略）

拿掉 `notify_done` 後重推時，`rag_cluster_auto` 突然**每一次呼叫都回 `HTTP 530`／
`error code 1016`（Cloudflare origin DNS error）**——但只有這個名字的 workflow 會這樣，
把完全相同的 graph 部署成別的名字（`debug_probe_c14542d`）卻正常。追查發現：
`workflows/cluster/deploy_rag_cluster_auto.py`（上一輪就已經在 repo 裡的部署殼）把
`cypher_base` 的預設值寫成 `f"https://arcrun-cypher-executor.{ns}.workers.dev"`——
對 youlin 是錯的：youlin 的 CF 帳號子網域是 `arcrun-yuga3bse`，namespace 是 `yuga3bse`，
**兩者不是「同一個字串去掉字首」那麼簡單的關係**（namespace 與帳號子網域是分開設定的兩個
東西，只是這個測試帳號的命名剛好相似），這個「猜」法組出一個不存在的網域。

**為什麼危險**：`http_request` 零件**不會把非 2xx 回應當節點失敗**——URL 打錯只會讓錯誤
訊息靜靜混進正常回應的 `data.body`，外層 `verdict` 照樣顯示 `success`（`arcrun_list_recent_executions`
證實了這件事：失敗的那幾次全部標 `success`，只是 `duration_ms` 略短）。這支部署殼**先前從沒
真的被跑過**（上一輪只用它「重建 graph 再拿去給 `arcrun_validate_yaml` 驗證」，而 dry-run 只
驗 schema 形狀、不驗網域能不能連，所以這個 bug 一直沒被抓到，直到這輪第一次真的執行它）。

修法：`deploy_rag_cluster_auto.py` 拿掉「從 namespace 猜網域」這個預設值，改成
`ARCRUN_CYPHER_BASE` 必填環境變數（同 `install/push-workflow-update.sh` 既有慣例：網域一律
由呼叫端明講，不衍生、不猜）；另外補上 `User-Agent: curl/8.5.0`（沒帶會被 WAF 擋 403，
是這幾支部署腳本共通的既有坑，`push-demo-workflow.sh`／`push-workflow-update.sh` 都寫過同一行
注解，這支先前漏掉是因為從沒真的執行過就沒撞到）。**這是第三輪連續抓到「表面上跑完了、其實
吃到假值／打錯地方」這一類 bug**（c14360 A 兩個＋c14501 一個＋這次這個）。

### 驗（真實跑在 stage）

修好部署殼後重推，`rag_cluster_auto/query` 立刻恢復正常（真的寫入 `cluster_membership`），
且**回應內容不再含任何 Telegram 訊息回顯**（原本每次回應都會夾帶 `notify_leo` 呼叫的
Telegram API 原始回應，現在乾淨只剩 `write_membership` 的寫入結果）。ticket 與 wiki 兩條路徑
都各測過一次，皆正常且安靜。

### 這輪異動的檔案

- `workflows/cluster/rag_cluster_auto.deployed.json`（改寫：拿掉 `notify_done` 節點與對應邊，
  新增 `_note_notify_removed_c14542` 記錄原因與未來重接的時機點）
- `workflows/cluster/rag_cluster_auto_decide_node.js`（未變動——這輪只動 workflow 骨架，
  決策邏輯本身沒有改）
- `workflows/cluster/deploy_rag_cluster_auto.py`（修正：`cypher_base` 不再從 namespace 猜，
  改成 `ARCRUN_CYPHER_BASE` 必填環境變數；補上 `User-Agent` 避免 WAF 403）

## 2026-09-28（第九輪，arcrun-rag-hand）：承接 c14569——`trigger_wiki_cluster` 補 `ON_FAIL` 邊，不再讓一般使用者的卡片回報 success:false

**total 擋的理由**：`rag_cluster_auto` 沒進 `installer/scripts/compile-workflows.mjs` 的
`FILES` 清單 ⇒ 一般使用者的實例裝不到它 ⇒ `rag_ingest_card` 裡 `trigger_wiki_cluster`
呼叫它一定 404。過去覺得「反正是獨立分支，不影響 block/triplet」就算了——但
`inkstone/Arcrun#254`（已併 Arcrun main，待部署）會讓「沒有 `ON_FAIL` 邊接住的節點失敗」
直接讓整個 execution 的外層 `success` 變 `false`。一旦 #254 部署，這條分支就會讓
**每一個真實使用者的每一張卡**回報 `success:false`（即使 block/triplet 都正常寫入）。

**選擇**：三選一裡選第三條（total 原話兩選一是「裝進安裝器」vs「拔掉分支」，
但讀了 Arcrun 引擎源碼後發現有更小的解）——**幫 `trigger_wiki_cluster` 補一條 `ON_FAIL`
邊**，接到一個純吸收節點 `wiki_cluster_absorb_fail`（固定回 `success:true`）。理由：

- `cypher-executor/src/lib/graph-executor.ts` 的 `deriveExecutionVerdict()`（#254 新增）
  判斷「節點失敗算不算要緊」的依據，就是**這個節點有沒有 `ON_FAIL` 出邊**——
  有邊接住＝視為已處理，不會讓外層 `success` 变 false。
- 這個邊型別**引擎本來就支援**，不是新發明——`workflows/rag-ingest-cards.local.yaml`
  的 `fetch_index >> ON_FAIL >> build_recompute` 已經在用同一招（INDEX 沒變照樣
  recompute，不當例外處理）。
- 這樣既不用把 `rag_cluster_auto` 塞進安裝器（那張票的範圍之外），也不用把整條
  wiki 分群分支從源頭拔掉（c14526 才剛把它從 runtime patch 搬進源頭）——分群「失敗」
  這件事，本來就該只影響分群本身，不該波及卡片有沒有寫進知識庫這個更基本的保證。

**改了什麼**：
- `workflows/rag-ingest-card.local.yaml`：
  - `flow` 新增一條邊：`"trigger_wiki_cluster >> ON_FAIL >> wiki_cluster_absorb_fail"`
  - `config` 新增節點 `wiki_cluster_absorb_fail`（`__CODE_URL__`，固定回
    `{success:true, wiki_cluster_skipped:true, reason:'...'}`）
  - 更新原本「已知限制」註解，講清楚失敗不再波及外層 `success`
- `installer/src/workflows.json`、`installer/oauth-prototype/workflows.json`：
  用 `compile-workflows.mjs`（帶 `CYPHER_BASE`/`CYPHER_NS`，flow 有變一定要重編圖，
  不是手改 JSON）重編，`rag_ingest_card` 17→18 節點、16→17 條邊
- 用 `install/push-workflow-update.sh rag_ingest_card` 把**安裝器編出的那份**（不是
  手推版）推上 youlin stage

**驗證**（照 total 指定的方法：「照安裝器打出來的那一份，在 stage 上重推後收一張卡，
外層 success 為 true 且 membership 有寫（或確認沒有那條分支）」——三段都做了）：

1. **`GET .../rag_ingest_card/definition` 確認邊真的在編出來的圖裡**：
   `{"from":"trigger_wiki_cluster","to":"wiki_cluster_absorb_fail","type":"ON_FAIL"}`，
   節點數 18、邊數 17，與編譯輸出一致。
2. **rag_cluster_auto 存在時（youlin 現狀）**：收卡 `c14569-test-with-cluster`，
   外層 `{"success":true,...}`；`GET /kbdb/records/by-template/cluster_membership`
   查得到對應的 `item_id:"kb://c14569-test-with-cluster"` 記錄（`action:"new"`）。
3. **模擬一般使用者實例（rag_cluster_auto 不存在）**：先
   `DELETE .../webhooks/named/rag_cluster_auto` 確認真的刪掉
   （`GET .../rag_cluster_auto/definition` 回 `{"error":"找不到 workflow..."}`），
   再收卡 `c14569-test-without-cluster`：
   外層回 `{"success":true,"data":{"success":true,"wiki_cluster_skipped":true,
   "reason":"rag_cluster_auto not installed or unreachable on this instance"}}`——
   **`ON_FAIL` 邊確實接住了 404，外層 success 沒有變 false**。
   同時用 `GET /kbdb/search?q=c14569-test-without-cluster` 確認 block 照樣寫進去了
   （`entry_type:"block"`，`page_name:"c14569-test-without-cluster"`）——分群失敗
   完全沒影響知識庫寫入。
   `GET /kbdb/records/by-template/cluster_membership` 確認**沒有**對應
   `c14569-test-without-cluster` 的記錄（本來就不該有）。
4. **重推 `rag_cluster_auto` 恢復 youlin 原狀**（`deploy_rag_cluster_auto.py`），
   再收一張卡 `c14569-test-restored` 確認分群功能真的恢復：外層 `success:true`，
   membership 寫入 `action:"new"`。

**沒做的（誠實列）**：
- 沒有真的去改「一般使用者的實例」測試（那需要一個乾淨的、從未部署過
  `rag_cluster_auto` 的真實安裝環境）——用「在 youlin 上臨時刪掉 `rag_cluster_auto`
  再驗證、驗完馬上重推復原」模擬同樣的失敗形狀，這是可逆的操作，過程中沒有
  影響其他任何測試資料。
- `inkstone/Arcrun#254` 本身尚未部署到 Arcrun 生產——這次驗證的是「引擎讀
  `ON_FAIL` 邊來路由」這件事**現在就存在**（`fetch_index`/`build_recompute` 已經在用），
  而不是驗證 `deriveExecutionVerdict()` 部署後的行為本身（那要等 #254 上線才能直接測）。
  但邊的語意（節點失敗＋有 ON_FAIL 出邊＝視為已處理）已讀過 #254 的原始碼確認過。
- 測試留下的三張測試卡（`c14569-test-with-cluster`／`c14569-test-without-cluster`／
  `c14569-test-restored`）與對應的 4 筆 `cluster_membership` 記錄目前還留在 youlin
  stage KBDB 裡，沒有清掉——都是明顯帶 `c14569-test-` 前綴的測試資料，之後要清可以
  按 `page_name`/`item_id` 篩選刪除。

### 這輪異動的檔案

- `workflows/rag-ingest-card.local.yaml`（新增 `wiki_cluster_absorb_fail` 節點 +
  `trigger_wiki_cluster >> ON_FAIL >> wiki_cluster_absorb_fail` 邊；更新已知限制註解）
- `installer/src/workflows.json`、`installer/oauth-prototype/workflows.json`
  （用 `compile-workflows.mjs` 重編，非手改）

## 2026-09-28（第十輪，arcrun-rag-hand）：承接 c14669——③ 總編輯（結構信號自動升格 hub＋章節超額提案 split/merge）

**票本文（leo 08-04 規格）三段式**：① 萃卡（現有）② 安置（前幾輪做完，票／wiki／
mistakes 三條路的 new/attach 都驗過）③ **總編輯**——結構信號亮起時自動長出 hub 卡、
維護目錄；章節預算超額觸發 merge／split。這輪做③，不靠人工判定（c12745 那次
demo-gov-1 升格是手動）。

**做了什麼**：`rag_cluster_auto` 的 `write_membership` 成功之後多接一段「結構信號」
判斷（不新開 webhook，仍是同一個 workflow 內部往下走）：

```
write_membership → check_hub_exists（讀 cluster_hub，看這個 cluster_id 有沒有已升格）
                 → hub_editor（三選一）
                     ├─ create_hub   （沒 hub 且成員數 ≥ hub_threshold）
                     │    → build_hub_card（workers_ai_chat，免金鑰，看著同群成員
                     │      標題寫摘要卡）→ finalize_hub_card（解析成 title/summary）
                     │      → post_hub_card（寫進既有的 cluster_hub template）
                     │      → post_toc_entry（寫一筆 wiki_toc 當目錄項）
                     ├─ propose_split（有 hub 且成員數 > chapter_budget）
                     │    → build_split_proposal（純機械組字，不叫 LLM）
                     │      → post_split_proposal（寫進新建的 cluster_split_proposal
                     │        template，status=pending——只留提案，不搬動任何既有卡）
                     └─ noop（都沒超過）→ 結束
```

門檻讀法比照 c14360 A：同一筆 `cluster_criteria`（`use_type` 對應）多讀兩格
`hub_threshold`／`chapter_budget`，沒設就用預設值 4／10（見下方「已知限制」——
這兩格目前其實**覆寫不了**，一律吃預設值）。

**新建的 KBDB template**：`wiki_toc`（書脊/目錄，一個 hub 一筆：use_type／cluster_id／
title／hub_record_id／member_count／updated_at）、`cluster_split_proposal`（一次提案
一筆：use_type／cluster_id／member_count／budget／proposed_action／detail／status／
created_at／source_ticket）。`cluster_hub` template 是之前某輪已經建好的（slots：
use_type／cluster_id／title／summary／member_ids_json／promoted_at／source_ticket），
沿用它，沒有重造。

**這輪抓到的三個真 bug（都在實測時發現，不是憑空猜）**：

1. **`by-source` 路由不是通用的**：一開始想讓 `check_hub_exists` 打
   `GET .../records/by-source/:template?field=&value=`（跟 c14569 那份 `list_old_triplets`
   同一種路由）查「這個 cluster_id 有沒有 cluster_hub 記錄」——結果這條路由**只認
   白名單內的 template**（`inkstone/Arcrun` PR #225 是專門為 `triplet` 開的），打
   `cluster_hub` 在路由層直接 404。用「故意帶錯 token 一樣 404（不是 401）」證實是
   路由沒認得這個 template 名字，不是認證問題。`http_request` 零件把非 2xx 一律
   當節點失敗，`check_hub_exists` 又沒有 `ON_FAIL` 邊接住，於是「該不該升格」的
   判斷從第一步就悄悄斷了——而現行引擎（`inkstone/Arcrun#254` 部署前）不會讓這種
   斷點波及外層 `success`，所以「分群結果都對、hub 卻從沒出現」這件事完全不會報錯，
   連續兩批測試資料都撞到才發現。修法：改回跟 `read_criteria`／`read_membership`
   一致、已驗證能用的 `by-template` 路由，在 `hub_editor` 裡自己依 `cluster_id` 過濾。
2. **KBDB 對 template 沒宣告的 slot 是靜默丟掉，不是報錯**：一開始建了 `hubtest`／
   `hubtest2` 兩筆 `cluster_criteria` 測試記錄，想覆寫 `hub_threshold`／`chapter_budget`
   （設成 3／5 方便快速驗收），結果讀回這兩個欄位整個消失——因為 `cluster_criteria`
   這個 template 建立時宣告的 slots 只有 `use_type/criteria_text/sim_threshold/
   size_cap/trigger/source_ticket`，`hub_threshold`／`chapter_budget` 不在清單裡，
   KBDB 寫入時直接無聲丟掉這兩格，而不是報錯拒寫（跟 `rag-ingest-card.local.yaml`
   `machine` slot 那個已知模式一樣）。查過 KBDB 沒有「幫既有 template 加 slot」的
   API（`PATCH`/`PUT /kbdb/templates/:id` 都 404，重複 `POST` 同名字建立會 500）。
   **結果是這兩個門檻目前其實覆寫不了，一律吃程式碼預設值 4／10**——這帶來一個
   意外的好處：既然覆寫沒生效，驗收乾脆就直接照預設值 4／10 走（11 個成員才觸發
   split 提案），反而更貼近「一般使用者從沒動過 criteria」的真實情境。
3. **KBDB 寫入要求 values 全部是字串**：`hub_editor` 最初回傳 `member_count` 等欄位
   是 JS number，模板直接塞進 `post_toc_entry`／`post_split_proposal` 的 body_json
   後被 KBDB 拒寫（`"values must be an object of {slot: string}"`）。修法：`hub_editor`
   回傳前一律 `String()` 過，跟 `decide.js` 既有欄位（`sim`／`decided_at`）的做法一致。

**驗證（在 youlin stage 上真跑，不是紙上推演）**：

- 用兩個獨立的 `use_type`（`hubtest`／`hubtest2`，不動 wiki/ticket/mistakes 既有桶）
  隔離測試，避免干擾其他輪已驗過的真實資料
- **① 群長到門檻自動升格 hub**：連續送 4 筆高度相似的測試項目（`hubtest2-item-1..4`），
  第 4 筆（成員數達到預設 `hub_threshold=4`）觸發 `create_hub`，`workers_ai_chat`
  真的看著 4 個成員標題產生一張繁中摘要卡（「第二輪升格驗收主題：總編輯自動化探討」
  ＋ 4 句摘要），讀回 `cluster_hub` 記錄與對應 `wiki_toc` 目錄項都寫進去了
- **② 群繼續長，超章節預算觸發 split 提案**：繼續送到第 11 筆（超過預設
  `chapter_budget=10`），讀回 `cluster_split_proposal` 記錄：`member_count:"11"`，
  `budget:"10"`，`proposed_action:"split"`，`status:"pending"`，`detail` 裡機械組出
  「超額 1、最近加入哪幾個成員、建議 split 或 merge」，且**沒有任何既有卡或 hub
  被搬動或改寫**（cluster_hub 記錄從頭到尾只有那一筆，沒有被覆寫）
- **③ 迴歸測試**：另外送一筆舊的 ticket 路徑事件（`use_type` 走預設 `ticket`，
  形狀比照 Gitea webhook），確認 attach 到既有真實票群（`ticket_auto-...-9201`，
  這是前幾輪已驗過的真實資料）、`sim` 正常計算——證明這輪的新增不影響原本已驗
  過的開票路徑

**沒做的（誠實列）**：
- **merge 提案完全沒做**，只做了 split。票本文寫「章節預算超額必觸發 merge／split」，
  這輪只實作了「單一群過大 → 建議 split」；「兩個群高度重疊 → 建議 merge」需要
  跨群相似度比較（目前的分群演算法只算「新項目 vs 既有群」，沒有「群 vs 群」的
  比較），這次沒做，`build_split_proposal` 的文字裡有提到「若跟別的群高度重疊也可
  考慮 merge」但那只是提示文字，不是真的偵測出來的
- **hub_threshold／chapter_budget 事實上覆寫不了**（見上面 bug 2），所有 use_type
  現在都是同一組預設值 4／10，沒有辦法像 `sim_threshold`／`size_cap` 那樣按
  use_type 各自調整——要解要嘛補一支「改 template slots」的 KBDB 端點，要嘛把這兩個
  門檻另外存在別的地方（例如塞進 `criteria_text` 用字串解析，比較醜）
- 這輪的測試資料（`hubtest`／`hubtest2` 兩組 criteria、對應的 11+3 筆
  `cluster_membership`、2 筆 `cluster_hub`、2 筆 `wiki_toc`、1 筆
  `cluster_split_proposal`，以及第一次手動 debug 時留下的 1 筆 `wiki_toc` probe
  記錄）都還留在 youlin stage KBDB，沒有清掉——`use_type=hubtest*` 或內容明顯
  帶「probe」字樣的都是這輪測試痕跡，之後要清可以直接篩掉
- `wiki_toc` 目前沒有任何讀取端（portal／MCP）在用它，這輪只確保「寫得進去、
  結構對」；要不要接到某個「瀏覽目錄」的畫面不在這張票範圍內

### 這輪異動的檔案

- `workflows/cluster/rag_cluster_auto.deployed.json`（新增 10 個節點：
  `check_hub_exists`／`hub_editor`／`gate_create_hub`／`build_hub_card`／
  `finalize_hub_card`／`post_hub_card`／`post_toc_entry`／`gate_split`／
  `build_split_proposal`／`post_split_proposal`；16 個節點、15 條邊）
- `workflows/cluster/rag_cluster_auto_decide_node.js`（多算 `cluster_member_count`／
  `cluster_member_titles_json`／`cluster_member_ids_json`／`hub_threshold`／
  `chapter_budget` 五個欄位供③總編輯用，既有欄位與行為不變）
- `workflows/cluster/rag_cluster_auto_hub_editor_node.js`（新增，三選一決策）
- `workflows/cluster/rag_cluster_auto_finalize_hub_card_node.js`（新增，解析 LLM 回應）
- `workflows/cluster/rag_cluster_auto_build_split_proposal_node.js`（新增，機械組提案文字）
- `workflows/cluster/deploy_rag_cluster_auto.py`（部署殼改成通用：任何節點的
  `code` 只要是 `__SEE_<檔名>.js__` 都會去讀對應檔案貼進去，不再只認 `decide` 一個節點）

## 2026-09-28（第十一輪，arcrun-rag-hand）：承接 c14824「還沒通的」第 1 條——merge 提案

**背景**：總管審完 c14669（split 半邊）後在 c14824 列出三件還沒通的事，第 1 條是
「merge 提案：規格 §0『章節預算是硬上限，超額必觸發 merge／split』——只做了 split。
要有『群 vs 群』重疊判斷，兩群高度重疊時產生 merge 提案（同樣只提案、pending、不搬動）」。
c14825 指名這輪做這個。分支 `feat/cluster-merge-proposal-c14825`，從 main `efb7f2e`
（c14669 剛併）開出。

### 做了什麼

`decide.js` 新增「群 vs 群」重疊比較（c14669 原本只有「新項目 vs 既有群」的 attach
判斷，那是不同的計算）：算出這個項目寫入後、它所屬那一群的**最終 centroid**
（attach＝既有 centroid＋這次的 vec；new＝只有這次的 vec），拿它跟**其他**群
（排除自己，只跟已達 `hub_threshold`「夠格當章節」的群比較，避免拿一個單筆雜訊群
硬湊成候選）逐一算 cosine 相似度，回傳 `merge_candidate_cluster_id`／
`merge_candidate_sim`。

`hub_editor.js` 在 `hasHub && memberCount > chapterBudget` 時多一層判斷：候選群
**也已經有 hub**（沿用同一份 `check_hub_exists` 讀回結果，不多打一次 API）且相似度
`>= MERGE_SIM_THRESHOLD`（寫死 0.5，同 `hub_threshold`／`chapter_budget` 的已知
限制——`cluster_criteria` 沒有這格可覆寫）→ `propose_merge`；否則沿用原本的
`propose_split`。

新節點 `build_merge_proposal`（純機械組字，不叫 LLM，同 `build_split_proposal` 的
精神）：把「這群超額多少、跟哪個既有章節重疊、重疊到什麼程度」寫成 `detail` 文字。
**merge 提案沿用既有的 `cluster_split_proposal` template**（`proposed_action='merge'`，
target 群/hub 標題/相似度寫進 `detail` 自由文字），**沒有新增 KBDB template**——
跟 split 提案共用同一張表，這也貼合原始規格 §9 把 split/merge 當同一種「結構性提案」
的設計。

Graph 新增 3 個節點（`gate_merge`／`build_merge_proposal`／`post_merge_proposal`）、
3 條邊：`gate_split --ON_FALSE--> gate_merge --ON_TRUE--> build_merge_proposal
--ON_SUCCESS--> post_merge_proposal`（沿用 `gate_create_hub --ON_FALSE-->
gate_split` 既有的「鏈式 if_control」寫法，不是另開一條平行判斷）。16 節點/15 邊
→ 19 節點/18 邊。

### 驗證

**單元測試（node 本機跑 `decide.js`／`hub_editor.js`／`build_merge_proposal.js`，
不靠猜）**：
1. 兩群主題完全不相關（貓／狗）：`merge_candidate_sim` 算出來 0.04，遠低於門檻
   0.5 → `hub_editor` 正確選 `propose_split`（不會誤判成 merge）。
2. 兩群主題完全重疊（同一句話因 `size_cap` 溢出被迫分裂成兩群，貼合真實成因）：
   `merge_candidate_sim` 算出 1.0 → 候選群「也有 hub」時選 `propose_merge`；
   候選群「沒有 hub」或「相似度低於門檻」時都正確退回 `propose_split`（3 種分支
   都測了）。
3. 迴歸：`create_hub`／`noop`／原本 `propose_split`（無候選群時）三條 c14669 既有
   路徑，行為與加 merge 之前逐位元組一致。

**Stage 真跑（youlin，隔離 `use_type`，不動 wiki/ticket/mistakes 既有桶）**：
手動在 KBDB 灌兩組真實 record 貼合「兩群高度重疊」的成因（`size_cap` 溢出）：
`mergec14825-A`（4 members，已有 hub）與 `mergec14825-B`（10 members，已有 hub），
兩群 `vec_json` 完全同源。呼叫**真的部署上去的** `rag_cluster_auto` webhook
（`POST .../rag_cluster_auto/query`，`action:"opened"`）送第 11 筆進 B，讀回：

```
cluster_split_proposal: cluster_id=mergec14825-B, proposed_action=merge,
  status=pending, member_count=11, budget=10,
  detail="...偵測到與既有章節 mergec14825-A（hub 標題：「c14825 merge e2e 測試章 A」）
          高度重疊，相似度約 1.0000000000000002。建議合併（merge）到該章節，
          而非另外拆分。此為提案，狀態 pending，未直接搬動任何既有卡或 hub..."
cluster_hub: mergec14825-A／mergec14825-B 兩筆標題內容都沒被搬動或覆寫
cluster_membership: A=4／B=11，計數正確，沒有任何既有卡被移動
```

這是**部署到 stage 的實際 workflow 定義**跑出來的結果，不是本機模擬。

### 🔴 這輪意外撞到、且目前仍未解的 SEV：`rag_cluster_auto` 在 youlin stage 現在整支會斷（`unreachable`）

驗完 merge 提案、想再補一次「候選群沒有 hub」的**真實線上**迴歸測試時，
連續多次呼叫（含拿掉我這輪改動、回退到 c14669 原版 `efb7f2e` 重測）**全部回
`{"success":false,"status":500,"error":"unreachable"}`**，且 KBDB 完全沒寫入任何
新 membership 記錄——連**真實 ticket 路徑**（`repository.full_name`/`issue.number`
形狀，比照 `gitea_ticket_triage` 會送的樣子）都一樣斷。

**逐步二分查出的根因位置（不是猜的）**：
1. 先懷疑是我這輪新加的 merge 判斷邏輯——**改回 c14669 原版**（`git show
   origin/main:workflows/cluster/rag_cluster_auto_decide_node.js` 等四支檔案）
   重新部署整支 workflow 再測同樣的情境，**一樣斷**——排除是這輪改動造成。
2. 再拆一支只有 `input -> read_criteria -> read_membership -> decide` 三節點的
   最小 debug workflow（`debug_decide_c14825`，測完已刪除），分別代入新／舊版
   `decide.js`，**兩版都斷**，且連「attach 到已存在真實資料的群」這種正常情境
   也斷——排除是 `decide.js` 的『new』分支專屬問題。
3. 再拆到只剩 `input -> read_membership`（純一個 GET `http_request` 零件，
   沒有任何 `code` 節點、沒有任何我或 c14669 寫的邏輯）——**單獨這一步就斷**。
   同樣路由但換成 `read_criteria`（`cluster_criteria` 表，記錄少很多）單獨測
   **正常**；純 `code` 節點回固定值（不讀任何 KBDB）也正常。

**結論**：問題出在 `GET /kbdb/records/by-template/cluster_membership?limit=200`
這條路由本身回應的資料量／形狀（現在 74 筆、約 66KB，每筆 `vec_json` 是一個
序列化過的 JSON 物件字串，內含幾十個 token 鍵值）在**這個 workflow 引擎的
`/query` 同步路徑**上處理／序列化時觸發底層 WASM `unreachable`（trap），
而不是任何一支我或前幾輪寫的 JS 邏輯錯誤。這正好撞上原始規格 §2 明講的
「關鍵不變量：沒有任何階段讀全量 index」——但 `decide.js` 現在的實作是**每次
決策都重讀整張 `cluster_membership` 表、自己在記憶體裡把所有 record 依
`cluster_id` 加總成 centroid**，完全違反這條不變量；規格 §3.3 其實已經預留了
`cluster_group`（持久群索引，一群一筆 centroid/size，`cluster_step_node.js`／
`cluster_group` template 都已經存在）這個更省的替代方案，但 `rag_cluster_auto`
這條自動化路徑從沒接上它——資料量還小的時候不會出事，現在資料長大了，
這個「重讀全量」的設計就開始在引擎層炸開。

**這不是我這輪造成的**（用原版 `efb7f2e` 復現同樣斷），但**我這輪的驗證確實
往 `cluster_membership` 多加了 15 筆測試資料**（`mergec14825` 的 A／B 兩組
seed），可能是壓垮駱駝的最後幾根稻草之一——**已誠實記在這裡，沒有隱瞞**。
KBDB 目前沒有刪除 record 的 API（查過 `kbdb_*` 系列 MCP 工具只有
get/query/create/create_template/list_templates，没有 delete），所以沒辦法
自己清掉這批測試資料來驗證「清掉是否能恢復」，這點也誠實列出。

**現況影響範圍（誠實列，比我原本這張票的範圍大很多）**：`rag_cluster_auto` 現在
在 youlin stage 對**所有 use_type**（`ticket`／`wiki`／`mistakes`，不只是我這輪
測試用的隔離桶）呼叫都會斷——這表示 `gitea_ticket_triage` 的真實開票分群、
`rag_ingest_card` 的 wiki 卡片分群（雖然有 `wiki_cluster_absorb_fail` 的
`ON_FAIL` 邊接住，外層 `rag_ingest_card` 的 `success` 不會被拖垮，但分群這件事
本身現在等於完全停擺）目前都收不到任何新的分群結果。**這是一個比「補 merge
提案」更急的 SEV，需要另外開票處理**（可能解法：`read_membership` 改用
`cluster_group` 持久索引取代重讀全量、或這條路由本身加 `use_type` 過濾／
分頁、或這個引擎層的 `/query` 同步路徑對大型回應的處理本身有 bug 需要
Arcrun 本體修）。**我已經把我這輪自己改動的 `rag_cluster_auto` 重新部署回
stage**（含 merge 分支），沒有把回退版本留在 stage 上；但無論哪個版本，
`read_membership` 這步現在都會斷，這輪的 merge 提案功能本身雖然邏輯正確
（單元測試 + 這輪較早、資料量還沒到臨界點時的真實 stage 呼叫都證實過），
**但目前在 stage 上實際已經無法再被新的呼叫穩定觸發**，直到上述 SEV 被處理。

### 這輪新增/異動的檔案

- `workflows/cluster/rag_cluster_auto_decide_node.js`（新增「群 vs 群」重疊比較，
  輸出 `merge_candidate_cluster_id`／`merge_candidate_sim`／`merge_candidate_size`／
  `merge_candidate_titles_json` 四個新欄位，既有欄位與行為不變）
- `workflows/cluster/rag_cluster_auto_hub_editor_node.js`（`hasHub && memberCount
  > chapterBudget` 時多判斷候選群是否也有 hub＋相似度是否達門檻，決定
  `propose_merge` 還是 `propose_split`；新增 `merge_candidate_cluster_id`／
  `merge_candidate_sim`／`merge_target_hub_title` 三個輸出欄位）
- `workflows/cluster/rag_cluster_auto_build_merge_proposal_node.js`（新增，機械組
  merge 提案文字，同 `build_split_proposal` 的精神）
- `workflows/cluster/rag_cluster_auto.deployed.json`（新增 `gate_merge`／
  `build_merge_proposal`／`post_merge_proposal` 三節點三邊；16→19 節點、
  15→18 邊）
