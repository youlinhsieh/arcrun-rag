---
status: active
superseded_by: ""
---

# daemon-beta（arcrun-rag 實作卷）— Design

> 立案 2026-07-24。**架構真相源＝頂層卷** `InkStoneCo/system-dev/docs/3-specs/daemon-beta/`
> （leo 四步定稿；本 repo `pending-changes.md` confirmed 2026-07-24 授權開卷）。
> 本卷只管 arcrun-rag 側實作（`collector/`＋tray）；ingest inline 變體歸 arcrun repo。

## 四步（濃縮，全文見頂層卷）

①指定資料夾代裝 template（不走 git）②hash 差異/定時 ③萃取器可插拔（claude 訂閱跑 `/wiki-capture`／gemma4 HTTP）
④卡片 inline ingest 直上 D1。**不用 Gitea、原文不離機、不存 R2**（upload/sync 降企業選配）。

## 本 repo 任務（對應頂層卷 tasks 1-4/6-8）

| # | 任務 | 驗法 |
|---|---|---|
| 1 | 多資料夾 config（`watch_folders[]`＋單數相容；manifest 每根一份） | go test 多根情境綠 |
| 2 | template 代裝（內建快照、冪等） | 空資料夾→結構齊；重跑不炸 |
| 3 | claude 萃取路（`claude -p` 跑 `/wiki-capture`） | 丟 md→本地出人類可讀卡 |
| 4 | gemma4 萃取路 | 同上、無 claude 環境通 |
| 6 | 接 inline ingest | A5/A6 端到端 |
| 7 | 托盤產品化（LSUIElement＋多資料夾 UI＋TCC） | CP A5 驗法 |
| 8 | app 打包 | 不開 terminal 可裝可跑 |
| B2 | 萃取品質 lint（H1–H6，草案 §6 T4-C 分級：H1/H2/H5 硬拒、H3/H4/H6 軟標）＋`--strict` 旗標＋extractor 萃完 POST 前掛閘 | `collector lint` 對草案 §1 真樣本通過/不過與標註一致；go test 綠 |

> **任務層增補（2026-07-26 cloud-worker）**：新增 B2 列。依據＝頂層卷 `daemon-beta/b2-quality-standard-draft.md`
> §6 總管自裁（InkStoneCo `39bbdd2`：T1-T5＋H 定案、附施工順序），屬 CP 要徑 B2「萃取品質」的實作；
> 落在 `collector/`＝本卷「arcrun-rag 側實作」範圍內，非規格層變更（四步架構不動、無新 SDD）。
> 本輪交付步驟 1（lint）＋2（extractor 掛閘）＋4（真樣本驗收）；步驟 3（T1-C 長檔拆卡上限 5）另列未做。
