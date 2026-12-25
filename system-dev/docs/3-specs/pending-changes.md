# Pending Changes — **已廢除，這裡只剩索引**

> 🔴 **不要寫這個檔。** 規格層變更一律開 Gitea 票，不再寫 proposal 進檔案。
>
> **leo 2026-08-19 廢除它，原話：**
> 「那種形式根本難以回覆，每個都長篇大論也不易閱讀，**而且寫入後不會提醒**，
> 　如果要寫入 pending changes，一律改用票，這個檔案廢除，
> 　可以改成一張 index 指向票號及連結。」

## 新規則

**規格層變更 → 開一張票**，掛 `Human` ＋ 指派 `Leo` ＋ `s/triage`，標題用
`👤 裁決題：<一句話>`，內文只要三段：**要你裁的**／**怎麼回**／**誠實標記**。
寫完就停下等 leo 回覆——**「停下等 confirm」這條沒有變，變的只是它住在哪裡**。

🔴 **不准把提案正文貼進票裡當長篇大論**。長脈絡寫 wiki，票上只留決策題與連結。

機械閘：頂層 `InkStoneCo/.claude/hooks/pending-changes-retired.sh`（Write/Edit 指向本路徑 ⇒ exit 2）。

## 索引：本檔原有的未裁決提案現在住哪裡

原文全文保存在 [`archive/pending-changes-archive-20260819.md`](archive/pending-changes-archive-20260819.md)（只讀不改；「已裁決」段也在裡面）。

| 原提案 | 票 |
|---|---|
| P12 B2 品質標準補「內容有沒有落地」（08-16） | [`arcrun-rag#125`](https://git.uncle6.me/inkstone/arcrun-rag/issues/125) |
| P11 重裝/遷移到已有資料的帳號（08-10） | [`arcrun-rag#52`](https://git.uncle6.me/inkstone/arcrun-rag/issues/52)（併入既有票） |
| P2 萃取模型可切換（08-07） | [`arcrun-rag#58`](https://git.uncle6.me/inkstone/arcrun-rag/issues/58)（併入既有票） |
| P3 Portal 問答改真 chatbot（08-07） | [`arcrun-rag#126`](https://git.uncle6.me/inkstone/arcrun-rag/issues/126) |
| P4 進站 welcome 儀式（08-07） | [`arcrun-rag#127`](https://git.uncle6.me/inkstone/arcrun-rag/issues/127) |
| P5 檢修孔（08-07） | [`arcrun-rag#128`](https://git.uncle6.me/inkstone/arcrun-rag/issues/128) |
| P6 閉環量測（08-07） | [`arcrun-rag#129`](https://git.uncle6.me/inkstone/arcrun-rag/issues/129) |
| P7 執行紀錄＝稽核資料（08-07） | [`arcrun-rag#130`](https://git.uncle6.me/inkstone/arcrun-rag/issues/130) |
| P8 短板齊平（08-07） | [`arcrun-rag#131`](https://git.uncle6.me/inkstone/arcrun-rag/issues/131) |
| P9 物理隔離 KBDB（08-07） | [`arcrun-rag#132`](https://git.uncle6.me/inkstone/arcrun-rag/issues/132) |
| P10 stage 與 prod 真正分離（08-07） | [`arcrun-rag#133`](https://git.uncle6.me/inkstone/arcrun-rag/issues/133) |
| P1 Windows 交付形態（07-27） | [`arcrun-rag#117`](https://git.uncle6.me/inkstone/arcrun-rag/issues/117)（併入既有票） |

## 待裁決的活清單（不要在這裡手維護）

撈這個查詢就是全部：
`https://git.uncle6.me/inkstone/arcrun-rag/issues?labels=Human&state=open`
