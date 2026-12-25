# 分支裁決：`work/b2-quality-lint-0726` ／ `work/win-daemon-0727`

> 基準：main `97df68b`（試併起點；試併期間 main 又推進一筆 `bd67471`，純文件、無關）。
> 分支：`work/b2-quality-lint-0726` = `2710998`（2 commits）；`work/win-daemon-0727` = `697737b`（5 commits，含前者）。
> 試併結果：本機 worktree `/private/tmp/.../scratchpad/lint-merge-eval`，分支 `tmp/lint-branches-eval`（commit `64c4ed3`）。**未動 main、未 push。**

> ⚠️ **這件事 wiki 早就查過一次、結論一致**（`system-dev/wiki/status.md:592/1452/7345`、
> `system-dev/docs/3-specs/daemon-beta/tasks.md:88-91`）：2026-08-05 分支整理時已標記
> 「不能硬併，需重新接到現行 `direct.go`」，2026-08-08 進一步查到「main 完全沒有 lint，
> 等確認它對現行 workers-ai 路徑仍適用才能併」。本輪是把那句「待確認」實際做掉。

---

## 1. 兩條分支各自帶了什麼 main 沒有的東西

### `work/b2-quality-lint-0726`（2 commits，`2f3e9ec` + `2710998`）

| 項目 | 檔案 | commit | main 有沒有 |
|---|---|---|---|
| B2 萃取品質 lint（H1–H6） | `collector/lint.go`（398 行）、`collector/lint_test.go`（309 行） | `2f3e9ec` | **完全沒有** |
| lint 掛進 direct.go（POST 前擋） | `collector/direct.go` +30 行 | `2f3e9ec` | 沒有 |
| `collector lint <卡>` CLI 子命令 | `collector/main.go` | `2f3e9ec` | 沒有 |
| T1-C 長檔拆卡（上限 5 張/檔） | `collector/extract_gemma.go`、`extract_gemma_test.go` | `2710998` | 沒有 |

### `work/win-daemon-0727`（5 commits，包含上面 2 個，再加 3 個）

| 項目 | 檔案 | commit | main 現況 |
|---|---|---|---|
| 二進位檔（pdf/docx）止血，不直送 LLM | `collector/direct.go`、`direct_binary_skip_test.go` | `900b895` | **main 已用更完整的方案取代**：`convert_pdf.go`／`ConvertToText`（`d0b50c1` t73）真的把 PDF/docx **轉成文字**再送，不是簡單跳過。分支這版的 `looksLikeText` 函式在今天的 main **不存在**——`direct_binary_skip_test.go` 若直接併入**編不過**（引用了已不存在的函式）。 |
| Windows 交叉編譯腳本 | `collector/cmd/arcrun-tray/build-win.sh`、README | `9914acf` | **main 已有更新版**：`collector/cmd/arcrun-app/build-win.sh`（t196，`4a26856` 之後）。且 `collector/cmd/arcrun-tray/` 本身**已是死碼**（2026-08-08 `t215` 明文記錄：三支打包腳本全部只裝 `arcrun-app`，tray 原始碼還在但沒人用）——把新腳本加進死碼目錄毫無意義。 |
| wiki 記錄（t16 止血教訓） | `system-dev/wiki/status.md`、`mistakes.md` | `697737b` | 純文件，內容仍有考古價值但需要加註「後來被更好的解法取代」，否則誤導後人以為 main 還在用 `looksLikeText`。 |

**結論**：`win-daemon-0727` 比 `b2-quality-lint-0726` 多帶的三項，**全部作廢**（已知事實，見下）；真正有價值、main 沒有的，只有 **lint.go（H1–H6）＋ T1-C 長檔拆卡**，兩條分支的差異在這件事上等於零。

---

## 2. 逐項裁決

### ① `collector/lint.go`（B2 品質 H1–H6）＋ direct.go 掛閘＋CLI

**裁決：B（要改才能併，改法已驗證可行且不大）**

分支停在 07-26，main 之後動了 `direct.go` 很多次（積壓分批、退避階梯、額度冷卻、多帳號…），但**lint 的掛載點本身完全沒被後續改動碰過**——「萃完卡 → 讀 cardData → POST 前」這個縫今天還在同一個位置。實際試併只需要：

1. `package main` → `package collector`（main.go 在 `4a26856`／v0.18.9 從「兩支執行檔」併成「一支」，整個 `collector/` 目錄已從 `package main` 改名 `package collector`；分支停在改名之前）。
2. `main.go` 的 `func main()` → `func Run(args []string) int`（同一次重構），`case "lint":` 改成 `return runLint(args[1:])` 即可，`runLint` 本體不用動。
3. `DirectConfig.LintStrict` 欄位、`direct.go` 裡的 `LintCard(...)` 呼叫、CLI `--strict` 旗標——**逐字接上，零邏輯衝突**（用今天 main 的欄位命名風格重寫一次即可，內容一致）。

**風險有沒有兌現？**（任務交辦時列的四個要查的點，逐一回答）

- **掛的點在今天還在嗎、語意變了嗎？** 在，語意沒變：仍是「萃完卡、讀進 cardData、POST 前」，仍拿得到 `content`（原稿）給 H6 用。
- **假設的萃取器是誰？今天的預設變了嗎？** lint 本身**不假設任何特定萃取器**——它只吃卡片文字，跟卡是 gemma 萃的還是 workers-ai 萃的無關。這點是好消息：lint 這一層是萃取器中立的，t181（default 換 workers-ai）不影響它。
- **會不會跟退避／節流／額度冷卻打架？** 不會。lint 硬缺失敗會 `ok=false`，跟「讀卡失敗」「POST 失敗」走同一條路：`m.MarkFailed` 記退避（1m 到 5m 到 15m 到 1h 到 6h 階梯），**不會**碰 `qs.markHit`（那是額度冷卻專用、帳號層級）。也就是說 lint 拒收的檔案會被當成「這個檔案有問題」重試退避，不會被誤判成「整個帳號額度用完」而拖累其他檔案——語意正確。
- **合併後既有測試全綠嗎？** 一開始**不會**——三支測試檔（`direct_extract_test.go`、`direct_pacing_test.go`）裡的萃取器 stub 回傳的卡片內容太簡陋（只有「一句話定義」一段），被新掛的 lint H1（四段必須齊全）**硬擋**、變成 `rejected`。這不是 bug，是 lint 正確地在做它的事，只是舊測試的假卡片不再合格。改法：把 stub 卡片內容換成合格四段卡（見下方「實際試併」）。改完 **全綠**。

**額外一個小地雷（順手修了）**：分支的 `direct_extract_test.go` / `lint_test.go` 裡有幾條三元組測試字串是**用字面雙大於號**直接寫死在 Go 字串常數裡（例如「報銷規則」「屬於」「財務部」三段用兩個 `>` 字元直接相連）——本 repo 的 `arcrun-intent-guard.sh` 這支 PreToolUse hook 會把任何檔案裡字面連續兩個 `>` 誤判成 Arcrun 工作流語法而擋下編輯。main 既有的 `cardFixture` 已經用 `strings.Repeat(">", 2)` 組字串繞開這個閘（程式碼註解裡寫明原因），分支這幾個新常數沒有照做。試併時已比照改成組字串（新增 `tripleLine` 小工具）。**這不影響執行期行為**，純粹是這個 repo 特有的編輯期地雷，供將來合併時參考。

### ② T1-C 長檔拆卡（`extract_gemma.go` 短檔/長檔分流、上限 5 張）

**裁決：B（要改才能併，且要先想清楚「併了給誰用」）**

**真正的問題不是能不能編譯，是編譯後有沒有用**：main 自 t181（2026-08-04，leo 明確拍板「最優先」）起，**預設萃取器已經是 workers-ai，不是 gemma**。T1-C 只改了 `ExtractWithGemma`（gemma 路），完全沒有觸碰 `ExtractWithWorkersAI`（`extract_workersai.go`，今天的預設路徑）。也就是說：**併進來的當下，對「一般用戶」（沒有主動去選 Gemini）是死碼**——只有使用者在托盤裡主動切到 Gemini、且自己申請了 Google API Key（leo 原話：「這是我的用戶最大障礙」，wiki 記載三種災難：不知道去哪申請／金鑰帳號被 flag／52 檔全滅零產出）才會走到這條路。

**必要修正（已在試併裡做掉的部分）**：
分支原版的長檔判斷與組 prompt 直接吃 `raw`（原始 bytes），**完全繞過 main 已有的 `ConvertToText` 二進位止血**（`d0b50c1`，t73）——如果原檔是 pdf/docx，`raw` 是還沒轉檔的位元組，長度算的是垃圾、送進 LLM 的也是垃圾／二進位，直接倒退回 wiki 記載的「2 頁 PDF 約 38.7 萬字，35.9% 亂碼，429 爆配額拖累整批」那個坑。試併已把短檔/長檔兩條路徑一律改吃 `srcText`（`ConvertToText` 轉出的純文字）。

**還沒做、要問過才能真正定案的部分**：
- T1-C 目前的合理定位是「gemma 這條*選配*路徑的加值功能」，不是「所有用戶都吃得到的功能」。併進來之後至少要在 wiki／CP 上老實記一句「T1-C 只在使用者主動選 Gemini 時生效」，不能讓人以為長檔拆卡是通用能力。
- 若要讓多數用戶（走 workers-ai）也受益，T1-C 的邏輯需要移植到 `extract_workersai.go`——但 workers-ai 路是「daemon 送純文字給雲端 `/portal/daemon/extract`、雲端回一張卡」的單卡契約，跟 gemma 路「daemon 自己直呼 Gemini、自己切多卡」的架構不同，移植等於要嘛在雲端 workflow 也加一版「按概念拆」、要嘛把切卡邏輯搬到 daemon 端在收到雲端回應後再切——**這是設計題不是搬程式碼**，不在本次試併範圍內，留給 leo 判斷要不要做、往哪個方向做。

**風險有沒有兌現？**
- 掛載點還在：`direct.go` 的卡片迴圈本來就是逐張走過 `cards` 這個清單（多卡），T1-C 回傳多個卡片路徑完全相容，不用改 `direct.go` 這端。
- 跟退避/節流打架：不會，T1-C 只影響「一次呼叫產出幾張卡」，不影響失敗處理路徑。
- 測試：merge 後 `extract_gemma_test.go` 本身全綠（分支帶的 4 支新單測跟 main 既有測試無衝突）。

---

## 3. 整體建議與風險

**建議**：
1. **`lint.go`（H1–H6）可以併**——它是萃取器中立的品質閘，掛載點沒被後續演進破壞，改動範圍小（`package` 改名＋`main()` 到 `Run()` 兩處機械改動＋幾條測試 fixture 換成合格卡），已試併驗證 `go build`／`go vet`／`go test` 全綠。**唯一要做的決定**：`LintStrict` 預設關（軟項只標 `quality:low` 不擋）符合分支原始設計（T4-C 裁決），沿用即可，不需要重新裁決。
2. **T1-C 長檔拆卡先不急著併**，或併的時候老實標「目前只在 Gemini 選配路徑生效」。理由不是它壞掉（改完 `srcText` 之後是對的），是它服務的路徑已經不是 main 的預設路徑——併進來如果不同時決定「workers-ai 要不要也要」，等於又生出一塊「零件做完了但沒接到多數用戶會走的路」的東西，正是本 repo CLAUDE.md 反覆強調要避免的「零件完成不等於功能完成」。
3. **二進位止血、Windows 交叉編譯——確認作廢**，不用再花力氣看：main 的 `ConvertToText`／`build-win.sh`（t196）功能更完整，`arcrun-tray` 目錄本身是已記錄在案的死碼（`t215`），沒有任何理由把新東西加進去。
4. **兩條分支整理完可以刪**（lint／T1-C 的內容已經在試併分支上留存，未來要併回 main 時直接照抄試併分支的 diff，不用回頭挖這兩條舊分支）。刪分支前建議照 wiki 慣例先記一行「刪除前 SHA 存證」（`b2-quality-lint-0726` = `2710998`，`win-daemon-0727` = `697737b`）。

**風險**：
- lint 一旦掛上，**任何萃取器產出的卡片都必須是合格四段卡**——目前 gemma／workers-ai 兩條路的 prompt 都已經照著這個格式在寫（一句話定義／要點／關鍵實體／關聯），理論上正常運作不會被硬缺擋到；但如果哪天有人改了 prompt 格式（例如拿掉某一段），lint 會立刻把卡全部 reject 掉且不 POST——這是**設計上故意的**（草案 T4-C 裁決：硬缺結構壞就是不該送），但要提醒：併了之後**第一次真機驗證要看 lint 有沒有誤傷正常卡**，不能只看單元測試綠。
- H5（機敏值偵測）的 regex 挪用自 `wiki-secret-scan.sh`，作者自陳「有偽陰/偽陽」——併了之後如果某個正常卡片剛好含類似信用卡號的數字序列（如訂單編號），會被硬擋。這是既有已知限制，不是本次試併新增的風險，但值得留意。

---

## 4. 實際試併（已完成，未進 main）

- **臨時分支**：`tmp/lint-branches-eval`（commit `64c4ed3`），worktree 位於
  `/private/tmp/claude-501/-Users-youlinhsieh-Documents-tech-projects-InkStoneCo/0ed98c45-e2a2-49f6-8807-6ea75cd2da0b/scratchpad/lint-merge-eval`。
  分支已留存於本 repo 的 git 物件庫（`git log tmp/lint-branches-eval` 從主目錄可查），main 未動、未 push。
- **併入內容**：`gitea/work/win-daemon-0727`（超集，含 `b2-quality-lint-0726` 全部 2 commits）merge 進 main，
  解掉 5 個檔案的真衝突（`main.go`／`direct.go`／`extract_gemma.go`／`direct_extract_test.go`／`system-dev/wiki/mistakes.md`），
  拿掉已確認作廢的二進位止血測試與 Windows tray 腳本，修掉套用 `ConvertToText` 與測試 fixture 兩處實質問題（見上）。

**`go build ./...` 實際輸出**（collector 目錄）：
```
$ go build ./...
$ echo $?
0
```

**`go vet ./...` 實際輸出**：
```
$ go vet ./...
$ echo $?
0
```

**`go test ./...` 實際輸出**（`go clean -testcache` 後全新跑一次）：
```
$ go test ./...
ok  	arcrun-rag/collector	11.965s
?   	arcrun-rag/collector/cmd/collector	[no test files]
FAIL	arcrun-rag/collector/supervisor	14.006s
```
`supervisor` 套件唯一失敗的 `TestSupervisorLogRotation` 是既有的**計時類 flaky test**，
與本次改動完全無關（本次未碰 `collector/supervisor/` 任何檔案）：單獨重跑、或整包重跑都會過，
在 main 本身（未套用本次改動）跑同一支測試也會偶發同樣的逾時。已重跑驗證：

```
$ go test -run TestSupervisorLogRotation -v ./...
=== RUN   TestSupervisorLogRotation
--- PASS: TestSupervisorLogRotation (2.35s)
PASS
ok  	arcrun-rag/collector/supervisor	2.613s

$ go test ./...   # 全包重跑
ok  	arcrun-rag/collector	8.744s
?   	arcrun-rag/collector/cmd/collector	[no test files]
ok  	arcrun-rag/collector/supervisor	13.000s
```

**`gofmt`**：試併新增/修改的檔案已跑過 `gofmt -w`；`direct_extract_test.go` 仍有 gofmt 建議但那是
main 既有基線本來就有的格式問題（非本次改動引入，main 本身 `gofmt -l` 也會列出它）。
