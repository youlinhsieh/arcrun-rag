# 實例留一把最小權限的常駐 CF token — Architecture Decision Record

> 日期：2026-10-10
> 狀態：已採納（取代 2026-10-06 的 arcrun-rag#238 裁決 B）
> 影響範圍：安裝器（`installer/oauth-prototype/worker.js` `ensureInstanceSecretsToken`）、cypher-executor 金鑰／帳密寫入、uncle6 OAuth client 79b44eac 的 scope

---

## 背景

金鑰與帳密只能存在實例的 Workers Secrets（Arcrun#98 c11136）。寫 Workers Secrets 需要 Cloudflare API 權限。

2026-10-06 為了解決學員改不了密碼（arcrun-rag#238），leo 選了**裁決 B：實例不留常駐 CF token**。做法是改密碼時導到安裝站重新授權一次，換一次性授權碼。之後金鑰管理（Arcrun#246）沿用同一條路，結果是每次新增、改、刪金鑰都要跳一次 Cloudflare 授權。2026-10-09 曾改成「授權一次管 30 分鐘」（Arcrun#246 c18457、c18461）。

leo 在 youlin stage 實測 1.4.92 時，遇到一頁連跳兩次授權（Arcrun#246 c18493）：
> 「我要求不要任何的補授權，是不是沒有在安裝零件時取得授權？沒看過進到網頁還跳出去獲取授權的」

## 決定

**安裝或更新時，安裝器用用戶的 CF OAuth 授權，替實例建一把只有 Workers Scripts Write、只限本帳號的 Account API Token，種成 cypher 的 `CF_SECRETS_API_TOKEN`。每次更新都輪替：建新的、刪舊的。之後改金鑰、改密碼都不再補授權。**

- leo 2026-10-10 00:45 原話（Arcrun#246 c18500）：取消 #238 裁決 B，實例可以留常駐 CF 授權。
- 總管裁定做法（c18505），偵察依據見 c18504。
- 安裝器 1.0.49 起實作，1.0.49 於 10-10 02:50 上 prod（c18540）。leo 在 youlin 實測增刪金鑰不跳授權（c18539）。

## 原因

- 金鑰管理是日常操作，每次都跳出去授權，用戶會以為壞了。leo 的標準是「不要任何的補授權」。
- 把權限壓到最小：只有 Workers Scripts Write、只限本帳號。每次更新輪替並刪掉舊的，外洩時能影響的範圍和時間都有限。
- Token 只存在用戶自己帳號的 Workers Secrets 裡，我們看不到，AI 也拿不到值（D36）。

## 放棄的選項

| 選項 | 放棄原因 |
|------|---------|
| 維持 #238 裁決 B（一次性授權碼，每次寫都補授權） | 違反 leo「不要任何的補授權」 |
| 授權一次管 30 分鐘（c18461） | 仍然會跳授權，只是次數少一點 |
| 存 OAuth refresh token | 並發換發會讓舊的作廢；權限也比需要的大（c18505） |
| 把金鑰改存 KBDB 加密 | 與 Arcrun#98 c11136「帳密只准住 Workers Secrets」衝突，而且已經沒必要（c18500） |

## 影響與後續

- uncle6 的 OAuth client（79b44eac）必須登記 `account-api-tokens.write`。這一項在 CF 授權頁屬於 **Sensitive scopes，開關預設是關的**。用戶沒打開就按 Authorize，裝完照樣要補授權。安裝頁的提示已排隊：Arcrun#246 c18569；安裝文章已補一頁說明為什麼要勾（content-pipeline#10）。
- 已經裝好的實例要走一次 install.arcrun.dev 的更新，才會種下 token。10-10 geek6688、leo21c 已更新。
- arcrun-rag `system-dev/wiki/status.md` 檔頭記的 #238「導去安裝站重新授權」是被取代的舊做法。
