# rag-wave1 — 企業雲端版第一波 需求（requirements）

> 上游：`docs/1-vision/rag-product-plan.md`（v1，§-1 三版架構＋兩波 scope）。本 SDD 只覆蓋**第一波＝企業雲端版可賣最小集**；庫級權限、個人空間/發布流、SSO、地端正式化都在第二波，**不在本 SDD**。

## 用戶與角色

- **員工（end user）**：low-code，打網址→登入→查公司知識庫。不看見 Git/wrangler/Arcrun 內部。
- **知識管理員（admin）**：客戶方 1-2 人。管用戶（增刪查改）、看 ingest 狀態、丟檔案進知識資料夾。
- **導入者（leo/總管）**：安裝、首灌、驗收、維護更新。

## User Stories（驗收條件內嵌）

- **US1 查詢**：員工打公司網址，登入後能以關鍵字／語意／圖三模式查公司公用庫，結果附來源溯源。✅=pilot 客戶 20 題 golden questions 命中率達標（門檻與客戶共定）。
- **US2 用戶管理**：admin 能在 Portal 增刪查改用戶（email＋密碼或 Google OAuth2 擇一起步）。✅=新增的用戶能登入查詢；停用的用戶登入被拒且既有 session 失效。
- **US3 內容進入**：員工/admin 把 docx/pdf/pptx/md 丟進「知識資料夾」→ 數分鐘內可被查到；刪檔→該內容標 deprecated 不再命中。✅=實檔端到端（丟檔→查到；刪檔→查不到）。Excel 與圖＝pilot 驗證項，**不在承諾**。
- **US4 AI 查詢（MCP）**：客戶把 MCP URL 掛進自家 AI（claude.ai／其他 client），走 OAuth 後能查公用庫。✅=已有（Arcrun PR#15 已部署驗收），第一波只需按客戶實例重放安裝驗收。
- **US5 一條龍安裝**：導入者在客戶 CF 帳號從零裝完全套（kbdb/cypher/mcp/portal＋Gitea org＋收集端），照驗收清單逐項打勾。✅=一台乾淨環境照安裝文件走完，驗收清單全綠。
- **US6 精耕可換源**：LLM Wiki 精耕與圖萃取跑在客戶選的 provider（預設 Gemini/Gemma via AI Studio，Claude 選配）。✅=同一批測試文件在 Gemini provider 下精耕產出可用（pilot 期與 Claude 同題比對留數據）。

## 邊界（明確不做）

- 不做：庫級權限（財務/機密分庫）、per-user MCP scope、個人筆記/私庫、SSO/AD、地端 runtime、Excel/圖片的品質承諾、SaaS 多租戶。
- 個資最小化：第一波只存 email＋密碼雜湊＋顯示名；無行為分析。

## 依賴

- Arcrun：console/Portal 拆分（含 #21 rebrand）、Portal 多用戶認證——框架級，走 Arcrun issue/PR。
- 已就緒：MCP OAuth（PR#15 已部署）、機械 ingest（km_wiki_ingest_drain）、credential 新機制（CF Secrets）、三模式查詢（07-06 驗通）。
