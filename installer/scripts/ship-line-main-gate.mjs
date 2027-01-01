/**
 * ship-line-main-gate.mjs — 出貨線自己的來源必須含 main、帳不能落後 main（inkstone/arcrun-rag#538 第 3 點、#540）。
 *
 * 病：1.4.495～1.4.504 從旁邊分支出貨，分支沒含 main（落後 51）、帳 commit 從沒回 main，
 * 結果 main 的帳停在 1.4.494、安裝器與小幫手被降版。這一道只看「出貨線所在的 repo（arcrun-rag）」，
 * 與 stage-queue-gate（看 Arcrun 引擎來源）是兩件事。
 *
 * 判準（停測試站目標；預演就擋）：
 *   ① 出貨線 HEAD 必須含 main 頂端（main 是 HEAD 的祖先）——不含 ⇒ 中止，列出少了幾筆
 *   ② 工作樹的 installer/release-ledger.json 不能比 main 的帳少任何一個版號——少 ⇒ 中止
 *   ③ 找不到 main ref ⇒ 中止（fail closed），不猜
 * 純函式＋注入 git，可在臨時 repo 演練。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const defGit = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).trim();
const LEDGER_REL = 'installer/release-ledger.json';

function versionsOf(text) {
  try { return Object.keys(JSON.parse(text).releases || {}); } catch { return null; }
}

export function checkShipLineOnMain({ repoRoot, mainRefs = ['artifacts/main', 'origin/main'], git = defGit }) {
  const tryGit = (args) => { try { return git(repoRoot, args); } catch { return null; } };
  const ref = mainRefs.find((r) => tryGit(['rev-parse', '--verify', '--quiet', `${r}^{commit}`]));
  if (!ref) {
    return { ok: false, status: 'no-main', message: `出貨線來源：找不到 main（試過 ${mainRefs.join('、')}）——不猜，中止。先 fetch 出貨線 repo 的 main（Artifacts remote）再重跑。` };
  }
  const mainSha = tryGit(['rev-parse', `${ref}^{commit}`]);
  const head = tryGit(['rev-parse', 'HEAD']);
  const contains = tryGit(['merge-base', '--is-ancestor', mainSha, 'HEAD']) !== null;
  if (!contains) {
    const behind = tryGit(['rev-list', '--count', `HEAD..${mainSha}`]);
    return { ok: false, status: 'not-on-main', main: mainSha, head,
      message: `出貨線來源不含 main：HEAD ${String(head).slice(0, 8)} 少了 ${ref}@${String(mainSha).slice(0, 8)} 的 ${behind || '?'} 筆。\n`
        + `     旁邊分支出貨會讓 main 的帳與內容落後（#538）。→ 先把 main 併進來源（或從 main 開分支）再出貨。` };
  }
  const mainLedgerText = tryGit(['show', `${mainSha}:${LEDGER_REL}`]);
  const mainVers = mainLedgerText == null ? [] : (versionsOf(mainLedgerText) || []);
  const p = join(repoRoot, LEDGER_REL);
  const haveVers = existsSync(p) ? versionsOf(readFileSync(p, 'utf8')) : [];
  const have = new Set(haveVers || []);
  const missing = mainVers.filter((v) => !have.has(v));
  if (haveVers === null || missing.length) {
    return { ok: false, status: 'ledger-behind', main: mainSha, head,
      message: `出貨帳落後 main：工作樹的 ${LEDGER_REL} ${haveVers === null ? '讀不懂' : `少了 main 帳上的 ${missing.slice(0, 6).join('、')}${missing.length > 6 ? ' 等' : ''}`}。\n`
        + `     → 帳要跟著 main（把 main 的 ${LEDGER_REL} 併進來），不要另起一份。` };
  }
  return { ok: true, status: 'ok', main: mainSha, head,
    message: `出貨線來源含 main（${ref}@${mainSha.slice(0, 8)}），出貨帳涵蓋 main 全部 ${mainVers.length} 版` };
}
