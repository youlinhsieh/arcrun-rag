---
tags: [產品定位, 商業銷售, 規劃, 風險]
gloss: 從現有系統到可賣產品要補的 12 個工程缺口、Phase 0–3 分期路線與誠實風險清單。
---
# 產品化缺口清單與分期（Phase 0–3）

← [[product/00-INDEX]]

**來源**：`docs/1-vision/rag-product-plan.md` §5–§8
**最後更新**：2026-07-08（缺口 11→12：加 Portal PWA；下一步依 rag-wave1 SDD 已開更新）

## 摘要
產品化＝現有核心不動，補 12 個缺口；Phase 0 先挑 1–2 家學員企業做付費 pilot，用真實檔案把轉檔品質與成本數字跑出來。

## 重點
- **12 缺口（按優先）**：① 一條龍安裝（「丟網址給 AI 幫我裝」級 installer＋驗收清單）② MCP OAuth（PR #15 收尾，產品必要件）③ 轉檔 adapter ④ 收集層打包（含 NAS：Synology/QNAP 有 Syncthing 套件＋刪檔→deprecate 語意）⑤ 企業版 Portal GUI ⑥ 首灌服務（drainer 分片可續傳；d1 import 踩雷階梯已有教訓）⑦ golden questions 驗收機制 ⑧ 一鍵更新機制（別累積 N 個手工分叉——一人團隊的命脈）⑨ 支援流程（Gitea issue label user/support 直接沿用，內部交辦本來就在 dogfood 這條）⑩ 地端 spike ⑪ LLM provider 接縫 ⑫ Portal PWA（leo 2026-07-07 加，見 [[Portal PWA：手機查知識庫的體驗]]，時機在缺口5之後）。
- **分期**：Phase 0（現在）＝規劃定稿→付費 pilot（低承諾：百份文件、一週建好、golden questions 驗收）；Phase 1＝雲端 tier 產品化（缺口 1–7）＋pilot 轉正式；Phase 2＝地端 spike→陽性才開 Tier B；Phase 3＝企業級追加（文件級 ACL、SSO、部門分庫）——**有客戶付錢要才做**。
- **風險（推銷時心裡有數）**：CF 單一依賴（客戶自有帳號緩解，API-as-Wall 是逃生門）；Excel/圖 ingest 品質未驗證——pilot 前不寫進承諾；一人＋AI 團隊支援量能——每客戶運維必須趨近零；客戶 LLM 成本——可換源後大幅緩解，報價講清 LLM 帳單客戶自付；「地端」需求真偽先資格審，別為一家真空氣隔離客戶提前做 Tier B。
- **下一步（2026-07-08 更新；舊條目「待 leo 裁三件事」中 ②③ 已動）**：② 第一波 SDD 已開＝`system-dev/docs/3-specs/rag-wave1/`（tasks.md 是第一波唯一進度真相源），T1/T2 已交辦 Arcrun#24/#25；③ MCP OAuth（PR#15）已部署驗收全過。仍待 leo（品味閘）＝① 課程品牌、導入費區間、pilot 挑哪兩家（rag-wave1 T0）。

## 實體
- **一條龍安裝**——缺口 1：全套（kbdb＋ingest＋console＋MCP＋Gitea org）一鍵安裝器，本 repo 的核心交付物。
- **付費 pilot**——Phase 0 的低承諾試點：1–2 家學員企業、百份文件、一週建好。
- **golden questions**——導入時與客戶共定的約 20 題驗收題組，命中率當驗收與續約依據。
- **一鍵更新機制**——缺口 8：客戶實例版本升級一鍵/代辦，一人團隊支援量能的命脈。

## 關聯
### 內文知識關係
- 付費 pilot >> 驗證 >> 一條龍安裝
- golden questions >> 驗收 >> 付費 pilot
- 一鍵更新機制 >> 保障 >> 付費 pilot
### 卡片關係
- [[產品化缺口清單與分期（Phase 0–3）]] >> 展開自 >> [[三版架構定案（個人版／企業雲端版／企業地端版）]]
- [[產品化缺口清單與分期（Phase 0–3）]] >> 排程 >> [[地端 spike：workerd＋SQLite＋Ollama]]
