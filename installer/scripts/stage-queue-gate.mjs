/**
 * stage-queue-gate.mjs — 出貨線＝stage 唯一的發版佇列（inkstone/arcrun-rag#271 擴大版）。
 *
 * leo 2026-11-10：「它寫進 stage 後就被洗掉⋯stage 只有一個」「release 是排隊的，stage 就不會覆蓋？」
 *
 * 病：只比「上一版出貨紀錄」（source-regression-gate）抓不到——有人繞過出貨線直推 youlin
 * （Arcrun scripts/stage-deploy-artifacts.py，另見 inkstone/Arcrun#364），出貨紀錄裡根本沒那一筆。
 * 真相只有一個：**youlin 線上現在真的在跑哪一顆**（cypher `/health` 的 `bundle_commit`）。
 *
 * 判準（與 Arcrun#364 同一句話：stage 只收 main，後上的必須包含先上的）：
 *   ① 這次的 Arcrun 來源必須在 main 上
 *   ② 線上那一顆必須在 main 上；不在 ⇒ 預設擋，叫操作者先把那條線併 main
 *      ——真要丟掉，用 STAGE_QUEUE_DISCARD_LIVE=<那一顆的 sha 前綴> 明講丟哪一顆，
 *        管線把「丟了哪些 commit／票」寫進出貨報告，不准靜默蓋掉
 *   ③ 這次的來源必須是線上那一顆本身或其後代；不含 ⇒ 擋，列出少掉的 commit 與各屬哪張票
 *   ④ 查不到線上那一顆 ⇒ 擋（fail closed）；不憑上一版紀錄猜
 *
 * prod 也用同一道（inkstone/arcrun-rag#471，leo 2026-12-18「班車的目的不是累積，是避免互相蓋板」）：
 *   gateName／liveName／discardEnv 換成 prod／leo21c／PROD_QUEUE_DISCARD_LIVE，判準一字不改——
 *   每一班都疊在 prod 現在那一顆上面，舊的蓋不掉新的；出車前（push 站）再查一次，期間別班先出了就擋。
 *
 * 單獨班正式放行（inkstone/arcrun-rag#494，只限 stage，沿用 #472 的明講做法）：
 *   從 prod 現版切出、只含一件的分支，不是 main 的後代 ⇒ 被 ① 擋；「合 main」又會帶進別件（違反 #471）。
 *   操作者明講四樣才放行 ①：來源 sha、分支名（遠端頂端就是那一顆）、少 main 幾筆、理由出處；任一樣沒寫或對不上就擋。
 *   放行只換掉 ①。線上那一顆若不在這班裡，仍要另外用 STAGE_QUEUE_DISCARD_LIVE 明講丟掉它。
 *   放行內容放進回傳的 offMain（ship.mjs 帶進出貨報告與 AHub stage 現況）。不改 git 歷史、不偽造祖先。
 *   prod 不收（allowOffMain 沒開，而且 gateName 不是 stage 一律拒絕）；沒帶放行時行為與原本相同。
 *
 * 純函式＋repo／fetch 注入，可在臨時 git repo 演練。
 */
import { execFileSync } from 'node:child_process';

const git = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).trim();
const tryGit = (repo, args) => { try { return git(repo, args); } catch { return null; } };
const isAncestor = (repo, a, b) => { try { git(repo, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } };

/** 一段 commit 說明裡出現的票號（`#123`、`inkstone/Arcrun#123`）。只抓「#數字」，去重保序。 */
export function ticketsIn(text) {
  const byNum = new Map(); // 同一個號碼只留一筆，有 owner/repo 的寫法優先
  for (const m of String(text || '').matchAll(/([\w.-]+\/[\w.-]+)?#(\d{1,6})\b/g)) {
    const cur = byNum.get(m[2]);
    if (!cur || (!cur.includes('/') && m[1])) byNum.set(m[2], `${m[1] || ''}#${m[2]}`);
  }
  return [...byNum.values()];
}

/** range（如 `a..b`）內的 commit：[{sha, subject, tickets}]，新到舊。 */
export function commitsIn(repo, range, limit = 400) {
  const raw = tryGit(repo, ['log', `--max-count=${limit}`, '--format=%h%x1f%s%x1f%b%x1e', range]);
  if (!raw) return [];
  return raw.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, subject, body] = r.split('\x1f');
    return { sha, subject, tickets: ticketsIn(`${subject}\n${body || ''}`) };
  });
}

const uniqTickets = (commits) => ticketsIn(commits.flatMap((c) => c.tickets).join(' '));

function listing(commits, max = 12) {
  const rows = commits.slice(0, max).map((c) => `       ${c.sha} ${c.subject.slice(0, 80)}${c.tickets.length ? `　[${c.tickets.join(' ')}]` : ''}`);
  if (commits.length > max) rows.push(`       …另 ${commits.length - max} 筆`);
  return rows.join('\n');
}

/** 查線上 cypher 現在跑的 Arcrun 來源 commit。回 {commit} 或 {error}。 */
export async function fetchLiveCommit(cypherUrl, fetchImpl = fetch) {
  if (!cypherUrl) return { error: '登錄簿沒宣告 stage 的 cypher 網址（stageQueue.liveHealthUrl）' };
  try {
    const res = await fetchImpl(`${cypherUrl.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(20_000), headers: { 'cache-control': 'no-cache' } });
    if (!res.ok) return { error: `${cypherUrl}/health → HTTP ${res.status}` };
    const body = await res.json().catch(() => null);
    const commit = body && typeof body.bundle_commit === 'string' ? body.bundle_commit.trim() : '';
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) return { error: `${cypherUrl}/health 沒有 bundle_commit（線上不是出貨線或直推出來的，沒蓋印）` };
    return { commit, version: body.bundle_version };
  } catch (e) {
    return { error: `${cypherUrl}/health 連不上：${e.message || e}` };
  }
}

/** 單獨班放行的四個環境變數（inkstone/arcrun-rag#494）。 */
export const OFF_MAIN_ENV = {
  source: 'STAGE_OFF_MAIN_SOURCE', // 這次來源的 sha 前綴（≥7）
  branch: 'STAGE_OFF_MAIN_BRANCH', // 來源所在的遠端分支名
  behind: 'STAGE_OFF_MAIN_BEHIND', // 少 main 幾筆
  reason: 'STAGE_OFF_MAIN_REASON', // 理由出處（owner/repo#N 第 K 則，或留言連結）
};

/** 從環境讀放行；四個都沒設回 null（＝沒帶放行）。 */
export function offMainFromEnv(env = process.env) {
  const v = Object.fromEntries(Object.entries(OFF_MAIN_ENV).map(([k, name]) => [k, String(env[name] || '').trim()]));
  return Object.values(v).some(Boolean) ? v : null;
}

/** 放行的一行摘要（AHub stage 現況的 note 用）；沒放行回空字串。 */
export function offMainNote(o) {
  return o ? `單獨班放行：分支 ${o.branch}，少 main ${o.behind} 筆、多 ${o.ahead} 筆，理由 ${o.reason}` : '';
}

/** 核對放行說的跟 git 裡的是不是同一件事。回 {ok:true, offMain} 或 {ok:false, status, why}。 */
function checkOffMain({ repo, currentSha, mainRef, mainFull, offMain, allowOffMain, gateName }) {
  const refuse = (status, why) => ({ ok: false, status, why });
  if (!allowOffMain || gateName !== 'stage') return refuse('off-main-not-allowed', `只有 stage 收單獨班放行，${gateName} 不收。`);
  const said = Object.fromEntries(Object.keys(OFF_MAIN_ENV).map((k) => [k, String(offMain[k] ?? '').trim()]));
  const lack = Object.keys(OFF_MAIN_ENV).filter((k) => !said[k]).map((k) => OFF_MAIN_ENV[k]);
  if (lack.length) return refuse('off-main-incomplete', `四樣要一起明講，還缺：${lack.join('、')}。`);
  if (!/^[0-9a-f]{7,40}$/i.test(said.source) || !currentSha.startsWith(said.source.toLowerCase())) {
    return refuse('off-main-source-mismatch', `${OFF_MAIN_ENV.source}=${said.source} 不是這次的來源 ${currentSha.slice(0, 7)}（sha 前綴至少 7 碼）。`);
  }
  const remote = mainRef.includes('/') ? mainRef.split('/')[0] : 'origin';
  const branch = said.branch.startsWith(`${remote}/`) ? said.branch.slice(remote.length + 1) : said.branch;
  const tip = tryGit(repo, ['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${branch}^{commit}`]);
  if (tip !== currentSha) {
    return refuse('off-main-branch-mismatch', tip
      ? `${remote}/${branch} 的頂端是 ${tip.slice(0, 7)}，不是這次的來源 ${currentSha.slice(0, 7)}。`
      : `找不到分支 ${remote}/${branch}（先推上去並 fetch；沒推的東西事後追不到）。`);
  }
  if (!tryGit(repo, ['merge-base', mainFull, currentSha])) {
    return refuse('off-main-no-common-base', `這顆和 ${mainRef} 找不到共同祖先（淺 clone 或別的歷史），算不出差幾筆。`);
  }
  const count = (range) => Number(git(repo, ['rev-list', '--count', range]));
  const behind = count(`${currentSha}..${mainFull}`);
  if (!/^\d+$/.test(said.behind) || Number(said.behind) !== behind) {
    return refuse('off-main-count-mismatch', `${OFF_MAIN_ENV.behind}=${said.behind}，實際少 ${mainRef}（${mainFull.slice(0, 7)}）${behind} 筆（main 可能又前進了，重看一次少了哪些再填）。`);
  }
  if (!/[\w.-]+\/[\w.-]+#\d+/.test(said.reason) && !/^https?:\/\/\S+/.test(said.reason)) {
    return refuse('off-main-no-reason', `${OFF_MAIN_ENV.reason} 要指向說明為什麼單獨出這一班的票留言（owner/repo#N 第 K 則，或留言連結）。`);
  }
  const aheadCommits = commitsIn(repo, `${mainFull}..${currentSha}`);
  return {
    ok: true,
    offMain: {
      source: currentSha, branch, main: mainFull, behind, ahead: count(`${mainFull}..${currentSha}`),
      aheadCommits, aheadTickets: uniqTickets(aheadCommits), behindTickets: uniqTickets(commitsIn(repo, `${currentSha}..${mainFull}`)),
      reason: said.reason,
    },
  };
}

/**
 * @param {object} p
 * @param {string} p.repo        Arcrun repo（或其 worktree）路徑
 * @param {string} p.currentSha  這次要出貨的來源（完整 sha）
 * @param {string} p.mainRef     例 origin/main
 * @param {string} p.liveHealthUrl youlin cypher 網址
 * @param {string} [p.discard]   STAGE_QUEUE_DISCARD_LIVE：明講要丟掉的那一顆（sha 前綴，≥7）
 * @param {object|null} [p.offMain]  單獨班放行 {source, branch, behind, reason}（offMainFromEnv）；null＝沒帶
 * @param {boolean} [p.allowOffMain] 只有 stage 開；沒開而帶了放行 ⇒ 擋
 * @returns {Promise<{ok:boolean,status:string,message:string,live?:string,carried?:object,discarded?:object,offMain?:object}>}
 */
export async function checkStageQueue({ repo, currentSha, mainRef = 'origin/main', liveHealthUrl, fetchImpl = fetch, discard = '', gateName = 'stage', liveName = 'youlin', discardEnv = 'STAGE_QUEUE_DISCARD_LIVE', allowBranchOnMain = false, offMain = null, allowOffMain = false }) {
  const cur7 = currentSha.slice(0, 7);
  const mainFull = tryGit(repo, ['rev-parse', '--verify', '-q', `${mainRef}^{commit}`]);
  if (!mainFull) {
    return { ok: false, status: 'no-main', message: `${gateName} 佇列閘：${repo} 找不到 ${mainRef}，無法確認來源在 main 上。\n     → git -C ${repo} fetch origin main（Artifacts 用 InkStoneCo 的 artifacts-git.sh）後重跑` };
  }
  const main7 = mainFull.slice(0, 7);

  // ① 這次的來源在 main 上
  //   allowBranchOnMain（只給 stage，inkstone/arcrun-rag#471 第 5 點「沒驗完的不准進 main」）：
  //   來源也可以是「疊在 main 最新一顆上面的分支」——先上 stage 驗，驗過才併 main。
  //   它上了 stage 之後，別人要出 stage 會被 ② 擋（線上那顆不在 main），直到它併 main 或被明講丟掉
  //   ⇒ stage 同時只驗一件，一件驗完就併 main、下一件接著上，不必湊批。
  const branchOnMain = allowBranchOnMain && isAncestor(repo, mainFull, currentSha);
  const notOnMain = !isAncestor(repo, currentSha, mainFull) && !branchOnMain;
  // 單獨班放行（#494）：只在 ① 真的會擋時才看；來源本來就合格 ⇒ 放行不起作用。
  let pass = null;
  if (notOnMain && offMain) {
    const r = checkOffMain({ repo, currentSha, mainRef, mainFull, offMain, allowOffMain, gateName });
    if (!r.ok) {
      return { ok: false, status: r.status, message: `${gateName} 佇列閘：這次的 Arcrun 來源 ${cur7} 不在 ${mainRef}（${main7}）上，有帶單獨班放行但不成立——${r.why}` };
    }
    pass = r.offMain;
  }
  if (notOnMain && !pass) {
    const extra = commitsIn(repo, `${mainFull}..${currentSha}`);
    return {
      ok: false, status: 'not-on-main',
      message:
        `${gateName} 佇列閘：這次的 Arcrun 來源 ${cur7} 不在 ${mainRef}（${main7}）上——${gateName} 只收 main。\n` +
        `     它比 main 多 ${extra.length} 筆沒併 main 的 commit：\n${listing(extra)}\n` +
        `     → 先把這條線併 main（總管決定），再用 main 的後代出貨；若 ${mainRef} 是舊的，先 fetch。` +
        (allowBranchOnMain ? `\n     → 想先上 ${gateName} 驗再併 main：把 ${mainRef}（${main7}）合進這條分支，讓它疊在 main 最新一顆上面。` : ''),
    };
  }

  // ④ 線上那一顆
  const live = await fetchLiveCommit(liveHealthUrl, fetchImpl);
  if (live.error) {
    return { ok: false, status: 'live-unknown', message: `${gateName} 佇列閘：查不到 ${liveName} 線上現在跑哪一顆，不准憑上一版紀錄猜（fail closed）。\n     原因：${live.error}\n     → 確認 ${liveName} cypher 活著再重跑。` };
  }
  const liveFull = tryGit(repo, ['rev-parse', '--verify', '-q', `${live.commit}^{commit}`]);
  const discardOk = (full, short) => discard && discard.length >= 7 && (full ? full.startsWith(discard.toLowerCase()) : short.startsWith(discard.toLowerCase()));

  if (!liveFull) {
    // repo 沒有這顆：多半是別條線直推、分支沒 fetch 下來。無法判斷先後。
    if (discardOk(null, live.commit.toLowerCase())) {
      const d = { sha: live.commit, commits: [], tickets: [], note: '這顆在本 repo 找不到，無法列出丟掉哪些 commit' };
      const message = `⚠️ ${gateName} 佇列閘：操作者明講丟掉線上 ${live.commit}（本 repo 找不到這顆，列不出內容）——記入出貨報告`;
      if (pass) return { ok: true, status: 'off-main', live: live.commit, discarded: d, offMain: pass, message: `${offMainMessage(pass, { gateName, mainRef })}\n${message}` };
      return { ok: true, status: 'discarded', live: live.commit, discarded: d, message };
    }
    return {
      ok: false, status: 'live-not-in-repo',
      message:
        `${gateName} 佇列閘：${liveName} 線上現在跑 Arcrun@${live.commit}（${live.version || '?'}），但 ${repo} 找不到這顆 commit，無法確認這次 ${cur7} 有沒有包含它。\n` +
        `     → git -C ${repo} fetch origin 把那條線抓下來再重跑；若確定要丟掉它：${discardEnv}=${live.commit.slice(0, 7)}（會寫進出貨報告）`,
    };
  }
  const live7 = liveFull.slice(0, 7);
  if (pass) return judgeLiveForOffMain({ repo, currentSha, pass, live, liveFull, discardOk, gateName, liveName, discardEnv, mainRef });

  // ② 線上那一顆在 main 上
  if (!isAncestor(repo, liveFull, mainFull)) {
    const onlyLive = commitsIn(repo, `${mainFull}..${liveFull}`);
    const branches = (tryGit(repo, ['branch', '-r', '--contains', liveFull]) || '').split('\n').map((s) => s.trim()).filter(Boolean).join('、') || '（找不到分支）';
    if (discardOk(liveFull)) {
      const d = { sha: liveFull, commits: onlyLive, tickets: uniqTickets(onlyLive) };
      return {
        ok: true, status: 'discarded', live: liveFull, discarded: d,
        message:
          `⚠️ ${gateName} 佇列閘：操作者明講丟掉線上那一顆 Arcrun@${live7}（不在 main；在 ${branches}），出貨會把它蓋掉。\n` +
          `     被丟掉的、main 沒有的 ${onlyLive.length} 筆（票：${d.tickets.join(' ') || '無'}）：\n${listing(onlyLive)}\n     → 已記入出貨報告`,
      };
    }
    return {
      ok: false, status: 'live-not-on-main', live: liveFull,
      message:
        `${gateName} 佇列閘：${liveName} 線上現在跑的 Arcrun@${live7}（${live.version || '?'}）不在 ${mainRef} 上，出貨會把它洗掉。\n` +
        `     它在：${branches}；比 main 多 ${onlyLive.length} 筆（票：${uniqTickets(onlyLive).join(' ') || '無'}）：\n${listing(onlyLive)}\n` +
        `     → 先把那條線併 main，再用 main 的後代出貨；真要丟掉它，明講丟哪一顆：${discardEnv}=${live7}（會寫進出貨報告，不是靜默蓋掉）`,
    };
  }

  // ③ 這次的來源包含線上那一顆
  if (liveFull === currentSha) {
    return { ok: true, status: 'same', live: liveFull, carried: { from: liveFull, commits: [], tickets: [] }, message: `${gateName} 佇列閘：與 ${liveName} 線上同一顆（Arcrun@${cur7}，在 main 上）✓` };
  }
  if (isAncestor(repo, liveFull, currentSha)) {
    const carried = commitsIn(repo, `${liveFull}..${currentSha}`);
    const tickets = uniqTickets(carried);
    return {
      ok: true, status: 'descendant', live: liveFull, carried: { from: liveFull, commits: carried, tickets },
      message: `${gateName} 佇列閘：Arcrun@${cur7} 在 main 上、且包含線上那一顆 ${live7}（多帶 ${carried.length} 筆；票：${tickets.join(' ') || '無'}）✓`,
    };
  }
  const missing = commitsIn(repo, `${currentSha}..${liveFull}`);
  return {
    ok: false, status: 'missing-live', live: liveFull,
    message:
      `${gateName} 佇列閘：這次的 Arcrun@${cur7} 不包含 ${liveName} 線上現在跑的 Arcrun@${live7}（${live.version || '?'}）——出了等於把別人已上 ${gateName} 的東西洗掉。\n` +
      `     少了 ${missing.length} 筆（${cur7}..${live7}），涉及票：${uniqTickets(missing).join(' ') || '無'}：\n${listing(missing)}\n` +
      `     → 把來源換成 ${live7} 的後代（先合上它）；後上的必須包含先上的。`,
  };
}

function offMainMessage(o, { gateName, mainRef }) {
  return `⚠️ ${gateName} 佇列閘：操作者正式放行單獨班（stage 限定）：Arcrun@${o.source.slice(0, 7)}（分支 ${o.branch}）不在 ${mainRef}（${o.main.slice(0, 7)}）上。\n` +
    `     理由出處：${o.reason}\n` +
    `     少 main ${o.behind} 筆（票：${o.behindTickets.join(' ') || '無'}）；比 main 多 ${o.ahead} 筆（票：${o.aheadTickets.join(' ') || '無'}）：\n${listing(o.aheadCommits)}\n` +
    `     → 已記入出貨報告與 stage 現況`;
}

/** ①已由放行換掉之後，線上那一顆怎麼辦：在這班裡 ⇒ 過；不在 ⇒ 要另外明講丟掉它。 */
function judgeLiveForOffMain({ repo, currentSha, pass, live, liveFull, discardOk, gateName, liveName, discardEnv, mainRef }) {
  const cur7 = currentSha.slice(0, 7);
  const live7 = liveFull.slice(0, 7);
  const head = offMainMessage(pass, { gateName, mainRef });
  const done = (extra, line) => ({ ok: true, status: 'off-main', live: liveFull, offMain: pass, ...extra, message: `${head}\n     ${line}` });
  if (liveFull === currentSha || isAncestor(repo, liveFull, currentSha)) {
    const commits = commitsIn(repo, `${liveFull}..${currentSha}`);
    return done({ carried: { from: liveFull, commits, tickets: uniqTickets(commits) } }, `包含 ${liveName} 線上那一顆 ${live7}，沒有洗掉東西 ✓`);
  }
  const lost = commitsIn(repo, `${currentSha}..${liveFull}`);
  const tickets = uniqTickets(lost);
  if (discardOk(liveFull)) {
    return done({ discarded: { sha: liveFull, commits: lost, tickets, note: '單獨班刻意不帶' } },
      `操作者明講丟掉 ${liveName} 線上那一顆 ${live7}：這班不帶它的 ${lost.length} 筆（票：${tickets.join(' ') || '無'}）：\n${listing(lost)}`);
  }
  return {
    ok: false, status: 'off-main-live-not-discarded', live: liveFull,
    message:
      `${gateName} 佇列閘：單獨班放行成立，但 Arcrun@${cur7} 不包含 ${liveName} 線上現在跑的 Arcrun@${live7}（${live.version || '?'}），出了會把它的 ${lost.length} 筆蓋掉（票：${tickets.join(' ') || '無'}）：\n${listing(lost)}\n` +
      `     → 確定要蓋，另外明講丟哪一顆：${discardEnv}=${live7}（會寫進出貨報告）`,
  };
}