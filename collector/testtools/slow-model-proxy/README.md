# 慢模型代理（stage 測試用）

inkstone/arcrun-rag#458 客戶檔回放的第二半：讓小幫手在真 Windows 上重現「客戶的模型很慢」。

已部署在 youlin stage：`https://arcrun-slow-model-proxy.arcrun-yuga3bse.workers.dev`
- 其他請求原樣轉給 stage（service binding `UP` → arcrun-cypher-executor）；只有 `/portal/daemon/extract` 會被拖到 N 秒才回。
- 預設 300 秒；網址加 `/s/<秒數>` 改，例如 `https://…workers.dev/s/120`。
- 等待期間每 15 秒送一個空白（合法 JSON 前導空白），避免連線被當閒置切掉。實測：拖 130 秒（超過 100 秒）照常答完。
- `GET /__hits`：最近的萃取請求（拖了幾秒、有沒有被小幫手提早掛斷）。⚠️ 記憶體內，換 isolate 會清空，只當參考。

重新部署：`CLOUDFLARE_API_TOKEN=<youlin> CLOUDFLARE_ACCOUNT_ID=<youlin> npx wrangler@4 deploy`（只准部署到 stage／youlin）。
