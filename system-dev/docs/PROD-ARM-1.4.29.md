# 出貨前清單｜1.4.29 推 prod（2026-08-09）

> 這張清單是**從 `ship.mjs` 的實際步驟讀出來的**，不是憑印象列的。
> 用途：leo 在按下 arm 之前，一眼看完「這一按會改變什麼、誰會受影響」。

## 這一按會改變什麼

- **封測者（Oscar、Evan）下次按「立即更新」拿到的東西會變**
  - 安裝器版本：`1.4.24` → `1.4.29`
  - daemon 版本：`v0.18.24` → `v0.18.25`
  - 源碼基準：`Arcrun@466e56b` → `Arcrun@19c82df`
- **他們不按更新就不會變** —— 沒有任何東西會自動推到已裝好的機器上

## 這一按不會改變什麼

- 他們的資料庫、帳號、已同步的檔案 —— 安裝流程沿用原本的，不動資料
- prod 的零件數 —— 本來就是 5 顆，這次仍是 5 顆（stage 已從 24 修回 5，兩邊現在同一組）

## 需要你親自做的一件（我不能代跑）

prod 的 bundle 在 **GitHub**，推它要過 D20 保險：

```bash
cd /Users/youlinhsieh/Documents/tech_projects/InkStoneCo && scripts/github-arm.sh
```

解保險後才跑出貨。**保險是單次的**，用完就關回去。

## 腳本會擋你的地方（擋住＝好事，不是故障）

按執行順序，前六步**都不改任何東西**，純檢查。任何一步不過就停在那裡：

- **preflight** — 對齊目標。打錯目標當場停
- **daemon-check** — bundle 裡的 daemon 版本要等於 changelog 最新已出版本
  - 這一步 08-09 真的擋下過一次假綠：腳本印「✅ 出貨完成」但 daemon 根本沒換
- **parity** — `manifest.core` 的名字集合必須**恰好等於**唯一真相源 `bundle-components.mjs`
  - 多一顆少一顆當場失敗。這是這次新加的，就是為了「stage 24 / prod 5」不再發生
- **version** — 提升路徑不重算版本，改成核對「複製後的內容指紋 == 來源宣告」
  - 不符當場失敗 ⇒ **保證推上 prod 的，就是你在 stage 驗過的那一份**
- **docs-changelog** — 這版沒寫進說明文件就中止（不安靜跳過）

之後才是會改東西的步驟：commit → push（GitHub，要保險）→ pin（換安裝器釘子）→ deploy → docs → purge jsDelivr → verify。

## 為什麼這次可以比上次放心

- 上次「stage = prod」是口頭承諾，沒有機械閘 ⇒ 實際上 prod 的 `promoted_from.sha = ab4ef01`，
  而 stage 的那個 commit 當時是 **24 顆** —— **「提升＝複製」是假的，只是沒人查**
- 這次 `parity` 步驟把兩邊夾在同一份定義上，**假的通不過**

## 出貨後要驗的（用戶視角，不是部署訊息）

- 開瀏覽器看 `install.arcrun.dev`，按鈕字樣要是 `1.4.29`（不是 curl，要看畫面）
- `install.arcrun.dev/api/latest` 回的 release / daemon / pin 三個值對得上
- jsDelivr `@main` 已收斂到新 sha（purge 步驟會驗，但自己再看一眼）
- 👤 請 Oscar 或 Evan 其中一個按一次「立即更新」，回報有沒有裝成功
  —— **這一步只有你能做，而且沒有它就不算 ✅**
