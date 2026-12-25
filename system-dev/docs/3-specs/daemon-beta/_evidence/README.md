# _evidence — 實測全文與試併證據

CP／tasks 只留結論與一行指針，執行細節放這裡（規範見 `cp-write` skill 第一步）。

## 2026-08-08

- `2026-08-08-lint-branch-verdict.md` — 兩條 lint 散落分支的裁決（B：要改才能併）
- `2026-08-08-lint-merge.patch` — **實際試併的完整 diff**（`go build`／`go vet`／`go test` 全綠）
  - 來自暫存分支 `tmp/lint-branches-eval` @ `64c4ed30a200f5f5ee805fcd04de551ab65d060a`
  - 🔴 **該分支已刪除**：證據搬進版控後，暫存分支沒有存在理由——
    留著只會讓每個 session 的未推警察重複喊、也讓下一個人以為它有效
  - 要併回 main 時直接 `git apply` 這份 patch，不必回頭挖分支
  - 原始來源分支存證：`work/b2-quality-lint-0726` = `2710998`／`work/win-daemon-0727` = `697737b`
- `2026-08-08-t213-proposal.md` — 診斷檔方案調查（結論：按鈕長錯地方，採方案 A）

> ⚠️ **為什麼要搬進來**：這些原本躺在 `/private/tmp/.../scratchpad`，
> 那是 **session 結束就蒸發**的地方。我一度拿它當「已經記下來了」的依據——
> 那等於把判斷建立在會消失的東西上。**證據不進版控就等於沒有證據。**
