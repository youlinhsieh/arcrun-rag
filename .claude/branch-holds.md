# 分支登錄簿（arcrun-rag）

> **為什麼有這份**：`inkstone/InkStoneCo#139`——leo 2026-09-20
> 「**以後不允許再有散落分支，表示任務未完成**」。
> 一條分支有 commit 沒併回 main ＝ 那件任務還沒做完，不是整潔問題，是**進度謊報**。
>
> 🔴 **登記不是豁免。** 寫進這裡只代表「**現在不能併，而且說得出在等什麼**」；
> 每一筆都必須有**解除條件**，而且那個條件要是**別人看得出來有沒有達成**的
> （某張票關了、某個分支併了、leo 回了某句話），不准寫「等有空」「之後再說」。
>
> 解除條件達成 → 立刻回去走 A（併）或 C（刪），**把那一筆從本檔移走**。

> ⚠️ **這一份現在還不會讓警察閉嘴（2026-09-20 實查）**：
> `ISEP/hooks/unpushed-police.sh:238` 寫的是
> `_holds="$TOP/.claude/branch-holds.md"`，而 `$TOP` ＝ `CLAUDE_PROJECT_DIR`
> ＝ **InkStoneCo 頂層**（`:136`）——它從來不讀子 repo 自己的這一份。
> 所以同樣三條分支名**也要**出現在 `InkStoneCo/.claude/branch-holds.md` 裡
> （那份是「一行一條」的格式，只要分支名字串命中就算）。
> ⇒ 已在 `inkstone/ISEP` 開票要求警察連 `$r/.claude/branch-holds.md` 一起讀，
> 讓「派工單叫你寫的那一份」與「閘真的讀的那一份」變成同一份。

---

## 刻意保留（有解除條件，現在不能併）

### `fix/230-secret-sync-partial-failure` — 等總管審 diff 或 leo 在 stage 實按更新驗過

- **分支**：`gitea/fix/230-secret-sync-partial-failure`（2026-09-29，3 筆：`41dc370`／`f4884bc`／`4d389f4`）
- **票**：`inkstone/arcrun-rag#230`（open，已回貼 comment 15802）
- **改了什麼**：D36 金鑰同步迴圈（`installer/oauth-prototype/worker.js`）原本三顆 worker
  任何一顆 PUT `KBDB_INTERNAL_TOKEN` 失敗就讓迴圈中止，其餘顆悄悄不同步且不會被察覺
  （`secretsSynced` 連 `false` 都不設）。改成 `Promise.allSettled` 逐顆獨立送、失敗誠實
  反映在 `secretsSynced`/`secretSyncError`/`secretsSyncDetail`。同批把安裝器升版
  1.0.34→1.0.35、changelog 補段。
- **已驗過的部分**：`node --test worker.test.mjs` 222 個測試 221 過（1 個既有無關 flake，
  main 上同樣失敗，已核實與本次改動無關）；已 `wrangler deploy --env youlin-stage`，
  cache-bust 查 `/api/latest` 確認 `installer.version`/`installer_sha` 與本地 `version.mjs`
  逐字相符——部署真的到位。
- **為什麼不能先併**：D20 兩層手動確認閘——subagent 只能推自己的分支，main 要總管手動看過再併。
- **解除條件（任一達成即可）**：
  1. 總管讀過 `git diff gitea/main...fix/230-secret-sync-partial-failure` 覺得沒問題 → 併
  2. leo 在 youlin stage 實按「立即更新」＋到 claude.ai 重連 AR-youlin 成功（#230 剩下那兩格
     驗收條件）→ 一併關票再併
- **併起來會不會撞**：`git merge-tree $(git merge-base gitea/main gitea/fix/230-secret-sync-partial-failure) gitea/main gitea/fix/230-secret-sync-partial-failure` → exit 0、零 `<<<<<<<` 衝突標記（2026-09-29 實跑）

### `feat/98-cloud-ship` — 等雲端環境變數貼上後，雲端實跑一趟 stage 出貨

- **分支**：`gitea/feat/98-cloud-ship` @ `82adfcd`（2026-09-17，1 筆）
- **票**：`inkstone/InkStoneCo#98`（open，`Human` `p/high` `s/pending`）
- **改了什麼**：出貨線不再只認 leo 這台 clone 的樣子——部署鑰匙由登錄簿指名、
  Gitea 權杖可從機器帳號名字取、產物倉庫自己 clone。
  新增 `installer/scripts/cf-credential.mjs`(+test)、改 `gitea-release.mjs`(+test)、
  `ship.mjs`、`ship.targets.json`、`release-line-gate.mjs`。
- **在等什麼**：票上 c7925 寫著「**下一步：leo 貼上後，雲端跑一趟 stage 出貨驗
  （`feat/98-cloud-ship` 等這一步）**」。leo 還沒把 ISEP v0.30.10 產的
  `cloud-env-v7-…txt` ＋ `…-setup-script.sh` 貼進雲端 session 設定。
- **為什麼不能先併**：commit message 自己標著未經 review 的假設——
  「**本機部署也改用 `UNCLE6_CF_API_KEY`（不再用 wrangler OAuth）**」。
  這條動的是**出貨線取憑證的方式**，併進 main 之後下一次出貨就會走新路；
  在雲端實跑證明那把 token 部署得動之前併，等於拿 prod 出貨當測試。
- **解除條件（任一達成就回來處理）**：
  1. 雲端 session 用 v7 環境變數跑完一趟 `ship.mjs --target stage --confirm` 且 22 站過 → 併
  2. leo 裁定不走 `UNCLE6_CF_API_KEY` 這條 → 改寫或刪
- **併起來會不會撞**：`git merge-tree gitea/main gitea/feat/98-cloud-ship` → exit 0（無衝突，2026-09-20 實跑）

### `feat/update-not-reinstall-163` — 等 leo 回「先接 stage」，或等 `inkstone/Arcrun#184`

- **分支**：`gitea/feat/update-not-reinstall-163` @ `a825544`（2026-08-29，3 筆：`491a6bb`／`070794e`／`a825544`）
- **票**：`inkstone/arcrun-rag#163`（open，`Human` `s/todo`）
- **改了什麼**：安裝與更新分家——`grantmail:` 索引讓「已裝過的信箱」在進 Cloudflare **之前**就被攔下，
  `backfillEmailIndex` 補存量，`POST /api/instance/update`（專用 `ARCRUN_UPDATE_TOKEN`）讓 Portal 發動更新。
  08-29 當時在 stage 驗過（`grant-update.test.mjs` 26/26）。
- **在等什麼**：票上 c9780（2026-09-19）總管已經把問題丟給 leo：
  「**回『先接 stage』我派人把分支接回主線先驗 stage；prod 半等你 arm**」——**leo 還沒回**。
- **為什麼不能先併**：
  1. **有衝突**：分支落後 main 86+ 筆，`merge-tree` 在
     `installer/oauth-prototype/worker.js`、`wrangler.toml` 兩檔衝突（2026-09-20 實跑仍衝突）
     ⇒ 接回去是「逐檔重判 86 筆安裝器改動」，不是 merge 一下
  2. **可能白做**：票上另一半「已登入 Portal 的人按一下更新」住在 `inkstone/Arcrun#184`（s/pending）；
     #184 若改了介面，這邊接回去的部分要再改一次
  3. 08-29 那次 stage 量到的綠（200、不導走）**現在不存在了**——之後的出貨把 stage 換成 main 的安裝器
     （2026-09-19 實查：`/auth/start?email=youlin…` 仍 `302 → dash.cloudflare.com/oauth2/auth`）
     ⇒ 併回去之後**必須在 stage 重量一次**才算數
- **解除條件**：leo 回「先接 stage」 → 逐檔接回 main、重部 stage、重走 #163 驗收 1／4。
  或 `inkstone/Arcrun#184` 定案 → 一起做。

### `fix/222-exec-log-d1-split` — 等 `matrix/arcrun` 的另一半先落地

- **分支**：`gitea/fix/222-exec-log-d1-split` @ `45ceebe`（2026-09-19，1 筆）
- **票**：`inkstone/Arcrun#222`（open，`s/pending`）
- **改了什麼**：安裝器認得 kbdb 的第二顆 D1（`EXEC_LOG_DB`）——不再被黏成一顆、也不再被誤當知識庫。
  改 `installer/oauth-prototype/worker.js`、`resource-plan.test.mjs`。
- **在等什麼**：**這是同一件事的兩半**（執行紀錄搬出 KBDB）。另一半是 `matrix/arcrun` 的
  `feat/222-execution-log-out-of-kbdb`（`a3262d7` 引擎側分庫、`f302a8c` ADR，**兩筆都還沒進 Arcrun main**，2026-09-20 實查）。
- **為什麼不能先併**：單獨併會變成「**安裝器認得 `EXEC_LOG_DB`，但雲端那半還沒搬**」的半套狀態——
  新裝的人會多開一顆沒人寫的 D1。
- **解除條件**：`matrix/arcrun` 的 `feat/222-execution-log-out-of-kbdb` 併進 Arcrun main
  （或 `inkstone/Arcrun#222` 的 ADR 被 leo 裁定），兩半同一輪出貨。
- **併起來會不會撞**：`merge-tree` → exit 0（無衝突，2026-09-20 實跑）

---

## 已刪除（走 C：main 已有，留著會誤導）

> 留 SHA 是為了**刪得掉也救得回**——真要翻出來 `git fetch gitea <sha>` 或本機 reflog 還在。

| 分支 | SHA | 為什麼刪 |
|---|---|---|
| `fix/104-ingest-really-lands` | `83d8813`（含 `25797ee`） | `25797ee` 的修正已用 `cf2ab91` 進 main（同一句 commit message，逐檔比對 `extract_workersai.go`／`triggeroutcome.go`／`triggeroutcome_test.go` **完全相同**，`direct.go` 同一改法只差上下文）。分支自己最後那筆 merge commit 也寫著「本分支的修正早已以 cf2ab91 併進 main」。留著＝一條看起來還沒做完、其實做完了的假帳。 |
| `docs/mcp-page-corrections` | `651525a` | 內容已原封不動接到 main 上，成為 `docs/mcp-page-corrections-onto-main`（`ef1f361`＝同一顆 patch 的 cherry-pick）＋一筆過期訂正（`8e149d2`）。兩條並存＝同一份內容兩個真相，留著下一個人會不知道該併哪條。 |
| `fix/180-walk-every-folder` | `422527f` | 已用 `242985d` 進 main（同一句 commit message；`foldertree.go`／`scan.go`／`foldertree_traversal_test.go`／`main.js` 四檔 blob 雜湊與 `242985d` **逐位相同**）。`ingestplan.go` 之後被 `e902afd`／`ddc74ed`／`64a8770` 繼續改過 ⇒ **main 比這條分支新**，併回去是倒退。 |

---

## 這份怎麼維護

- **新增一筆的時機**：分支驗不完、但確定不是作廢 → 當下就寫進來，不是等下次盤點
- **每筆必備四格**：分支＋SHA／票號／在等什麼（要能被別人查證）／解除條件
- **盤點指令**（哪些分支有 main 缺的東西）：
  ```
  git fetch gitea --prune
  for b in $(git branch -r --list 'gitea/*' | grep -v HEAD); do
    n=$(git log --oneline --cherry-pick --right-only gitea/main...$b | wc -l)
    [ "$n" -gt 0 ] && echo "$n  $b"
  done
  ```
  判準是「**有沒有 main 缺的東西**」，不是分支數量。
- `feat/rag-240-account-trouble`（products/arcrun-rag，2026-10-07，總管判 B）：小幫手 0.18.66——錯誤只出現在出錯帳號的分頁、橫幅講真因（含 429 額度剎車）、長清單確認視窗按得到確定。已推 Gitea（`5164884`）。
  **等真 App 補驗三項**（geek6688 頁橫幅、首頁指路句、長清單確認視窗）才併 main。票：`inkstone/arcrun-rag#240`
- `ship/293-stage-1.4.85`（products/arcrun-rag，2026-10-07，總管判 B）：1.4.85 stage 出貨落帳＋changelog（零件包 1.4.85／安裝器 1.0.39），來源是 Arcrun 分支 `arcrun-293-essential-reserve`。
  **等 leo 按 CF 授權裝好 youlin stage、驗過 #293 才併**。票：`inkstone/Arcrun#293`
- `fix/293-no-dead-end-skip`（products/arcrun-rag，2026-10-08，總管判 B）：安裝器修法——全新安裝沒發 `CF_SECRETS_API_TOKEN` 導致登不進 Portal（`inkstone/Arcrun#293` c18117），工人施工中。
  **等工人交件，並在 youlin stage 實測能建管理員、能登入，才併**。票：`inkstone/Arcrun#293`
- `ship/240-stage-daemon`（products/arcrun-rag，2026-10-08，總管判 B）：小幫手 0.18.68（帳號頁分開、api_key 串號自癒、剩餘用量量表）已出 stage（pin d097ced）。**等 leo 在 Mac 開過 stage 的 0.18.68，再從這條出 prod 並併 main**。票：`inkstone/arcrun-rag#240` c18146
- `fix/rag-240-lint-card-false-positive`（products/arcrun-rag，2026-10-09，總管判 B）：品質閘卡號誤判修正（81b1dac）＋其餘失敗類別根因（c18241，工人施工中），疊在 `ship/240-stage-daemon` 上。**等工人交件、出 stage 驗過，才跟小幫手下一版一起併**。票：`inkstone/arcrun-rag#240`
- `ship/240-stage-daemon-0.18.69`（products/arcrun-rag，2026-10-09，總管判 B）：小幫手 0.18.69＝0.18.68＋`fix/rag-240-lint-card-false-positive`（品質閘、失敗根因、停工回報按鈕），已出 stage（落帳 5165122）；總管 15:24 已裝到 leo 的 Mac。**等 leo 看過，從這條出 prod 並併 main**；`ship/240-stage-daemon`、`fix/rag-240-lint-card-false-positive` 隨之作廢。票：`inkstone/arcrun-rag#240`
- `feat/rag-240-ia-redesign`（products/arcrun-rag，2026-10-09，總管判 B）：小幫手照設計稿重做跨帳號資訊架構（`inkstone/arcrun-rag#240` c18254），工人施工中。**等交件、總管看截圖、出 stage、leo 看過才併**。票：`inkstone/arcrun-rag#240`
- `ship/240-stage-daemon-0.18.70`（products/arcrun-rag，2026-10-09，總管判 B）：小幫手 0.18.70＝照 leo 認可的設計稿重做資訊架構＋0.18.69 全部內容，已出 stage（pin 3f10e88），總管 16:54 已裝到 leo 的 Mac。**等 leo 看過真 App，從這條出 prod 並併 main**；0.18.68／0.18.69 的 ship 分支、`feat/rag-240-ia-redesign`、`fix/rag-240-lint-card-false-positive` 隨之作廢。票：`inkstone/arcrun-rag#240`
- `feat/222-installer-exec-log-migrations`（products/arcrun-rag，2026-10-09，總管）：inkstone/Arcrun#222 c18362，安裝器補 exec-log migration，工人施工中。**等交件、與 Arcrun `feat/222-exec-log-v2` 一起出 stage 驗過才併**。
- `feat/235-central-feedback-inbox`（products/arcrun-rag，2026-10-09，總管）：inkstone/arcrun-rag#235 回報直送我們的收件端；疊在 feat/rag-240-home-launcher 上。**等 leo 拍板收件端位置、部署收件端、實測 geek 按回報開票才併**。
- ~~`feat/rag-246-secrets-token`~~ 已併 main 46cb9e9（10-10 leo 實測 youlin 增刪金鑰零補授權）；prod 待下次出貨。
- `feat/rag-240-ship-source-no-prefix`（products/arcrun-rag，2026-10-10，總管）：inkstone/arcrun-rag#240 c18519 出貨指令不必加來源前綴（對上 leo 允許規則）。單測 12/12 過。**等完整環境下 `ship.mjs --target prod`（不加 --confirm）印出來源由程式決定那行才併**。
- ~~`feat/297-file-concurrency`~~ 已經 feat/297-integrate 併 main（10-10）。
- ~~`feat/297-foreach-parallel-ingest`~~ 已經 feat/297-integrate 併 main（10-10）。
- ~~`feat/297-no-block-embed`~~ 已併 main（10-10，stage 1.4.94 驗過）。
- `fix/rag-240-queue-states`（products/arcrun-rag，2026-10-10，總管）：inkstone/arcrun-rag#240 c18614 leo21c 排隊不前進根因（同名同副檔名被當格式重複）＋三態／!N popup（177d7c9，已推 Gitea）。**等 c18619 接到 main、出小幫手新版上 youlin stage、真 App 截圖驗收才併**。
- `ship/240-stage-daemon-0.18.80`（products/arcrun-rag，2026-10-10，總管）：inkstone/arcrun-rag#240 c18619 工人施工中（queue-states 接 main 出 0.18.80）。**等 c18620／c18621 四點＋計數視角做完、stage 驗過才併**。
- `feat/246-usage-dashboard`（products/arcrun-rag，2026-10-10，總管）：inkstone/arcrun-rag#246 c18647／c18651 用量儀表＋頁籤圖示＋i18n 盤點，工人施工中（基底 0.18.82 分支）。**等 youlin stage 真 App 截圖對照 v3 草稿才併**。
- `ship/240-stage-daemon-0.18.80`：已推 Gitea（實為 0.18.82，stage 已上），**等 leo 裝後 leo21c 前進＋三態截圖才併**。
- `ship/246-stage-daemon-0.18.84`（products/arcrun-rag，2026-10-10，總管）：inkstone/arcrun-rag#246 c18666／c18667 整合候選（1.4.95／小幫手 0.18.84／安裝器 1.0.51，youlin stage 已上、已推 Gitea 7cfc049）。涵蓋 feat/246-usage-dashboard、ship/240-stage-daemon-0.18.80、fix/rag-240-queue-states。**等 leo 裝 0.18.84 實機回饋＋prod 前置（geek ARCRUN_NAMESPACE、portal rollupTree）才併**。
- `feat/246-big-pdf-goerr`（products/arcrun-rag，2026-10-10，工人施工中）：arcrun-rag#246 c18745／c18750 舊「太大了」失敗不再卡住改走續讀、狀態列 !N 可點、0/0 資料夾同 portal、讀不出字歸不支援。**等 0.18.90 上 youlin stage、總管在真 App 點 !N 驗過才併**。
- `feat/254-layers`（products/arcrun-rag，2026-10-10，工人施工中）：arcrun-rag#254 c18754／c18756 讀檔特例第 2、3 層（Go 判斷對卡、萃取要求）＋卡上補歷史。**等工人交件、總管跑卡片檢查與 collector 測試後才併**。
- `feat/253-report-layers`（products/arcrun-rag，2026-10-10，工人施工中）：arcrun-rag#253 c18782 公家報告底座（頁碼標記、原文照存、表格頁／圖片頁辨認、原始數據逐列進 KBDB）。**等工人交件、總管跑 collector 測試與真檔驗過才併**。
- `feat/251-image-read`（products/arcrun-rag，2026-10-10，工人施工中，.worktrees/251-image-read）：arcrun-rag#251 收集端讀圖（含圖頁畫成圖送雲端、兩次讀取交叉核對）。**等雲端 Arcrun#300 交件、總管在 stage 用 NRI 與掃描 PDF 實測過才併**。
- `feat/299-prompt-kinds`（products/arcrun-rag，2026-10-10，Arcrun#299 工人）：小幫手改成只送「這段是哪一類」給雲端指示表。**等 Arcrun#299 雲端交件、youlin stage 比對卡片品質後，與 #299 一起出版本才併**。
- `feat/246-dashboard-default`（products/arcrun-rag，2026-10-10）：0.18.91 儀表板預設頁＋兩筆 stage 出貨落帳，已上 youlin stage（pin 0ff9fd3）。**等 leo 裝 0.18.91 實機看過才併**。
- `feat/251-integrate`、`ship/251-stage-daemon-0.18.92`（products/arcrun-rag，2026-10-10，整合工人施工中）：arcrun-rag#251 c18845 小幫手 0.18.92＝0.18.91＋讀圖＋指示表分類，youlin stage 端到端。**等工人交件、總管複驗才併**。
- `fix/arcrun92-ingest-identity-view`（products/arcrun-rag，2026-10-10，Arcrun#92 工人施工中）：收卡工作流不再因 http 回應 >64KB 整份失敗。**等工人交件、youlin stage 收 leo21c 那 8 份本機副本全數寫進才併**。
- `integrate/0.18.95-candidate`（products/arcrun-rag，2026-10-10，Arcrun#299 c18882 候選工人）：下一個 prod 版小幫手候選＝feat/251-integrate（0.18.95）＋fix/arcrun92-ingest-identity-view。**等工人交件、stage 驗過才作為出貨來源**。
- `fix/256-entities-as-strings`（products/arcrun-rag，2026-10-11，工人施工中，.worktrees/rag-256-entities）：arcrun-rag#256 模型格式小偏差容忍＋雲端升級即重試＋「立刻同步」強制重送。**等工人交件、stage 驗過才併**。
- `feat/257-formats-landing-docs`（products/arcrun-rag，2026-10-11）：arcrun-rag#257 首頁「能讀什麼」可展開細節＋文件站「能放進來的資料」。**併進 #256 那次 stage 出貨，stage 瀏覽器實載截圖過才併**。
- `fix/255-big-note-and-namespace`（products/arcrun-rag，2026-10-11）：回報單實例標錯修正 76d554d，**併進 0.18.96（#256）一起出 stage**。
- `fix/237-takedown-input-guard`（products/arcrun-rag，2026-10-11 04:45 推上，非本地端總管派的工人——疑為雲端 session）：arcrun-rag#237 下架工作流缺輸入／未代換佔位符時先停。**等該線在票上交件、總管看過 diff 與測試才併**。
