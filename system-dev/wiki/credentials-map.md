# 憑證地圖（只記名字不記值）

## Microsoft Store（Arcrun daemon 上架）

| 我需要什麼 | 鍵名 | 住在哪 |
|---|---|---|
| Package/Identity/Name | `MS_STORE_ARCRUN_APP_NAME` | **InkStoneCo 頂層 `.env`** |
| Package/Identity/Publisher | `MS_STORE_ARCRUN_APP_PUBLISHER` | 同上 |
| Package/Properties/PublisherDisplayName | `MS_STORE_ARCRUN_APP_PUBLISHER_DISPLAY_NAME` | 同上 |

🔴 **不要再問 leo 要這三個值**（2026-08-06 leo：「**每次都問一次..**」）。
`build-msix.sh` 已經會自己從頂層 `.env` 讀，不必人工帶環境變數；
真要覆寫才用 `IDENTITY_NAME=… PUBLISHER=… PUBLISHER_DISPLAY=… ./build-msix.sh`。

**這條的教訓比這三個值本身重要**：`credentials-map.md` 存在的唯一理由就是
「**先查表，再說我沒有**」。我這次跳過查表直接開口問，等於把這張表作廢。
