# daemon-beta — tasks（唯一進度來源）

> 對應 `design.md`（`status: active`）。依 D35 SDD 生命週期鐵律：
> **任何時刻只有一份 active SDD，所有開發任務對應它的 tasks，找不到就停下來問。**
> 規格層變更走 `../pending-changes.md` 提案，不在本檔新增。

## ⚠️ 這個檔為什麼今天（2026-08-07）才建

**它先前不存在。** 頂層 CP `critical-paths/rag-beta.md` 開頭一直寫著
「任務層：`../daemon-beta/tasks.md`（t1-t152）」，但 `git log --all --diff-filter=A` 查無此檔、
檔案系統也沒有 ⇒ **t1-t196 全是指向空氣的引用**，違反 D35「tasks.md 是唯一進度來源」。

- **歷史任務（t1–t196）的真相在哪**：頂層 CP `rag-beta.md`、
  `critical-paths/_evidence/`、本 repo `system-dev/wiki/`、以及 git commit 訊息
- **不回填**：那些任務多數已完成且有實測證據在上述位置，
  硬湊一份事後編號只會製造第二份真相（違反「投影不可手改」）
- **從 t200 起，本檔是唯一進度來源**（跳號留白，避免與歷史 t 號撞號）

---

## 進行中

- [x] **t218 daemon 會改用戶版控中的檔案（arcrun-rag#105）**　`w=10`　◐ **08-14 code＋測都綠，未出貨**
  - **為什麼**：2026-08-14 21:45，`InkStoneCo` 在看守清單裡，daemon 回報「已把 1 張舊卡片
    歸位」，實際把 `system-dev/wiki/cards/autonomy/` 整個子目錄壓平改名，
    **16 個版控中的檔案顯示為刪除**（總管當場 `git checkout` 還原）。
    真兇是 `MigrateCardNames` 的一句假設：「那兩個目錄從頭到尾只有 daemon 會寫」。
    那句話在 vault 上成立，在 **repo** 上不成立——`system-dev/wiki/cards/` 是
    system-dev-template 的規約路徑，而 template 就是要裝進開發者自己的 repo。
  - **修法**：新增 `collector/repoguard.go`（`.git` 判準，與 #104 共用一個判準源）。
    ① 版控中的資料夾一個檔都不自動動，改成記帳＋講給使用者聽（出口＝`collector tidy --apply`）
    ② 落卡與工作區改走 `.arcrun-rag/`（與 vault 同待遇），並自帶 `.gitignore`（`*`）
    讓整個工作區對 git 隱形 ⇒ 跑完一輪 `git status` 乾淨
    ③ 非版控資料夾（含 vault）行為與 #60 第三輪**完全一致**，不推翻前兩輪
  - **驗法／實測**：`go test ./ -run "MigrateCardNames|SyncOnce_GitRepo"` 全綠
    （含真 `git init` + `git status --porcelain` 端到端）；
    另對真 repo 前後對照：舊版 daemon 跑一輪 → git status **32 行**（16 個 D ＋ 16 個 `??`，
    與 leo 21:45 撞到的一字不差）；新版跑同一輪 → **0 行**。

- [x] **t219 接上開發 repo 會把上萬個原始檔排進佇列（arcrun-rag#104）**　`w=10`　◐ **08-14 code＋測都綠，未出貨**
  - **為什麼**：leo 接 5 個資料夾，App 顯示 12,022 份、11,183 卡在佇列，光 `InkStoneCo`
    就 8,339 份——**而那個 repo 真正整理好的知識庫只有 `system-dev/wiki/` 的幾十張**。
    還掃到 45 個名為 wiki 的目錄（8 份 `.claude/worktrees`、5 份出貨 worktree、
    8 份 `templatefs` 範本、`.next`／`.vercel` 產物）⇒ 同一份被收十幾次
    （與 08-13 那 48 萬筆廢資料同款成因）。
  - **leo 的規格（原話，順序不能顛倒）**：「它要辨識這個庫已經有 wiki，那就直接 ingest 了」
    「第一步查看 wiki 裡有沒有內容，再去辨識哪些檔案是需要讀的，**只有文件要讀，程式碼不用讀**」
  - **修法**：新增 `collector/ingestplan.go`——掃描前先問「這個資料夾是什麼」，三種答案：
    `all`（一般資料夾／筆記庫，行為零改變）／`curated-wiki`（repo 有現成 wiki ⇒ 只收那一份）／
    `docs-only`（repo 沒 wiki ⇒ 只收文件區＋根層說明檔）。
    排除靠**路徑身分**不靠副檔名：依賴／建置產物／`templatefs` 範本／linked worktree
    （`.git` 是檔案）／巢狀子 repo。策略與擋掉的數字經 `TriggerPayload.Plan` 走進 status.json。
  - **一個必然的對撞**：`TemplateOwns` 把 `system-dev/` 整棵當「開發用的、不收」（08-06），
    而 leo 這次要的正是那個位置。**不拿掉任何一條，用身分化解**：我們代裝的資料夾沒有
    `.git`（舊規則照舊），他自己的 repo 有（收那份 wiki）。見 `IngestPlan.OverridesTemplateOwned`。
  - **驗法／實測**：`go test ./ -run PlanIngest` 六支全綠（含「一般資料夾行為不准變」那條）；
    另造出 leo 那棵樹的形狀（InkStoneCo ＋ 掛 products/arcrun-rag ＋ 3 份出貨 worktree，
    967 個文件檔）前後對照：舊版送 **91** 個檔（多收的全是 `-wt*ship/` 裡的 templatefs 範本、
    benchmark 結果、docs-site 產物）→ 新版送 **32** 個，全部落在 `system-dev/wiki/` 底下。
  - ⚠️ **未驗到的**：手上的 `InkStoneCo` 是頂層 repo（283 個文件檔），不是 leo 本機那份
    含全部子 repo 的工作目錄（8,339）。比例對得上，絕對數字沒有在他那棵樹上實測過。

- [ ] **t218 移除資料夾不會收回雲端資料（arcrun-rag#46）**　`w=10`　◐ **08-16 code 修完＋測過，未出貨**
  - **任務層增補 2026-08-16**（依 SDD 生命週期第 2 條：這是現行 daemon-beta 範圍內的
    缺陷修復——`collector/` 與 tray/App，不是規格層變更，故直接記進本 tasks 不走
    `pending-changes.md`）。觸發＝leo 2026-08-16 在 youlin 實測回報。
  - **為什麼**：leo 掛了一個資料夾、同步完成、然後從小幫手清單裡按「移除」——
    「我去把 Logseq plugin 刪掉以後，**採集的 wiki 沒消失**」。移除之後那個資料夾的
    內容在雲端一筆都沒少，照樣搜得到、照樣 `is_embedded=1`、AI 照樣拿它回答。
  - **真兇（源碼，非推測）**：`collector/cmd/arcrun-app/app.go` 的 `RemoveFolder`
    全文只做三件事——從 `WatchFolders` 拿掉、`saveCfg`、`restartWatch`，
    **一次都沒碰撤除**。而撤除機制本身是好的（`rag_takedown_direct` 在部署白名單裡、
    `direct.go` 有兩個觸發點、有測試覆蓋），只是那兩個觸發點都在「**還在監看的資料夾裡
    某個檔被刪掉**」的差異偵測迴圈裡。⇒ 刪一個檔會撤除 ✅／移除整個資料夾不會 ❌，
    **在使用者眼裡是同一件事，在程式裡是兩條完全不同的路，只有一條接上了撤除**。
  - **不只是少一個功能**：產品說明卡寫著「確保資料所有權完全屬於使用者而非 SaaS
    供應商」，而使用者**唯一看得到的收回動作**不收回任何東西 ⇒ 知情同意的問題。
  - **改法**：① App 的 `RemoveFolder` 多一個 `takedown` 參數，選了就把資料夾從
    `watch_folders` 搬進 `retiring_folders`（config 的新欄位，**App 是唯一寫入者**）；
    ② collector 每輪處理 `retiring_folders`：把帳本裡真的上傳過的檔排進既有的
    `PendingTakedowns`，走**既有那條**撤除路（抽成 `drainPendingTakedowns` 共用，
    不另寫一份）；撤乾淨才刪帳本、在 `status.json` 標 `done`，App 看到才把設定裡
    那一筆清掉（level-triggered，App 關著也不會卡住）；③ 撤除 payload 帶 `library`，
    workflow 兩個比對節點加一道「library 相符才殺」。
  - 🔴 **邊界（本票最危險的地方）**：`path` 是**相對於被監看資料夾**的路徑
    ⇒ 兩個資料夾各有 `notes.md` 時 `page_name` 與 `path` 完全相同，撤除其中一個會
    連坐另一個。`library` 是逐根導出的（`libraryFor`），是唯一分得開的那一維。
    只在**兩邊都有** library 時才收緊（舊 daemon 不送／舊卡沒有 ⇒ 退回原行為，
    不會把既有撤除路變成撤不掉）。同族前例：`pick_dead_triplets` 08-16 那次
    （比對忽略路徑 ⇒ 誤殺同頁名的別份）。
  - **實測**：`go test ./collector/... ./collector/cmd/arcrun-app/...` 全綠；
    新增 `collector/direct_retire_test.go`（6 支：逐筆撤除／**同名不連坐**／
    失敗留待辦且看得見／沒上傳過的不空打／兩層設定都讀／`RunDirectOnce` 端到端接線
    ＋寫進 status.json）、`collector/cmd/arcrun-app/remove_folder_takedown_test.go`
    （4 支：排撤除／選保留就不撤／done 才清設定／收回中不准加回來）、
    `workflows/tests/takedown-scope.test.mjs`（8 支，直接跑 workflow 的比對規則，
    含四種向後相容情境）。UI 用真 `frontend/dist` + headless Chrome 渲染複驗，
    `check-cis.sh`／`check-render.sh` 全過。
  - **◐ 缺什麼**：① **真實例端到端未跑**——需在 youlin 上實掛實刪實查，
    但那是不可逆動作且 leo 正在該機器上工作 ⇒ 已把完整步驟寫成清單留在票上等總管確認；
    ② workflow 改了要**重新部署**才生效；③ 沒重打 daemon bundle、沒出貨。
  - **待 leo 裁**：「移除」的預設該不該是「連同雲端收回」（目前實作把兩個選項都做出來
    並預選收回，理由見票上留言）。
  - 📍 `collector/direct.go`（`drainPendingTakedowns`／`retireRootOnce`／`RetiringRoots`）
    ＋`collector/sync_status.go`（`RetiringStatus`）＋`collector/cmd/arcrun-app/app.go`
    ＋`frontend/src/main.js`＋`frontend/src/style.css`
    ＋`workflows/rag-takedown-direct.local.yaml`

- [ ] **t216 額度卡訊息說謊（arcrun-rag#59）**　`w=10`　◐ **08-11 code 修完＋測過，未出貨**
  - **為什麼**：leo 21c 畫面同時顯示「今天已經幫你整理了 0 份」與「額度用完，
    可以換一個模型，或升級 Cloudflare」——一份都沒成功，額度卻是被誰吃掉的？
    leo 自己查出真兇：**萃取與嵌入（向量化）共用同一份 Workers AI 每日免費額度**
    （`matrix/arcrun/kbdb/src/embed.ts:38` `DEFAULT_EMBED_MODEL` 走 Workers AI），
    leo21c 上有一份大知識庫正在重新向量化 ⇒ 額度先被它吃光，萃取排到時一個 neuron 都不剩。
    「換一個模型」只換得掉萃取那一半，向量化仍然吃同一份額度 ⇒ **假出口**，
    使用者照做只會再失敗一次。
  - **範圍澄清**：`origin/wip/stopped-agents-2026-08-10` 分支上已有一份未驗證的
    `quota_blame.go`／`cardQuotaBlocked`，但那份的「實查」引的是**同一天更早的另一個
    現場**（`kbdb_internal_token` credential 缺失 → HTTP 500 → fail_count=6 反覆重做燒額度），
    與 leo 17:10 comment 附的最新 `status.json`（`extract_failed=0`，20 筆失敗全是額度訊息）
    對不上——那份 WIP 的判準（`spentAIQuota` 排除額度訊息）套在 leo 現在的資料上會
    回傳 nil，**不會觸發它自己那張新卡**，等於沒修到現在這個現場。本次改動不沿用
    那份分支，改在 `quota.go` 直接處理「本輪 daily 份數＝0」這個可以從本地資料
    確定成立的訊號。
  - **改法**：`buildQuotaNotice` 在 `dailyCount==0` 時換一套出口句與保證句——
    不再建議換模型（結構上做不到：嵌入不管選哪個萃取模型都走 Workers AI），
    也不再無條件承諾「明天會自動接著跑」（帳號上還有別的事在燒同一份額度時，
    這是做不到的承諾）；`dailyCount>0`（單純量大）維持原三句話不動。
  - **實測**：`go test ./collector/... ./collector/cmd/arcrun-app/...` 全綠（含既有
    `TestDirect_QuotaExhausted_*` 兩支端到端測試改口斷言、新增
    `TestBuildQuotaNotice_ZeroDailyCount_NoModelSwitchSuggestion`／
    `TestBuildQuotaNotice_PositiveDailyCount_KeepsModelSwitchSuggestion`）；
    新測試對舊 `quota.go`（`git stash` 回舊碼）**先跑會 FAIL**，證明真的釘住這個病，
    不是空對空的斷言。**瀏覽器實測**：build 真正的 `frontend/dist`，用假
    `window.go.GetState()` 灌 leo21c 現場資料（`dailyCount=0`＋額度冷卻中），
    Claude Browser 開啟後首頁「今天已經幫你整理了 0 份」卡片正確顯示新文案
    ——不再有「可以換一個模型」，改成「換一個模型救不了這個…真正能解除限制的只有
    升級 Cloudflare」，console 無紅字。
  - **◐ 缺什麼**：**沒有重打 daemon bundle、沒有出貨**——0.18.25 使用者手上的 daemon
    還看不到這個修法。要變 ✅ 得走 ship-check 那條路（build-mac.sh／build-win.sh、
    bundle manifest、stage→prod，需 D20 開閘）——本次刻意不越界去動出貨鏈。
  - 📍 `collector/quota.go`（改法）＋`collector/direct_quota_test.go`（既有測試改口）＋
    `collector/quota_test.go`（新測試）

- [ ] **t217 頂層 `cloud_check_ok` 多帳號時恆假（arcrun-rag#59 系列，見頂層 wiki
      `system-dev/wiki/status.md` 2026-08-10「畫面在說謊」段）**　`w=8`　◐ **08-11 code
      修完＋測過，未出貨**
  - **為什麼**：同一天總管／leo 對照 curl，leo21c 三個帳號 `/health` **全部 200**，
    但畫面／診斷資料顯示「沒連上雲端」——真因鎖定在 `collector/direct.go`
    （改動前的行號 795）：寫 `status.json` 頂層 `cloud_version`／`cloud_check_ok`
    時，**只有剛好一個帳號**才會把該帳號的值複製上去；leo 現在的常態是
    2＋帳號 ⇒ 頂層兩個欄位停在 Go 零值（`false`／空字串），**永遠不會被填**，
    不管每個帳號自己是不是都連得上。讀這兩個頂層欄位的地方（舊版 tray／診斷輸出／
    人工核對 status.json）因此會看到一個恆假的「沒連上雲端」，即使每個帳號都正常。
    **只在多帳號時才會觸發，單帳號測試永遠測不出來**——票上寫的條件就是「帳號數 ≥2」。
  - **改法**：不論帳號數，逐一走過 `accountDetails`（依 host 排序，輸出穩定）：
    任一帳號 `CloudCheckOK=true` ⇒ 頂層也標 true；`CloudVersion` 取第一個非空版本代表
    （不宣稱所有帳號版本一致，純粹給「只認得到一份版本號」的舊消費端一個非空值）。
  - **實測**：新增 `TestRunDirectOnceMultiAccount_TopLevelCloudCheckOK`——兩台 fake
    `/health` 都回 200 的兩帳號設定，跑完 `RunDirectOnce` 讀回真正寫到磁碟的
    `status.json`，斷言頂層 `cloud_check_ok=true`。**對舊碼跑這支測試會 FAIL**
    （`git stash` 回舊碼實測：`兩個帳號都連得上，頂層 cloud_check_ok 卻是
    false`），修完後 PASS——證明這不是憑空捏造的假設，是能重現、能釘住的真 bug。
  - **◐ 缺什麼**：同 t216，**沒有重打 bundle、沒有出貨**；且這個欄位在**現行**
    `collector/cmd/arcrun-app`（Wails GUI）裡沒有被直接讀取顯示（GUI 走的是
    per-account `AccountDetails`，本來就是對的）——本次修的是**頂層向後相容欄位**，
    受益的是讀這個頂層欄位的舊消費端（如診斷匯出、外部工具、人工核對 status.json）。
    若要在**目前的 arcrun-app 畫面**上重現「沒連上雲端」給 leo 親眼看，需要先找到
    「現在到底是誰在讀這個頂層欄位」（本次未追出確切消費端，只追到 wiki 明載的
    根因程式碼行與 leo/總管當時對照 curl 的診斷結論）——留給下一輪，若要更完整地
    關掉這條路，可考慮乾脆讓所有消費端都改讀 per-account（比修頂層欄位更徹底），
    但那是範圍更大的改動，不在本次「先能動再來迭代」範圍內。
  - 📍 `collector/direct.go`＋`collector/sync_status.go`（欄位註解同步更新）＋
    `collector/direct_multi_test.go`（新測試）

- [x] **t200 執行紀錄不再吃 KV 額度**　`w=10`　✅ **08-07 出貨（release 1.4.20）**
  - **實測**：youlin 實例跑 **40 次** workflow，`stats:` key **663 → 663（增加 0）**
  - **為什麼**：`arcrun/cypher-executor/src/actions/execution-logger.ts:45-47` 每跑完一次
    workflow 就寫一筆 `ANALYTICS_KV`（key 帶 timestamp、永不覆蓋、留 90 天）
    ⇒ 用戶每處理一個檔就吃一次 KV write ⇒ 免費層 1,000/日 ⇒ **一天最多 1,000 個檔**
  - **實據**：封測者 Evan 690 個檔 → 實測 **1,070 次 write**，額度爆掉整個實例 429
  - **leo 的判準**：「執行紀錄是**稽核資料**，稽核資料不能放在會過期、會被額度打斷的地方。
    **就算 KV 額度無限，放 KV 還是錯的。**」
  - **少記**（leo：「我不是 n8n，他靠 executions 計費、那筆 log 就是他的貨；我只是用來統計」）：
    時間／workflow／verdict／duration／錯誤訊息／**處理的是哪一個檔**；
    不記每節點 in-out；**失敗多記、成功記最少**
  - **驗法**：連跑 20 次 workflow → 該實例 KV write 增加 **0**、D1 執行紀錄表增加 20 列
  - 📍 `matrix/arcrun:cypher-executor/src/actions/execution-logger.ts`

- [x] **t201 儀表自我降級**　`w=10`　✅ **08-07 同批出貨**
  - **為什麼**：**搬 D1 解不掉這條**。執行紀錄與知識卡仍共用 D1 的 100,000 rows/日
    ⇒ 只是油箱大 100 倍，儀表仍能餓死引擎
  - **leo 的比喻**：「車子跑得不錯，竟然被**時速表的 bug** 搞掛了。」
    `execution-logger` 註解寫「fire-and-forget，不阻擋主流程」——
    **只隔離了「時間」，沒隔離「資源」**
  - **要的行為**：觀測用量超過上限 → 自動降成只記失敗 → 再超過 → 停記，**但萃取一路照跑**
  - **驗法**：把觀測額度上限調到極低 → 紀錄停止增長，**但丟檔進去仍萃得出卡、搜得到**
  - 📍 同上

- [x] **t202 讀取端跟著搬**　`w=8`　✅ **08-07 同批出貨**
  - **為什麼**：`portal-data.ts:566` 對每一支 workflow 各做一次 `ANALYTICS_KV.list()`；
    免費層 list 也只有 1,000/日 ⇒ 裝十幾支 workflow 的實例**刷 90 次 portal 就見底**
  - ⚠️ 不是 Evan 這次的兇手（他 list 只用 80 次），但是同源的結構浪費，同一次施工最省
  - **驗法**：刷新 portal 一次 → KV list 次數 ≤1（不隨 workflow 數成長）
  - 📍 `matrix/arcrun:cypher-executor/src/routes/portal-data.ts:566`
    ＋ MCP 的 `list_recent_executions`／`get_execution_trace`

## 待辦（依 leo 2026-08-07 裁的順序）

- [x] **t203 上傳節流＋排隊（新檔優先）**　`w=9`　✅ **08-08 出貨（daemon v0.18.22）**
  - 排序判準照 leo：**日期最近的優先**，一條佇列
  - **為什麼急**：Evan 現在仍在本機產卡、只是送不上雲
    ⇒ **積壓正在累積，額度一恢復會一次湧上去再爆一次**
  - **排序判準（leo 08-07）**：「**日期最近的最優先，今天寫的一定最近**」
    ⇒ 依檔案修改時間由新到舊，**一條佇列就夠，不必維護兩條**
  - **驗法**：把 27,164 檔的資料集加進看守 → 上傳速率有上限、不會一輪湧完；
    新改的檔會插到最前面先處理

- [x] **t204 額度用完講人話並降速**　`w=9`　✅ **08-08 出貨（daemon v0.18.22）**
  - **三句話缺一不可（leo 08-07 定）**
    - **成就**：「今天已經幫你整理了 N 份」——先講做到什麼，不是先講失敗
    - **出口**：「可以換一個模型，或升級 Cloudflare（$5/月）」——給選擇不是死路
    - **保證**：「不花錢也沒關係，**明天早上 8 點**會自動恢復、會接著跑」
  - ⚠️ 時間要講**台灣早上 8:00**（CF 額度 UTC 午夜重置，講 UTC 用戶看不懂）
  - ⚠️ 「會接著跑」是承諾 ⇒ **t205 沒做就是說謊**
  - **背景**：`頂層 agent-memory §3.8` 兩週前就寫過「KV 耗盡外層只回 500，用戶看不出是額度」，
    08-07 實現了——Evan 把額度爆掉讀成「Gemini 無效」，罵錯對象
  - **驗法**：模擬 429 → 畫面出現上述三句，且沒有裸 500

- [x] **t205 斷點續傳**　`w=9`　✅ **08-08 出貨（daemon v0.18.22）**
  - **為什麼**：t204 承諾「明天接著跑」，做不到比不承諾更糟
  - **驗法**：跑到一半殺掉程序重開 → 從斷點續，不從頭來、不要用戶重丟

- [◐] **t206 Oscar 搜不到——真因已定案、修復已出貨，等他驗收**　`w=8`
  - 🔑 **真因（leo 08-07 親按檢修孔匯出鈕當場定案）**：不是「卡片沒 embed」，是
    **`self_test.found_itself: false`——D1 說 265 張已嵌入，但 Vectorize index 查不到**
    ⇒ 兩邊在說兩套話。**計數只能證明「有標記」，不能證明「查得到」**
  - ✅ 08-08 出貨：四種空各自講人話／檢修孔統計不再恆 0／藏書地圖 M3
  - 👤 **待 Oscar**：按「立即更新」→ 再按一次「匯出診斷檔」→ 傳回來比對 `found_itself`
  - 🔴 **查法順序（leo 08-07 指出 Oscar 這邊也遇到 KV 爆）**
    - ① 先確認他的 KV 有沒有爆
    - ② 若有 → **很可能 t200-t202 修完就自動好**，不必單獨修
    - ③ 若沒有 → 才回頭查 embedding 本身
  - **已排除的**（08-07 總管實測 Oscar 公開端點）：版本落後（UI／cypher 皆 1.4.16 ＝最新）／
    route 缺（`/portal/daemon/extract` 回 200）／AI binding 缺（真的萃出卡）／apiBase 錯
  - **已知**：他的總圖有 80 實體・67 關聯 ⇒ 卡上雲了、三元組建了；**缺的只有向量**
  - **驗法**：自家實例丟一個檔 → 查該檔 block 的 `is_embedded` 是不是 1

- [x] **t209 失敗真因每輪被自己抹掉**　`w=9`　✅ **08-08 修好並推 Gitea `5fcc139`（未出貨）**
  - Evan 展開那 20 份，看到的都是「當時沒有記下原因」——但原因當時真的記了
  - 真兇：`scan.go` 每輪重建 entry 漏 carry `LastError`（t195 同一批新增卻漏在名單裡）
  - 對照實驗：拿掉那一行 → 兩支測試都紅（非空靶）
  - ◐ **還沒打包出貨**，Evan/leo 現在看不到

- [ ] **t210 首頁改成統計，不再逐檔解釋**　`w=10`　← leo 08-08 重新定形，**取代 08-06 的逐檔白話翻譯**
  - **目的**：讓使用者一眼知道「我的東西到哪了、有沒有在動」，並且**不必為每個檔操心**。
    看完的感覺要是「我知道還沒傳，你不要擔心」，不是「我得去查這 20 個檔各自怎麼了」。
  - leo 原話：「**我不要枚舉每個檔案可能的問題和解法，應該是統計的**，因為客戶的可能性
    太多了，以後會花很多力氣去想為什麼不能支援」「不解釋細節，無法上傳的也摺疊，
    想看細節才展開」「如果有問題的，他應有地方查，例如 **Docs 裡有 FAQ**，不是一條條解釋」
  - **形狀**（leo 給的）：
    - 已同步 A ／ 待同步 C ／ 無法同步 F ➡️（**預設摺疊**，展開才看到分類統計）
      - 格式不支援 G 張／原因2 H 張／原因3 I 張 —— **只有分類與張數，不解釋、不給解法**
  - 🔴 **單位衝突，我先裁了（錯了請擋回）**：leo 寫「A 張知識卡、B 條關聯」，
    但**地端算不出「待同步幾張卡」**——還沒萃取的檔不知道會生出幾張卡，
    卡數只有雲端知道（診斷檔實例：`cards_embedded 621`／`triplet_count 191`）。
    而 leo 最初的痛點原話正是**檔案單位**的「101/9000」。
    ⇒ **裁定：分母一律用「份檔案」（他丟進去的東西），卡與關聯另起一行當成果展示**：
      - 你的檔案：共 9000 份 ｜ 已送上去 101 ｜ 排隊中 8879 ｜ 送不上去 20 ➡️
      - 這些檔在你的知識庫裡：621 張知識卡、191 條關聯
    ⇒ **同一行內單位一致**才不會再出現「數字對不起來」——那正是這整批的起因。
  - **驗法**（真機）：
    ① 放一個 >100 檔的資料夾 ⇒ 四個數字**相加等於總數**，不准有對不起來的組合
    ② 「送不上去」預設是摺疊的，展開只看到分類與張數
    ③ 斷網一輪後數字不歸零（不是本輪計數）
    ④ 拿 08-08 Evan 的情境走一遍：他要能從畫面判斷「還在跑」而不是「壞了」
  - **紅線**：
    - **畫面上不准再逐檔講解法**（08-06 那套 `humanizeFailure` 改成分類器：
      歸成有限幾類，每類只出張數）
    - 分類要**收斂且窮舉得完**——多出來的一律歸「其他」，不准為新錯誤一直加文案
    - 細節去處＝Docs FAQ 一頁，畫面只給一個連結
  - 相依：Docs 要開一頁 FAQ 對應這幾個分類（沒有它，摺疊起來就等於沒地方問）
  - 半成品（`SyncProgress` 結構）在 scratchpad `syncprogress-wip.patch`，**單位改了要重寫**

- [◐] **t216 出貨閘機械化：一個指令、每次同樣動作、打錯目標打不進去**　`w=10`
  （2026-08-08 立；任務層變更，不動 SDD 規格。leo 當天連撞四次同一個病後拍板）
  - leo 原話：「**每次做一樣的事，結果會打錯實例，就是你的出貨閘是錯的。
    寫對的應該每次都機械式的做同一件事，寫錯位置也會被它修正。**」
    「這個出貨閘門就是廢的，它應該要像 GitHub Actions 一樣 CI/CD。」
    「**如果你修改過，系統應該要自動換版本，如果沒換，就有問題。**」
  - **目的**：讓「出貨」變成一件做不錯的事——一個指令、固定九步、每步自驗、斷了就停，
    且版本號忠實反映內容（內容變版本一定變、版本一樣就保證內容一樣）。
  - ✅ **已做**（`installer/ship.targets.json` ＋ 重寫的 `installer/scripts/ship.mjs`）：
    目標登錄簿取代手打路徑／每次重打 bundle（含 UI 那支）／釘子兩處一起寫／
    失敗即停／驗收真的下載算 sha256／stage 驗證章由管線自己蓋。
    五項驗法實測見 wiki `status.md` 2026-08-08「出貨閘機械化」段。
  - ◐ **還缺**：桌面線（打包 App／DMG／exe）尚未併進管線，仍是手工；
    prod 全鏈未實跑（本輪紅線：不推 prod）。
  - 相依：t217（youlin 兩套環境）——沒有安全的試裝場，stage 這一格就只能是半通。

- [ ] **t217 youlin 要有兩套互不相關的環境（試裝場 vs 正式）**　`w=10`
  （2026-08-08 leo 立）
  - leo 原話：「**uncle6 的 bundle 要裝在 youlin 的 stage 環境，沒問題後才推 prod
    改裝在 youlin 的 prod 環境，所以 uncle6 的 bundle 要 2 套，youlin 也要兩套，
    就像把同樣程式碼打到不同分支一樣。**」「**CF 可以這樣建立分離的 stage，
    不是在 prod 環境測 stage。**」
  - **目的**：讓「試裝一次」永遠不會碰到任何人正在用的東西。試那套壞掉／砍掉重來，
    正式那套完全無感。
  - 現況缺的是**右上那一格**：uncle6 的兩套 bundle 有了、兩個 installer 也有了，
    但 **youlin 只有一套環境** ⇒ 「裝 stage」就直接裝在 leo 正在用的那套上。
    08-08 leo 的實例被弄壞、晚上要驗收時發現**要驗的東西被驗收流程本身毀掉**，根因就是這一格空著。
  - 驗法（三項，缺一不可）：
    ① 在 stage 那套做**破壞性**的事（裝壞版本／砍掉重裝）⇒ prod 那套完全沒被影響
    ② 兩套同時存在時分別用**瀏覽器**打開，能一眼分辨自己在哪一套（不靠記憶）
    ③ 把新 bundle 裝進 stage 那套 ⇒ 走一次使用者真的會走的路（登入、看首頁、匯出診斷檔）
  - 紅線：不碰 uncle6 帳號的資源、不碰 geek6688、不推 prod。
  - ❌ **斷（2026-08-08 偵察完成，撞到核心牆，未動任何程式碼）**
    - **一句話**：在**同一個 CF 帳號**裡不可能有兩套實例——
      因為 24 顆 worker 的**名字是引擎的定址方式**，不是標籤。改名＝改 Arcrun 核心。
    - **盤點：一次 stage 安裝會蓋掉 prod 的哪些東西**（youlin 帳號實查，非推測）
      - **24 顆 worker script（致命，無法迴避）**——名字直接來自 bundle manifest 的
        `core[].name`（`worker.js:1172` `PUT /workers/scripts/${entry.name}`），
        **完全沒有經過 `baseName`**。同名 PUT＝直接覆蓋。
      - **D1 `arcrun-rag-yuga3bse-db`**——`baseName` 由 email 導出，
        stage/prod 用同一個 email ⇒ **同一顆庫**，stage 的 migration 直接跑在 leo 的資料上。
      - **9 顆 KV `arcrun-rag-yuga3bse-kv-*`**——同上（含 `sessions_kv`／`users_kv`
        ⇒ 連 leo 的登入態都共用）。
      - **Vectorize index `arcrun-kbdb-embed-m3`**——`worker.js:1580` 寫死常數，
        跟 email 都無關，**全帳號只有一份**。
      - **每顆 worker 的 secret**——`KBDB_INTERNAL_TOKEN`／`MCP_OWNER_SECRET`／
        `CRED_*`（`worker.js:937` 寫死 `arcrun-cypher-executor`）掛在 script 上，
        script 同名＝secret 同一份。
      - **注入值與對外網址**——`KBDB_BASE_URL`(:1144)／`UI_ORIGINS`(:1148)／
        健檢(:1667)／portal 網址(:1682,:1771)／`__KBDB_BASE__`(:1877)／
        `__HTTP_REQ_URL__`(:1879)／`__CODE_URL__`(:1880) 全是用 worker 名＋子網域組的
        ⇒ worker 名一樣就全部一樣。
      - **沒蓋到的只有一項**：`INSTALLER_KV`（兩通道早就分開了）。
        既有的 t157「雙通道互蓋警告」正是這個病的症狀——它讀得到對方裝過，
        但**只印一張黃卡，不擋**。
    - **為什麼「把 worker 改名」這條路走不通（核心牆，file:line）**
      - `matrix/arcrun/cypher-executor/src/lib/component-loader.ts:65`
        `wasmWorkerUrl()` 把零件位址**寫死**成
        `https://arcrun-${kebab}.${subdomain}.workers.dev`——
        前綴 `arcrun-` 是常數，沒有任何 env 可以覆蓋。
      - 真的會走到這條路的呼叫點：`component-loader.ts:145,272`（`http_request`／`code`
        ／`cron`）、`auth-dispatcher.ts:145,248`（`auth_static_key` 等 auth primitive）。
        **只有 `registry`（`REGISTRY_BASE_URL`）與 `kbdb`（`KBDB_BASE_URL`）有覆蓋開關**，
        其餘一律靠名字定址。
      - 而 `installer/oauth-prototype/workflows.json` 裡有 **17 處 `{{credential.…}}`**
        ⇒ 每條工作流執行時都會打 `wasmWorkerUrl('auth_static_key', …)`
        ⇒ **`arcrun-auth-static-key` 這顆既「靠名字被找到」又「綁著 per-install 的
        CREDENTIALS_KV／RECIPES」**——它就是那個「不能共用、也不能改名」的死結。
      - ⇒ 改名必須動 `matrix/arcrun`（共用框架）＝本任務紅線明令停手回報，未自行修改。
    - **為什麼「換一個子網域」也走不通**：`wasmWorkerUrl` 尾巴寫死 `.workers.dev`，
      而 **一個 CF 帳號只有一個 workers.dev 子網域**（實查：`youlin-hsieh-dev`）
      ⇒ 沒有第二個位址空間可用。
    - **youlin 帳號現況（2026-08-08 唯讀實查，read-only API）**
      - 帳號只有一個：`1129efd7df2e8899d537e9c8fbabb6cb`（`GET /accounts` 回一筆）
      - 子網域：`youlin-hsieh-dev`（一個帳號一個，無法再開）
      - 27 顆 worker script（24 顆現役＋3 顆孤兒：`arcrun-claude-api`／
        `arcrun-kbdb-upsert-block`／`arcrun-km-writer`）
      - D1 ×2、KV ×9、Vectorize ×2（`arcrun-kbdb-embed`／`-m3`）
    - **「一眼分辨」現況＝❌**：瀏覽器實開
      `https://arcrun-rag-ui.youlin-hsieh-dev.workers.dev/portal/`，
      登入頁上**沒有任何環境標記**（只有 logo＋Email／密碼＋登入）
      ⇒ 兩套若真的並存，畫面會長得一模一樣，只有網址不同。
    - **要往下走，只有兩條路（結構決策，留給總管／leo 裁）**
      - **甲案：stage 用第二個 CF 帳號**（零核心改動，推薦）
        - leo 在自己的 CF 登入底下**新開一個免費帳號**（我不能代開＝建立帳號屬人閘）
        - 安裝器加一個 `TARGET_ACCOUNT_ID` var：staging 只准裝進那個帳號，
          不在清單裡就 fail-closed（prod 不設此 var ⇒ 行為與現在逐字相同）
        - 白吃的午餐：第二個帳號自帶**第二個 workers.dev 子網域**
          ⇒ 隔離是 CF 帳號級（最徹底）、且**網址天生不同＝「一眼分辨」免費達成**、
          額度也分開（stage 吃不到 prod 的 quota）
      - **乙案：讓引擎接受零件名前綴**（B 類 PR，動 `matrix/arcrun`）
        - `wasmWorkerUrl()` 加一個 `COMPONENT_NAME_PREFIX` env 覆蓋
          （改 `component-loader.ts`＋`auth-dispatcher.ts`＋`types.ts`，5 個呼叫點）
        - 安裝器再把 24 顆 worker 名／`SERVICE_BINDINGS` 目標／`seedCredential` 的
          script 名／上面列的 7 處注入值全部加前綴
        - 這才是 leo 原話「就像把同樣程式碼打到不同分支一樣」的形狀，但工程面大得多
    - **本輪紅線核對**：uncle6 零部署零觸碰（只讀 Gitea 上的 staging manifest）／
      geek6688 沒碰／prod 沒推／`matrix/arcrun` 只讀不改／
      `ship.mjs`・`ship.targets.json`・`build-bundles.mjs`・`purge-jsdelivr.mjs` 沒碰。

- [ ] **t211 雲端版本落後不會被提醒**　`w=8`
  - 目的：修好的東西不能只躺在我們的 bundle 裡——封測者要知道自己的實例該更新
  - 現況：`collector/cloud_version.go:22` `minCloudRelease = 1.4.0`，停在 1.4.5 的實例一句話都收不到
  - 這正是 Evan 的 KV 額度可能還在爆的原因（執行紀錄 KV 寫入 08-07 才修，`matrix/arcrun@60688c3`）
  - 驗法：把實例版本降到 1.4.5，daemon 首頁要出現可行動的更新提示（不是只有版本數字）

- [ ] **t214 錯誤分類目錄做成「活的」：一個源頭，daemon 與 FAQ 都從它長出來**　`w=9`
  - **目的**：半個月後發現一種新的常見錯誤時，**只在一個地方加一筆**，
    daemon 的分類與 Docs 的 FAQ 就都跟著變——不必有人記得去同步兩邊
    （兩邊會漂移，而漂移了沒人會發現）。
  - leo 08-08 原話：「**希望做成活的**，因為未來有什麼錯誤我也不知道⋯⋯
    在運行半個月後你發現常常有一個新發現的錯誤，要添增一類，你就去那裡增加，
    **daemon 和 FAQ 都會產生相關的東西，而不是你去手動同步**」
  - 對齊頂層鐵律：**投影不可手改，要改去改源頭**（`principles.md` 第一條）。
    目錄＝源頭；daemon 的分類器與 FAQ 頁都是投影，隨時可從源頭重建。
  - **驗法**：
    ① 在源頭加一類（含識別特徵、使用者看到的名稱、FAQ 說明），
       **不改任何一行 daemon 分類邏輯、不手寫任何一行 FAQ**，兩邊都要出現新分類
    ② 從源頭刪掉一類 ⇒ 舊資料歸回「其他」，畫面與 FAQ 同步消失，不留孤兒
    ③ **斷網也要能分類**——daemon 是桌面程式，不准把「能不能分類」綁在連得上雲端
    ④ 認不出來的一律歸「其他」，這條保底永遠存在
  - **紅線**：
    - 前端與 UI 層對「有哪些分類」必須**一無所知**（只照後端給的 `{category, count}` 畫）
    - 不准為了這件事在資料層加表（守 D38：KBDB 只有三張核心表，新資料類型＝seed 一列 template）
    - 目錄本身要能隨產品出貨、可版控、可回溯——不准變成只存在某個線上後台的隱形設定
  - 相依：t210 已把分類收斂在 `collector/progress.go` 的 `ClassifyFailure` 單一接縫，
    這一條就是把那個接縫的**來源**從寫死換成資料

- [ ] **t215 `arcrun-tray` 已退役卻還躺在版控裡——死代碼在誤導人**　`w=6`
  - **目的**：讓「哪支殼是現行主力」從程式碼本身就看得出來，不必靠考古推測。
  - **實證（2026-08-08，subagent 真的被它誤導）**：派去做 t213 的 agent 查不到退役聲明，
    只能從「最近修復都只落在 arcrun-app」反推，並且**明說不敢當定論**、把它列為待確認第一題。
    ⇒ 它花了時間、還是得回頭問人——正是死代碼的成本。
  - 事實：`build-mac.sh`／`build-win.sh`／`build-msix.sh` **三支打包腳本全部只裝 `arcrun-app`**；
    commit `49bb462`「清掉三個假 Arcrun：退役 fyne 版 .app 不再進版控」——**但原始碼還在**
  - 對齊既有教訓（頂層記憶 [[死代碼=錯誤環境信號]]）：
    **退役要 `git rm` 實體，不只改 CLAUDE.md 宣布**
  - **驗法**：新 session／新 agent 只讀 repo，不問人，要能在一分鐘內指出現行主力殼是哪一支
  - **紅線**：動手前先確認 `selfupdate.go` 那類「兩邊一起維護」的註解所指的對應關係，
    別把還在用的東西一起刪掉（先確認沒有任何出貨路徑依賴它）

- [ ] **t216 編譯產物進了版控，repo 正在被撐大**　`w=7`
  - **目的**：讓 clone 這個 repo 的成本不隨「有人在本機 build 過幾次」成長。
  - **實測（2026-08-08 總管量的，不是推測）**：
    - `collector/cmd/arcrun-app/arcrun-app` 是 **build 出來的執行檔，卻被 git 追蹤**
    - 本輪 t210 施工又讓它從 **5,971,522 → 20,603,570 bytes**
    - 歷史上已累積 **60 個物件、54 MB**；`.git` 整體 **727 MB**
    - 每有人在本機 build 一次，就多一份數十 MB 的 blob，**永遠留在歷史裡**
  - 對齊既有教訓 [[死代碼=錯誤環境信號]] 的另一面：**產物不是真相源，真相源是原始碼**
  - **驗法**：
    ① 全新 clone 後 `git status` 乾淨——即使先跑過一次 build
    ② `git ls-files` 裡不再有任何 build 產物
    ③ 打包腳本仍能正常產出三平台（**清乾淨不能把出貨弄壞**）
  - **紅線**：
    - 動手前先確認**沒有任何出貨路徑依賴版控裡的那份產物**（打包腳本可能直接抓它）
    - 歷史裡那 54 MB 要不要清（rewrite history）**先不要自己決定**——那會改寫所有人的 SHA，
      屬於不可逆＋跨協作結構，要另外請示。這一條只做「從現在起不再進版控」
  - 時機：**等 t210 落地後再動**（它此刻正改著同一個目錄）

- [ ] **t212 更新清單：一頁看完誰要更新，一點就更新**　`w=10`　← leo 08-08 拍板
  - **目的**：使用者不必知道有「本地」跟「雲端」兩條線，也不必記得自己有幾個帳號。
    他只要看一個地方，就知道**有沒有東西要更新、是哪一個**，而且**當場就能更新**。
  - leo 原話：「用戶一下是本地過期、一下是雲端過期，**其實它們是一個軟體，這樣很煩**」
    「沒辦法一次更新本地、雲帳號1、雲帳號2，**至少讓他有個清單，你要更新誰，
    一點就到更新的位置或啟動更新**」
  - **清單一列一項**（本機 App 一列、每個知識庫各一列），每列是：
    這是什麼（人話）／目前版本 → 最新版本／狀態／**一顆當場動作的按鈕**
  - 兩邊互指（leo 定的分工）：daemon 是唯一能動全部的地方（帳密在它手上）；
    雲端 portal 只顯示「你電腦上的 Arcrun 太舊了」並把人導回 daemon
  - **驗法**（真機，不是單元測試）：
    ① 兩個知識庫帳號、其中一個實例版本刻意調舊 ⇒ 清單要**只**在那一列顯示要更新
    ② 點那一列的按鈕 ⇒ **當場開始更新**（不是跳到說明頁要人自己想辦法）
    ③ 本機 App 舊版時，同一份清單第一列就是它，點下去能真的更新完成
    ④ 查不到版本時該列要顯示「查不到」，**不准顯示「最新」**
  - **紅線**：
    - 不准用內部詞（daemon／bundle／release／實例）——照 leo 的講法：
      「這台電腦上的 Arcrun」「你的知識庫（在網路上）」
    - 更新失敗要當場給一條出路（例如「手動下載」），不准把原始錯誤丟給用戶
      （08-08 實撞：`ditto: Couldn't read PKZip signature`）
  - 相依：需要雲端知道 daemon 版本。daemon 每輪已在打 `/portal/daemon/libraries`，
    那裡已有一顆 48h TTL 的 KV 記著回報的庫名 ⇒ **順帶帶上版本、存同一顆 key**，
    不新增 KV key、不增加額度（守 D 額度事故的教訓）
  - 併入原 t211（雲端落後不提示）：`minCloudRelease = 1.4.0` 太寬，停在 1.4.5 不會被提醒

- [ ] **t213 診斷檔要能一個人答完所有問題**　`w=10`
  - **目的**：立為鐵律——**用戶最強的能力＝按一顆按鈕回一個檔**。
    凡是需要用戶「在對的時機做對的動作」（截圖、看視窗、報版號、講他有幾個檔）的，
    一律不算數；那些資料必須自己進得了那個檔。
  - **08-08 實測（leo 的真檔）證明現在不夠**：四題只答得出一題
    - ✅ Evan 的 KV 是讀是寫 → `bundle_version` 有
    - ❌ 9000 檔只上去 101 → 檔裡只有雲端那半（分子），**沒有分母**
    - ❌ 那 20 份為什麼沒送 → 檔裡 `notes` 自己承認「需在失敗當下由封測者截圖」
    - ❌ Mac 卡在 v0.18.21 → 沒有 daemon 版本、沒有更新錯誤
  - **驗法**：拿今天這四題當考卷——只給一份檔、不准再問用戶任何事，四題都要答得出來
  - **紅線**：
    - 守既有兩條（不暴露內部概念、不洩漏知識卡內容本體），只出數字/狀態/檔名
    - **刪掉「需在失敗當下截圖」那句 notes**——那是把責任推回給做不到的人
    - 補（leo 08-08）：失敗檔名只出 basename，不出完整路徑（完整路徑洩漏資料夾結構，也是隱私）
  - **進度（08-08）**：
    - **提案已核（方案 A）**：按鈕搬進 `arcrun-app` 本機端，pull-based、零額外 KV/D1 寫入。
      調查全文：分子/分母/失敗分類/daemon 版本四題逐欄位對照＋方案 A/B 取捨，見對話紀錄
      （總管已核，未落地成另存檔案——若要重查邏輯，看下面 matrix/arcrun commit 訊息即有摘要）。
    - ✅ **matrix/arcrun 半部已完成並推上 gitea**（commit `93b1140`，`git.uncle6.me/Leo/Arcrun`）：
      新增 `GET /portal/daemon/diagnostics`（`X-Arcrun-API-Key` 認證，免帳密，daemon 可直接打）；
      `/portal/data/diagnostics` 與 `/portal/daemon/diagnostics` 共用同一個 `buildDiagnostics()`
      （`cypher-executor/src/routes/portal.ts`）；已刪「需截圖」那句 notes。
      驗證：`vitest run` 315 通過（+3 新測試）／既有失敗數不變（14 個，皆與本次無關的
      pre-existing 問題，`git stash` 前後對照過）；`tsc --noEmit` 錯誤數不變（4 個，皆
      pre-existing）。**已推 gitea，未推 GitHub**（repo 本來就沒接 GitHub remote）。
    - ◐ **arcrun-app 本機半部已完工，未部署**——t210 落地（commit `5effcb2`）後接手：
      新增 `collector/cmd/arcrun-app/diagnostics_export.go`（`App.ExportDiagnostics()`，
      Wails 綁定給前端）＋`diagnostics_export_test.go`（5 個離線純函式測試）；
      `frontend/src/main.js` 「版本與更新」頁加「疑難排解」卡片＋按鈕。
      **改用 t210 已做好的東西，沒有另算一套**（照總管指示）：
      直接讀 `status.json` 裡 `SyncStatus.Progress`／`FailureBreakdown`（t210 現況快照，
      不重掃 manifest）；`SkippedSample` 借用既有 `buildSkipped()` 輸出（本來就是
      basename＋白話標籤，不是原始路徑——守住 leo 08-08 補的「失敗檔名 basename-only」
      紅線）；`daemon_version`／`update_check` 直接呼叫既有 `App.CheckUpdate()`（現查現答）。
      雲端那半：每帳號各打一次新端點 `GET /portal/daemon/diagnostics`（`X-Arcrun-API-Key`），
      查不到（如線上還沒部署）就誠實填 `cloud_error`，不是空白帶過。
      **驗證（真跑一次，非設計稿）**：`go build`／`go vet`／`gofmt -l` 全乾淨；
      `go test ./...`（collector＋arcrun-app 兩個 package）全過；`check-cis.sh`／
      `check-render.sh`（機械視覺閘）全過；`wails build` 成功產生 bindings 含
      `ExportDiagnostics`。拿本機真實 `~/.arcrun-rag/config.json`（2 個真帳號）＋真網路
      實跑 `buildDiagnosticsPayload()`：真的抓到 `update_check.latest = v0.18.23`（真打
      raw.githubusercontent）、真的列出本機那份 `教材授權書-Leov2.pages（Pages）`
      （basename，非路徑）、兩個真帳號都誠實回 `cloud_error`「你的知識庫還是舊版」——
      因為線上還沒部署新端點，跟總管實測結果一致，不是我的 bug。完整 JSON 輸出見交接訊息。
      **未做**：沒有在真實 GUI 點過那顆按鈕（本機正在跑 production Arcrun.app，
      不想干擾它，改用 headless 測試路徑驗證合併邏輯）；等雲端部署落地後應該真機點一次。
    - ◐ **matrix/arcrun 那支新端點還沒上線**：總管實測線上仍 404（`/portal/data/diagnostics`
      回 401，代表舊端點正常、只有新端點沒部署）。部署跟這批一起走 stage，不用我自己動手。
    - ✅ **portal 網頁舊按鈕文案已改導流**（matrix/arcrun commit `8447165`，
      `console-ui/public/portal/index.html`）：按鈕**保留**當退路（daemon 完全掛掉時
      唯一還按得到的東西），說明文字改成總管給的原話「這裡只看得到雲端這半，完整診斷
      請到你電腦上的 Arcrun 匯出」。純文案改動；`vitest run` portal-data/admin/auth
      三份測試 114 通過，2 個既有失敗（HTML 殼 404，測試環境問題，改動前後一致）。
      （更正：上一版這裡誤寫成「屬於 arcrun-rag/console-ui」——實際路徑在
      matrix/arcrun/console-ui，已在該 repo 做完，不是 arcrun-rag 自己的前端。）
    - `arcrun-tray` 已退役不出貨（見 t215，總管已答覆）。
    - **✅ phase 3（2026-08-08 第二輪，補 Q2 缺口，四題考卷 4/4）**：
      上一輪 stage 驗收（`cd2b5a4`／`168b73e`，見 `system-dev/wiki/status.md`）拿到 3.5/4——
      Q2「9000 檔差 101 張卡，還在不在跑」只答得出「差在哪」，答不出「還在不在跑」
      （`pending=0` 分不出「做完了」還是「daemon 掛了沒人知道」，因為診斷檔零時間資訊）。
      本輪加 `local.engine`（`alive`／`syncing`／`crash_looping`／`headline`／`detail`／
      `last_sync`／`last_activity_at`／`seconds_since_last_sync`），直接借用首頁
      `describeStatus()`／`collectorAlive()` 等既有憑據，不另發明判斷法。
      **stage 實測（youlin 帳號，真雲端＋真的把子行程 Stop() 停掉）**：同一組
      `progress`（`total:2 pending:1 unreadable:1`）在「活著」與「停了」兩次匯出裡，
      `engine.alive` 正確從 true 變 false，`seconds_since_last_sync` 從 2 變 10——
      四題考卷重跑 **4/4**，JSON 全文與逐題作答見 `system-dev/wiki/status.md`
      「2026-08-08 深夜（第二輪）」條目。commit `8eeb393`，已推 gitea。
      新增永久迴歸測試 `diagnostics_engine_e2e_test.go`（真執行檔＋真 supervisor
      子行程生死週期，零帳號零網路）。`go build`／`go vet`／`gofmt -l`／`go test ./...`
      全綠（`collector`＋`arcrun-app` 兩個 module）。
      **仍未做**（沿用上一輪就已知的缺口，本輪沒有補）：沒有在真實 GUI 點過那顆按鈕
      （`SaveFileDialog` 在非互動環境跳不出來，一直是走 headless 呼叫
      `buildDiagnosticsPayload()` 驗證）；`matrix/arcrun` 新端點目前線上（youlin 實例）
      已回真實資料（本輪 stage 實測 200，非本輪改動範圍——動的只有 arcrun-app 本機端）。
      **附帶發現、未修，回報總管待裁決**：`engine.detail`／`engine.last_error` 在
      `alive=false` 時會帶出 `direct.go` 那行啟動 log 的完整原文，其中含監看資料夾
      **絕對路徑**——是既有行為（首頁同狀態下本就顯示同一句話），但診斷檔現在會被
      匯出成檔案交給外部人看，風險比留在托盤畫面上高一層，是否要把那行 log 改成
      只印資料夾數量，未經同意不會自己動。
    - **✅ phase 3 補件（2026-08-08 第三輪，總管複驗要求）**：總管指出「驗完就刪」
      等於沒留東西讓他自己重跑，且 `daemon_version` 印成 `"dev"` 不像真實出貨版本。
      新增 `diagnostics_stage_manual_test.go`**留在版控**（`RUN_STAGE_DIAGNOSTICS=1
      STAGE_ACCOUNT_JSON=<憑證檔>` 才跑，預設不影響 `go test ./...`）——總管／leo
      可自己重跑複驗，不必等我；修正版號問題（`buildDiagnosticsPayload()` 是呼叫端
      行程自己跑的，`version` 套件變數要在呼叫端直接賦值，光給子行程 `-ldflags` 沒用）；
      grep 核對前端真實鏈路未斷：`main.js` 按鈕 `#uDiag` → `on('uDiag',
      exportDiagnostics)` → `go.ExportDiagnostics()` → `App.js` 確認匯出
      `ExportDiagnostics` → Go `App.ExportDiagnostics()` → `buildDiagnosticsPayload()`
      （本輪改動的函式本體）。真跑一次：`daemon_version:"v0.18.23"`／
      `bundle_version:"1.4.22"`（確認非 null）／同一組 `progress` 在活著／停了兩次匯出
      正確翻轉 `engine.alive`。commit `30f5a4b`，已推 gitea。詳情與 JSON 見
      `system-dev/wiki/status.md`「2026-08-08 深夜（第三輪）」。
    - **✅ phase 4（2026-08-08 第四輪）**：補回第三輪那句「附帶發現、未修」——
      `engine.detail`／`engine.last_error` 在 `alive=false` 時會帶出 collector 開機
      橫幅的完整原文，含監看資料夾**絕對路徑**。新增 `redactLocalPaths()`（只動
      `diagnostics_export.go`，不改 `describeStatus()`／`direct.go`，首頁畫面不受影響）：
      把訊息裡的本機絕對路徑換成「…/<路徑最後一截>」，URL 先放行不誤判。
      擴充 `diagnostics_engine_e2e_test.go`（真執行檔＋真 supervisor，零網路）加一個
      真實絕對路徑的監看資料夾，證明停擺狀態下整份 JSON 找不到該路徑、`containsAbsPath()`
      掃全文也找不到，同時 `last_error`／`detail` 仍讀得出「同步引擎沒有在跑」＋
      監看的是哪個資料夾（basename「知識庫」還在）。另加 8 個 `redactLocalPaths` 純函式
      單測（開機橫幅／多資料夾／Windows 路徑／`os.PathError`／URL 不誤判／
      `mergeDiagnostics` 不重複遮蔽）。`go build`／`go vet`／`go test ./...`
      （`collector`＋`arcrun-app`＋`supervisor`）全綠；`diagnostics_stage_manual_test.go`
      維持預設 SKIP，本輪未碰網路／stage。詳情與 JSON 見 `system-dev/wiki/status.md`
      「2026-08-08 深夜（第四輪）」。

- [ ] **t207 安裝驗收改成端到端**　`w=8`
  - **leo 的機制判斷**：「如果是安裝沒成，問題就是沒成**應該重試到成**，
    **如果有 health 應該不會沒成，這是機制問題**。」
  - **現況**：`/health` 回 ok 就算裝好——但那只證明 worker 活著，**不證明 embedding 管線通**。
    Oscar 就是「綠燈但搜不到」的活證據
  - **要的行為**：裝完自己丟一張測試卡 → 確認生出向量 → 確認搜得到 → 才叫裝好；
    不通就重試或誠實報錯
  - **測試材料**：直接用 t208 的 demo 檔（不必另造）
  - **驗法**：故意讓 embedding 失效 → 安裝要判定失敗，不准回綠

- [x] **t208 同內容多格式只萃一次**　`w=6`　✅ **08-08 出貨（daemon v0.18.22）**
  - **實據**：Evan 的資料集 **27,164 檔 ＝ 9,045 md ＋ 9,044 json ＋ 9,043 html**，
    是同一批 CHM 拆出來的**同內容三種格式** ⇒ 現行設計會萃三次、吃三倍額度
  - 用戶不會知道要挑一種 ⇒ **這是我們該擋的，不是他該懂的**
  - **驗法**：同內容三格式並存 → 只產一張卡

## 任務層增補（2026-08-15，總管交辦 InkStoneCo#43「結構先行」）

- [x] **t220 結構先行：掃描完先送資料夾總覽，不等 LLM 萃取** ✅ 08-15（分支 `work/structure-first-0815`，等總管審）
  - **觸發**：leo 08-15 量測（InkStoneCo#43）——266 檔真正算的 ~20 分鐘／<$0.5，使用者卻等 ~4 天
    （3 天多在等 Workers AI 額度）；而「資料夾裡有什麼／最近改了什麼」本地掃一遍就有（實測 1,335 檔 0.254s），
    卻因 part_of 只在雲端 parse_card（萃取之後）生成而排同一條隊。屬任務層（collector 側新增行為，
    四步架構不動、走既有 rag_ingest_card 收口、無新 workflow 無新 SDD）。
  - **做法**：`collector/inventory.go`——Scan() 後、萃取迴圈前，把 manifest 現況做成機械總覽卡
    （檔案清單／最近改動／目錄 part_of 關聯）POST rag_ingest_card；內容雜湊記 manifest 防重送，
    失敗有 10 分鐘退避（防 t195 同款每 5 秒重撞）；雲端 upsert 防重複。
  - **驗法**：youlin stage 實測——無金鑰（零萃取）之下總覽卡 200 送達、rag_chat 正確回答
    「有哪些檔案／最近改了什麼」；重掃不重複（blocks 恆 5、triplets 恆 2）；go test 全綠。

## 任務層增補（2026-08-27，`inkstone/arcrun-rag#136` Phase 0）

- [x] **t221 非標準命名的文件目錄，預設判準也認得出來** ✅ 08-27
  - **觸發**：leo 用 `pms_v1_legacy/pms-backup`（整棵零程式碼，全是 PDF/MD/PNG/HTML/
    SQL 備份/tar.gz）實測，daemon 完全沒收，也沒有任何提示（`arcrun-rag#136`）。
    leo 08-24 第三次追加：「如果用戶用了，發現只萃了幾個資料夾，就覺得這系統很沒用⋯⋯
    如果要加上很多（手動救回），那就更覺得很煩，就會棄用」——推翻本票原始紅線
    「不要求改寬 `docDirCandidates` 白名單」，改成放寬預設判準本身。
  - **做法**：`collector/ingestplan.go` 新增 `scanAuxDirs`／`dirQualifiesAsAutoDoc`——
    與既有 `otherWikiDirs` 合併成一次全樹走訪（同一組排除規則：隱藏目錄／
    `toolOwnedDirNames`／`ambiguousBuildDirNames`+`looksGenerated`／linked worktree，
    `node_modules` 一律排在最前面攔下，不會重開 `#104` 的洞），對每個沒被排除的
    目錄逐層判斷「自己直接放的檔案零程式碼副檔名（沿用 `codeFileExts`）＋至少一個
    文件類副檔名（沿用 `allowedExt`／`docLikeExt`）」——不合格就繼續遞迴進子孫找。
  - 🔴 **與研究文件（`daemon-beta/docs-only-skip-visibility-override-research.md`
    §2.5）的一處偏離，且是刻意的**：研究文件原提案是「整棵子樹零程式碼才算」，
    但實測票上真實案例（`pms_v1_legacy` 巢狀 `pms-backup/pms_db_backup.sql`，
    `.sql` 在既有 `codeFileExts` 表裡）證明那樣會讓 `pms_v1_legacy` 自己直接放的
    `PMS_USER_STORIES.md` 因為巢狀兩層深的一份備份檔而繼續被跳過——沒解決票上
    真正的案例。改成逐層各自判斷後才真正修好（見程式碼裡 `dirQualifiesAsAutoDoc`
    的說明與 3 條新測試）。
  - **驗法**：對這台機器上真實的 `~/Documents/tech_projects/pms` 跑
    `PlanIngest`（唯讀，未動任何同步狀態）：
    ```
    修前：DocRelDirs = [docs]
    修後：DocRelDirs = [components/order-search docs pms_v1_legacy templates]
    ```
    `pms_v1_legacy` 從完全跳過變成收進去；`frontend`／`workers`／
    `purelyconceptgroup.com` 仍正確跳過（不受影響）。
  - **測試**：`ingestplan_test.go` 新增 4 條（正面：非標準命名文件目錄即收、
    巢狀更深處的獨立合格目錄也找得到；反面：巢狀混雜程式碼的目錄自己仍不收、
    不重新引入 `#104` 套件洩漏洞、真正的程式碼目錄不受影響）＋修正 2 條既有測試
    的預期值（`TestPlanIngest_RepoWithoutWikiReadsDocsOnly` 的 `internal/notes.md`、
    `TestPlanIngest_三種收法在新判準下都還正確` case③ 的 `雜/隨手記.md`——
    兩者都是這次刻意放寬的效果，不是迴歸）。`go test ./...` 全綠。
  - **未做（票上明確排在後面的部分，不在本輪範圍）**：Phase 1 可見性接線／
    Phase 2 樹狀 UI＋節點手動覆寫／Phase 3 portal 架構決策——這三段在
    `arcrun-rag#136` 與子票 `#143` 另外追蹤，本輪只動「預設判準本身」這一格。

## 等 leo confirm 才能動（規格層，提案在 `../pending-changes.md`）

- [ ] P2 萃取模型可切換（endpoint／金鑰／模型三件）＋為未來 ollama 留抽象位置 — ⏳ 有客戶示範檔期
- [ ] P3 portal 問答改成右側可叫出/固定的對話框（動 `matrix/arcrun` 共用框架，慎改）
- [x] **P4 預裝 Demo 資料夾** ✅ **08-08 出貨（daemon v0.18.22）**——leo 08-08 直接拍板改成
  「地端更新後裝一個 local default 庫，他可以刪除」，四條紅線都實作了
  （可刪不長回來／只有第一次／能乾淨拿走／不產生幽靈資料）。
  資料夾名字本身就寫著可刪：`Arcrun 範例庫（可刪除）`
- [x] **P5 檢修孔** ✅ **08-07 出貨（release 1.4.20）**——leo 簡化成「一顆按鈕下載一個檔」，
  「同意」天然內建在動作裡。leo 08-07 親按當場抓到 Oscar 真因（`found_itself: false`）。
  📌 08-08 補修統計恆 0（`7dbd4f5`）
- [ ] P6 閉環量測（報名／裝完／在用／卡在哪分開量）
- [ ] P7 執行紀錄的稽核定位（永久保存、保留期可設定、企業可付費不刪）
- [ ] P8 短板齊平（把「一天能處理幾個檔」當成要守的產品數字）

## 👤 只有 leo 能做

- [ ] confirm 上面 P2–P8
- [ ] MS Store 送審截圖（在 VMware 的 Windows 裡跑起來自己拍）
- [ ] 👤 **leo 在真的 `Arcrun.app` 點一次「檢查更新」**——驗 v0.18.23 的自我更新修復
      （總管驗的是底層函式與隔離 app，**GUI 那條路碰不到**，而那正是 leo 回報 bug 的路）
- [ ] 👤 **Windows 真機驗自我更新**（VMware Fusion）：舊版按檢查更新 → 重啟 → 版本變新
      （rename 執行中的 exe、SmartScreen 反應，只有真機知道）
- [ ] 👤 告訴 Evan／Oscar 按「立即更新」，並請 Oscar 再匯出一次診斷檔比對

---

**進度：9 完成（t200-t205、t208、P4、P5）／1 待驗收（t206 等 Oscar）／1 未做（t207 端到端安裝驗收）／6 等 confirm（P2·P3·P6·P7·P8＋P9·P10）／3 待 leo 真機驗**
