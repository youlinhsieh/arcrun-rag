#!/bin/bash
# arcrun-job-guard.sh — 擋「arcrun-rag 又去做 Arcrun 該做的事」
#
# 🔴 為什麼有這支（leo 2026-08-12 深夜，原話）：
#
#   「**Arcrun RAG 是用 Arcrun 產生的產品，而它一直在重複做 Arcrun 的工作。**」
#   「cypher-executor 就是一顆大零件，做成 Worker 也是要放固定位置。
#    **Arcrun RAG 不管做零件。**」
#   「我說全部放在同一個位置由 Arcrun 來維護，講過好幾次以後還是沒動，
#    **還是每次自己 build**」——「**我說都沒用**」
#
# ⇒ 立這支的理由不是「再說一次」，是**「說」被證實無效**：
#   同一件事 leo 講過好幾次，被寫成 `Arcrun#80` 與 `arcrun-rag#39` 兩張票，
#   兩張互指對方當前置，**三天一格沒動**（#39 08-09 複驗原文：「本票沒有人動工」）。
#   而 `installer/scripts/ship.mjs` 的 `build` 站**每跑一次出貨就自己 build 一次，還是綠的**。
#   ⇒ **躺在票上的對做法，打不過每天在執行的錯做法。** 規則要能擋，才會發生。
#
# 📐 這條迴路為什麼會自我強化（寫下來，免得下一個人又覺得「這樣比較快」）：
#   arcrun-rag 要出貨 → Arcrun 缺零件（#89 寫回 Gitea／#90 部署 Worker／#91 算雜湊）
#   → 它沒去要，自己寫了一支 .mjs → 那支跑到 16/19 綠，夠好用
#   → 於是 Arcrun 永遠少長那幾顆零件，arcrun-rag 永遠多一份複製品
#   ⇒ 而 arcrun-rag 是 Arcrun 的**第一個顧客**，它自己解決了
#      ＝ **Arcrun 失去唯一的真實需求來源**。這就是 dogfooding 壞掉的定義。
#
# 掛在 PreToolUse（matcher: Write|Edit）。stdin 收 JSON。
# 命中 → exit 2 擋一次，訊息說明「這件事該去哪張票」。
#
# 🔓 真的有例外：**該行尾加 `arcrun-job-ok`** 即放行（留痕，commit 說明理由）。
#    移除既有違規（例如把 esbuild 拿掉）不會命中——本閘只看**新寫進去的內容**。
#
# 誠實限制：只擋 Write/Edit 的內容。bash heredoc、`sed -i`、helper 間接產生的檔案擋不到。
#           它是「讓錯的路變慢、變得要留痕」，不是技術防偽。

set -euo pipefail

INPUT=$(cat)

if command -v jq >/dev/null 2>&1; then
  FILE_PATH=$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // empty')
  # Write 用 content；Edit 用 new_string。兩個都撈，合併起來檢查。
  NEW=$(printf '%s' "$INPUT" | jq -r '[.tool_input.content, .tool_input.new_string] | map(select(. != null)) | join("\n")')
else
  # 沒有 jq 就放行——寧可漏擋，也不要因為解析失敗而擋掉正常工作。
  exit 0
fi

[ -z "$NEW" ] && exit 0

# 產物／依賴／本閘自己不檢查（它們本來就會提到這些字）
case "$FILE_PATH" in
  */node_modules/*|*/.worker-builds/*|*/.component-builds/*|*/dist/*) exit 0 ;;
  */arcrun-job-guard.sh) exit 0 ;;
esac

# 逐行掃，帶豁免記號的那行直接跳過
SUSPECT=$(printf '%s' "$NEW" | grep -vF 'arcrun-job-ok' || true)
[ -z "$SUSPECT" ] && exit 0

HIT=""
WHY=""

# ① 自己編零件／worker —— Arcrun#80 ＋ arcrun-rag#39
if printf '%s' "$SUSPECT" | grep -qE "(from +['\"]esbuild['\"]|require\(['\"]esbuild['\"]\)|esbuild\.build\(|npx +esbuild)"; then
  HIT="自己編零件（esbuild）"
  WHY="worker 就是一顆大零件，成品該由 Arcrun 放在固定位置，arcrun-rag 只去拿。
   ⇒ 這件事的票是 Leo/Arcrun#80（owner＝Arcrun），arcrun-rag#39 是「移除違規實作」且 blocked by 它。
   現況：.component-builds/ 已有 19 顆 wasm 進版控（對的樣板）；cypher-executor/dist、kbdb/dist 不存在。"
fi

# ② 直接打 LLM —— 那是工作流的 llm 節點在做的事
if [ -z "$HIT" ] && printf '%s' "$SUSPECT" | grep -qE "(generativelanguage\.googleapis\.com|api\.cloudflare\.com/client/v4/accounts/[^\"']*/ai/run)"; then
  HIT="在程式碼裡直接打 LLM 端點"
  WHY="萃取是工作流的 llm 節點該做的事，不是 daemon 自己實作。
   daemon 的定位（leo 2026-08-12）＝「Arcrun workflow 的地端運作環境，用 Wazero」。
   現況實查：collector 的 wazero 只是 go-pdfium 拉進來解 PDF 的間接依賴（go mod why 可複驗），
   daemon 並沒有在跑任何 Arcrun 工作流 —— 這正是它需要第二條二進位出貨線的原因。"
fi

# ③ 在手寫出貨管線上加站 —— 那整支就該是一條工作流
case "$FILE_PATH" in
  */installer/scripts/ship.mjs)
    if [ -z "$HIT" ] && printf '%s' "$SUSPECT" | grep -qE "^\s*\{\s*id:\s*['\"]"; then
      HIT="在手寫的出貨管線上再加一站"
      WHY="ship.mjs 19 站手寫 Node —— 這整支本來就是一條 Arcrun 工作流。
   它搬不上去是因為缺三顆零件：Arcrun#89（寫回 Gitea repo）／#90（部署 Worker）／#91（算內容雜湊）。
   ⇒ 每加一站，就讓「補零件」這件事再晚一天。要加站，先去把那三張推掉。"
    fi
    ;;
esac

[ -z "$HIT" ] && exit 0

cat >&2 <<EOF
🚫 arcrun-job 閘：偵測到「arcrun-rag 又在做 Arcrun 的工作」

   命中：$HIT
   檔案：$FILE_PATH

$WHY

────────────────────────────────────────────────────────
leo 2026-08-12：「Arcrun RAG 是用 Arcrun 產生的產品，
                  而它一直在重複做 Arcrun 的工作。」
                「我說全部放在同一個位置由 Arcrun 維護⋯⋯還是每次自己 build」
                「我說都沒用」

⇒ 所以這件事變成了閘，不是又一張票。**票三天沒動，閘會擋。**

怎麼往下走（擇一）：
  A. 這是該由 Arcrun 提供的能力 → **投稿零件：寫成 PR 投到 Arcrun，落地在 Arcrun**
     （leo 2026-08-12：「禁止寫零件，**要 PR 投稿零件，投稿完在 Arcrun**」）
     ⇒ 不是在這個 repo 自己長一份，也不是只在票上喊「缺零件」。
        缺 → 投稿；投稿的家在 Arcrun，不在 arcrun-rag。相關：Arcrun#89/#90/#91
  B. 你正在**移除**既有違規 → 本閘只看新寫進去的內容，移除不會命中；
     若仍被擋，代表你的改動裡也新增了同類程式碼
  C. 真的有例外 → 該行尾加 \`arcrun-job-ok\`，並在 commit 訊息寫明為什麼
────────────────────────────────────────────────────────
EOF
exit 2
