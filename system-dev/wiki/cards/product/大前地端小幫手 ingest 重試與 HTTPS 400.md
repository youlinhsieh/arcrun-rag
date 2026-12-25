---
tags: [大前, 地端, 小幫手, ingest, HTTPS, HTTP400, 檢修孔]
---
# 大前地端小幫手 ingest 重試與 HTTPS 400

**2026-12-02｜狀態：本地可重現，Windows 測試版已建置，待大前現場驗證。**

小魏回報「0-系統入口」8 份處理中，可見文件持續重試。提示為「本地萃取失敗：雲端萃取失敗（HTTP 400）：Client sent an HTTP request to an HTTPS server.」。另有文字亂碼回報，兩者關係未確認。

## 為何提供 HTTPS 仍可能失敗

配對入口和送文件用的網址可能不同。小幫手可從 Portal 的 config.js 找到 apiBase；登入後會保存伺服器回傳的 cypher_url，再加上 /portal/daemon/extract 送件。伺服器取請求的 origin。若代理在前端終止 TLS，後端看見 HTTP，就可能回傳 HTTP。舊版對回送位址的修正只換主機，會保留原協定和埠。本地測試重現同句 400，大前當次實際端點仍缺診斷資料。

11 月 26 日已經由 Ziti 開到大前的 HTTPS Portal 登入頁。當時 onprem.6 的真 Lemonade 萃取驗收是在我們的隔離 Docker 網路，Lemonade 用 HTTP；客戶端升版及其 HTTPS 萃取路徑待驗。[現場紀錄與實驗室驗收（Arcrun #526，第 7、10 則）](https://arcrun-cypher-executor.leo21c.workers.dev/inkstone/Arcrun/issues/526) · [私有雲配對與資料夾路由（arcrun-rag #335）](https://arcrun-cypher-executor.leo21c.workers.dev/inkstone/arcrun-rag/issues/335)

## 哪一版做了什麼

小幫手分支 `fix/onprem-extract-https`，提交 `a43e49c79006b8f54c5e7de4d1369e914a47e649`。測試檔 `Arcrun-win-x64-0.18.127-rc.1.exe`。HTTPS 成功配對後，對同主機或回送位址回傳的 HTTP 保留已驗證的 HTTPS API。舊帳號若明列 443 或 8443，啟動時用無帳密探測核對指定 400 訊息及有效 TLS 憑證，兩者成立才改存 HTTPS。已測原資料夾保留、正常 HTTP 維持原設定。桌面 Go 測試已過，已核對 Windows x64 成品的提交與版號，未在 Windows 真機或大前實例執行。上列為候選版，正式頻道發布與客戶收件皆未確認。

## 如何接續

1. 客戶退出舊小幫手、啟動測試版，觀察原批次是否開始完成。保留配對與資料夾，才驗得到舊設定升級。
2. 若仍失敗，由左下角「？」→「診斷檔」→「匯出」，取得 arcrun-diagnostics-*.json。先核對 local.daemon_version、accounts[].host、這版新增的 accounts[].api_scheme，再看 cloud_error、失敗分類與時間。舊版只有 host，不能據此推定協定。
3. 若仍記 HTTP，比對資料夾所屬帳號與配對回傳值；若已是 HTTPS，依同一時間比對地端入口及萃取服務日誌，再看送往 Lemonade 的請求。收到現場結果後回填實際版號、恢復份數或仍失敗的環節。

大前允許網管連外更新，一般同仁不用連外。平台更新包、官方更新來源與小幫手修正分別追蹤。[更新需求 #325](https://arcrun-cypher-executor.leo21c.workers.dev/inkstone/InkStoneCo/issues/325) · [平台安裝包 #527](https://arcrun-cypher-executor.leo21c.workers.dev/inkstone/Arcrun/issues/527) · [官方更新來源 #394](https://arcrun-cypher-executor.leo21c.workers.dev/inkstone/arcrun-rag/issues/394)
