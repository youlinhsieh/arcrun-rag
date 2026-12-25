---
name: 2026-11-22 雲端arcrun-rag-hand交班（ISBAR）——市集上架線與更新分批
description: 市集線上 stage、更新分批不誤報失敗、stage 1.4.280
metadata:
  type: handover
  from: 雲端arcrun-rag-hand
  to: 下一個 session
  date: 2026-11-22
  ticket: inkstone/arcrun-rag#381
  previous: （這是第一份）
  takes: []
---

# 交班：雲端arcrun-rag-hand 2026-11-22（ISBAR）

## I
雲端 arcrun-rag-hand，repo inkstone/arcrun-rag，worktree /home/user/src/arcrun-rag/.worktrees/arcrun-rag-381，claude.ai 雲端 session。主票 inkstone/arcrun-rag#381（父 inkstone/InkStoneCo#327）。

## S — 收工當下（10:38 讀回）
- 已驗：stage 主程式 release 1.4.280（來源 Arcrun 0b8009a7），29 站全綠；youlin /health ok、1.4.280、commit 8d48d153f809、資料層第 17 代 behind_by 0；Portal 立即更新按 2 次 127 秒 updated。
- 已驗：stage 市集版 2026.11.22-8104582（ahub 0.63.1、notes 1.5.0、loops 0.4.1、paper 0.5.0、company_rules 0.1.0 新上架）；上架前後主程式 /health 版號不變；youlin Portal 更新中心讀回 ahub／notes／paper 均 current，engine current，無待按更新。
- 已驗：paper 0.4.0→0.5.0 軟更新（安裝分兩段 in_progress→resume→installed）成功，主程式版號沒動。
- 已驗（prod 唯讀）：install.arcrun.dev /apps/index.json 讀回 ahub 0.60.0、loops 0.4.0、notes 1.4.0、paper 0.4.0；/apps/current.json 404（prod 沒有市集指標，仍走舊的跟零件包路徑）。prod 落後 stage，我沒碰 prod。
- ◐ 未驗：Portal 畫面（沒截圖，只驗 API）；「一按就完成」（主程式更新仍要按 2～4 次，等 Arcrun 前端自動接力）；AHub 回退 0.62 再待按的示範（改用 paper 示範）。
- ◐ 未做：第二個 stage 租戶（要人在 Cloudflare 授權）；出貨報告自動印「youlin 現在 X 版、待按版本 Y」；prod 市集家與 prod 簽核；內建工作流軟更新；AHub 連按兩次 bug（Arcrun 側）。
- 已併 arcrun-rag main 4e24f51a；ADR 已併 InkStoneCo main 647d66c5。

## B — 來龍去脈（出處在票）
- 市集線設計：ADR system-dev/docs/2-architecture/decisions/2026-11-22-market-line.md（InkStoneCo 647d66c5）；腳本 installer/scripts/ship-market.mjs、market-line.mjs；落帳 installer/market-ledger.json。
- 根因 1（arcrun-rag#381）：runUpdate 把 schema 標成沿用 ⇒ 更新永遠不套 migration，youlin 落後一代；已改（commit 4221eead）。
- 根因 2：第 17 代探針把加速索引 idx_entries_tpl_member 當必備，被每日額度跳過就誤報降級；已拿掉（bc640d5a，安裝器 1.0.100）。
- 根因 3：更新量大時安裝器回 paused_continue，被當失敗 ⇒ Portal 顯示沒辦法更新、出貨站 25 連紅；改回 ok:true/busy，出貨站按到完成並記按了幾次（安裝器 1.0.102／1.0.103，與 arcrun-rag#163 另一工人的修正合併）。
- 本 session 自己犯的錯：(a) 背景指令換行被吃掉，誤起一個多餘的出貨並開了指向不存在檔案的監看，已殺掉重跑；(b) 第一次回報用錯欄位名（status 該是 state）；(c) 合併 #163 衝突時第一次漏了一個 `});`，測試炸了才補；(d) 預演印的市集版雜湊（68a437c）與正式上架（8104582）不同，我沒查原因就回報；(e) 診斷時一度去翻 youlin 的 INSTALLER_KV，其實那顆沒有更新權杖／快照（真實儲存另在別處），白費。

## A — 判斷
- 市集線可用：目錄與 App 包獨立於主程式上架，主程式版號與 /health 不動（依 S 第 2、3 條）。
- 一按完成還沒做到：主程式更新與 App 安裝都是分段（paused_continue／in_progress+resume），需要前端自動接力才算一次按下（依 B 根因 3 與 S 未驗）。這是 Arcrun 側工作，不是安裝器能單獨解的。
- prod 要出新版 App 必須走 AHub 簽核，我沒做也不能做（紅線）。

## R — 接手順序
1. 交給 Arcrun 工人：Portal 立即更新與 App 安裝前端自動帶 resume／接力，做到一按完成；驗法：Portal 畫面實測按 1 次到 updated，貼截圖（owner/repo#N 由總管開，帶 to/雲端）。
2. 地端總管／leo：第二個 stage 租戶需 Cloudflare 人工授權（選項 b 已採，選項 a 沒做）；請開票給 Leo＋Human，依據 arcrun-rag#381 總管裁示留言。
3. 出貨報告自動印「youlin 現在 X 版、待按版本 Y」：交給 arcrun-rag 工人，驗法：下一輪 stage 出貨報告出現該行。
4. prod 市集家與 prod App 版本（ahub 0.60.0→0.63.1、notes→1.5.0 等）：走 AHub 簽核，由 leo 解保險，我不部署 prod。
5. 查預演／正式市集版雜湊不同的原因（ship-market 的 index 內容是否含時間欄位）。

## M — 這段對話走過的里程碑（inkstone/ISEP#182／#82）
inkstone/InkStoneCo#327 之下的市集線（拆主程式與市集）；這段對話未自行開里程碑，沒有出新的 prod 版本；stage 交付＝主程式 1.4.280＋市集 2026.11.22-8104582。⏸ 等：Arcrun 前端自動接力、leo 的 prod 簽核與 Cloudflare 授權。

> 這五格各自要寫什麼、為什麼是這五格：ISEP `docs/governance/handover-isbar.md`。
> 填完跑一次 `handover check`——它會告訴你還缺哪一格。
