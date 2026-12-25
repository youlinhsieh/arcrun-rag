---
tags: [產品定位, 決策, 規劃]
gloss: 搜尋 Portal 要能安裝成 PWA（加到主畫面、standalone 像 app、離線殼）——做法是在既有 web 頁加 manifest＋service worker 一層，時機在 Portal 拆分之後。
---
# Portal PWA：手機查知識庫的體驗

← [[product/00-INDEX]]

**來源**：`docs/1-vision/rag-product-plan.md` §5 缺口12＋`system-dev/docs/3-specs/rag-wave1/tasks.md` T10（leo 2026-07-07 提）
**最後更新**：2026-07-08

## 摘要
企業員工用手機查知識庫的體驗＝賣點；搜尋 Portal 要能裝成 PWA，做法是在既有 web 頁上加一層殼，不重寫查詢邏輯。

## 重點
- **要什麼**：手機/桌面「加到主畫面」、standalone 顯示（像原生 app、無瀏覽器框）、離線殼（app 殼可離線開啟，查詢本身仍需連線）。
- **怎麼做**：在既有 web 頁（cypher-executor HTML）上加 `manifest.json`＋service worker＋圖示一層——**不重寫查詢邏輯，只加殼**。
- **時機**：Portal 拆分（缺口5／Arcrun#24）**之後**——Portal 這個獨立頁存在了才有殼可包；列 rag-wave1 T10，不在第一波首批。
- **歸屬**：[→Arcrun]（Portal 是框架面）；Mira console 同理要 PWA 化，屬框架件（見頂層 project_vm_console_pwa）。

## 實體
- **PWA**——Progressive Web App：web 頁透過 manifest＋service worker 取得可安裝、standalone、離線殼能力的標準。
- **搜尋 Portal**——員工面的獨立查詢介面（登入＋三模式查詢＋溯源），rag-wave1 交辦 Arcrun#24 拆分中。

## 關聯
### 內文知識關係（內文實體間；端點＝上方 `## 實體` 正規名，一字不差）
- 搜尋 Portal >> 包裝成 >> PWA
### 卡片關係（卡對卡）
- [[Portal PWA：手機查知識庫的體驗]] >> 依賴 >> [[Console 拆分：搜尋 Portal 與 Admin Console]]
- [[Portal PWA：手機查知識庫的體驗]] >> 補充 >> [[客戶介面極簡三件套]]
