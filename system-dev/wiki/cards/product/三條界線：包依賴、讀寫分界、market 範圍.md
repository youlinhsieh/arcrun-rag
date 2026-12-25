---
tags: [架構, 決策, 架構設計]
gloss: rag-wave1 定下的三條歸屬界線——包拉引擎零件當依賴不改、Graph 讀與 Ingest 落地為 market workflow 而 KBDB 寫入留引擎、market 只流通資料庫內容而零件永不進 market。
---
# 三條界線：包依賴、讀寫分界、market 範圍

← [[product/00-INDEX]]

**來源**：`system-dev/docs/3-specs/rag-wave1/design.md` §0（2026-07-07 leo 定）
**最後更新**：2026-07-08

## 摘要
arcrun-rag 這個產品＝一個「包」：拉 Arcrun 引擎＋零件當依賴（不改），加自己的 collector／workflows／install；三條界線界定「什麼放哪」，其中界線 B（讀寫分界）是最關鍵的一刀。

## 重點
- **界線 A（包 vs 依賴）**：拉進來的是「引擎＋零件」不是「插件」——Arcrun 引擎（cypher-executor/kbdb/mcp）＋21 內建零件＋code 零件都是依賴、不改；本包自己的只有 `collector/`、`workflows/`、`install/`、`acceptance/`。
- **界線 B（讀寫分界，★最關鍵）**：「Graph/Ingest 變 workflow」只成立一半，按讀/寫拆——**Ingest**（本來就是 arcrun-native workflow）與 **Graph 讀**（neighbors/traverse，#28 證明 code 零件 BFS＋http_request＋同步 `/q` trigger 可行）→ market workflow；**KBDB/Graph 寫入與底層存取**（三元組落庫、embed、D1）→ 留引擎，因為它就是 API-as-Wall（D6）那面牆本身。誤把底層存取搬進 workflow＝撞「workflow 不能碰 D1」鐵律，白繞。
- kbdb-graph-plugin 的歸宿：從「要安裝的插件」→「market 裡的一組 workflow＋recipe」——這才是「不用當插件」的真正意思。
- **界線 C（market 範圍）**：market（Arcrun#27 artifact-sharing）＝資料庫內容的分享——workflow、recipe、template 這些「資料庫就能完成的開發物」走 publish→拉回→更新；**零件（含 code 零件）永不進 market 傳輸**，走 arcrun-components 的 PR 人審（D29）。
- 一句話鐵律：market 賣的是「**怎麼用這面牆**」的配方，**牆本身（KBDB 引擎）不進 market**。

## 實體
- **Graph 讀**——neighbors/traverse 圖查詢能力，用 code 零件 BFS＋http_request＋同步 `/q` trigger 即可實現，不需引擎級插件。
- **Ingest**——機械解析→寫入的內容進庫流程，現役 km_wiki_ingest_drain，本來就是 arcrun-native workflow。
- **market workflow**——透過 KBDB API 使用引擎的配方（workflow＋recipe＋template），可在 artifact-sharing market 流通。
- **KBDB 引擎**——API-as-Wall 那面牆本身：三元組落庫、embed、D1 底層存取，永遠留在引擎層。
- **artifact-sharing market**——Arcrun#27 定義的資料庫內容分享機制（publish→拉回→更新，都是 KBDB 內修改）。
- **零件**——arcrun 的執行單元（含 code 零件），品質靠 arcrun-components PR 人審把關。

## 關聯
### 內文知識關係（內文實體間；端點＝上方 `## 實體` 正規名，一字不差）
- Graph 讀 >> 落地為 >> market workflow
- Ingest >> 落地為 >> market workflow
- market workflow >> 透過 API 使用 >> KBDB 引擎
- market workflow >> 流通於 >> artifact-sharing market
- KBDB 引擎 >> 不進入 >> artifact-sharing market
- 零件 >> 不進入 >> artifact-sharing market
### 卡片關係（卡對卡）
- [[三條界線：包依賴、讀寫分界、market 範圍]] >> 細化 >> [[產品化缺口清單與分期（Phase 0–3）]]
- [[三條界線：包依賴、讀寫分界、market 範圍]] >> 呼應 >> [[LLM provider 可換源：換 recipe 不是換引擎]]
