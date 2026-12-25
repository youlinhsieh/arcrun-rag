#!/usr/bin/env bash
# publish-github.sh — 產生過濾後的公開樹，維護 GitHub public mirror（乾淨歷史）
#
# 模型（D22 拍板）：Gitea = 私有真相源（全量，含內部 wiki/SDD）
#                  GitHub = 公開櫥窗（過濾樹 + 每次發版一個 release commit，不帶內部歷史）
# 流量紅線（D20）：push 前需 leo 親跑 github-arm.sh 解保險；低頻手動、單 repo、不掛 Actions。
#
# 用法：
#   scripts/publish-github.sh          # 只建/更新本機 mirror（.github-public/），不 push
#   scripts/publish-github.sh --push   # 另加 push（需 env GITHUB_REMOTE=https://github.com/<帳號>/<repo>.git）
#
# 排除清單：scripts/github-publish-exclude.txt（一行一個路徑，相對 repo 根；# 開頭為註解）
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
EXCLUDE_FILE="$REPO_ROOT/scripts/github-publish-exclude.txt"
MIRROR_DIR="${MIRROR_DIR:-$REPO_ROOT/.github-public}"
GITHUB_REMOTE="${GITHUB_REMOTE:-}"

TMP_EXPORT="$(mktemp -d)"
trap 'rm -rf "$TMP_EXPORT"' EXIT

# 1) 只匯出 HEAD 的 tracked 檔（.env / credentials 等 untracked 永不混入）
git -C "$REPO_ROOT" archive HEAD | tar -x -C "$TMP_EXPORT"

# 2) LFS 檔用實體內容取代 pointer（公開端不吃 LFS）
if command -v git-lfs >/dev/null 2>&1; then
  git -C "$REPO_ROOT" lfs ls-files --name-only 2>/dev/null | while IFS= read -r f; do
    if [ -n "$f" ] && [ -f "$REPO_ROOT/$f" ]; then
      mkdir -p "$TMP_EXPORT/$(dirname "$f")"
      # 工作區可能只有 pointer（雲端容器的 /etc/gitconfig 是 smudge --skip）⇒ 就地換成實體；
      # 不換，GitHub 會因 pointer 找不到 LFS 物件而拒收（GH008，2026-10-26 雲端出 1.4.118 實撞）
      if head -c 40 "$REPO_ROOT/$f" | grep -q '^version https://git-lfs'; then
        (cd "$REPO_ROOT" && git lfs smudge -- "$f") < "$REPO_ROOT/$f" > "$TMP_EXPORT/$f"
      else
        cp "$REPO_ROOT/$f" "$TMP_EXPORT/$f"
      fi
    fi
  done
fi

# 2.5) 公開端不吃 LFS：刪掉 .gitattributes，否則 mirror commit 時 git-lfs 會把
#      實體檔又轉回 pointer 上傳（GitHub README 圖就破了——2026-07-18 實撞）
rm -f "$TMP_EXPORT/.gitattributes"

# 3) 套排除清單
while IFS= read -r p; do
  case "$p" in ''|\#*) continue ;; esac
  rm -rf "${TMP_EXPORT:?}/$p"
done < "$EXCLUDE_FILE"

# 3.5) repo 自備的遮蔽腳本（可選）：對匯出樹做內容級遮蔽（如指南去帳密）
if [ -f "$REPO_ROOT/scripts/github-publish-sanitize.py" ]; then
  python3 "$REPO_ROOT/scripts/github-publish-sanitize.py" "$TMP_EXPORT"
fi

# 4) 同步進常駐 mirror（mirror 自己的 .git = 公開端乾淨歷史）
mkdir -p "$MIRROR_DIR"
[ -d "$MIRROR_DIR/.git" ] || git -C "$MIRROR_DIR" init -q -b main
rsync -a --delete --exclude='.git' "$TMP_EXPORT/" "$MIRROR_DIR/"

cd "$MIRROR_DIR"
git add -A
if git diff --cached --quiet && git rev-parse -q --verify HEAD >/dev/null; then
  echo "ℹ️  無變更，mirror 已是最新"
else
  git -c user.name="Arcrun Release" -c user.email="release@arcrun.dev" \
    commit -q -m "release: snapshot $(git -C "$REPO_ROOT" rev-parse --short HEAD) ($(git -C "$REPO_ROOT" log -1 --format=%cd --date=short))"
  echo "✅ mirror 已更新：$(git log --oneline -1)"
fi
echo "📁 mirror：${MIRROR_DIR}（$(git rev-list --count HEAD) 個公開 commit）"

if [ "${1:-}" = "--push" ]; then
  if [ -z "$GITHUB_REMOTE" ]; then
    echo "❌ 缺 GITHUB_REMOTE（例：https://github.com/<帳號>/<repo>.git）" >&2
    exit 1
  fi
  git remote remove github 2>/dev/null || true
  git remote add github "$GITHUB_REMOTE"
  # 憑證不進 URL/指令行：有 GITHUB_MIRROR_TOKEN 就用 Basic header 注入（PAT）
  if [ -n "${GITHUB_MIRROR_TOKEN:-}" ]; then
    AUTH_B64="$(printf '%s:%s' "${GITHUB_ACCOUNT_NAME:-git}" "$GITHUB_MIRROR_TOKEN" | base64 | tr -d '\n')"
    # 標頭走 GIT_CONFIG_* 環境變數，不放 argv（cfbe9ad 把 token 移出 URL，但 header 仍在 argv，
    # 會進錯誤訊息與 ps——inkstone/arcrun-rag#202 c7599 實洩）
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$GITHUB_REMOTE.extraheader" \
      GIT_CONFIG_VALUE_0="Authorization: Basic $AUTH_B64" git push -u github main
  else
    git push -u github main
  fi
  echo "🚀 已 push → $GITHUB_REMOTE"

  # ── D20 留痕（2026-08-11，D65／arcrun-rag#73 副產物）────────────────────────
  # 病：這條路（`publish-github.sh --push` 直接執行，不經 ship.mjs）從頭到尾沒呼叫
  # 過任何留痕函式——`grep -c contact-log scripts/publish-github.sh` 曾經 = 0。
  # 閘還在（Claude Code 這一端的 `.claude/hooks/stage-before-prod-guard.sh` 一樣會擋
  # `*publish-github*` 指令要求 `.github-armed`），**但稽核表上完全看不到這一筆**——
  # 事後回頭查「那天到底碰了 GitHub 幾次」會少算，這正是 D20 最怕的形狀。
  # 格式與 installer/scripts/d20-guard.mjs 的 logGithubContact 一致，兩邊混在同一份
  # 檔案讀不會兩套格式；mission 一樣讀 `.github-armed` 第二行（leo 解保險時寫的任務描述）。
  # 只做「補寫」，不在這裡加新的擋——那個判斷已經是 hook 的事，不重造第二套。
  INKSTONE_ROOT="$(cd "$REPO_ROOT/../.." && pwd)"
  CONTACT_LOG="$INKSTONE_ROOT/system-dev/docs/3-specs/autonomy-dispatch/github-contact-log.md"
  ARMED_FILE="$INKSTONE_ROOT/.github-armed"
  MISSION="(publish-github.sh --push 直接執行，.github-armed 沒有第二行任務描述)"
  if [ -f "$ARMED_FILE" ]; then
    M="$(sed -n '2p' "$ARMED_FILE" 2>/dev/null || true)"
    [ -n "$M" ] && MISSION="$M"
  fi
  MIRROR_SHA="$(git rev-parse --short HEAD)"
  if [ -f "$CONTACT_LOG" ]; then
    printf '| %s | %s（publish-github.sh 自己留痕，非 ship.mjs／hook 攔到——見本檔 --push 分支） | `push 公開鏡像 → %s（HEAD %s）` |\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$MISSION" "$GITHUB_REMOTE" "$MIRROR_SHA" >> "$CONTACT_LOG"
    echo "📝 已補寫入 github-contact-log.md（原本這條路完全隱形）"
  else
    echo "⚠️ 找不到 $CONTACT_LOG，留痕跳過（不影響本次 push 已經發生）" >&2
  fi
fi
