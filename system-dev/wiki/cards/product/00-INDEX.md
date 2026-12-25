# 企業 RAG 產品規劃

> 桶子索引（容器：只連不重寫）。來源主文件：`docs/1-vision/rag-product-plan.md`（草案 v1，2026-07-07）＋第一波 SDD `system-dev/docs/3-specs/rag-wave1/`（tasks.md 是第一波唯一進度真相源）。

## 定位與 scope
- [[三版架構定案（個人版／企業雲端版／企業地端版）]] — 三版差異表與兩波功能切分
- [[不做 SaaS：產品化 self-hosted 佈建]] — 最重要的定位判斷＋收入結構
- [[客戶介面極簡三件套]] — 客戶只看到知識資料夾／查詢 Portal／MCP 端點

## 產品邊界
- [[Console 拆分：搜尋 Portal 與 Admin Console]] — 產品邊界就是這一刀
- [[個人筆記與公司庫 v1 硬切割]] — 治理雷區的切法＋第二波發布流
- [[三條界線：包依賴、讀寫分界、market 範圍]] — 什麼放哪：讀→market workflow、寫留引擎、零件永不進 market（rag-wave1 design §0）
- [[Portal PWA：手機查知識庫的體驗]] — 既有 web 頁加 manifest＋SW 一層，時機在 Portal 拆分後（缺口12/T10）

## 工程與架構
- [[用到憑證的節點要寫在被觸發的那張圖上]] — 父子工作流會繞過匿名擋（Arcrun#771）
- [[大前地端小幫手 ingest 重試與 HTTPS 400]] — 配對、舊帳號修復與檢修孔判讀
- [[知識庫自動生長鏈路]] — collector→Gitea→ingest→KBDB→查詢面五層，事件驅動零手動；含 G11 自動精耕、G9 刪檔下架
- [[原稿段落向量層（敘述類先切段不先萃卡）]] — 敘述類新檔切段進 source_passage、不萃卡（#296，ADR #275）；卡在 Arcrun#356
- [[轉檔 adapter：Markitdown 在收集端]] — 混合格式處理，核心管線零改動
- [[地端 spike：workerd＋SQLite＋Ollama]] — 誠實評估、四面牆、驗收標準
- [[LLM provider 可換源：換 recipe 不是換引擎]] — Gemini/Gemma 預設、Claude 選配

## 交付與安裝
- [[產品包能力對照與誠實限制]] — T6 包 vs leo 實例 13 項能力對照、本機妥協清單、誠實限制（2026-07-13 落地重驗）
- [[小幫手裡的外部連結交給系統瀏覽器開]] — webview 吞 target=_blank；走橋的 open-url（#463）
- [[立即更新背景接力：接續進度與怎麼查卡住]] — 分段接力怎麼接、為什麼以前要按兩次、卡住時不用 ADMIN_LOG_KEY 怎麼查（#408）
- 操作手冊（逐字照抄的正式文件，不改寫，指針）：本機測試 `docs/manual/local-test-guide.md`（AI 一條龍入口在開頭）／產品安裝 `docs/manual/product-install-guide.md`／面向導入者的總覽 `install.md`

## 路線圖
- [[產品化缺口清單與分期（Phase 0–3）]] — 11 個缺口、四期、風險清單
