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

/** 這一次該怎麼辦？（純函式） @returns {'same'|'publish'|'blocked'} */
export function decidePortalSync({ live, uiFingerprint, needSign }) {
  if (samePortal(live, uiFingerprint)) return 'same';
  return needSign ? 'blocked' : 'publish';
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

export async function inspectPortal({ T, source, build = defaultBuild, readLive = readLivePortal, now = new Date(), ledger = readMarketLedger(REPO_ROOT) }) {
  assertMarketDeclared(T.market);
  const dir = mkdtempSync(join(tmpdir(), 'portal-pack-'));
  const packPath = join(dir, 'pack.json');
  const info = build({ source, packPath });
  const live = await readLive({ installerBase: T.market.installerBase });
  const version = reusedPackVersion(ledger, info.ui_fingerprint) || packVersionOf(info.ui_fingerprint, now);
  return { dir, packPath, info, live, version };
}

/** 上架：包 → 指標最後 → 從實例會走的路讀回 → 落帳。@returns {{plan, ledgerPath}} */
export async function publishInspected({ inspected, cfg, T, targetName, repoRoot, floor, ticket = null, run = null, verify = verifyLivePortal }) {
  const { dir, packPath, info, live, version } = inspected;
  const cred = run ? { env: {} } : cloudflareDeployEnv({ cfg, accountId: T.market.accountId, startDir: repoRoot });
  const plan = planPortalPack({ packPath, uiFingerprint: info.ui_fingerprint, fileCount: info.file_count, version, floor, ticket, previous: live ? live.version : null });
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
  });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
  return { plan, packKey: r.packKey, pointerKey: r.pointerKey, ledgerPath };
}
