# 大前地端：知識庫搬進公司 server＋n8n 改查它（現場照做一頁）

> 票：`inkstone/arcrun-rag#339`（server 安裝包＝`inkstone/Arcrun#409`，里程碑 80）。2026-11-14。
> 來源實查：大前那一庫在 **geek6688** 帳號（不是 leo21c）：ns `ckxt8yr9`、D1 `arcrun-rag-ckxt8yr9-db`（`604e2064-5644-4c47-a7b0-9595c72bab77`）、Vectorize `arcrun-kbdb-embed-m3`（1024 維）。出處見票 c1794633874670077。

## 一、搬移（兩條指令；腳本 `scripts/onprem/onprem-migrate-kb.sh`）

### A. 做快照（在能連 Cloudflare 的機器上；現場不需要重做，快照資料夾帶去就行）

```sh
CLOUDFLARE_API_TOKEN=<只要 D1 讀＋Vectorize 讀> scripts/onprem/onprem-migrate-kb.sh export --out ./snap \
  --account fc9490d505384708d0eb621f11c240b4 --d1 604e2064-5644-4c47-a7b0-9595c72bab77 \
  --vectorize arcrun-kbdb-embed-m3 --tenant ckxt8yr9 --arcrun-dir <Arcrun 工作目錄，已 pnpm i>
```

做了什麼：D1 → SQLite（Arcrun#271 `kbdb-copy`，只讀來源）→ 拿掉 geek 自己的營運資料（執行紀錄 226,900 列、金鑰目錄 1 列、portal 登入資料 503 列，共 227,404 列；**知識卡、三元組、workflow、templates 一列不動**）→ Vectorize 19,361 向量 → `sqlite-vec` 檔 → `MANIFEST.json`（筆數、各類型數、sha256）。

### B. 在大前 server 上匯入（現場跑這條）

```sh
# 1) 起容器：ARCRUN_TENANT 一定要等於快照的 tenant（ckxt8yr9），否則查不到卡；先不要走精靈
docker run -d --name arcrun -e ARCRUN_TENANT=ckxt8yr9 -p 8080:8080 -p 8081:8081 -v arcrun-data:/data arcrun-private-cloud
# 2) 匯入（驗快照 sha256 → 換進 /data → 重開 → 對 MANIFEST 驗筆數）
scripts/onprem/onprem-migrate-kb.sh import --snapshot ./snap --container arcrun
# 3) 瀏覽器開 http://<server>:8080 走精靈，管理員自己設
```

- 已經走完精靈的容器：腳本會拒絕；要重來加 `--wipe`（整個換掉知識庫檔，管理員要重建）。**匯入要在精靈之前**，因為匯入是整檔換入。
- 可重跑：同一個快照再跑一次，結果相同。
- 檔案放在 `/data`（`kbdb.sqlite`、`vectors.sqlite`）；備份＝備份整個 `/data`。

## 二、n8n 要改的地方（KEN-CHATBOT／業務 BOM 助理；n8n 在 `n8n.kencnc.com:5678`，要 Ziti 才連得到 → 現場做）

2026-10-18 讀回的工作流只有 **一個節點** 指向 geek：**MCP Client（接在 AI Agent 底下的 Tool）**。其他節點（Webhook／When chat message received、AI Agent、Ollama Chat Model、Simple Memory、`KEN_SYSTEM_PROMPT_VERSIONS` 資料表）都不用動。
（我沒有 n8n 的登入，這是依 10-18 的讀回；現場改完後在 n8n 搜尋 `workers.dev`，確認沒有第二處。）

| 節點 | 欄位 | 現在（雲端） | 改成（地端） |
|---|---|---|---|
| MCP Client Tool | Endpoint | `https://arcrun-mcp.arcrun-fc9490d5.workers.dev/mcp` | `http://<server 內網位址>:8081/mcp`（精靈完成頁也印這個網址） |
| MCP Client Tool | Authentication / Credential | 憑證名 `AR-Geek-Tutorial`（Header Auth，`Authorization: Bearer …`） | **新建**憑證，名字 `ARCRUN-OnPrem-MCP`（同樣 Header Auth：Name＝`Authorization`，Value＝`Bearer ` 加地端 MCP 金鑰）；節點改選它 |
| MCP Client Tool | Tools to Include | （上線版 10-18 是全開） | **Selected**：業務助理只勾 `kbdb_get_index`、`kbdb_get_card`；客服機器人加勾 `kbdb_search` |

- **金鑰**：n8n 裡只出現憑證**名字**；真身只在建憑證那一刻從 server 讀一次貼進 n8n 憑證欄，不貼進對話、文件、工作流：
  `docker exec arcrun node -e "console.log(require('/data/secrets/secrets.json').mcp_token)"`
- **網路**：n8n 那台要連得到 server 的 8081（防火牆放行；n8n 若在 docker 裡，不能寫 `localhost`，要寫 server 的內網 IP 或主機名）。
- **System Message／prompt 不用改**：庫名 `lib_473ed4`、`lib_1e221c`、`error_codes` 與卡名原樣搬過來。
- **現場驗收**（server 上，不印金鑰）：
  ```sh
  T=$(docker exec arcrun node -e "console.log(require('/data/secrets/secrets.json').mcp_token)")
  curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:8081/mcp \
    -H "Authorization: Bearer $T" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'   # 要 200
  ```
  再在 n8n 聊天問 10-19 驗收題（見 `system-dev/docs/6-user/2026-10-19-大前驗收題與答案.md`），對照正解。錯的金鑰回 401。

## 三、已知差異（跟雲端比）

- **卡片的 `location`（原文實體路徑，例如 leo 的 Mac 路徑）在地端是 `null`**：它來自 geek 的 portal 登記資料，屬於上面拿掉的 503 列。卡片內容、卡名、出處行不受影響；「原文在哪」這類問題，地端要等大前自己的小幫手登記庫之後才有。
- 向量：快照帶了 19,361 筆，但私有雲只有在精靈選了 Ollama 語意搜尋才會啟動向量服務；n8n 業務助理只用 `get_index`／`get_card`，不依賴它。
- 精靈要 server 內網可達的 Ollama 才能開語意搜尋（模型 bge-m3）；不開也能用關鍵字。
