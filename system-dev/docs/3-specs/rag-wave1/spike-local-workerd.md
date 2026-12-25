# Spike 報告：地端 workerd+SQLite 最小環（rag-wave1 P1）

> 歸屬：[本repo] arcrun-rag｜對應任務板 `tasks.md` 的 **P1 地端 spike**（plan §3.2.1）
> 性質：**時間盒 spike**，目標＝驗「kbdb+cypher 能不能在無 Cloudflare 帳號的地端（workerd+本地 SQLite/KV）跑起最小環」。
> 執行：2026-07-08 [cloud-worker]，雲端 sandbox（node v22 / wrangler 4.107 / miniflare `--local`）。

## 結論一句話

**地端引擎層可行——已證。** kbdb（D1→本地 SQLite）與 cypher-executor（KV→miniflare 本地）**兩個引擎 worker 都在完全離線、無 CF 帳號的 sandbox 內乾淨啟動**，kbdb 完成「機械 ingest→keyword 查詢→SQLite 磁碟落地」端到端。三模式中 **keyword 完全打通**、**semantic 誠實降級（缺 Ollama/embed）**、**graph 卡在 triplet 是 separate repo（地端要另佈）**。

## 做了什麼（可重現）

環境：`git clone Leo/Arcrun`，node 22 + wrangler 4.107，全程 `wrangler dev --local`（workerd + miniflare，無需登入、無需 CF 帳號）。

### 1. kbdb 起地端（D1 → 本地 SQLite）

```bash
cd Arcrun/kbdb && npm install
# 本地套 D1 migrations（寫進 .wrangler/state 的 SQLite，非遠端）
npx wrangler d1 migrations apply arcrun-kbdb --local
npx wrangler dev --local --port 8811 --ip 127.0.0.1 &
```

證據：

```
$ npx wrangler d1 migrations apply arcrun-kbdb --local
🚣 15 commands executed successfully.   # 0001_base.sql ✅
🚣 3 commands executed successfully.    # 0002_credentials.sql ✅

$ curl -s http://127.0.0.1:8811/health
{"ok":true}
$ curl -s http://127.0.0.1:8811/
{"service":"arcrun-kbdb","tier":"base","status":"ok"}
```

> 啟動時 `Unable to fetch the Request.cf object`／`Request was cancelled` 是 workerd 嘗試抓 CF 邊緣 metadata（sandbox 無外網）的**無害 fallback**，不影響服務（health 回 200 即證）。地端無外網本就吃這條 fallback，是預期行為。

### 2. 機械 ingest（4 筆，模擬批量匯入最小環）

```bash
curl -s -X POST http://127.0.0.1:8811/entries -H 'Content-Type: application/json' \
  -d '{"entry_type":"doc","owner_id":"spike","content":"地端版用 workerd＋SQLite＋Ollama…"}'
# → HTTP 200 ×4
```

### 3. keyword 模式（D1 LIKE，base 永遠可用）— ✅ 完全打通

```
$ curl -s 'http://127.0.0.1:8811/entries/search?q=地端&owner_id=spike&mode=keyword'
{"success":true,"count":1,"mode":"keyword",
 "entries":[{"content":"地端版用 workerd＋SQLite＋Ollama，換源＝換 recipe 不換引擎",...}]}

$ curl -s 'http://127.0.0.1:8811/entries/search?q=RAG&owner_id=spike&mode=keyword'
{"success":true,"count":1,"mode":"keyword",
 "entries":[{"content":"企業 RAG 第一波＝客戶自己的 Cloudflare 帳號跑一座知識庫",...}]}
```

### 4. SQLite 磁碟落地確認（「workerd+SQLite 地端」的具體證據）

```
$ find .wrangler/state -name '*.sqlite'
.wrangler/state/v3/d1/miniflare-D1DatabaseObject/dcd24537….sqlite   # ← 資料真的在本地 SQLite 檔

$ npx wrangler d1 execute arcrun-kbdb --local --json \
    --command "SELECT entry_type, content FROM entries ORDER BY created_at"
[{"results":[
  {"entry_type":"doc","content":"Arcrun 是可組裝的 workflow 引擎，核心是 KBDB 萬用表"},
  {"entry_type":"doc","content":"企業 RAG 第一波＝客戶自己的 Cloudflare 帳號跑一座知識庫"},
  {"entry_type":"doc","content":"地端版用 workerd＋SQLite＋Ollama，換源＝換 recipe 不換引擎"},
  {"entry_type":"note","content":"content-pipeline 多出口引擎：blog／FB／YT 腳本／課綱"}
],"success":true}]
```

### 5. cypher-executor 起地端（KV → miniflare 本地）

```bash
cd Arcrun/cypher-executor && npm install --legacy-peer-deps   # zod3/zod4 peer 衝突，spike 用 legacy 繞
npx wrangler dev --local --port 8822 --ip 127.0.0.1 &
```

證據：

```
$ curl -s http://127.0.0.1:8822/health
{"ok":true}
$ curl -s http://127.0.0.1:8822/
{"service":"arcrun-cypher-executor","version":"1.0.0","status":"ok"}
```

> 7 個 KV namespace（EXEC_CONTEXT/WEBHOOKS/CREDENTIALS_KV/RECIPES/…）由 miniflare 自動在本地起，無需真 KV。完整 workflow 執行器（cypher DSL／webhooks／recipes／console）全在地端載入成功。

## 三模式最小環：狀態與缺口（誠實盤點）

| 模式 | 地端狀態 | 依賴 | 缺口／地端替代 |
|---|---|---|---|
| **keyword** | ✅ 端到端打通 | 只需 D1（本地 SQLite） | 無缺口，free-tier 友善，地端零外部依賴 |
| **semantic** | ⚠️ 誠實降級 | 需 embed 模組＝Vectorize+AI binding | miniflare **不模擬 Workers AI/Vectorize**。base 偵測無 binding → `embedEnabled()` 回 false → **自動降級 keyword 並回 `capability_hint`**（見下）。地端正式化＝以 **Ollama** 產 embedding + 本地向量索引替代 Vectorize/AI（plan 地端版三件套 workerd+SQLite+**Ollama** 的 Ollama 即補這格） |
| **graph** | ⚠️ 引擎起、資料源缺 | cypher-executor（已起）+ **triplet worker** + seeded recipe/workflow | `kbdb/wrangler.toml` 明載 **triplet is a separate repo**，不在 Arcrun 主 repo。地端 graph＝需另佈 triplet worker；T5-graph 的 `graph-neighbors.yaml` 走 http_request 打 triplet API（雲端該路徑撞 CF 1042／Arcrun#38，**地端同 host 反而不踩跨/同 zone 那套**，值得地端回歸驗一次） |

semantic 降級的誠實回應（實測，非設計臆測）：

```
$ curl -s 'http://127.0.0.1:8811/entries/search?q=引擎&owner_id=spike&mode=semantic'
{"success":true,"mode":"keyword","requested_mode":"semantic",
 "capability_hint":"語義查詢需先開 vectorize（embed 模組）…本次已降級關鍵字搜尋。", ...}
```

## 撞到的牆（時間盒轉向點）

1. **semantic/graph 的地端「最小環」需外掛非 Arcrun 主 repo 的件**（Ollama、triplet repo）——超出「起 kbdb+cypher 最小環」這個 spike 的時間盒範圍，本輪誠實停在「引擎層地端可行＋keyword 打通＋兩缺口定位清楚」。
2. cypher-executor `npm install` 有 zod3/zod4 peer 衝突，`--legacy-peer-deps` 可繞；地端安裝器（T6）要記這個坑。
3. sandbox 無外網 → workerd 抓 `Request.cf` fallback（無害）；但也代表 **semantic（Workers AI）與任何打公網的 recipe 在此 sandbox 無法端到端驗**，需本機/地端有 Ollama 的環境續驗。

## 建議（交總管/leo）

- **地端引擎可行性＝已證，可寫進 plan §3.2.1 佐證**：無 CF 帳號、純 workerd+SQLite/KV 起兩引擎 + keyword 端到端。地端版不是紙上設計。
- **下一步地端化的兩個明確工項**（非本 spike 範圍，建議各開任務）：
  1. **semantic 地端＝接 Ollama**：embed 模組加一條 `provider=ollama` 的 recipe（對照 T5-provider 的 gemini recipe），本地產 768 維 embedding + 本地向量索引替代 Vectorize。
  2. **graph 地端＝佈 triplet worker**：把 triplet separate repo 納入地端 compose，並在地端回歸驗 T5-graph 的 neighbors 查詢（雲端卡 1042 的路徑，地端同 host 值得重驗是否天然不踩）。
- 本 spike **只碰 leo21c 之外的本地 sandbox，零部署、零觸碰任何 CF 帳號**（uncle6 `58309b`／leo21c `51a01b` 皆未動）。

---

### 附：一鍵重現（copy-paste）

```bash
git clone <Arcrun> && cd Arcrun
# kbdb
( cd kbdb && npm install \
  && npx wrangler d1 migrations apply arcrun-kbdb --local \
  && npx wrangler dev --local --port 8811 & )
# cypher
( cd cypher-executor && npm install --legacy-peer-deps \
  && npx wrangler dev --local --port 8822 & )
# 驗
curl -s localhost:8811/health && curl -s localhost:8822/health
curl -s -X POST localhost:8811/entries -H 'Content-Type: application/json' \
  -d '{"entry_type":"doc","owner_id":"spike","content":"地端測試"}'
curl -s 'localhost:8811/entries/search?q=地端&owner_id=spike&mode=keyword'
```
