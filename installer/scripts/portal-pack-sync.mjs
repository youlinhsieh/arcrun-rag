/**
 * portal-pack-sync.mjs — 畫面包與「這一版內嵌的畫面」對齊（inkstone/arcrun-rag#406）
 *
 * ── 為什麼有這支 ────────────────────────────────────────────────────────────
 * #398 的畫面軟更新：用戶實例的 UI worker 每 60 秒讀安裝站的畫面包，實例版本 ≥ floor 就**整份套用、蓋過內嵌畫面**。
 * 畫面包只有 ship-portal 會更新；主程式出貨（ship.mjs）不會順手更新它 ⇒
 * 安裝站上舊的畫面包一直蓋掉新一版內嵌的畫面：版號換了、畫面沒換，用戶看不出來（2026-11-28 stage 1.4.350／1.4.351 實撞）。
 *
 * 判準（與 UI worker 無關，UI worker 在 Arcrun、本 repo 不 fork）：
 *   出主程式的這一刻，安裝站指標指的畫面包內容指紋，必須等於「這一版來源」打出來的畫面指紋。
 *   · 一樣 → 不動
 *   · 不一樣、不必簽核（stage 班車）→ 出貨線順手把這一版的畫面包上架（floor＝這一版），不靠人記得補跑 ship-portal
 *   · 不一樣、要簽核（prod）→ 在任何東西被改之前擋下，叫人先走 ship-portal 簽核（沒簽的畫面包不翻指標；
 *     而指標不換，舊畫面包就會蓋掉新內嵌畫面，所以不能放行）
 *
 * ── 後上的包含先上的（inkstone/arcrun-rag#469）────────────────────────────────
 * 病（2026-12-17 12:18 實撞）：Arcrun#675 那條線上 prod 畫面包 45536b5（floor 1.4.448），11 秒後 arcrun-rag#459 那條線
 * 上 65c32bc（floor 1.4.447）把它蓋掉——只比「指紋跟線上一不一樣」，不一樣就翻指標；指標也沒記來源，無從比。
 * 判準照搬 stage-queue-gate：翻指標前（stage、prod 都一樣，publishInspected 唯一入口）
 *   ① 重讀線上指標，跟打包時讀到的不同 ⇒ 擋（打包後被別條線換了）
 *   ② 這次的來源必須是線上指標 source_commit 的本身或後代；不是 ⇒ 擋，列少掉的 commit 與票
 *      舊指標沒 source_commit ⇒ 用帳本同版號反查；查不到才放行並寫明「無法比對」
 *   ③ floor 比線上低 ⇒ 擋，除非 --floor-down <理由>（理由進帳本）
 *
 * ship-portal.mjs（只出畫面）與 ship.mjs（出主程式）共用這裡的「打包／比對／上架」，不各寫一份。
 */
import { readFileSync, writeFileSync, mkdtempSync, realpathSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertMarketDeclared, appendMarketLedger, readMarketLedger } from './market-line.mjs';
import { packVersionOf, samePortal, planPortalPack, publishPortalPack, readLivePortal, verifyLivePortal } from './portal-pack-line.mjs';
import { cloudflareDeployEnv } from './cf-credential.mjs';
import { commitsIn, ticketsIn } from './stage-queue-gate.mjs';

/** 這一次該怎麼辦？（純函式） @returns {'same'|'publish'|'blocked'} */
export function decidePortalSync({ live, uiFingerprint, needSign }) {
  if (samePortal(live, uiFingerprint)) return 'same';
  return needSign ? 'blocked' : 'publish';
}

const gitIn = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const tryGit = (repo, args) => { try { return gitIn(repo, args); } catch { return null; } };
const isAncestor = (repo, a, b) => { try { gitIn(repo, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } };
const semverParts = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
/** floor 比較：a < b ？ */
export function floorLower(a, b) {
  const x = semverParts(a), y = semverParts(b);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); }
  return false;
}

/** 這一包的來源 commit：Arcrun 來源 repo 的 HEAD。讀不到回 null。 */
export function defaultSourceCommit(source) { return tryGit(source, ['rev-parse', 'HEAD']); }

/** 線上指標是從哪個 commit 打的：指標自己記的，沒有就用帳本同版號那筆反查；都沒有回 null。 */
export function liveSourceCommit(live, ledger) {
  if (!live) return null;
  if (live.source_commit) return live.source_commit;
  const hit = (ledger && Array.isArray(ledger.entries) ? ledger.entries : [])
    .filter((e) => e && e.kind === 'portal' && e.version === live.version && e.source_commit);
  return hit.length ? hit[hit.length - 1].source_commit : null;
}

/**
 * 線上畫面包是不是「這一版內嵌畫面的後繼」（inkstone/arcrun-rag#494）：
 * 帳本裡有一包的畫面指紋＝這一版內嵌畫面，而且它的來源是線上那一包來源的祖先
 * ⇒ 線上那一包是後來另外簽、另外上架的新畫面，已經包含這一版的畫面。
 * 這時不該把舊畫面翻回去，也不必為舊畫面另簽一張；維持線上那一包即可。
 * 只認帳本與 git 祖先關係，查不到就回 null（照舊處理）。
 */
export function liveSupersedesEmbedded({ repo, live, uiFingerprint, ledger }) {
  if (!live || !uiFingerprint) return null;
  const liveSrc = liveSourceCommit(live, ledger);
  if (!liveSrc) return null;
  const same = (ledger && Array.isArray(ledger.entries) ? ledger.entries : [])
    .filter((e) => e && e.kind === 'portal' && e.ui_fingerprint === uiFingerprint && e.source_commit);
  for (const e of same.slice().reverse()) {
    if (e.source_commit !== liveSrc && isAncestor(repo, e.source_commit, liveSrc)) {
      return { embeddedPack: e.version, embeddedSource: e.source_commit, liveSource: liveSrc };
    }
  }
  return null;
}

const listing = (commits, max = 12) => {
  const rows = commits.slice(0, max).map((c) => `       ${c.sha} ${c.subject.slice(0, 80)}${c.tickets.length ? `　[${c.tickets.join(' ')}]` : ''}`);
  if (commits.length > max) rows.push(`       …另 ${commits.length - max} 筆`);
  return rows.join('\n');
};

/**
 * 翻指標前的閘（純函式＋注入，可在臨時 git repo 演練）。
 * @param {object} p
 * @param {string} p.repo            Arcrun 來源 repo（查 commit 先後用）
 * @param {string|null} p.sourceCommit 這一包打自哪個 commit
 * @param {object|null} p.packedLive 打包時讀到的線上指標
 * @param {Function} p.readLive      現在重讀線上指標
 * @param {string} p.installerBase
 * @param {string} p.floor           這一包的 floor
 * @param {string} [p.floorDown]     明講要降 floor 的理由（進帳本）
 * @param {object} [p.ledger]
 * @returns {Promise<{ok:boolean,status:string,message:string,floorDown?:string}>}
 */
export async function checkPortalQueue({ repo, sourceCommit, packedLive, readLive, installerBase, floor, floorDown = '', ledger = null }) {
  const now = await readLive({ installerBase });
  const liveName = (l) => (l ? `${l.version}${l.ticket ? `（${l.ticket}）` : ''}` : '（無）');
  const verOf = (l) => (l ? l.version : null);
  // ① 打包後線上被換
  if (verOf(now) !== verOf(packedLive)) {
    return { ok: false, status: 'live-changed', message:
      `畫面包閘：打包之後線上指標被別條線換了——打包時是 ${liveName(packedLive)}，現在是 ${liveName(now)}。\n` +
      `     → 重跑（重新打包、重讀線上）；若這一包沒包含線上那一包的來源，會在下一關被擋。` };
  }
  if (!now) return { ok: true, status: 'no-live', message: '畫面包閘：線上還沒有畫面包，直接上 ✓' };

  const problems = [];
  let status = 'ok';
  let note = '';
  // ② 來源必須是線上那一包的本身或後代
  const liveSrc = liveSourceCommit(now, ledger);
  if (!liveSrc) {
    note = `無法比對來源：線上畫面包 ${liveName(now)} 沒記來源 commit、帳本也反查不到（舊指標）——放行；這一包起指標會記 source_commit。`;
  } else if (!sourceCommit) {
    problems.push(`查不到這一包打自哪個 commit（${repo} 讀不到 HEAD），無法確認有沒有包含線上那一包 ${liveSrc.slice(0, 7)}（fail closed）。`);
    status = 'no-source';
  } else {
    const liveFull = tryGit(repo, ['rev-parse', '--verify', '-q', `${liveSrc}^{commit}`]);
    if (!liveFull) {
      problems.push(`線上畫面包 ${liveName(now)} 的來源 ${liveSrc.slice(0, 7)} 在 ${repo} 找不到，無法比先後。\n     → git -C ${repo} fetch origin（Artifacts 用 artifacts-git.sh）後重跑。`);
      status = 'live-not-in-repo';
    } else if (liveFull !== sourceCommit && !isAncestor(repo, liveFull, sourceCommit)) {
      const missing = commitsIn(repo, `${sourceCommit}..${liveFull}`);
      const tix = ticketsIn(missing.flatMap((c) => c.tickets).join(' '));
      problems.push(
        `這一包來源 ${sourceCommit.slice(0, 7)} 不包含線上畫面包 ${liveName(now)} 的來源 ${liveFull.slice(0, 7)}——出了等於把別條線已上架的畫面蓋掉。\n` +
        `     少了 ${missing.length} 筆，涉及票：${tix.join(' ') || '無'}：\n${listing(missing)}\n` +
        `     → 用含兩者的來源重打（先把兩條線併進同一個 main 再出）；兩張票要一班車簽，用 ship-portal --with 讓同一個包版號被兩邊簽。`);
      status = 'missing-live';
    }
  }
  // ③ floor 不准往下
  let usedFloorDown;
  if (floorLower(floor, now.floor_bundle_version)) {
    if (floorDown) usedFloorDown = floorDown;
    else {
      problems.push(`floor ${floor} 比線上的 ${now.floor_bundle_version} 低——舊主程式的實例會套到要求新主程式的畫面。\n     → 用不低於 ${now.floor_bundle_version} 的 --floor；真要降，明講理由：--floor-down "<理由>"（會進帳本）。`);
      if (status === 'ok') status = 'floor-down';
    }
  }
  if (problems.length) return { ok: false, status, message: `畫面包閘：不准翻指標（線上是 ${liveName(now)}，floor ${now.floor_bundle_version}）。\n  · ${problems.join('\n  · ')}` };
  return {
    ok: true, status: note ? 'unknown-live-source' : 'descendant', floorDown: usedFloorDown,
    message: note ? `畫面包閘：${note}` : `畫面包閘：這一包包含線上 ${liveName(now)} 的來源 ✓${usedFloorDown ? `（⚠️ 降 floor ${now.floor_bundle_version}→${floor}：${usedFloorDown}）` : ''}`,
  };
}

/** 單一 Stage 班車的前置檢查：引擎祖先已過閘，仍要在重編／出貨前確認現行畫面包來源。
 * 使用原 publish 閘的 ancestry 判準；這個階段還沒算下次引擎版號，floor 只在正式 publish 閘再次核對。
 * 保留原本的 no-live／舊指標無來源處理，不另造第二套判準。候選未包含現行畫面包時直接拒絕。
 */
export async function checkStagePortalSource({ repo, sourceCommit, installerBase, ledger, readLive = readLivePortal }) {
  const packedLive = await readLive({ installerBase });
  return checkPortalQueue({ repo, sourceCommit, packedLive, readLive, installerBase, ledger,
    floor: packedLive?.floor_bundle_version });
}

/** 目標要不要簽核畫面包（與 ship-portal 同一條判準）。 */
export const portalNeedsSignoff = (targetName, T) => targetName === 'prod' || (T && T.market && T.market.requiresSignoff === true);

/** 預設的打包：在 Arcrun 來源跑 build-portal-pack（同一個 buildUiWorker、同三道閘；本 repo 不 build）。 */
function defaultBuild({ source, packPath }) {
  const packScript = join(source, 'scripts', 'build-portal-pack.mjs');
  if (!existsSync(packScript)) throw new Error(`來源沒有 scripts/build-portal-pack.mjs：${packScript}（Arcrun 要先含 inkstone/arcrun-rag#398 的那一版）`);
  const out = execFileSync('node', [realpathSync(packScript), '--out', packPath], { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out.trim().split('\n').pop());
}

/** 打包並跟線上比。@returns {{dir,packPath,info,live,version}} */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * 同一份畫面（指紋相同）已經用某個包版上過架 ⇒ 沿用那個包版，不因為跨過 UTC 午夜就換號。
 * 病（2026-12-12 1.4.425 實撞）：stage 12-11 上的是 2026.12.11-b03bdc7，leo 12-12 簽，prod 出貨重算成
 * 2026.12.12-b03bdc7 ⇒ 簽過的那個號碼對不上，要再簽一次（正是 inkstone/arcrun-rag#438 要拔掉的事）。
 * 包版的後綴本來就是內容指紋（samePortal 也說「隔天重跑不該算變動」），日期只是第一次上架的那天。
 */
export function reusedPackVersion(ledger, uiFingerprint) {
  const hit = (ledger && Array.isArray(ledger.entries) ? ledger.entries : [])
    .filter((e) => e && e.kind === 'portal' && e.ui_fingerprint === uiFingerprint && PACK_VERSION_OK.test(String(e.version || '')));
  return hit.length ? hit[hit.length - 1].version : null;
}
const PACK_VERSION_OK = /^\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7}$/;

export async function inspectPortal({ T, source, build = defaultBuild, readLive = readLivePortal, readSourceCommit = defaultSourceCommit, now = new Date(), ledger = readMarketLedger(REPO_ROOT) }) {
  assertMarketDeclared(T.market);
  const dir = mkdtempSync(join(tmpdir(), 'portal-pack-'));
  const packPath = join(dir, 'pack.json');
  const info = build({ source, packPath });
  const live = await readLive({ installerBase: T.market.installerBase });
  const version = reusedPackVersion(ledger, info.ui_fingerprint) || packVersionOf(info.ui_fingerprint, now);
  return { dir, packPath, info, live, version, source, sourceCommit: readSourceCommit(source) || null };
}

/** 上架：包 → 指標最後 → 從實例會走的路讀回 → 落帳。@returns {{plan, ledgerPath}} */
export async function publishInspected({ inspected, cfg, T, targetName, repoRoot, floor, ticket = null, run = null, verify = verifyLivePortal, readLive = readLivePortal, floorDown = '' }) {
  const { dir, packPath, info, live, version, source, sourceCommit } = inspected;
  // inkstone/arcrun-rag#469：翻指標前最後一道——stage、prod 都過這裡（ship-portal 與 ship.mjs 共用）
  const ledgerBefore = readMarketLedger(repoRoot);
  const gate = await checkPortalQueue({ repo: source, sourceCommit, packedLive: live, readLive, installerBase: T.market.installerBase, floor, floorDown, ledger: ledgerBefore });
  if (!gate.ok) throw new Error(gate.message);
  const cred = run ? { env: {} } : cloudflareDeployEnv({ cfg, accountId: T.market.accountId, startDir: repoRoot });
  const plan = planPortalPack({ packPath, uiFingerprint: info.ui_fingerprint, fileCount: info.file_count, version, floor, ticket, previous: live ? live.version : null, sourceCommit });
  const doRun = run || ((args, { label }) => {
    for (let i = 1; i <= 8; i++) {
      try { execFileSync('npx', args, { cwd: tmpdir(), env: { ...process.env, ...cred.env }, stdio: 'pipe' }); return; }
      catch (e) { if (i === 8) throw new Error(`上傳 ${label} 失敗：${String(e.stderr || e.message).slice(0, 300)}`); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); }
    }
  });
  const r = publishPortalPack({ plan, market: T.market, run: doRun, writePointer: (j) => { const p = join(dir, 'current.json'); writeFileSync(p, JSON.stringify(j, null, 2)); return p; } });
  await verify({ installerBase: T.market.installerBase, expect: plan.pointer });
  const ledgerPath = join(repoRoot, 'installer', 'market-ledger.json');
  const ledger = appendMarketLedger(readMarketLedger(repoRoot), {
    kind: 'portal', version, target: targetName, at: plan.pointer.published_at, ticket, previous: plan.pointer.previous,
    floor_bundle_version: floor, ui_fingerprint: info.ui_fingerprint,
    ...(sourceCommit ? { source_commit: sourceCommit } : {}),
    ...(gate.floorDown ? { floor_down: gate.floorDown } : {}),
  });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
  return { plan, packKey: r.packKey, pointerKey: r.pointerKey, ledgerPath, gate };
}
