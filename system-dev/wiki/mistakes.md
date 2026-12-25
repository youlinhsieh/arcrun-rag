# CC 已知誤解 + 避坑方法

> 做新功能前讀一遍。
> 格式：每條必須有症狀 + 正確做法 + 原因。

---

## 快速檢查清單（做任何事前）

- [ ] 有對應 SDD 嗎？沒有 → 停手
- [ ] 這次修改會影響哪些模組？有沒有連帶破壞？
- [ ] 驗收標準是什麼？有客觀證據嗎？

---

## 誤解記錄

⚠️ MISTAKE: 看見大前的 HTTPS 登入頁，就推定小幫手送文件也使用同一網址。
   症狀: 看到 HTTP 400 時反覆請客戶確認已提供的網址。
   正確做法: 查帳號保存的 API 協定與主機，再核對同時間的入口日誌。
   原因: 配對回傳的 cypher_url 可能反映代理內部的 HTTP。見 [[大前地端小幫手 ingest 重試與 HTTPS 400]]。
   日期: 2026-12-02

格式：
⚠️ MISTAKE: [錯誤描述，一句話]
   症狀: [CC 通常怎麼表現這個錯]
   正確做法: [應該怎麼做]
   原因: [為什麼會錯]
   日期: [YYYY-MM-DD]

⚠️ MISTAKE: 資料修復「先改本機、再推上雲」——中途一斷，本機就把自己的重試訊號抹掉了
   症狀: 2026-08-27 修 `inkstone/Arcrun#167`（卡片「### 出處」從 `../檔名` 改成
     「機器 › 知識庫 › 庫內路徑」）。第一版寫成：讀本機卡 → 判斷還是不是舊形 →
     **改寫本機檔** → POST 重推雲端。第一輪跑到一半我把它中斷了，結果是
     **本機已經是新形、雲端還是舊的**；第二輪再跑，判準（看本機是不是舊形）說
     「這份不用修」⇒ 那幾份**永遠不會補推**。實據：跑完之後 youlinhsieh-test1 的
     `arcrun-md-test` 本機卡已是新形，KBDB 那顆 block 仍是
     `### 出處\n- \`../arcrun-md-test.md\` >> 提及 >> 測試 Markdown 檔`。
   正確做法: **先推、推成功才寫本機。** 判準所依據的那個狀態（這裡＝本機卡還是舊形）
     就是重試訊號，它必須在「遠端真的收下了」之後才可以被抹掉。
     順序反過來就等於：用「我打算做的事」蓋掉「我還沒做完」的證據。
   原因: 直覺順序是「先把手上的東西弄好，再送出去」，而**手上的東西正好就是帳本**。
     這與 `#140` 那條（本機的「已送」章永遠不過期）是同一個形狀的兩面：
     章與事實之間只要有一個窗口，那個窗口裡發生的中斷就會被記成「做過了」。
   日期: 2026-08-27

⚠️ MISTAKE: 工作流裡「撈一份清單回來」的請求沒有上界——回應長到 64 KiB 那天，整條鏈當場斷掉
   症狀: 2026-08-27，youlin 上每一張卡都寫不進知識庫，而觸發端點回 HTTP 200、
     執行紀錄記 `verdict=success`。真正的回應是
       {"success":false,"status":500,"error":"{\"success\":false,\"error\":\"unreachable\"}"}
     斷點是 `rag_ingest_card` 的第二個節點 `list_old_triplets`，它撈**全租戶**三元組
     （`/records/by-template/triplet?limit=500`）。逐格量出來的分界線：
       limit=180 → 65,450 B ✅    limit=181 → 65,797 B ❌   ⇒ 65,536 ＝ 64 KiB
     `http_request` 零件的輸出緩衝區寫死 `make([]byte, 65536)`
     （`matrix/arcrun/registry/components/http_request/main.go:88`），超過就整顆 WASM trap。
     `unreachable` 不是「連不上」，是 **WASM 的 trap 指令**——名字騙了所有讀它的人，
     兩則錯誤的根因診斷（`#2949`、`#4311`）都往網路那邊查。
   正確做法: **任何沒有 scope 參數（page_name／source／library／q）的清單請求，
     大小就等於「這個租戶累積了多少東西」**——那是註定會被跨過去的線，差別只在哪一天。
     這類請求一律帶 `limit` 且 ≤ 100（實測 100 筆＝42,446 B，額度的 65%）。
     機械閘＝`workflows/tests/response-size-cap.test.mjs`。
     🔴 別靠對方的預設值：`graph-neighbors` 那三條原本不帶 limit、靠 KBDB 預設 100
     剛好安全——那是「下一個人改預設值時才會炸」的安全，現在都寫明了。
   原因: 這條線**跟著資料長大**，所以它在測試環境、在剛裝好的實例上永遠是綠的，
     只有在「東西夠多的真實庫」上才會斷——而那正是唯一有人在用的地方。
     08-14 前後 youlin 剛好越過 182 條，於是「某一天之後每張卡都寫不進去」。
   日期: 2026-08-27

⚠️ MISTAKE: 把「雲端回 200」當成「東西寫進知識庫了」——畫面全綠，庫裡什麼都沒有
   症狀: 2026-08-26 把 leo 真實的 `InkStoneCo` 接上 youlin 跑一輪，daemon 對 **26 份檔案
     蓋了「已送達」章**，雲端 KBDB 裡**實際只有 4 份**。托盤說「已整理 N 份」、
     manifest 也蓋了章，於是 content_hash 不變就永遠不會重送 ⇒ 那 22 份知識靜靜地消失。
     真正的回應長這樣（原文照抄）：
       HTTP 200
       {"success":true,"data":{"success":false,"status":500,
         "error":"{\"success\":false,\"error\":\"unreachable\"}"},"duration_ms":2476}
     外層說 success，內層說 500。而 `postJSON` 只看 HTTP 狀態碼。
   正確做法: **2xx 只證明請求送到了，不證明東西寫進去了。** named-webhook 觸發成功一律回
     200，工作流內部有沒有寫成功藏在 body 裡 ⇒ 要看 body（`collector/triggeroutcome.go`）。
     判斷放在 `postJSON` 裡而不是各呼叫端——「忘了接」這個失敗模式不該存在。
     另一半是**自己去問雲端**：`cloud_audit.go`（#140）那條路是對的，這次就是它先喊出
     「雲端上找不到 13 份先前送過的檔案」，只是它是事後補救，不是當下就不蓋章。
   原因: 回報層與事實層分居兩處，而讀的人只讀得到回報層——與 `Arcrun#135`
     （push_workflow 對跑不起來的定義回「部署成功！」）同一個病。
     我們改不了別人回什麼，但可以改**我們信什麼**。
   日期: 2026-08-26

⚠️ MISTAKE: 整份原稿無條件塞進 LLM 提示詞——大檔每輪撞牆，而使用者看到的是上游錯誤碼
   症狀: `ExtractWithWorkersAI` 對長度零判斷。`mistakes.md`(562 KB)／`status.md`(401 KB)／
     `status-archive-2026-08.md`(511 KB) 每一輪都失敗，畫面上是這串：
       本地萃取失敗：雲端萃取失敗（HTTP 502）：Workers AI 執行失敗：8007:
       {"error":{"message":"This model's maximum context length is 131000 tokens…
     兩個錯：①明知會失敗還是送（每次燒一份額度、佔住佇列）②理由不是人話。
   正確做法: 送出前先量（`maxWorkersAIExtractBytes`＝300,000 位元組，實測換算約 9 萬 token，
     留三成餘裕），超過就**一個請求都不送**，並回一句人話（多大／為什麼／他能做什麼）。
     上限綁在**那條路**上（雲端 llama-4-scout 的 131k 視窗），gemma 路視窗大一個數量級不受此限。
   原因: 判準跟著模型走，而模型的限制沒有出現在任何一行程式碼裡 ⇒ 只有撞到才知道。
     真正的解（把大檔切段各萃一張卡）是下一輪的題目，本輪先讓它**誠實且不燒額度**。
   日期: 2026-08-26

⚠️ MISTAKE: 讀源碼定位真兇時只看到「第一張表」就下結論——而同一個呼叫下面幾行就接著另一張
   症狀: 2026-08-16 讀 `direct.go` 看到 `skipDirNames := {"system-dev": true}`，
     宣告「排除清單完整正確，但跑的走訪器不讀它」，還把它寫成當天第三次同款事故。
     實際上同一個 `Scan()` 呼叫再往下幾行就是 `Plan: plan`，#104 的清單一直都接著。
   正確做法: **宣稱「X 沒有被接上」之前，先跑一次證明它沒被叫到**——本例只要用真實資料夾
     跑一輪唯讀 `Scan` 就會看到 `MODE=docs-only／node_modules 0 個`，五分鐘就推翻了。
     讀源碼**要讀完整個呼叫的參數列**，不要看到一個符合預期的符號就停。
   原因: 「能力做好了卻沒接上」當天已經連續命中三次，形成了強烈的模式預期
     ⇒ 看到一行像那個形狀的東西就**確認偏誤**，把它當成第四次。
     真正的斷點在出貨（修法在 main，但使用者手上的 daemon 是舊版），完全不同的一層。
   日期: 2026-08-16

⚠️ MISTAKE: 用「名字像不像雜訊」當排除判準，於是把使用者真正的資料夾也殺掉
   症狀: `noiseDirNames` 把 `build`／`dist`／`out`／`target`／`bin`／`coverage`／`vendor`
     一律整棵跳過，**任何模式都適用**。實測一般筆記庫 8 份筆記只送出 1 份
     （`build/樂高作品集`、`out/外出旅遊筆記`、`vendor/廠商聯絡簿` 全沒了），
     而且 `ExcludedByPlan` 回報 **0**——安靜地弄丟，連數字都不說。
   正確做法: 判準要問「**這東西是誰放的**」，不是「名字像什麼」。分三種強度：
     ①使用者自己宣告過（`.gitignore` 的內容）②名字本身不是人話（`node_modules`、`__pycache__`
     ——無條件）③泛用英文字（`build`/`out`/`vendor`）**必須有目錄局部的佐證**才算
     （上一層有 package.json/go.mod 這類專案檔）。泛用名沒佐證就照收。
   原因: 一張大表把「沒有人會這樣命名」與「這是普通英文字」混在一起。
     漏判的代價是多收一個資料夾，誤判的代價是使用者的東西不見了——**代價不對稱，要往安全那邊倒**。
   日期: 2026-08-16

⚠️ MISTAKE: 拿「有沒有 .git」判斷這個資料夾是不是軟體專案
   症狀: `PlanIngest` 用 `DetectRepoRoot`（找 `.git`）決定 all／curated-wiki／docs-only。
   正確做法: **不准用版控訊號分辨「筆記庫 vs 軟體專案」。** leo 2026-08-16 原話：
     「你不需要判斷有沒有 git，我的 KB 筆記庫也有 git，是否用 github/gitea 追蹤完全沒意義。」
     判準要建在「這個目錄本身／旁邊是什麼」上（有沒有 package.json、是不是依賴目錄）。
     `.gitignore` 同理——**內容**是有用的線索，**存在**不能當門檻。
   原因: 版控是「這個人有沒有在做版本備份」，與「這裡面是不是原始碼」正交。
     🔴 實測的定時炸彈：`~/Documents/KB` 今天無 `.git` ⇒ 全收；
     **只要有人跑一次 `git init`，就翻成 curated-wiki、靜默塌成十幾張。**
     而 KB **真的有 `system-dev/wiki`**（leo 在筆記庫裡也裝過 template）
     ⇒ 引信早就接好了，只差一個很自然的動作。
     ✅ **兩層都已改掉**：排除規則 `80aed82`；模式選擇 2026-08-16 第二輪（見下一條）。
     註：`repoguard.go` 另一個用途（#105「版控中的資料夾不准自動改名搬移」，在 `tidy.go`）
     **是對的**，那一個真的是在問版控，不要一起拔掉（已用測試釘住不准被順手拆掉）。
   日期: 2026-08-16

⚠️ MISTAKE: 換掉一個壞判準時，只換「條件」不換「證據」——使用者仍然看不出你憑什麼那樣判
   症狀: #104 第二層要把「這是不是軟體專案」從 `.git` 換成內容判準。
     只把 `if DetectRepoRoot(root) != ""` 換成 `if 內容像專案` 是不夠的——
     使用者畫面上那句理由還是「這是一個開發專案」，**憑什麼？他無從判斷**。
     而這一票的紅線本來就是「排除要看得見，不是靜靜地少收」。
   正確做法: 判準換成內容，**證據也要換成內容**：理由句改成
     「這是一個開發專案（我看到 package.json、go.mod 等專案檔，還有 3,355 個原始碼檔）」，
     並把實測形狀（專案檔數／原始碼數／文件數）一起帶進 `IngestPlan.Shape`
     取代原本的 `RepoRoot`（一個路徑）。**判準是什麼，證據就該是什麼。**
   原因: 舊欄位 `RepoRoot`（`.git` 在哪）是舊判準的殘影。留著它＝
     下一個讀源碼的人仍然會以為版控在這件事上有意義。
   日期: 2026-08-16

⚠️ MISTAKE: 內容判準只設一個條件，於是換一個入口把使用者的筆記弄丟
   症狀: 「這是不是軟體專案」若只看**有沒有專案檔**，筆記庫裡放一個 `Makefile`
     就整個塌掉；若只看**原始碼夠不夠多**，存了幾十個程式碼片段的筆記庫也會塌。
     兩者都是把 `.git` 那顆定時炸彈換一個引信而已。
   正確做法: 三條**同時**成立才算軟體專案（`collector/foldershape.go`）：
     ①找得到專案檔 ②原始碼 ≥ 20 個 ③原始碼 × 4 ≥ 文件數。
     第③條擋的是「筆記庫裡放了一整份下載回來的範例專案」——
     它有專案檔、有上百個原始碼檔，但相對於那幾千份筆記仍是零頭。
     實測分得很開：KB＝專案檔 0／原始碼 15／文件 5,915（筆記庫）；
     InkStoneCo＝213／3,355／6,115（專案）；pms＝21／37／22（專案）。
   原因: 漏判的代價是多收一些檔，誤判的代價是使用者的知識靜默消失——
     **代價不對稱，條件就要往「難以誤判成專案」那邊倒**。
     （同 `80aed82` 那條「名字像不像雜訊」的教訓，換一層再犯一次。）
   日期: 2026-08-16

⚠️ MISTAKE: 宣稱「這個資訊已經走進 status.json / 畫面」，但只有 CLI 那條路讀了它
   症狀: #104 第一階段收工留言寫「策略、理由、擋掉幾個檔都經 TriggerPayload.Plan
     走進 status.json（CLI 走 stderr）」。實查：全 repo 只有 `main.go`（CLI）讀過
     `Plan`／`ExcludedByPlan`，**daemon（`direct.go`，App 真正跑的那條）拿到就丟掉**。
     使用者接上兩千檔的專案只看到九份進度，畫面一個字都不解釋。
   正確做法: 宣稱某個欄位「有進畫面」之前，**grep 那個欄位名，看讀它的是誰**。
     `grep -rn "<欄位名>" --include='*.go'` 五秒就看得出只有一個呼叫端。
   原因: 寫進 struct ≠ 有人讀。「接了一半」比「完全沒接」更難發現，
     因為 CLI 真的印得出來，自測時看起來是通的——但使用者不走 CLI。
   日期: 2026-08-16

⚠️ MISTAKE: 測試 arcrun-app 的 Connect() 用一般 httptest.NewServer 會連不上
   症狀: fetchConfigByLogin 回「連不上這個網址——請確認網址正確、網路正常」，即使假伺服器明明活著
   正確做法: `connect.go` 的 `normalizePortalURL()` **不管使用者貼的是 http:// 還是
     https://，一律吐回 "https://" + host**（現實世界網址全是 https）——測試假伺服器要用
     `httptest.NewTLSServer`，並把 `http.DefaultTransport` 換成 `srv.Client().Transport`
     （`fetchConfigByLogin` 的 `http.Client{}` 沒指定 Transport ⇒ 用的正是這個全域預設值），
     測試結束 `t.Cleanup` 還原。範例見 `collector/cmd/arcrun-app/default_library_test.go`
     的 `fakeDaemonConfigServer()`。
   原因: normalizePortalURL 刻意丟棄原始 scheme 只留 host，一般 HTTP 假伺服器對不上
   日期: 2026-08-08

⚠️ MISTAKE: cypher-executor 用 npm ci 裝依賴會 ERESOLVE 炸掉
   症狀: `Conflicting peer dependency: zod@4.4.3`（@hono/zod-openapi 要 zod ^4，package.json 釘 ~3.23.8）
   正確做法: 該目錄用 `pnpm install --frozen-lockfile`（repo 慣例本來就是 pnpm）
   原因: package-lock 與 package.json 的 peer 版本衝突，npm 嚴格解析必炸
   日期: 2026-07-12（源：docs/manual/local-test-guide.md §5-1）

⚠️ MISTAKE: cypher-executor 用目錄內 wrangler 起服務，請求 hang 或 503 worker restarted
   症狀: 服務起得來但請求全掛，log 見 crash-restart 循環
   正確做法: cypher-executor 用**全域** `wrangler dev`（4.98+ 實測正常）；其他三個 worker 目錄 `npx wrangler dev` 沒問題
   原因: lockfile 釘的舊版 workerd（1.20250906.0）本機 dev 會 crash-restart
   日期: 2026-07-12（源：local-test-guide §5-2）

⚠️ MISTAKE: 本機 workflow config 寫零件名（component: http_request/code）跑不通
   症狀: 引擎把零件名推導成官方雲端 URL（arcrun-{零件}.*.workers.dev），本機沒有這些站，呼叫全失敗
   正確做法: 本機 workflow 一律 `component: "http://127.0.0.1:<port>"` 直指本機零件 worker
   原因: 引擎 wasmWorkerUrl 寫死 workers.dev（上游缺口 G1，已回報 Arcrun#43）
   日期: 2026-07-12（源：local-test-guide §5-5）

⚠️ MISTAKE: 用 npm 全域 acr（1.3.13）push 會卡「需人類明示同意」閘
   症狀: push 停在 consent 提示，看似要找 leo，其實是工具版本落後
   正確做法: 用 repo 內建 `node cli/dist/index.js push ...`（consent 閘新版已移除）
   原因: npm 發佈版落後 repo，帶著已移除的舊閘
   日期: 2026-07-12（源：local-test-guide §5-6）

⚠️ MISTAKE: portal-auth 的 PBKDF2 600k 迭代在真 CF Workers 直接 throw
   症狀: `/portal/admin/bootstrap`（及未來 login）回 500，wrangler tail 見 `Pbkdf2 failed: iteration counts above 100000 are not supported (requested 600000)`
   正確做法: CF Workers WebCrypto 上限 100k 迭代——上游把 `PBKDF2_ITERATIONS` 降 ≤100k 或改可配置（儲存格式 `pbkdf2-sha256$<iters>$…` 自帶迭代數，驗證天然相容，降了不破舊 hash）
   原因: portal-auth P2-P4 的 e2e 全在本機 miniflare 跑（無此上限）＝雲端限制測不出；OWASP 建議值與 CF runtime 上限衝突
   日期: 2026-07-14（T6-cloud uncle6 實撞；leo21c 部署 portal 必同撞）

⚠️ MISTAKE: `POST /embed/backfill {"reindex":true}` 重複呼叫永遠 remaining>0
   症狀: 連打 8 次都回 processed=25, remaining=1，看似卡死
   正確做法: reindex 模式是 **offset 分頁**——下一輪帶 `{"reindex":true,"offset":25}`（offset 累加 scanned）直到 remaining=0
   原因: reindex 的 predicate 不含 is_embedded，改用 offset 計 remaining（kbdb embed.ts:183 設計）；非 reindex 模式才是「重複呼叫直到 0」
   日期: 2026-07-14（T6-cloud）

⚠️ MISTAKE: 非 TTY 跑 `acr init --self-hosted` 用 `echo y |` 餵答案會炸 readline
   症狀: KV/D1 建完後 `ERR_USE_AFTER_CLOSE: readline was closed`（pipe EOF 先關 stdin，embed 問題還沒問到）
   正確做法: 用 `yes y |`（stdin 保持開，node 退出時 yes 收 SIGPIPE 自滅）；KV/D1 建立冪等，重跑無害
   原因: init 的 embed 互動問題排在長步驟之後，短 pipe 早已 EOF
   日期: 2026-07-14（T6-cloud）

⚠️ MISTAKE: 零件 worker 打同帳號 workers.dev 撞 1042，補 flag 重推後立測仍 1042 → 誤判 flag 無效
   症狀: http_request 零件 fetch `arcrun-kbdb.<sub>.workers.dev` 回「error code: 1042」；toml 加 `global_fetch_strictly_public` 重推後立刻重測還是 1042
   正確做法: flag 是對的（Arcrun#33 同族、cypher Phase 7 同款）——等 30–60 秒邊緣傳播再測；先打外部 URL 對照組證明零件活著
   原因: worker 新版本邊緣傳播延遲
   日期: 2026-07-14（T6-cloud）
   日期: 2026-07-12

⚠️ MISTAKE: foreach 內任意跨節點模板引用（T-pack-v2 實撞四種寫法，2026-07-18）
   症狀: http 零件收到字面量 "{{clean_card.data.card_b64}}"（Gitea 422 illegal base64 at input byte 0——byte 0 就是 '{'）；trigger_workflow 子流程 input 沒展開；body_json 物件 passthrough 被字串化；引擎還會越過失敗節點繼續跑，把字面量一路帶到底
   正確做法: foreach 內只有三種引用可靠——①迭代物件 {{file.x}} ②緊鄰 code→code ③http 節點輸出 {{x.data.body}}。code 輸出要餵 http/trigger_workflow ＝架構改「dispatcher＋one」兩段式：foreach 只做 per-file 派發（body_json 全用迭代物件欄位），實工作放無 foreach 直鏈（rag-extract.local.yaml＋rag-extract-one.local.yaml 即範本）；或讓 foreach 的迭代物件自帶全部欄位（rag-ingest-cards 的 rel 物件作法）
   原因: 引擎 foreach 的模板展開範圍只覆蓋迭代上下文與部分節點型別，code 節點輸出對 http body/body_json/URL/trigger input 都不在展開路徑上
   日期: 2026-07-18

⚠️ MISTAKE: 讀 Gemini thinking 模型（gemma-4-31b-it）回應只取 parts[0]
   症狀: 拿到的是 thought=true 的思考草稿（英文推理、Draft、自檢清單），真答案永遠差一步；整場「淨化剝殼」都是在跟思考頻道打架
   正確做法: 從 parts 尾端往前找第一個 `thought !== true` 的 part（rag-extract-one/rag-chat 的 clean 節點已內建）；行首 # / 【答】剝殼只當第二道保險
   原因: thinking 模型 generateContent 回 parts[0]=思考（thought:true）、parts[1]=正式答案；非 thinking 模型只有一個 part，舊碼寫 parts[0] 在換模型後靜默壞掉
   日期: 2026-07-18

⚠️ MISTAKE: workflow flow 三元組節點名用大寫/駝峰
   症狀: 編譯（POST /cypher/search）回「找不到零件 stepa」——節點 id 被編譯器強制小寫，config 區塊的鍵對不上
   正確做法: flow 與 config 的節點名一律小寫 snake_case
   原因: 編譯器對 node id 做 lowercase 正規化，config 合併按原字面鍵查
   日期: 2026-07-18

⚠️ MISTAKE: session cwd 在子目錄時 sdd-guard 誤攔「找不到任何 SDD」
   症狀: repo 明明有恰好一份 active SDD（rag-wave1），Write/Edit code 檔仍被 sdd-guard exit 2 擋，訊息「3-specs 下找不到任何 SDD」
   正確做法: 先驗證假 stdin 從 repo 根跑 hook（exit 0＝政策條件其實滿足＝純誤攔）；短期繞法＝該 session 用 bash heredoc 落 code 檔並在回報註明；治本＝hook 的 SPECS_DIR 改用 $CLAUDE_PROJECT_DIR 絕對定位（歸 template，交辦 upstream）
   原因: hook 用相對路徑 `system-dev/docs/3-specs`，而 hook 執行 cwd＝session 啟動目錄——session 從 collector/ 等子目錄開起就永遠找不到
   日期: 2026-07-19（task 4 實撞；已驗證 repo 根 exit 0）

⚠️ MISTAKE: removed 分支用「檔名導出 page_name」查 blocks（page_name=檔名 假設）
   症狀: live e2e removed 分支 blocks 零下架（triplets 靠 source_uri 正常）；改名過的卡刪除時 list_dead_blocks 查 0 筆
   正確做法: ⚠ 本條「R2 撈 H1」修法已被翻案（三層 foreach 實跑失效，見下條）——現行正解＝頁名不變式。留住的教訓：檔名與頁名是兩條會漂移的線；build_deprecations 逐筆核對 meta.source_path／source kb:// 前綴防「同頁名不同卡」誤殺（實測正確、二修保留）；落庫時就寫 source_path 讓新卡從第一天可精確比對
   原因: 寫查詢時把「page_name 永遠可從當前檔名導出」當成不變式，但當時它只在「卡沒改過名」時成立——二修改成「用機制讓不變式真的成立」（renamed 分支 PATCH page_name）而不是補償查詢
   日期: 2026-07-19（rag_ingest_fs live e2e 實撞；修法已由同日二修取代）

⚠️ MISTAKE: removed 分支三層 foreach（removed_file→dead_card→dead_entry）實跑失效
   症狀: live e2e 第二輪：H1 候選路徑（fetch_dead_raw R2 撈原稿→resolve_dead_page 產 dead_cards 再 foreach）零命中——改名前的舊 blocks 一筆都沒撈到；filename 候選路徑全通。殭屍資料由總管手動清
   正確做法: ①foreach 巢狀深度以既有實證兩層為上限，第三層 cypher 編譯會過但執行期不可靠（與「foreach 內跨節點模板引用」同族假綠——編譯≠展開）②架構面根治＝**頁名不變式**（總管裁定）：renamed 分支 patch_remap_entry PATCH body 加 page_name＝新檔名導出頁名（kbdb updateEntry 白名單含 page_name，kbdb/src/actions/entry-crud.ts:116 實查）→ blocks 的 page_name 永遠＝現行檔名 → removed 分支直接 page_name={{removed_file.page_name}} 查詢一發命中，砍回兩層。與其加節點補償「鍵會漂移」，不如用既有寫路徑讓鍵不漂移
   原因: 中間多一層 code 節點產清單再 foreach，超出引擎實證深度；殘餘邊角＝本修復部署前已改名的舊卡（page_name 未被 PATCH 過）刪除時可能漏，一次重萃自癒
   日期: 2026-07-19（live e2e 二輪實證；27070dd 三層版作廢，v3＋v1 同步二修）

⚠️ MISTAKE: http_request 零件抓大回應直接爆
   症狀: 回應約 >64KB 節點失敗（44KB 實測通過、83KB 失敗）
   正確做法: 分頁抓（如 KBDB /entries 用 limit=60 × 多次）；設計 API 呼叫時先估回應大小
   原因: 零件對回應體有 ~64KB 上限
   日期: 2026-07-18

## 2026-07-24｜daemon claude 萃取路：兩枚只有真機 e2e 才抓得到的坑

1. **`/wiki-extract` 拒非 vault 資料夾**——skill 第一步檢查 `logseq/`／`.obsidian/`，daemon 看守的一般資料夾必被拒。stub 測試全綠照樣中招（stub 不會執行 skill 語意）。解＝daemon 專用 `/rag-extract-file`（template overlay，prompt 活在 skill 檔）。
2. **headless `claude -p` 寫檔卡在權限確認**——無人在場按核准，CC 萃好了卡但寫不下去，還回「已萃取（等待寫入權限確認）」看似成功。解＝`--permission-mode acceptEdits`（只放行檔案編輯、不放行任意 Bash）。
**教訓**：叫起另一個 AI 當零件時，「它跑完」≠「它做到」——skill 的前置判準與 harness 權限都是 stub 測不出的行為，**至少一次真機 e2e 才算數**（同 CP 使用規則 4）。

## 2026-07-24（續）｜托盤打包再撞兩枚真機坑（合計四枚，全靠真機才現形）

3. **fyne/glfw 啟動時蓋掉 plist 的 LSUIElement**——`Info.plist` 寫了 `LSUIElement=true`，lsappinfo 實測 `ApplicationType=Foreground`＝Dock 照樣出 icon。解＝runtime `[NSApp setActivationPolicy:Accessory]`（cgo，掛 fyne `Lifecycle().SetOnStarted`，見 `dock_darwin.go`）。
4. **Apple Silicon：改過 plist／塞過檔不重簽＝launchd 拒開（error 162）**——fyne package 後 PlistBuddy 改 plist、cp collector 進 bundle 都會破簽章封印。解＝build 尾端 `codesign --force --deep -s -`（已入 build-mac.sh ⑤）。
附：fyne 預設 bundleID 是 `com.example.<name>`，`open` 會喚回舊行程而不是開新版——打包必帶 `-appID`；驗證一律 `lsappinfo` 看 `type=`（UIElement=Dock 隱），不能只看 plist。

5.（07-24 第五枚，下架路實測才現形）**ingest 與 takedown 的 source_uri 鍵對不上**——`rag_ingest_card` 把 `path` 寫成卡片路徑（`system-dev/wiki/cards/…`），daemon 刪原檔時 takedown 用原檔路徑比對 `kb://<path>` → **永遠 0 命中**，資料變下不了架的孤兒。解＝ingest 的 `path` 一律帶**原檔路徑**（兼收 B4 溯源指回原文）。教訓：**成對操作（上架/下架）要用同一把鍵做端到端測試**，只測上架＝測一半。

⚠️ MISTAKE: 驗 Mac 產物驗到旁邊的 .app，zip 是昨天的（假綠）
   症狀: build-mac.sh 只建 .app **不包 zip**；zip 另一步（ditto -c -k --keepParent）。
         總管 git checkout 還原 build 產物時把 tracked 的舊 zip 蓋回來，
         之後 grep .app 見新 code 就宣稱 zip 是新的——zip 內容物其實停在前一天。
   正確做法: 驗交付物只認**zip 解開後的內容物**（unzip 到暫存夾 grep 特徵字串＋版號），
         不認旁邊同名資料夾；Win zip 指紋變、Mac 沒變＝立刻起疑。
   日期: 2026-07-28

⚠️ MISTAKE: t108——多帳號遷移/新增重寫 config 時，吃掉 extractor/gemini_api_key 等機器層欄位（t104 引入）
   症狀: tray 的 directConfig struct 缺 GeminiAPIKey/LLMModel/CardIngestWF 三欄；
         每次 loadConfig→saveConfig，這三欄被靜默丟棄（Go omitempty 直接消失）。
         collector 讀到的 config extractor 空值 → 走舊制直送分支 → 非文字檔原文出機。
         症狀：清 manifest 觸發重送後，6 筆全走 rag_ingest_direct，extracted_ok=0，PDF 內容出機。
   正確做法: tray directConfig 與 collector DirectConfig 欄位必須對齊——
         任何新欄加進 DirectConfig，同步加進 tray 的 directConfig（兩份 struct 鏡像）。
         加防禦閘：extractor 空 + 非 .md/.txt → failed「萃取器未設定，已跳過（不直送原文）」。
   原因: 兩個套件各自維護一份 struct，同步靠人工，易漏。
         根源是 tray（Go app）與 collector（daemon）分兩個 package 但共用同一份 config.json。
   日期: 2026-07-28

⚠️ MISTAKE: manifest 宣告 daemon v0.18.5，實體 zip 卻是 v0.18.4（0.18.5/0.18.6 只重打了 DMG）
   症狀: leo 08-06 回報「Portal 和 daemon 都已經是最新版」但 Windows 視窗顯示 v0.18.4。
         實測：線上 daemon/ArcrunRAG-win-unsigned.zip 拆開，Arcrun.exe 內嵌版本 = v0.18.4，build 時間 2026-08-05 16:51；sha256 e509345eff4fbe… 與 manifest win 欄位一致（＝檔沒推丟，是打包沒重打）。
         `-v0.18.5.zip` win/mac 兩邊探測皆 404，實體檔根本不存在。
         本機 dist/ 一看就懂：DMG 已到 Arcrun-v0.18.6.dmg（08-06 01:02），
         **zip 停在 08-05 的 v0.18.4**（win 16:51／mac 15:22）。
   正確做法: ① manifest 的 daemon.version **不准手寫**，從實際產物（exe/app 的內嵌版本字串）推導；
         ② zip/exe 與 DMG **同一次一起打**，不允許只重打其中一條線；
         ③ 出貨前驗「下載回來的 zip 拆開，內嵌版本 == manifest 宣告版本」，不看旁邊的 dist 檔名。
   原因: DMG 與 zip 是兩支獨立流程，手寫 manifest 把兩者黏起來 ⇒ 只重打一邊就說謊。
         leo 在 Mac 裝 DMG 看到最新、Windows 測試者拿 zip 卡兩天前，兩條線分岔沒人發現。
   日期: 2026-08-06

⚠️ MISTAKE: Windows 的 exe/托盤 icon 是 Wails 預設「W」，CIS logo 從沒進 Windows
   症狀: leo 08-06 截圖：視窗標題列、托盤、工作列全是白底黑「W」。
         真兇：build/windows/icon.ico **是 wails init 生成後沒人動過的預設圖**（轉 png 目視確認＝W）；
         build/appicon.png 才是正確的 CIS `a>>`，換 logo 那次只換了 appicon.png。
         更慘：tray_windows.go:35 直接 `//go:embed build/windows/icon.ico` 當托盤圖
         ⇒ **視窗 icon 與托盤 icon 兩處都是 W**。
   正確做法: 換 CIS logo 時 windows/icon.ico 要一起換；check-cis.sh 第 ⑥ 條要**比對 icon.ico 內容**
         （不能只檢查 appicon.png 存在），否則機械閘照樣放行。
   原因: macOS 托盤走 build/trayicon.png（正確的 a>>）⇒ **這個病在 Mac 上永遠看不到**。
         只有 Mac 的開發者 + 只在 Mac 驗收 = Windows 專屬缺陷必然漏網。
   日期: 2026-08-06

⚠️ MISTAKE: Windows 上「同步引擎沒有在跑」是必然，因為判活用了 pgrep/pkill
   症狀: leo 08-06 Windows 首頁恆顯示「同步引擎沒有在跑／資料夾不會被自動整理」。
         真兇：supervise.go:134 `exec.Command("pgrep", "-f", bin)` 判活、:129 `pkill` 收屍，
         **Windows 兩支指令都不存在** ⇒ collectorAlive() 恆 false
         ⇒ app.go:356 一定走「同步引擎沒有在跑」那條，與 collector 實際狀態無關。
         同一根因也讓「結束 Arcrun」殺不掉孤兒 collector。
   正確做法: 行程判活/收屍要走跨平台 API（os.FindProcess／子行程 handle／job object），
         不呼叫 Unix 指令；這類 code 必須在 Windows 真機驗，交叉編譯成功 ≠ 跑起來對。
   原因: supervise.go 沒有 build tag，Unix 假設直接被編進 Windows 版。
   日期: 2026-08-06

⚠️ MISTAKE: Windows 版可以無限多開，每開一個多一個托盤 icon
   症狀: leo 的測試者點幾次 Arcrun.exe 就開到 **4 個托盤 icon**，分不清該點哪個。
         真兇：main.go:41 的 options.App **沒設 SingleInstanceLock**（Wails v2 有這選項）。
         每個實例還各自拉一份 collector 子行程。
   正確做法: 設 SingleInstanceLock，第二次啟動叫醒既有視窗而非開新實例。
   原因: macOS 的 .app 由 LaunchServices 天然單實例 ⇒ 又是「Mac 驗不出來」的 Windows 專屬病。
   日期: 2026-08-06

⚠️ MISTAKE: 換 GUI 框架時，前一代已解決並真機驗過的平台坑會整段消失
   症狀: leo 08-06 Mac 回報「托盤有 icon 時 Dock 通常不顯示，但現在兩邊都顯示」
         ＋「只有 Arcrun 列在強制結束清單」。
         但 fyne 版 604704a（07-24）**早就解過且真機驗證通過**（lsappinfo type=UIElement），
         mistakes.md:124 也記著同一條：「LSUIElement 會被啟動時強制的 Regular policy 蓋掉，
         解＝runtime setActivationPolicy:Accessory」。t193 換 Wails 時 dock_darwin.go 整個沒帶過去。
   正確做法: **換框架＝逐項清點前一代的平台補丁**（Dock policy／簽章／單實例／托盤圖示…），
         不是只把功能搬過去。動手前先 `git log --all -S"<關鍵函式>"` 找有沒有原版可取回；
         有就 `git show <sha>:<檔案>` 逐字取回，不要重寫（重寫容易漏掉當初踩過的細節）。
   原因: 平台補丁散在小檔案裡（dock_darwin.go 只有 24 行），換框架時盯著主流程就漏掉。
   附（2026-08-09，t215）: 同一條也吃在**功能**上、不只平台補丁——`arcrun-tray/main.go`
         的 per-account 雲端版本過舊提示（選單「⚠ 知識庫需要更新（點我）」→開 install 頁）
         t193 換 Wails 時整段沒帶，導致 leo 08-08 又親口下一次幾乎同樣的需求（「在每個知識庫
         上顯示是否要更新」）——他自己不一定知道這是「要回」舊功能還是「要新」功能，是
         AI 先 `git log --all -- <換掉的舊 UI 檔>` 讀出來才確認的。**換 UI 骨架時，「逐項
         清點」的範圍要包含舊選單/舊頁面的每一個功能點，不是只清點平台補丁。**
         而且這類病**只在該平台現形**，開發機是 Mac 就永遠不會自己撞到 Windows 的、反之亦然。
   日期: 2026-08-06

⚠️ MISTAKE: Wails 的 runtime.Quit() 與「按 ×」共用 OnBeforeClose ⇒ 常駐 App 退不掉
   症狀: 托盤右鍵「結束 Arcrun」點了沒反應，只能用「強制結束」；
         leo 實撞後果＝**下載的新版蓋不掉還活著的舊版**，
         「如果不知道怎麼強制結束的人就放棄了」。
   正確做法: 用旗標區分「按 ×（隱藏）」與「按結束（真退）」：
         Quit() 先 beginQuit() 舉旗，OnBeforeClose 看到旗子就回 false 放行。
         把判斷抽成純函式（closeMeansHide）才測得到——OnBeforeClose 需要 Wails ctx，測不了。
   原因: frontend.go:364 `func (f *Frontend) Quit() { if !OnBeforeClose(ctx) { mainWindow.Quit() } }`
         ——兩條路共用同一個回呼；而 AppDelegate.m:41 的 applicationShouldTerminate
         一律回 NSTerminateCancel，把決定權整個交給它 ⇒ 無條件回 true 就完全沒有出口。
   日期: 2026-08-06

⚠️ MISTAKE: 沒設 options.Mac ⇒ macOS 全螢幕（綠色）按鈕被停用
   症狀: leo「在 Mac 似乎 disable 了全螢幕的按鈕…查看 Windows 時全螢幕是可以用的」。
   正確做法: 給一個**空的** `Mac: &mac.Options{}` 就好（DisableZoom 預設 false）。
   原因: window.go:92 `zoomable` 的賦值整段包在 `if frontendOptions.Mac != nil` 裡
         ⇒ 沒設 Mac 時 zoomable 維持 C.int 零值 false
         ⇒ WailsContext.m:208 `if (!zoomable && resizable) { [zoomButton setEnabled:NO]; }`。
         **「不設 options」不等於「用預設值」**——這裡不設會拿到零值，而零值＝停用。
   日期: 2026-08-06

⚠️ MISTAKE: 「單一檔案」做成「一支包著另一支、執行時攤到磁碟」＝防毒軟體眼中的 dropper
   症狀: leo 08-06 要求「下載只要一個檔」，我用 go:embed 把 collector.exe 包進 Arcrun.exe、
         首次執行時攤到 ~/.arcrun-rag/bin/ 再執行。封測者下載後 Windows Defender 當場隔離：
         「因為檔案包含病毒或潛在的垃圾軟體，所以作業未順利完成」，偵測名
         `Trojan:Win32/Sabsik.FL.A!ml`。
   正確做法: 要「一支檔案」就**真的做成一支**——把對方改成可被引用的套件（package main →
         具名 package，main() → 匯出的 Run(args) int），編進同一個執行檔，靠參數換身分
         （`Arcrun.exe --collector direct …`），supervisor 的 BinPath 指向 os.Executable()。
         磁碟上不會多出任何檔案，也順帶變小（不必夾帶第二份完整程式：26MB → 22MB）。
   原因: 「執行時把一個 PE 寫到磁碟再執行」是 dropper/packer 的教科書行為，
         啟發式引擎不看你的動機。**把兩個檔黏成一個 ≠ 一個檔**。
   日期: 2026-08-06

⚠️ MISTAKE: 看到防毒誤判就先怪自己最近的改動——先看偵測名結尾
   症狀: 封測者被 Defender 擋，我第一反應是「一定是我改成內嵌 exe 害的」，
         差點直接回頭改架構當作解法。
   正確做法: **先問偵測名稱**（Windows 安全性 → 保護歷程記錄）。判讀規則：
         · 結尾 `!ml` ＝機器學習判定 ⇒ 主因通常是「**未簽章＋下載次數少**」，
           跟你怎麼打包關係不大（Sabsik/Wacatac 是最常見的通用誤判家族，Go 執行檔常中）
         · 指向 dropper/injector/packer 的具名家族 ⇒ 才是你的打包方式問題
         實測命中 `Sabsik.FL.A!ml` ⇒ 真兇是沒簽章 ⇒ **真正的解是上架 MS Store**
         （商店版由微軟簽章）或買程式碼簽章憑證，不是改打包。
   原因: 誤判的成因寫在名字裡，30 秒就問得到；憑推測改架構可能白做一輪。
         （這次改架構仍是對的——dropper 行為本來就該拿掉——但它**不是**解藥，
           不能拿它去跟 leo 宣稱「誤判解決了」。）
   日期: 2026-08-06

⚠️ MISTAKE: 版本號機械化之後，「戳完版號又改 code」照樣產生兩個同名不同物的執行檔
   症狀: 2026-08-06 我把版本改成由 changelog 機械產生（不再手打），但戳完 v0.18.9 之後
         又修了兩個 UI bug 再打一次包 —— 腳本判定「沒有未發佈段＝重打同一版」，
         於是 **兩個內容不同的 exe 都叫 v0.18.9**
         （sha256 前 20：63ec1077a29383b31379 vs 1ca73a5aef5bf4f90bd3）。
         這就是 leo 08-05「版本號手寫＝說謊溫床」換個形式復發。
   正確做法: 機械產生版本號**還不夠**，要再加一道：**同一個版號只准對應一份原始碼**。
         daemon-version.py 現在記 `.version-source.json`（版本 → 原始碼指紋＝
         `git rev-parse HEAD:collector` + `git diff HEAD -- collector` 的 sha256），
         指紋對不上就擋下並告訴你「去 changelog 加一段『下一版（未發佈）』」。
         實測：改一行 code 再打包 → 立刻紅。
   原因: 「冪等重打」與「改了 code 再打」在腳本眼中長得一模一樣（都沒有未發佈段），
         唯一分得出來的憑據是**原始碼指紋**，不是有沒有人記得升版。
   日期: 2026-08-06

⚠️ MISTAKE: 只報總數的「N 個檔案被略過」，在 N 很小的時候等於什麼都沒說
   症狀: leo 封測者放一個 .md 進去說「無法通過」，首頁只寫「有 1 個不是文件的檔案」。
         `.md` 明明在 allowedExt 白名單裡（scan.go:26），本機實測也一次就過
         （`"status":"ingested","http_status":200`）⇒ 那個「1 個」必然不是他以為的檔，
         但**沒有檔名就永遠查不出來**，連我也只能猜。
   正確做法: 「不逐檔點名」的設計原意是防噪音（Obsidian 附件庫幾百張 .png），
         那個理由在 N=1 時不成立。⇒ **少量就點名**（上限 5 個，超過只報總數）。
         同一張卡也不准把同一件事講兩次（原本先一句通用說明、再一句「另外有 N 個…」，
         而「另外」前面根本沒有東西）。
   原因: 抑制噪音的規則若不看規模，就會在小數量時把**唯一有用的資訊**也抑制掉。
         判準：這條訊息的目的是讓使用者**自己看出發生什麼事**；看不出來就是失職。
   日期: 2026-08-06

⚠️ MISTAKE: 在實作卷 repo 找不到 tasks.md 就誤報成「結構缺口」，把假議題丟給 leo
   症狀: 2026-08-06 收尾時報 D35 三數字，我在 `products/arcrun-rag` 找不到
         `daemon-beta/tasks.md`，就寫成「active SDD 沒有任務真相源，待 leo 裁」。
         實際上 tasks.md **在頂層** `InkStoneCo/system-dev/docs/3-specs/daemon-beta/`（3326 行），
         而本 repo 的 `design.md` **開頭第二行就寫著**「架構真相源＝頂層卷」。
         ⇒ 我連自己要報的那份文件都沒讀完就下結論。
   正確做法: 報三數字前先讀該 SDD 的 design.md 開頭——**實作卷會指向真相源**。
         找不到某個檔時先問「它是不是本來就不該在這裡」，再問「是不是缺了」。
         跨層 repo（頂層架構卷 + 子 repo 實作卷）是本體系的常態，不是異常。
   原因: 「檔案不存在」有兩種意思：缺漏，或**設計上就不該在這**。預設當成前者＝製造假議題，
         而假議題比沒發現問題更貴——它佔用 leo 的判斷力（違北極星「不增加 leo 的負擔」）。
   日期: 2026-08-06

⚠️ MISTAKE: 錯誤訊息只活在記憶體裡 ⇒ 使用者看到症狀、開發者查不到根因，兩邊都卡死
   症狀: 2026-08-06 leo 在 Windows 回報「一直在『看守中』和『沒有在跑』中間閃，
         要我重啟但重啟無效」。真相＝子行程一啟動就死、supervisor 退避重拉，
         狀態在 Starting（alive=true）／Error（false）之間彈跳 ⇒ 畫面跟著閃。
         死因**一直被記在 `Status().LastError`**，但既不上畫面、也不寫進 app.log
         ⇒ 使用者只能重開（無效，因為死因沒變），我也只能猜。
   正確做法: **凡是會導致「使用者看到壞掉」的狀態，錯誤字串必須同時去兩個地方**：
         ① 畫面（讓他知道不是自己的錯、也知道重開沒用）
         ② log 檔（讓遠端的我查得到；他只要傳一個檔）
         而且重試型的失敗要**黏住**顯示，不能跟著重試週期閃——閃爍本身會掩蓋訊息。
   原因: 我做過的「狀態誠實」都停在「不要說謊」（別假裝在整理），
         但**「說了實話卻沒說原因」一樣是死路**——它讓現場的人和遠端的人都動不了。
         判準：任何 error 分支問一句「**這個字串遠端的我拿得到嗎？**」拿不到就是還沒做完。
   日期: 2026-08-06

⚠️ MISTAKE: 打包失敗卻已戳掉版號 ⇒ 被自己的指紋閘鎖死，只剩「手改 JSON」這條爛路
   症狀: v0.18.10 第一次打包在 NSIS 階段中止（沒產出任何檔案），但版號早已戳進
         `.version-source.json`。修完 build 腳本再打，指紋閘擋下「同一版號、不同原始碼」。
         當下最快的做法是手改那個 JSON——**而那是最壞的示範**：一旦開始手改，
         下一個人會直接把閘改成「都放行」。
   正確做法: 讓閘自己認得這種情況：**磁碟上沒有該版號的產物＝從未出貨，允許重戳**
         （判準是檔案存不存在，不是「我覺得它沒出貨」）。
         通則：**機械閘擋到你自己時，改閘的判準，不要繞過閘。**
   日期: 2026-08-06

⚠️ MISTAKE: 只在開發機驗證「全新安裝」的路徑 ⇒ 缺欄位的 bug 活到封測才爆
   症狀: 2026-08-06 Windows 封測者全體「裝了完全不會動」——畫面在「看守中／沒有在跑」
         之間閃、加資料夾沒反應。真兇＝App 存 config 時**從來不寫 `manifest`**，
         而它是 collector 的必填欄位 ⇒ 每次啟動 `exit status 2` ⇒ 無限重拉。
         開發機（leo 的 Mac）一直好好的，因為那份 config 是**舊版留下的、早就有這一欄**。
   正確做法: 凡是「使用者第一次用」會走到的路徑，測試必須**從零建狀態**
         （`t.TempDir()` + `t.Setenv("HOME"/"USERPROFILE")`），不要沿用開發機的既有檔案。
         而且驗收不能只驗「欄位在不在」，要**真的餵給下游**（本例：`LoadDirectConfig`）——
         欄位存在但下游吃不下去，一樣是壞的。
         寫完測試要**反向驗證**：把修正拿掉，測試必須變紅；不紅就是假測試。
   原因: 「我這台好好的」是這類 bug 的溫床：舊資料替你補齊了新程式沒寫的東西。
         開發機**永遠是升級過來的**，而使用者**永遠是全新的**——兩者狀態天生不同。
   日期: 2026-08-06

⚠️ MISTAKE: 測試照著「我的修正」寫，而不是照著「使用者的處境」寫 ⇒ 全綠但沒修好
   症狀: 2026-08-06 修 Windows「缺必填欄位 manifest」。我在 `saveCfg`（存檔）補上欄位，
         並寫了端到端測試——**從 saveCfg 出發**建 config、跑執行檔、驗不再 exit 2。全綠。
         leo 裝上去**仍是同一句錯、重試 30 次**。
         因為使用者打開程式時只是「**讀** config → 啟動引擎」，saveCfg 根本不會被呼叫
         ⇒ 已存在的壞設定永遠修不好。全新安裝好了，**現有使用者一個都沒被救到**。
   正確做法: 寫測試前先問「**使用者是從什麼狀態開始的？**」——升級的人從**磁碟上既有的檔案**
         開始，不是從空白開始。兩條路（全新／升級）都要有測試，且升級那條要用
         **真實壞掉的資料當輸入**（本例直接把 leo 的 config 逐字放進測試）。
         判準：測試的**起點**要複製使用者的起點，不是複製我改的那個函式的入口。
   原因: 我讓修正決定了測試的形狀 ⇒ 測試只證明「修正存在」，不證明「問題解決」。
         這種綠燈最危險——它讓人有證據可以宣稱修好了。
   日期: 2026-08-06

⚠️ MISTAKE: 「還沒有設定」這個起始狀態沒人測 ⇒ 每個新使用者都撞、開發機永遠碰不到
   症狀: 2026-08-06 leo：「第一次直接跑可以，**清空再來一次，就不跑了**」。
         真兇＝`restartWatch()` 第一行 `if sup == nil { return }`。
         全新使用者：打開程式時**還沒有設定** ⇒ startSupervisor 早退、sup 是 nil
         ⇒ 之後連上知識庫、加資料夾也只是呼叫 restartWatch ⇒ **早退、什麼都沒發生**
         ⇒ 引擎永遠不啟動，畫面叫人「請結束 Arcrun 再重新開啟」。
   正確做法: 凡是「延遲初始化」的東西（沒 X 就先不啟動 Y），**必須有一條「X 出現時補做」的路**，
         而且要有測試從「X 不存在」開始走完整順序。
         判準：看到 `if 某物 == nil { return }` 就問一句——
         「**那個 nil 之後會由誰負責變成非 nil？**」答不出來就是死巷。
   原因: 開發機永遠是「已經設定好」的狀態，這條路一輩子走不到；
         而使用者**百分之百**從「什麼都沒有」開始。同一天已經因為同款原因錯過兩次
         （config 缺 manifest 的全新／升級路徑），這是第三次。
   日期: 2026-08-06

⚠️ MISTAKE: log 印了「不存在的網址」，害自己往錯方向查
   症狀: collector 啟動訊息印成 `→ /webhooks/named//rag_ingest/trigger`
         （沒有網域、雙斜線），我一度以為設定壞了。實際上功能完全正常——
         那行用的是**根層** cypher_url/namespace，而多帳號設定（現在的常態）根層是空的。
   正確做法: 診斷訊息要印**程式真正會用到的那個值**，不是「另一個看起來像的值」。
         寫 log 時問一句：「這個變數就是等一下真的拿去用的那個嗎？」
   原因: 誤導性的 log 比沒有 log 更貴——它會產生假線索，讓人花時間排除。
   日期: 2026-08-06

⚠️ MISTAKE: 用字串取代改檔卻不驗證取代有沒有命中 ⇒ 宣稱修好、其實檔案沒變
   症狀: 2026-08-06 我「把 .bat 的挑版本改成用版本號排序」，回覆裡也講了，
         但那次 `str.replace()` **根本沒命中**（目標字串已被前一次編輯改動過），
         檔案裡還是舊的 `dir /o-d`。leo 實跑時被挑到舊版 v0.18.13。
   正確做法: 每次字串取代都要**斷言命中**（`assert old in s`），或改完**機械複驗關鍵字**
         （`'dir /b /on' in text`）。補丁疊補丁時尤其危險——
         **寧可整支重寫再逐項複驗**，也不要在看不見的舊內容上再打一個補丁。
   原因: `replace()` 找不到目標時是**靜默的**，不會報錯 ⇒ 天然的假成功。
         同一天 python 改 Go／改 .bat 改了十幾次，只有這次沒加 assert，就是它出事。
   日期: 2026-08-06

⚠️ MISTAKE: cmd 的 %CD% 在「整行被解析時」就展開，不是執行到才展開
   症狀: `pushd "%~dp0" && set "SHARE=%CD%\"` —— 想把 UNC 掛成磁碟機再取路徑，
         但 `%CD%` 早在 pushd 執行前就被展開成 `C:\Windows`（UNC 退回的預設目錄）
         ⇒ 腳本永遠找不到共用資料夾裡的檔案。
   正確做法: **直接用 `%~dp0`**（腳本自己所在的資料夾），`dir`／`copy` 對 UNC 路徑本來就支援，
         完全不必依賴工作目錄。要在同一行用後續變數就得開 delayed expansion 用 `!CD!`。
   原因: cmd 是**逐行解析、先展開再執行**；同一行內的變數看不到同一行造成的變化。
   日期: 2026-08-06

⚠️ MISTAKE: 單一實例鎖 + 殺不乾淨舊行程 ⇒ 「裝了新版但跑的是舊版」，而且兩邊都不會說謊
   症狀: 2026-08-06 leo：「我發現它跑的是 15，但你 batch 說 16」。
         測試腳本用 `taskkill /F /IM Arcrun.exe`，只殺得掉**檔名剛好叫 Arcrun.exe** 的行程；
         leo 先前手動開的那支叫 `Arcrun-win-v0.18.15.exe`，名字不同 ⇒ 沒被殺到。
         接著腳本啟動 v16 ⇒ **SingleInstanceLock 偵測到 v15 還活著 ⇒ 新的把舊視窗叫到前面、
         自己默默退出** ⇒ 畫面是 v15、腳本說 16，**兩邊都沒說謊**。
         後果：leo 以為 v16 的修正沒生效，其實 v16 根本沒跑起來。
   正確做法: 換版前用**萬用字元**殺乾淨並**複驗沒有殘留**：
         `taskkill /F /FI "IMAGENAME eq Arcrun*"` + `tasklist /fi ... | find` 確認；
         啟動後再確認**跑起來的真的是剛複製的那支**。
         通則：**有單一實例鎖的程式，「換版」必須先確定舊的真的死了**——
         否則新版會安靜地不生效，而且沒有任何錯誤訊息。
         （同一天 Mac 也犯過同款：托盤「結束」沒真的結束 ⇒ 新版 DMG 蓋不掉舊版。）
   原因: 單一實例鎖的設計目的是「不要開兩個」，但它**沒有版本概念**——
         新版讓位給舊版，正好是最不該發生的方向。
   日期: 2026-08-06

⚠️ MISTAKE: 診斷腳本用 `>nul 2>&1` 吞掉錯誤 ⇒ 連「診斷工具本身壞了」都查不出來
   症狀: 2026-08-06 測試用 .bat 的收集段每個 copy 都接 `>nul 2>&1`。
         log 一直沒刷新，我判斷成「leo 沒按 Enter」，leo 說「有按照 1 然後 2，
         你要檢查 bat 的問題」——真的是 bat 壞了，而它**設計成不會說話**。
   正確做法: **診斷工具是最不該安靜的東西**。逐項回報成功/失敗（`v` / `X` / `-`），
         路徑、找不到的原因都印出來。要靜音的是正常流程，不是錯誤。
         另：輸出目錄用**純英文**（中文路徑 + UNC + Big5 主控台三者疊加容易出事）。
   原因: 我把「畫面乾淨」看得比「出事查得到」重要——而這支腳本存在的唯一理由就是查問題。
   日期: 2026-08-06

⚠️ KNOWN: Workers AI 每日免費額度 10,000 neurons 用完 ⇒ 萃取全失敗（不是 bug）
   現象: collector.log 出現 `4006: you have used up your daily free allocation of
         10,000 neurons`，HTTP 502，檔案全部萃取失敗並進入重試退避（最長約 1 小時）。
         畫面只顯示「⚠ N 份失敗」，使用者會以為程式壞了、反覆重丟。
   處置: **等隔天自動恢復**（額度每日重置，檔案會自己補上），或升級 Cloudflare
         Workers Paid 方案。已在 App 端把這個錯誤翻成人話（`humanizeFailure`）。
   注意: 測試期一天內反覆重跑很容易撞到——**看到大量萃取失敗先查是不是額度**，
         不要急著往程式碼裡找 bug（2026-08-06 差點又繞一輪）。
   日期: 2026-08-06

⚠️ KNOWN: 掃描版 PDF（沒有文字層）萃取不了 ⇒ `檔案裡沒有可抽取的文字`
   現象: 使用者丟一份掃描的 PDF，畫面只說失敗，他不知道是自己的檔案性質問題。
   處置: 需要 OCR 或換一份有文字的版本。已在 App 端翻成人話。
   備註: 這是**產品能力邊界**，不是 bug；但「說清楚」是義務——
         否則使用者會一直重丟同一份檔。
   日期: 2026-08-06

⚠️ MISTAKE: 把「技術原文 + 一句解釋」當成給使用者的訊息
   症狀: 2026-08-06 我把失敗原因搬上畫面，內容是
         「上次失敗（第 5 次），5h38m38s 後重試（上面是自動重試的排程，真正的原因是前一次失敗）」。
         leo：「**這個錯誤訊息我真的看不懂，明白說比較好**」。
         我做的是「轉貼原文 + 補一句解釋為什麼它看起來怪」——**那是寫給我自己看的**。
   正確做法: 使用者訊息要回答三件事：**現在怎樣／為什麼／我要不要做什麼**。
         技術原文只能當**素材**，要解析出關鍵值再用人話重組
         （「5h38m38s」→「約 5 小時」；使用者要的是量級不是秒數）。
         不知道原因時也要誠實講「沒記到原因」並給下一步，不要用術語填空。
   原因: 「我把資料放上畫面了」≠「使用者看得懂」。
         判準：**這句話能不能讓一個不知道系統內部的人決定下一步？** 不能就重寫。
   日期: 2026-08-06

⚠️ MISTAKE: 「頁面做好了」當成「使用者找得到」——沒有任何連結指向它
   症狀: 2026-08-06 `/privacy`、`/support` 兩頁早就上線且回 200，
         但**站上沒有任何連結指向它們**，只有直接打網址才進得去。
         leo：「**為什麼沒有顯示在網站上？**」
         而且送審文件還寫著「目前沒有隱私政策」——**假的擋點**，
         會讓下一個人以為還卡在那裡。
   正確做法: 交付一個頁面＝**做出來 + 從使用者會經過的地方連得到 + 文件狀態同步更新**。
         驗收要抓「首頁 HTML 裡有沒有那個 `<a href>`」，不是「那個網址回不回 200」。
         Store 這種外部審查也一樣：審查員會在站上找隱私政策連結（政策 10.5.1），
         網址填進 Partner Center 是一回事，站上找不到是另一回事。
   原因: 這是「資料有、畫面不說」的同一個病第五次變體（前四次都在 App 裡）——
         我一再把「東西存在」當成「交付完成」。**存在 ≠ 可達**。
   日期: 2026-08-06

⚠️ MISTAKE: 憑「我知道流程大概長怎樣」寫使用者指引，沒有真的走一遍
   症狀: 2026-08-06 Windows 安裝文件寫了兩道關卡（下載保留／SmartScreen 仍要執行）。
         leo 實際走一遍留下五張截圖，證明是**四道**，而且我漏的兩道最會卡人：
         ① 「保留」之後**還要再確認一次**，且那顆按鈕**不叫「保留」**——
            是「刪除」旁邊的 `∨` → 「仍要保留」（畫面最顯眼的是「刪除」）
         ② Defender **在下載途中直接刪檔**（「無法下載 - 已偵測到病毒」），
            跟前兩道無關；它攔的是 `.crdownload` 暫存檔，所以「保留」根本救不到
   正確做法: 使用者指引必須**照著真的走一遍**（或拿到實拍截圖）再寫。
         特別要記下「**畫面上最顯眼的按鈕是錯的那顆**」這種細節——
         那正是人會卡住的地方，而憑印象寫永遠寫不出來。
   原因: 我寫的是「這件事的原理」，不是「這個人會看到什麼」。
         原理正確不代表指引可用。
   日期: 2026-08-06

📌 REFERENCE: Defender 對未簽章 exe 的判定**不穩定**，重下載會過
   leo 2026-08-06 截圖實證：同一個檔連續三筆下載紀錄——
   「已偵測到病毒」→「下載錯誤」→ **成功**。
   ⇒ `Sabsik.FL.A!ml` 這類 `!ml`（機器學習）判定會隨時間變動，
     **重下載兩三次就會成功**，不必先改防毒設定。
     這也再次確認它是誤判、不是驗到什麼東西。
   根治仍是上架 Store（微軟簽章）。

⚠️ MISTAKE: 把「錯誤訊息寫得很清楚」當成已經解決了——其實只是把工作交回給人
   症狀: 出貨管線 preflight 每次都斷在「缺 GITHUB_MIRROR_TOKEN」，訊息寫得很完整
         （查 credentials-map.md 找它住哪、回 shell 先 export）。訊息本身沒有錯，
         但它交代的是**一件人每次都要重做的事** ⇒ 每次出貨的第一步固定是人當搬運工。
         2026-08-10 leo 解保險後兩度出貨失敗，其中一次就是這個。
         leo 2026-08-16：「**每次出貨必有這個問題，為什麼不把它編入流程必備？**」
   正確做法: 寫錯誤訊息之前先問「**這三步我自己做得到嗎**」。那次的答案是全部做得到：
         ① 管線知道自己要哪些名字（就寫在檢查裡）
         ② 系統有一張表記著每把鑰匙住哪個 `.env`（credentials-map.md）
         ③ `.env` 就在往上找得到的地方
         ⇒ `installer/scripts/credential-store.mjs`：preflight 自己去拿。
         **閘不准放寬**：拿不到照樣在第 1 站斷，訊息還要多列「查過哪幾份」；
         人在 shell 明確給的值永遠贏；D36 只碰名字不碰真身（值不落地不列印）。
   原因: 這是「**存在 ≠ 可達**」的另一面：訊息可達，但那件事沒有人做。
         一條每次出貨都要人手動執行的指示 = 一個還沒完成的自動化，不是文件。
         🔴 同款病 2026-08-06 已經治過一次（`build-msix.sh` 的 Store Identity 三值，
         leo：「每次都問一次..」）——**治好一處沒有推廣，第二處就會再犯**。
   日期: 2026-08-16（arcrun-rag#102）

⚠️ MISTAKE: 使用者眼裡的一件事，程式裡是兩條路——而只有一條接上了
   症狀: leo 掛資料夾、同步完成、從清單按「移除」，然後：「我去把 Logseq plugin 刪掉
         以後，**採集的 wiki 沒消失**」。實查：內容 block 一筆都沒少，照樣搜得到、
         照樣 `is_embedded=1`、AI 照樣拿它回答。
         而撤除機制**本身是好的**——`rag_takedown_direct` 在部署白名單裡、
         `direct.go` 真的會 POST 觸發它、有測試覆蓋。
         真兇是 `app.go` 的 `RemoveFolder` 全文只有三行（拿掉、存檔、重啟看守），
         **一次都沒碰撤除**；既有的兩個觸發點都在「**還在監看的資料夾裡某個檔被刪掉**」
         的差異偵測迴圈裡。⇒ 刪一個檔會撤除 ✅／移除整個資料夾不會 ❌。
   正確做法: 驗收「刪除／撤銷／關閉」這類**收回型**功能時，不要只驗「那個能力存在且會動」，
         要逐條列出**使用者能表達這個意圖的每一個入口**（刪檔／改名／移除資料夾／
         移除帳號／解除安裝），一個一個問「這條路有沒有接到那個能力」。
         能力有測試 ≠ 每個入口都會呼叫它——**測試蓋的是被呼叫之後**。
   原因: 🔴 這不只是少一個功能，是**知情同意**：產品說明卡寫著「確保資料所有權完全
         屬於使用者而非 SaaS 供應商」，而使用者唯一看得到的收回動作不收回任何東西，
         他卻以為收回了。當時畫面上那句「已經上傳的知識卡不會被刪除」**技術上是對的**，
         但它替使用者決定了他要的是「只停止同步」——病不在少一句說明，在**替他決定**。
         ⇒ 收回型動作，把兩個後果都寫出來讓他選，不要猜（猜錯任何一邊都不可逆）。
   附帶: 撤除的比對鍵 `path` 是**相對於被監看資料夾**的路徑 ⇒ 兩個資料夾各有 `notes.md`
         時 `page_name` 與 `path` 全同，撤除一個會連坐另一個。`library` 是逐根導出的，
         是唯一分得開的那一維。同族前例：`pick_dead_triplets` 比對忽略路徑 ⇒ 誤殺同頁名的別份。
   日期: 2026-08-16（arcrun-rag#46，t218）

📌 REFERENCE: 子 repo 的路徑不要寫死相對層數（`../../.env` 這種）
   同一個 repo 會以 git worktree 出現在**好幾種深度**（`.claude/worktrees/<名>/`、
   `products/arcrun-rag-<任務>/`、scratchpad 底下…），寫死相對層數在那些位置全部落空，
   而且是**安靜落空**（找不到檔案 ≠ 報錯，多半變成「這台機器沒有這把鑰匙」的誤判）。
   ⇒ 要往上找東西就**逐層往上找**（`credential-store.mjs` 的 `envChain`），
     不要假設自己在第幾層。

⚠️ MISTAKE: 要拿掉版本號的 `v` 之前，沒先查那個 `v` 還兼著什麼工作
   症狀: 2026-08-18（`inkstone/arcrun-rag#88`）leo 定「對外號就是三個數字，不要 v」。
     我把產生端 `collector/cmd/arcrun-app/daemon-version.py` 改成吐裸號、測試全綠、
     還宣稱「產生端吐裸號 ✅」。**那個 ✅ 是假的，而且底下埋著一顆靜默炸彈。**
   真兇（兩層）:
     ① `^## v\d+\.\d+\.\d+（` 這條判斷式有**四份各自為政的拷貝**：
        `installer/scripts/daemon-freshness.mjs`、`daemon-in-bundle-gate.mjs`、
        `ship.mjs` 的 daemon-sync 站、`collector/.../daemon-version.py`。
        三份只認帶 `v` 的 ⇒ 產生端一戳出 `## 0.18.30（…）`，那三份**不報錯**，
        而是往下比對到更舊的 `## v0.18.29（…）`
        ⇒ **打包出 0.18.30 的執行檔，manifest 卻宣稱是 v0.18.29。**
        版本號說謊、靜默、21 站全綠——正是 #88 這張票本身要治的病。
     ② 🔴 **那個 `v` 目前身兼「哪一條版本線」的判別器。**
        桌面版是 `v0.18.x`、雲端是 `1.4.x`，兩份 changelog 靠「有沒有 v」互不撈錯。
        把三份放寬成 `v?` 之後，daemon 的閘開始把雲端的 `## 1.4.47（…）` 當成
        daemon 版本撈走 ⇒ `daemon-in-bundle-gate.test.mjs` 的 ①⑮⑯ 當場轉紅，
        而它們釘的正是 D95 第二輪剛修好的「指到錯的 changelog 卻安靜放行」。
        第四處：`daemon-notes.changelogRelFor()` 也用 `/^v/` 判斷該去哪份檔找。
   正確做法:
     · **要改「東西長什麼樣」之前，先 grep 有幾個地方在讀那個樣子、各自拿它做什麼判斷。**
       外觀常常被拿來當語意用（這裡就是拿前綴當版本線標籤），改外觀＝改語意。
     · 「不要 v」要落到產生端，得**先給那些閘一個替代判別器**——
       ✅ **2026-08-18 第二輪已經做了**（commit `d347361`，分支
       `feat/88-bare-version-line-discriminator`）：判別的承載從「有沒有 `v`」
       換成 **`collector/DAEMON_LINE` 宣告的那條線**
       ⇒ `daemonReleasedRe('0.18')` → `^## (v?0\.18\.\d+)（`。
       它同時擋掉「錯的檔」（雲端 `1.4.x` 進不來）與「錯的線」（DAEMON_LINE 換成
       `0.19` 卻還在拿 `0.18.x` 出貨也會擋），而且**不依賴外觀**
       ⇒ 新的裸號與既有的帶 `v` 舊版都認得。
       判別器換好之後，`daemon-version.py` 的升版路徑才改成吐裸號。
     · 現況（2026-08-18 第二輪後）：**升版一律吐裸號；「重打同一版」沿用那一版當初的寫法。**
       後者不是漏改：`selfupdate.go` 的 `newerThanCurrent()` 用**字串不等於**判斷更新，
       重打時換寫法會讓每一台已安裝的機器看到「內容一模一樣、卻宣稱是新版」的假更新。
   🔴 這一條真正的教訓（第二輪補記）: **這件事之所以會發生，是因為沒有任何測試在問
     「判別錯了會怎樣」。** 第一輪的測試只問「產生端吐什麼」，於是判別失效時
     全部照樣綠。第二輪補的每一支測試都成對：**新做法會擋** ＋ **同一份輸入交給舊做法
     會靜默放行**。沒有後面那一半，測試就只是把實作抄一遍的回音，擋不住任何東西
     （見本檔「測試複製了實作邏輯就不再是閘」那條）。
   已完成的那半（別重做）: 「**發佈端**剝 v」已經好了且實測過——
     `release-lines.mjs` 的 `releaseTagFor()`／`releaseTitleFor()` 讓 Gitea/GitHub 的
     **tag 與標題**是裸號。⚠️ 但**產物檔名與 `/api/latest` 走的不是 release 那條路**，
     所以 `Arcrun-v0.18.x.dmg` 與 `daemon.version: "v0.18.28"` **不會**因此變裸。
     leo 質問的是後者。**別把「發佈端剝 v」講成「不要 v 做好了」。**
   日期: 2026-08-18

---

⚠️ MISTAKE: 動了 KBDB 的 migration，卻沒重跑 `compile-migrations.mjs`（2026-08-27，`inkstone/Arcrun#168`）
   症狀: worker 換成新版了，但用戶的資料層停在舊世代 ⇒ 碰到新結構的查詢一片 500。
         單看 `git status` 完全正常，因為安裝器帶的是**編譯後**的 `installer/oauth-prototype/migrations.json`，
         不是 `matrix/arcrun/kbdb/migrations/*.sql`。
   正確做法: 只要 `matrix/arcrun/kbdb/migrations/` 多一支檔，就要跑
         `ARCRUN_REPO_ROOT=../../matrix/arcrun node installer/scripts/compile-migrations.mjs`
         （它不在任何自動流程裡）。
   原因: 出貨線的 `pin` 站會事後擋下來（本次就是它擋的，訊息點名少了
         `0008_entries_content_index.sql`），但那已經是 15/22 站——
         前面 14 站的成本都付掉了，bundle 也已經推上去了。

⚠️ MISTAKE: 以為一枚 `/tmp/.main-push-ok` 就能走完整條出貨線（2026-08-27）
   症狀: 拿到戳記跑 `ship.mjs --confirm`，`push` 站用掉它；後面 `release-record` 站要把
         `collector/` 同步到 `inkstone/arcrun-collector`（也是推 main）時，preflight 又擋，
         而戳記已經被吃掉了。
   正確做法: 這條線一趟最多會推兩個 main（bundle repo ＋ collector repo）。
         **戳記綁目的地、單次用完即丟、15 分鐘失效** ⇒ 中途若被任何一站擋下重跑，
         就要再跟總管要一枚。派工回報時先講清楚，別讓總管以為貼一次就結束。
   原因: 閘長在 `installer/scripts/main-push-guard.mjs`，它的三條性質是被穿透過才長出來的，
         不是可以放寬的參數。subagent **不准自己造那個檔**。

---

## 🔁 產物落在「自己會再掃一次」的地方 ＝ 無限迴圈（2026-08-28，`inkstone/Arcrun#134`）

**症狀**：`system-dev/wiki/cards/` 20 分鐘內從 9 個檔長到 55 個，出現
`arcrun-換柱（arcrun-換柱）.md` 這種第三代檔名；`.wiki/manifest.json` 裡 28 份
「原稿」有 18 份是 daemon 自己寫的卡。每一圈燒一次 AI 額度、往雲端推一批
「卡片的卡片」，**沒有上限**。使用者看到的是「卡越來越薄、越來越多、名字越來越怪」。

**正確做法**（三條，缺一條迴圈就回來）：

1. **任何「收檔／掃描」的判準都要問一次「這個檔是不是我們自己寫的」**
   ——用 `IsMachineOwnedRel`，那是規約既有的完整判準（`MachineMark` 前綴 ∪
   路徑上有 `.arcrun-rag/` 或 `.wiki/`）。**不要新造一套「在不在某目錄」的判斷。**
2. **任何 walk 卡片產物區的程式碼，隱藏目錄一律整棵跳過。**
   `.wiki/` 是規範定的正式落點，不是「位置不對的舊卡」。
   目前三支：`tidy.go collectCardItems`、`extract.go snapshotCards`、
   `tidy.go collectTemplateItems`（這支從第一天就對）。
3. **「歸位／整理」類的程式碼比「寫入」類的更危險**：寫錯位置只是難看，
   **把產物搬到掃描範圍內是會自我繁殖的**。

**原因（這條的價值在這裡）**：
`collectTemplateItems` 在**同一個 commit**（`f71e5a2`）就寫了「隱藏目錄整棵跳過」，
理由白紙黑字：「收容處自己就在 `.arcrun-rag/` 底下，不跳過的話第二次跑會把
搬過去的東西再搬一次」。**隔壁函式漏了同一行，而漏掉的代價不是搬兩次，是無限迴圈。**

⇒ **同一個檔裡有兩支做同類事情的 walk 時，其中一支的防護要主動搬去另一支。**
   `.wiki/` 是 2026-08-15（`ef5e6c5`）才進來的——**新增一個產物落點時，
   要回頭把所有 walk 過產物區的程式碼重看一遍**，不是只改寫入端。

⚠️ 另一個同款：`829da02` 加的 `before[rel]` 存在性守衛只擋得住「本來就在的檔」，
**擋不住這一輪剛寫進去的檔**。看到「已存在就不動」這種守衛時，
先問「那新生的那些呢」。

## 📉 「卡變薄」先別怪提示詞——量一次「概念數 vs 原稿長度」（2026-08-28）

**症狀**：新卡比舊卡少一半內容，關鍵詞（「換柱」）整個查不到。
直覺會往「提示詞改壞了／模型換了」查。

**打出來的**：同一份 20,230 B 原稿、同一份提示詞、同一顆模型跑 6 次 ⇒
概念數 3/4/3/3/2/3，「換柱」只中 2 次、「Pixel 手機」0 次。
**同一份切成 4 段送 ⇒ 12 個概念，「換柱」兩段都抓得到。**
庫存資料同樣脫鉤：866 B 的檔拿到 4 個概念、426 KB 的 PDF 只有 2 個。

**正確做法**：卡的內容量出問題時，**第一個動作是把「原稿大小 ↔ 概念數」列出來**
（`.wiki/manifest.json` 一個 script 就跑得出來）。兩者不相關 ⇒ 病在
「整份一次送、名額由模型自己決定」，不在措辭。

**原因**：實測改提示詞措辭（「每 1500 字至少 1 個、長文可到 12 個」）跑 3 次
仍是 3/3/4 ⇒ **措辭改不動它**。真正要動的是輸入切分，那是設計變更
（AI 呼叫 ×4＋合併邏輯），**要獨立開票，不要混進正在修的那張**。

⚠️ 順帶：這次總管的初判「實體名混進別份檔（跨檔污染）」是**假的**——
`grep -c 小果 火星座標_短片劇本_v1.md` = 23，那個人本來就在原稿裡。
**宣稱「這個名字不該出現在這裡」之前，先 grep 原稿。**

## ⏱️ 「同步卡住」先問「一發卡住的代價是多少」，不是「逾時設多久」（2026-08-28，`inkstone/arcrun-rag#153`）

**現象**：小幫手開著、`ps` 顯示 CPU 0%、`lsof` 一條 TCP 都沒有、日誌只有一行 `phase:"start"`，
39 分鐘一輪跑不完；`SIGQUIT` 的堆疊停在 `repairCardSourceBlocks → postJSON → http2 roundTrip`。

🔴 **會往錯的方向查的地方**：看到 `var directHTTP = &http.Client{Timeout: 300 * time.Second}`
就想「300 秒太長，調小」。**那只改變卡多久，沒改變「一發卡住就全停」**——
因為一輪是一條線走完的（帳號 → 資料夾 → 一件件事），而**一個階段可以連打 20 發**
（`sourceRepairBatch`）⇒ **逾時 × 批次大小**才是真正的代價。60 秒也能把一輪拖成 20 分鐘。

**判準改成這句**：不是「這一發最多等多久」，是「**一發等不到回覆，會害多少東西跟著不動**」。
答案應該是「只有這一發」，任何大於它的答案都是執行模型的問題。

📌 修法與四個踩過的邊角見 `status.md`「`arcrun-rag#153`」段（含 supervisor 的 decode 迴圈、
stdout 上鎖、`FailCount` 不該記、gemma 不掛閘）。

## 🔤 `strings` 在 macOS 只吐 ASCII——用它驗中文字串會得到假的 0（2026-08-28）

驗「修復有沒有真的進成品」時跑
`strings Arcrun.app/Contents/MacOS/arcrun-app | grep "還在等知識庫"` → **0 命中**，
差點據此宣稱「打包沒帶到」。實際上二進位裡就有，只是 `strings` 預設只抓可列印的 ASCII 序列。

✅ 正解：**直接對二進位 grep**，`grep -a -c "還在等知識庫" <binary>`。
先跑一個**對照組**（挑一個舊版就存在的中文字串）確認工具抓得到中文，再看新字串。

## 🔴 堆疊說得出「此刻卡在哪」，說不出「它卡了多久」（2026-08-28，`arcrun-rag#153` 第二輪）

`SIGQUIT` 的 goroutine dump 是一張**快照**。它證明「這一刻主流程停在 `postJSON`」，
**它不證明那一發已經跑了十分鐘**。2026-08-28 我拿它當時間證據，寫出「一發卡了 39 分鐘」
的診斷，照著它加了逾時＋斷路器——**出貨、裝上測試機，症狀一模一樣**。

實際量出來（`ARCRUN_TRACE=1`）：**28 發全部都回來了，最慢 60.0 秒，加總 789 秒**。
沒有任何一發接近 300 秒 ⇒ 逾時不會觸發、斷路器不會跳。一輪 13 分鐘是**正常的總時長**，
不是一發卡住。真正的病是「畫面要看的東西排在這 13 分鐘的最後才寫」。

📌 **判準**：要講「花了多久」，就要有**兩個時間點**。堆疊只有一個。
　　⇒ 想知道時間分佈，就去**量**（本 repo 現在有 `ARCRUN_TRACE=1`），不要從堆疊推。

📌 **同一個坑的第二層**：現場其實有一個反證擺在眼前而我沒去對——
那份 dump 裡**一行 `phase:"waiting"` 都沒有**，而播報門檻是 30 秒。
「等了十分鐘」和「一次都沒播報」不可能同時成立。**證據互相矛盾時，先去解釋矛盾，不要挑順手的那個。**

## 🔀 別人把你的分支併進 main 之後，工作區會停在 main（2026-08-28）

總管把 `fix/153-*` 併進 main、出了 stage，之後工作區留在 `main`。
我接著做第二輪修復時**沒有先 `git branch --show-current`**，兩筆 commit 直接落在本機 `main` 上
——踩到「不要 push 到 main」那條紅線的邊（幸好推的時候還指著舊分支名，遠端沒被動到）。

✅ 救法（不動遠端）：
```
git log --oneline gitea/main..HEAD        # 先確認哪幾筆只在本機
git branch <新分支名> HEAD                 # 把它們搬到分支
git checkout <新分支名>
git branch -f main gitea/main             # 本機 main 退回遠端的樣子
git log --oneline gitea/main..main        # 空＝乾淨
```

📌 **開工前的第一個動作是 `git branch --show-current`**，不是 `git status`。
接續別人剛併過的工作時尤其如此——**你上次離開時在哪個分支，不代表現在還在那裡。**

## 📏 上限（timeout／budget）**只准從量出來的分佈設，不准從「它應該多快」推**（2026-08-28，`arcrun-rag#153` 第三輪）

我第一輪替每一種呼叫設上限時，用的是**推論**：「收卡是零 LLM 的機械收口，所以應該很快」
⇒ 給了 60 秒。實測分佈（`ARCRUN_TRACE=1`，健康的 youlin）：

```
送出一份筆記  33.2 39.9 42.4 43.2 43.3 43.5 43.6 44.2 44.6 44.6
             45.5 53.1 53.3 53.6 54.5 54.8 57.3   ← 真實尾巴到 57.3 秒
             60.0 60.0 60.0                       ← 這三個是我自己的上限把它剪斷
```

**後果不是「多等一下」**：被剪斷的 2 個檔判成 failed（還記進退避），斷路器跟著跳，
**後面 9 個檔全部被跳過**，而畫面對使用者說的是「知識庫現在沒有回應」。
它一路都在回應（同一輪成功送出 8 份筆記），只是慢。
⇒ **我的推論把一台健康的機器講成壞掉的，還讓使用者的檔沒送成。**

📌 兩條判準：
1. **上限只用來擋「真的不回來」，不用來表達「我認為它該多快」** ⇒ 給實測最大值的數倍餘裕。
2. **要調它，先去量。** 本 repo 現在有 `ARCRUN_TRACE=1`（`collector/stallguard.go`），
   跑一次就把每一發的「哪件事／打誰／花多久」印到 stderr。

## 🗣️ 「連續」這種字，寫進訊息之前先確認程式真的是那樣算的（2026-08-28）

斷路器的訊息寫「**連續** 2 件事都等不到回覆」，但 `strikes` **只增不減**——成功一次
也不歸零。所以實際語意是「這一輪任意兩發逾時」，不是連續。**訊息說謊，而且是往
『情況比實際嚴重』的方向說謊。**

📌 判準：訊息裡每一個描述機制的詞（連續／全部／永久／已經），都要能在程式裡指出
那一行。指不出來就別寫那個詞。

## 🔇 訊息措辭與「要不要上畫面」的判準分居兩檔 ＝ 改一句話就會讓整批東西安靜消失（2026-08-28）

`direct.go` 用**三個寫死的字串比對**決定一則 `skipped` 要不要進 `status.json` 的失敗清單
（`後重試`／`已暫停自動重試`／`會自動恢復`），而產生那些訊息的程式在別的檔。
第三輪我改了斷路器措辭（「會自動恢復」→「稍後會自動再試」）⇒ 兩邊當場對不上
⇒ **那 9 個被跳過的檔會連一句原因都沒有地從畫面消失**。不報錯、不紅字，就是不見。

✅ 已改：抽成具名判準 `explainsWhySkipped()`（`collector/sync_status.go`），產生端與
消費端共用同一個函式，並用 `TestSkipMessagesAlwaysExplainThemselves` 把兩端綁住。
抽函式解不掉「字串比對很脆」，但它解掉了**兩邊各自漂走**。

## 2026-08-28｜狀態標籤量錯了東西：`資料夾同步了沒` 讀的是「有沒有那句說明」

**病**：`main.js` 那一列寫 `${f.resyncNote ? '補送中' : '自動同步中'}`。
`resyncNote` 是 `#140` 的補送說明，**它只在有補送時才有值**，
於是畫面拿「有沒有那句話」當狀態。實測 `youlinhsieh-test1` `pending=0`／`repaired=2`
（補送早做完了）畫面照樣寫「補送中」。

🔴 **通則**：**畫面上的狀態，判準必須是「那件事本身的數字」，不是「某段說明是不是空字串」。**
一個欄位只要是為了 A 而存在，就不要拿它去表達 B——A 沒發生的時候 B 也會跟著說謊。

📌 修在 `arcrun-rag#159`：改成從 `(*Manifest).Progress()`（首頁大數字用的同一個函式）
逐資料夾算，判準寫在 `folder_badge.go` 並用測試守著。

## 2026-08-28｜「連不上」不准用「這一輪解析失敗」當判準

**病**：`EvalCloudUpdate(cloudVer, cloudOK, …)` 的 `cloudOK` 是**這一輪** `/health` 通不通，
一次失敗就 `Known=false` ⇒ 畫面寫「目前連不上這個知識庫，查不到版本」。

**實測（同一台機器、同一時刻）**：`curl` 三台 `/health` 全 HTTP 200 亞秒；
剛開的 Go 行程（cgo 與純 Go resolver 都試）解得出來；而 daemon 的 `status.json`
三個帳號全是 `dial tcp: … no such host`。當時機器上有 **682 個 workerd 行程**。

🔴 **通則**：**「事實」與「當下狀態」要分開存。**
版本是事實（查到過就一直知道），可達性是當下狀態（會抽風）。
把兩者綁成同一個布林，抽風一次就會抹掉已知的事實。

📌 修在 `arcrun-rag#159`：查不到就沿用上一輪的版本，
「連不上」改成＝**從來沒查到過這台的版本**；`cloud_check_ok` 另外照實記。
測試 `TestCloudVersionSurvivesOneFailedProbe`。

## 2026-09-01｜判斷寫在翻譯的下游 ⇒ 翻譯把它要比對的字擦掉了

**病**：`installer/oauth-prototype/worker.js` 兩行的距離——

```
:577   translateCfError                把 already exists 翻成「這個名稱已經被使用過了」
:1163  ensureVectorizeMetadataIndexes  才拿 /already exists/ 去比對 e.message
```

`e.message` 是 `translateCfError` 的產物（中文）⇒ **那行 regex 從 2026-08-15
寫下的那一刻起沒有命中過一次**。於是四個明明建好的 metadata index
（CF 回「已存在」＝好消息）全被算成失敗，**每一台裝完的用戶都看到
「語意搜尋的篩選欄位沒有建齊」這條假警告**。東西是好的，警告是假的。

🔴 **通則**：**同一個字串不能同時當「給人看的話」和「給程式判斷的依據」。**
一旦有人在中間插一層翻譯／改寫／包裝（而那是遲早的事，因為文案一定會改），
判斷就會安靜地失效——**不會報錯，只會永遠得到 false**。

⇒ 判斷要走**結構化欄位**（error code、status、專門帶原文的欄位），
顯示才走人話。錯誤物件要**兩個欄位都留**：`message`（譯文，給人）
＋ `cfMessage`（原文，給程式）。

📌 **這是同一個形狀的第 N 次**，而且都在同一週：
- `Arcrun#190`：`status === 403 → 中止` 排在 `code === 10031 → 換名字` 前面
  （CF 用 403 表示「名字被占用」，跟「沒權限」同一個 status）
- 清空腳本把 HTTP `204`（成功但無內容）判成 FAIL
- 本條：翻譯下游的字串比對

⇒ `#190` 當時就在同一個檔案裡寫下了正解：
**「判斷一律以 error code 為準，status／字串只在 CF 沒給 code 時才當退路。」**
規矩寫在那裡，而隔一段 code 就沒有照它做——**寫下通則不等於套用通則**。

📌 **另一半教訓：先問「這個判準今天為什麼還沒壞」。**
同檔第二處（migration 的 `duplicate column` 容錯）是一模一樣的形狀，
但它**今天還是對的**——因為 D1 的錯落在 `translateCfError` 最後那條
`Cloudflare 回報：${msg}`，原文剛好被原封不動接在後面。
**那是運氣，不是設計**：換一條翻譯分支它就死。
⇒ 清查同款缺陷時，「現在沒出錯」不是放過它的理由；
要問的是「**它靠什麼活著**」，答案是運氣就一起修掉。

📌 修在 `inkstone/Arcrun#191`（安裝器 `1.0.4`）：`isAlreadyExistsError()`
＋ `cfRawMessage()`，反向驗證過（把判斷改回讀 `e.message`，4 條測試變紅，
端到端那條吐出 `['語意搜尋的篩選欄位沒有建齊']`＝leo 在 stage 實看到的那一行）。

## 2026-12-09｜⚠️ MISTAKE: 畫面不照 Claude Design 設計稿，自己長版面——同一個錯犯第二次

**設計稿（唯一規格）**：https://claude.ai/artifact/3Q2mzS8KeoX6E1t9GQ7suH（`project/Helper.dc.html` 小幫手、`PortalDesktop.dc.html`、`PortalPhone.dc.html`、`Main.dc.html`）。意圖 `inkstone/InkStoneCo#382`。

**第一次（12-08）**：Portal 開 App 時多出左側「本 Portal 其他 App」直欄，設計稿沒有。leo 指出後才撤（Arcrun `b1c68145`，`inkstone/Arcrun#620`）。當時只修了那一處，沒有留下任何會擋的機制。

**第二次（12-09）**：leo 要「舊版有、新版沒有的 7 項功能補回來」（`inkstone/arcrun-rag#430`）。工人與總監把它讀成「在小幫手面板加按鈕」，直接在 Portal 小幫手面板長出匯出診斷檔、意見回報、不通報＋看內容、移除前預覽、常駐立即同步、重新整理用量等按鈕（Arcrun `b6e5bf5b`／`4eb3fde3`），又在雲端自打兩支 Windows 測試版 0.18.140／0.18.141 給 leo 裝。leo：「我沒有要你改畫面……要用 design 做的那個，禁止亂改，現在犯第二次」「把這個版本刪掉」。
已撤：Arcrun main `50750ffa`、arcrun-rag main `0ab0cbfd`；兩支測試安裝檔從 youlin R2 刪除（404）。

**根本原因**
1. 「補功能」與「動版面」被當成同一件事。派工單只寫要補哪些功能，沒寫「只能放進設計稿已有的位置；沒有位置就列出來停手」。
2. 設計稿只活在 claude.ai artifact 與記憶裡，repo 裡沒有、出貨線也不看它 ⇒ 工人讀不到，閘也比不到。
3. 12-08 第一次只修畫面、沒開機制票，規則只寫在記憶 ⇒ 第二次照樣發生（規則不在會被讀到、會被執行的地方，等於不存在）。

**以後怎麼做**
- 任何碰 UI 的派工單第一段必寫：「不准改版面；功能只能放進設計稿已有的位置；設計稿沒有位置 ⇒ 列出來交總監、停手」。
- 不在設計稿裡的舊畫面、舊面板、替代版面，從原始碼刪除，不藏、不留備用。
- 機制票：設計稿比對閘（畫面偏離設計稿就擋出貨），掛 `inkstone/InkStoneCo#348`。
