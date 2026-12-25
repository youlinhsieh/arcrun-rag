# arcrun-support-mail

`support@arcrun.dev` 的來信：**照舊轉到 Gmail，同時在 AHub `inkstone/arcrun-rag` 開一張掛 `user` 標籤的票。**
（inkstone/arcrun-rag#462，父意圖 inkstone/InkStoneCo#414）

## 它做什麼（順序就是優先序）
1. 先把信讀進記憶體，再 `forward` 到 Gmail。開票出任何錯只記 log，**信照轉**。
2. 轉寄本身失敗：仍試著開票，然後把錯誤丟出去（信不會被靜默吞掉）。
3. 開票：POST 到 AHub 收件路由 `ahub__intake_arcrun_support`。票上有：主旨、收信時間、純文字內文（截 4000 字）、是否回覆（主旨 Re: 或 In-Reply-To）、被回覆那封的系統網域（例：Kit 寄的信）、寄件**網域**。
4. **票上沒有寄件人 Email**：內文裡出現的寄件人地址遮成 `[寄件人]`。回信由 leo 從 Gmail 回。
5. 不回信、不輪詢、不排程。

為什麼是獨立 worker、不放進 landing：landing 有 90 KB、一個 bug 就可能影響收信；收信是「不能丟」的路徑，獨立一支壞了也不連累報名與辨識碼。

## 三個 Worker Secret（不進 git）
| 名字 | 內容 |
|---|---|
| `FORWARD_TO` | 轉寄目的地（Email Routing 已驗證的 Gmail；現行規則 `support -> uncle6 gmail` 的目的地） |
| `INTAKE_URL` | `<cypher>/webhooks/named/<namespace>/ahub__intake_arcrun_support/query`（含 namespace，視同機密） |
| `INTAKE_KEY` | 收件金鑰，與 credential 中心 `ahub_intake_arcrun_support` 同一個值 |

## 測試（離線）
`npm install && npm test`（5 條：轉寄＋開票、票上無寄件人地址、開票壞了信照轉、轉寄壞了錯誤丟出、壞 MIME／超大信）。

## 2026-12-17 實測（stage）
- AHub 這端：youlin stage 推 `ahub__intake_arcrun_support`（`make-intake-workflow.mjs` 產出）＋ credential `ahub_intake_arcrun_support`：正確金鑰 201 開票、標籤 `user`、錯金鑰 401。
- 信這端：uncle6 帳號的測試 worker `arcrun-support-mail-test`＋Email Routing 測試規則 `support-test@arcrun.dev`（**只這個測試地址，現行 support@ 規則沒動**），由同帳號的 Email Service 實寄一封，worker log `forwarded:true, ticket: inkstone/arcrun-rag#2`，stage AHub 讀回標題 `【user】Re: [TEST …]｜arcrun.dev`、標籤 `user`、內文裡的寄件地址被遮、`in_reply_to_domain` 帶出。

## 🔴 引擎相容性（範本要修，這裡先繞）
AHub 範本編出的收件路由（`inkstone/Arcrun` `workflows/ahub/routes/intake.tpl`）在現行引擎（stage 1.4.448）**收不進來**：
沒宣告 `caller` ⇒ `anonymous_not_allowed`；宣告了之後信封的 `token` 欄被引擎當呼叫者憑證驗 ⇒ `token_not_accepted`／`unknown_token`。
`make-intake-workflow.mjs` 把圖改成 `caller: true`＋金鑰走 `ikey` 欄。範本本身屬 inkstone/Arcrun，已另外回報。

## 切換正式收信（要 leo 簽核之後才做）
前置（寫 leo21c 的事不是工人做的，由有權限的人做；每一步都不印金鑰原文）：
1. leo21c：把 `make-intake-workflow.mjs` 的輸出推成 `ahub__intake_arcrun_support`，用 `arcrun_app_keep` 留住；
2. leo21c credential 中心新增 `ahub_intake_arcrun_support`（值＝新產生的亂數 `intk_…`）；同一個值寫進 uncle6 的 worker secret `INTAKE_KEY`（同一條 stdin 管線，同 `intake-key.sh` 的做法）；
3. uncle6：`wrangler deploy`（不帶 `--env`）→ worker `arcrun-support-mail`；`wrangler secret put` 三個 secret；
4. 切換：把 Email Routing 規則 `support -> uncle6 gmail` 的 action 從 `forward` 改成 `worker: arcrun-support-mail`（一個 PUT，回滾＝改回 `forward`，目的地不變）；
5. 驗：實寄一封標明測試的信到 `support@arcrun.dev`，Gmail 收到＋AHub 出現票；關掉測試票。

回滾：規則改回 forward 即時生效，不需重部署。


## #465 回信對照（寫給回信端用）
開票成功後，收信 worker 把「票號 → 回信地址、原信 Message-ID、References、主旨」寫進 KV `REPLY_MAP`（key `sm:<票號>`，90 天）。
這顆 KV 與 landing 的 `SIGNUPS` 是同一顆（prod `ab7b1520…`、stage `8a19ffe3…`），landing 的 `/api/support-reply` 用票號讀回去寄信。
寄件人地址只存在這顆 KV，不進票、不進工作流輸入。重新部署收信 worker 時 `wrangler.toml` 已含綁定，不用另外設。
