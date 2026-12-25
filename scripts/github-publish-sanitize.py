#!/usr/bin/env python3
"""公開 mirror 內容守門（publish-github.sh 步驟 3.5 呼叫）。

2026-08-08 改寫。原本這支是「遮蔽器」：客戶指南裡寫著共用示範站的網址＋帳密，
publish 時把帳密那行換成「隨封測邀請提供」。

那個共用示範站（`rag-demo.arcrun.dev`，uncle6 帳號）已退場，指南也改成
「連你自己的實例」——所以這支不再需要遮蔽任何東西，改當**機械閘**：

  只要匯出樹裡還有人把「已退場的示範站網址」「明文帳密」，或「叫讀者去 clone 我們
  自架的私有 Gitea」寫回去，就整個 publish 失敗。

判準一句話：**一個素不相識的人照著公開樹做，會不會被帶到他根本到不了的地方。**

會這樣做的理由（頂層 wiki「死記錄＝錯誤方向信號」）：舊說法沒清就會繼續帶錯人，
而**靠記性不算機制**。這支就是那個機制——擋在對外發佈的最後一關。
"""
import re
import sys
from pathlib import Path

export_root = Path(sys.argv[1])

# 已退場的共用示範站（uncle6 帳號）。公開樹裡不該再有任何一處指向它。
RETIRED_DEMO = re.compile(r"rag-demo\.arcrun\.dev")
# 明文帳密（示範站時代的格式）——公開端一律不得出現。
PLAINTEXT_CRED = re.compile(r"密碼 `[^`]+`")

# 2026-08-09 補（arcrun-rag#41）：補上 agent-memory.md「失效來源清單 ①」一直沒落地的那條。
#
# wiki 早就寫了這支的定位：「**安全網**：擋『只有外部使用者才會撞到、我們自己永遠測不到』
# 的錯。失效來源清單：① `git.uncle6.me`（private）」——但 ① 從來沒真的寫成規則，
# 於是 08-08 那輪清查（自評「全 repo 複掃剩下的 uncle6 引用全是官方件設定」）
# **只掃到 README，沒掃到 README 送人進去的那幾份指南**：
#   `docs/manual/cf-install-guide.md` 第 1 步就是
#   `git clone https://git.uncle6.me/Leo/arcrun-rag.git`，而那顆 repo 實測 private
#   ⇒ 封測者照著做，**第一步就 404**。這正是「我們自己永遠測不到」的那類錯。
#
# ⚠️ 判準不是「Gitea 一律不准出現」——實測 `Leo/Arcrun` 與
# `Leo/arcrun-rag-bundles-staging` 匿名讀得到（200），且 installer 的釘點設定
# 本來就得寫 staging bundle 網址（那是基礎設施設定，不是給讀者的指令）。
# 只擋這兩種**會害到讀者**的：
#   ① 叫讀者去 clone 自架 Gitea（正解：給公開鏡像 github.com/youlinhsieh/…）
#   ② 指向 `Leo/arcrun-rag`（實測 private，外部人必 404）
# 對應鐵律（leo 2026-07-21）：「正稿的網址從源頭就寫對，不靠發佈時改寫」——
# 所以這裡是**擋下並要求回頭修源頭**，不是自動改寫。
CLONE_SELF_HOSTED = re.compile(r"git\s+clone\s+\S*git\.uncle6\.me")
# 2026-10-23（inkstone/InkStoneCo#234）：git 搬家後的同款——Cloudflare Artifacts 是私有儲存，
# 外部人 clone 一定 401／404，跟自架 Gitea 是同一類「只有我們自己測不到」的錯。
CLONE_ARTIFACTS = re.compile(r"git\s+clone\s+\S*artifacts\.cloudflare\.net")
PRIVATE_REPO = re.compile(r"git\.uncle6\.me/Leo/arcrun-rag(?![\w-])")

TEXT_SUFFIXES = {".md", ".txt", ".sh", ".mjs", ".js", ".py", ".json", ".jsonc",
                 ".toml", ".yaml", ".yml", ".html"}

# 2026-08-11 補（D65／Leo/arcrun-rag#73）：上面四條都是「禁止」——找到壞字串才報。
# 但 08-11 真正撞到的洞是**反方向**：README 完全沒改壞任何字串，只是沒跟上產品進度——
# 一鍵安裝器（rag.arcrun.dev 領碼 → install.arcrun.dev 一鍵裝）已經出了好幾版，
# README 教的卻還是唯一路徑「git clone＋貼給 AI」，兩邊脫鉤超過一版都沒人發現，
# 因為出貨管線從沒有任何一關讀過 README 的內容（見 arcrun-rag#73 票內文的歷史快照表）。
#
# 判準跟上面四條不同：這裡要**斷言存在**，不是禁止存在——跟 ship.mjs 的「不變式 Ⅴ」
# （docsSite 宣告 null 就跳過＝漏了不會有人知道）同一種形狀：缺了要斷，不是印警告。
# 只掃「使用者第一入口」（README.md），不是整棵樹——這條斷言的是「入口指的路還通不通」，
# 不是任意一句話的真假（機器判不了語意，只判得了「這個路徑字串在不在」）。
REQUIRED_STRINGS = {
    "README.md": [
        ("install.arcrun.dev",
         "沒有提到一鍵安裝入口 install.arcrun.dev——使用者會被導向已經不是主線的做法"
         "（git clone＋貼給 AI），而不是產品現在真正的入口"),
    ],
}

problems = []
for path in export_root.rglob("*"):
    if not path.is_file() or path.suffix not in TEXT_SUFFIXES:
        continue
    try:
        text = path.read_text()
    except (UnicodeDecodeError, OSError):
        continue
    rel = path.relative_to(export_root)
    for lineno, line in enumerate(text.splitlines(), 1):
        # 豁免：擋這件事的機械閘自己必須寫出那個網址（行尾標 sanitize-ok，留痕）
        if "sanitize-ok" in line:
            continue
        if RETIRED_DEMO.search(line):
            problems.append(f"{rel}:{lineno} 指向已退場的示範站 rag-demo.arcrun.dev")
        if PLAINTEXT_CRED.search(line):
            problems.append(f"{rel}:{lineno} 疑似明文帳密")
        if CLONE_SELF_HOSTED.search(line):
            problems.append(
                f"{rel}:{lineno} 叫讀者 clone 自架 Gitea——改指公開鏡像 github.com/youlinhsieh/…")
        if CLONE_ARTIFACTS.search(line):
            problems.append(
                f"{rel}:{lineno} 叫讀者 clone Cloudflare Artifacts（私有）——改指公開鏡像 github.com/youlinhsieh/…")
        if PRIVATE_REPO.search(line):
            problems.append(
                f"{rel}:{lineno} 指向 git.uncle6.me/Leo/arcrun-rag（private，外部人 404）")

for rel_str, checks in REQUIRED_STRINGS.items():
    p = export_root / rel_str
    if not p.exists():
        problems.append(f"{rel_str} 應該存在卻不在公開樹裡——這是使用者的第一入口，不能沒有")
        continue
    body = p.read_text()
    for needle, why in checks:
        if needle not in body:
            problems.append(f"{rel_str} {why}（找不到「{needle}」）")

if problems:
    print("❌ sanitize: 公開樹裡還有不該對外的內容，publish 中止：", file=sys.stderr)
    for p in problems:
        print(f"   - {p}", file=sys.stderr)
    print("   ⇒ 示範站已退場，文件要指向「使用者自己的實例」；帳密一律不寫進 repo；"
          "取碼指令一律給公開鏡像 github.com/youlinhsieh/…，不是自架 Gitea。\n"
          "   ⇒ 修**源頭正稿**（leo 2026-07-21：正稿的網址從源頭就寫對，"
          "不靠發佈時改寫），不是在這裡加豁免。", file=sys.stderr)
    sys.exit(1)

print("✅ sanitize: 公開樹乾淨（無退場站指向、無明文帳密）")
