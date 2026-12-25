# 架構決策摘要

> 遇到設計判斷時查這裡。
> 完整脈絡在 system-dev/docs/2-architecture/decisions/。

---

---

## 安裝器的職責邊界：架起來→給網址→結束 — 2026-07-28
**結論**：**安裝完成頁只給網址**。建帳號／下載小幫手／接下來做什麼**全部在 portal 做**。
**原因**：leo 原話「安裝到顯示連結就完畢了」。安裝器是**一次性**的、portal 是**常駐**的——
把「之後還要做的事」放一次性頁面，使用者關掉就再也找不到；放 portal 才會在他需要時就在那裡。
**踩過的坑**：07-28 我在完成頁加了「下載同步小幫手」卡（t76）＝加錯地方，
而 leo 前一天就說過那頁不該有這些 ⇒ 同一處來回改。
**詳細**：頂層 `system-dev/docs/4-guides/install-flow-map.md`

## 安裝前的頁面不列前置條件 — 2026-07-28
**結論**：不要在使用者動手前列「你需要準備 A、B」。
**原因**：leo 原話「自動會做不用寫增加負擔」「多一行字讓它想啊我要去準備，**根本在趕人**」。
缺什麼流程裡會自然引導（沒 CF 帳號時授權頁自己會請他註冊）。
**判準**：動手前的清單❌／**卡住當下**的引導✅（例：辨識碼填錯時才出現的索取說明保留）。

## installer 有兩個 worker，改錯＝白做 — 2026-07-28
**結論**：`install.arcrun.dev` 的真身是 **`installer/oauth-prototype/worker.js`**
（worker 名 `arcrun-installer`，uncle6 帳號）；
另一個 `installer/src/index.js`（worker 名 `arcrun-rag-installer`）**不是線上那個**。
**判別法**：`curl https://install.arcrun.dev/ | grep "Arcrun 知識庫"` 有命中＝oauth-prototype 那份。
**原因**：07-28 我一度去改 `src/index.js`，查線上特徵字才發現改錯檔。

## OAuth client_id 綁帳號，搬家要一起改 — 2026-07-28
**結論**：`worker.js` 的 `OAUTH_CLIENT_ID` **必須與 installer 所在帳號註冊的 client 一致**。
現值＝uncle6 的 `79b44eac75163a82c47bbcfe31c44359`。
**原因**：07-27 把 installer 從 youlin 搬到 uncle6，**這行沒跟著換**（還是 youlin 時代的
`a314ca87…`）⇒ 授權頁噴 `redirect_uri does not match…` ⇒ **整條安裝流程斷、沒人裝得起來**。
⚠️ **這類值不像 binding 會在部署時報錯**——`wrangler deploy` 一路綠燈，要等真人走到那步才炸。
**搬家清單**：`client_id`／`redirect_uri` 註冊值／`account_id`／KV id／bundle base／custom domain。

格式：
## [主題] — [YYYY-MM-DD]
**結論**：[一句話]
**原因**：[簡短說明]
**詳細**：system-dev/docs/2-architecture/decisions/[對應檔案]
