/**
 * ship-signoff-plan.mjs — 這一班 prod 要簽的「全部版號」一次列齊、一次檢查（inkstone/arcrun-rag#438）
 *
 * 病（2026-12-11 兩次、12-06／07 一次）：簽核單只列了引擎版號，畫面包版號沒進同一張單 ⇒
 *   ship-portal 回「這一版 <畫面包> 還沒有簽核人放行」、ship.mjs prod 停在 version 站，leo 為同一班簽第二張。
 *   出貨線一次只問一個版號、一次只講一個缺口 ⇒ 缺口是「等出貨才一個一個發現」。
 *
 * 這支做三件事（只讀，不寫任何簽核、不產生任何放行憑證；放行仍只認 AHub 簽核看板）：
 *   ① planShipmentVersions：這一班要出的每一條線各有什麼版號（引擎／畫面包／市集），哪些要簽核
 *   ② checkShipmentArmed：把每個要簽的版號都去問 AHub，**一次**回「哪些已放行、哪些還缺」；
 *      有缺就丟**一個**錯，列出全部缺的版號（開單當下就看得到整班，不是缺一個報一個）
 *   ③ 命令列（--engine <版號> --ticket <票>）：開簽核單之前跑，印出「這張單要涵蓋的版號」；
 *      加 --check 就去問 AHub 目前每一個版號放行了沒（缺任何一個 exit 1）。
 *
 * 🔴 不降防線：每個版號仍各自要簽核人放行（checkTicketArmed）；這裡只是把「要簽哪些」說齊。
 */
import { checkTicketArmed, normVersion } from './ticket-arm-guard.mjs';

/**
 * @param {object} o
 * @param {string} o.engine                引擎（零件包）版號，必填
 * @param {string|null} [o.portal]         畫面包版號；null＝這班畫面包不動
 * @param {string|null} [o.market]         市集版號；null＝沒有市集或不動
 * @returns {{kind:'engine'|'portal'|'market', version:string, label:string}[]} 去重、保持引擎→畫面包→市集順序
 */
export function planShipmentVersions({ engine, portal = null, market = null } = {}) {
  if (!engine || typeof engine !== 'string') throw new Error('planShipmentVersions 缺引擎版號（engine）——一班至少有引擎。');
  const out = [{ kind: 'engine', version: normVersion(engine), label: '引擎' }];
  if (portal) out.push({ kind: 'portal', version: normVersion(portal), label: '畫面包' });
  if (market) out.push({ kind: 'market', version: normVersion(market), label: '市集' });
  const seen = new Set();
  return out.filter((v) => (seen.has(v.version) ? false : (seen.add(v.version), true)));
}

/**
 * 一次問完整班；有缺丟一個錯（列全部缺的），全過回每條的放行證據。
 * @param {object} o
 * @param {ReturnType<typeof planShipmentVersions>} o.versions
 * @param {string} o.repo @param {number} o.issue  簽核單
 * @param {Function} [o.check] 測試注入；預設 checkTicketArmed
 */
export async function checkShipmentArmed({ versions, repo, issue, check = checkTicketArmed, ...rest }) {
  if (!Array.isArray(versions) || !versions.length) throw new Error('checkShipmentArmed 缺 versions。');
  const armed = [];
  const missing = [];
  for (const v of versions) {
    try {
      armed.push({ ...v, result: await check({ version: v.version, repo, issue, ...rest }) });
    } catch (e) {
      missing.push({ ...v, reason: String(e.message || e).split('\n')[0] });
    }
  }
  if (missing.length) throw new Error(shipmentMissingMessage({ versions, armed, missing, repo, issue }));
  return { armed };
}

/** 開簽核單要填的欄位：引擎版號當主版號（version），其餘進 also_versions（inkstone/arcrun-rag#438）。 */
export function signoffRequestFields(versions) {
  if (!Array.isArray(versions) || !versions.length) throw new Error('signoffRequestFields 缺 versions。');
  const [main, ...rest] = versions;
  return { version: main.version, also_versions: rest.map((v) => v.version), title: `出 ${versions.map((v) => `${v.label} ${v.version}`).join('＋')}` };
}

export function shipmentMissingMessage({ versions, armed, missing, repo, issue }) {
  const all = versions.map((v) => `${v.label} \`${v.version}\``).join('、');
  const lines = [
    `這一班（${all}）在 inkstone/${repo}#${issue} 上還有 ${missing.length} 個版號沒有簽核人放行：`,
    ...missing.map((m) => `     ✗ ${m.label} \`${m.version}\`——${m.reason}`),
    ...armed.map((a) => `     ✓ ${a.label} \`${a.version}\` 已放行`),
    `     → 這一班要簽的版號是上面全部：開**一張**簽核單把整班列齊（arcrun_ahub_request_signoff：version 填引擎版號，` +
    `also_versions 填其餘版號；簽核人簽一次，每個版號各留一行 ARM，各條出貨線認各自那一行）。同一張票上先開的單用 withdraw／keep 交代，不要一次補一個。` +
    `開單前可跑 node installer/scripts/ship-signoff-plan.mjs --engine <引擎版號> --ticket inkstone/${repo}#${issue}，它會印出開單要填的欄位。`,
  ];
  return lines.join('\n');
}

// ── 命令列 ────────────────────────────────────────────────────────────────
async function cli() {
  const { readFileSync } = await import('node:fs');
  const { join, resolve, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { inspectPortal, decidePortalSync, portalNeedsSignoff } = await import('./portal-pack-sync.mjs');
  const { resolveArmTicket } = await import('./ticket-arm-guard.mjs');
  const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
  const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const targetName = arg('--target') || 'prod';
  const engine = arg('--engine');
  if (!engine) { console.error('用法：--engine <引擎版號> [--target prod] [--ticket owner/repo#N] [--market <市集版號>] [--check]'); return 2; }
  const cfg = JSON.parse(readFileSync(join(REPO_ROOT, 'installer', 'ship.targets.json'), 'utf8'));
  const T = cfg.targets && cfg.targets[targetName];
  if (!T) { console.error(`沒有目標 ${targetName}（installer/ship.targets.json）`); return 2; }
  let portal = null;
  if (T.market) {
    const source = resolve(arg('--source') || process.env.ARCRUN_SOURCE || resolve(REPO_ROOT, cfg.source.arcrunRepo));
    const insp = await inspectPortal({ T, source });
    const d = decidePortalSync({ live: insp.live, uiFingerprint: insp.info.ui_fingerprint, needSign: portalNeedsSignoff(targetName, T) });
    if (d !== 'same') portal = insp.version;
  }
  const versions = planShipmentVersions({ engine, portal, market: arg('--market') || null });
  console.log(`這一班（${targetName}）要簽的版號——簽核單要涵蓋全部：`);
  for (const v of versions) console.log(`  · ${v.label}  ${v.version}`);
  if (!portal && T.market) console.log('  （畫面包與線上同一份，這班不用簽畫面包）');
  const f = signoffRequestFields(versions);
  console.log(`開一張單就夠（arcrun_ahub_request_signoff）：\n  title: ${f.title}\n  version: ${f.version}\n  also_versions: ${JSON.stringify(f.also_versions)}`);
  if (!process.argv.includes('--check')) return 0;
  const t = resolveArmTicket({ armTicket: T.armTicket, shipTicket: arg('--ticket') });
  if (!t) { console.error('--check 需要 --ticket owner/repo#N'); return 2; }
  await checkShipmentArmed({ versions, repo: t.repo, issue: t.issue });
  console.log('✔ 整班版號都已放行');
  return 0;
}
if (import.meta.url === `file://${process.argv[1]}`) cli().then((c) => process.exit(c), (e) => { console.error('✖ ' + e.message); process.exit(1); });
