---
tags: [產品定位, 用戶權限, 決策, 架構設計]
gloss: 把現行混雜四件事的 Mira 界面拆成兩個產品面——企業員工用的搜尋 Portal 與維運者用的 Admin Console，多用戶權限只做在 Portal。
---
# Console 拆分：搜尋 Portal 與 Admin Console

← [[product/00-INDEX]]

**來源**：`docs/1-vision/rag-product-plan.md` §-1.1、§5 缺口 5
**最後更新**：2026-07-07

## 摘要
現行 Mira 界面混四件事（①leo 個人管理 ②Arcrun 準 n8n 操作 ③設定 ④知識總庫搜尋），產品邊界就是拆這一刀：④獨立成搜尋 Portal（產品用戶面），②③歸 Admin Console（維運面），①留 leo 個人實例不進產品。

## 重點
- **搜尋 Portal**＝RAG 產品的用戶面（Arcrun logo，Arcrun#21 rebrand 順向）。企業員工只看得到這頁＋登入。**多用戶/權限只做在 Portal**，工程量因此砍半。
- **Admin Console**＝維運者面（安裝者的 wow-factor），維持單人 owner secret，不做多用戶。
- Console 真身在 Arcrun repo（cypher-executor console 路由）；品牌字樣誤寫 Mira 已交辦 Arcrun#21 rebrand。
- **企業版 Portal 需求（leo 2026-07-07）**：① 多用戶——每個員工打網址進來就能 search ② OAuth2 登入 ③ 企業版只顯示公用庫（個人筆記不混入）④ 庫級查詢權限（財務/機密庫非人人可查，Phase 3）⑤ 權限同步套到 MCP：token 帶「可查庫」scope（PR #15 OAuth token 已綁 namespace，未來擴成綁庫集合——地基已對）。
- 安裝即有 GUI＝wow-factor，是賣點不是配件。
- **本 repo 紅線**：Portal/用戶管理是改 Arcrun 本體的活，走 B 類 PR 上游化，禁 fork 進本 repo。

## 實體
- **搜尋 Portal**——企業員工面對的唯一界面：登入＋三模式搜尋公司公用庫。
- **Admin Console**——維運者/安裝者的管理界面，單人 owner secret。
- **Mira 界面**——現行混雜四件事的個人版界面，拆分的起點。
- **庫 scope token**——MCP token 綁「可查庫集合」的權限模型，PR #15 已綁 namespace 是其地基。

## 關聯
### 內文知識關係
- Mira 界面 >> 拆分為 >> 搜尋 Portal
- Mira 界面 >> 拆分為 >> Admin Console
- 庫 scope token >> 授權 >> 搜尋 Portal
### 卡片關係
- [[Console 拆分：搜尋 Portal 與 Admin Console]] >> 落實 >> [[三版架構定案（個人版／企業雲端版／企業地端版）]]
