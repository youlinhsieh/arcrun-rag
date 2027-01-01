/**
 * worker-readback.mjs — 出貨線第 26 站之後的「逐顆讀回線上內容」（inkstone/arcrun-rag#539）
 *
 * 2026-12-31 測試站 1.4.505：29/29 全過，但 arcrun-kbdb 仍掛救援標籤 rescue-897-test，
 * 線上內容 sha 34062f5f… ≠ manifest 1fb07a9b…（線上 717316 bytes、manifest 819745 bytes）。
 * 第 25、26 站只比對 /health 版號與 Secret 名單，從沒讀回「每顆 worker 實際跑的程式」。
 *
 * 這支做三件事（純函式＋fetch 注入，可離線演練；只讀，不寫任何東西、不印金鑰值）：
 *   ① 每顆 manifest.core 的 worker：讀線上「最近一次上傳程式的版本」的 workers/tag
 *      （與安裝器 findHeldWorkers 同一套判法：secret／設定版本不算，往前找 upload／version_upload）。
 *   ② 標籤是 rescue-／hold- 開頭且 manifest.supersedes 沒有明示放行 ⇒ 被保留（held）⇒ 整班不算過，
 *      並列出是哪顆、什麼標籤。被 supersedes 放行的也列出（看得到放行發生了）。
 *   ③ 讀回線上主模組內容算 sha256，與 manifest 該顆的 sha256 比對；不符 ⇒ 不算過（列出兩邊 sha 前 16 碼與 bytes）。
 * 讀不到（401／5xx／連不上／worker 不存在）一律算不過，不當成沒事。
 * 內容不符但沒被保留 ⇒ 可能是安裝器背景接力還在跑：有界重試到 deadline 才判不過；
 * 被保留是終局狀態（等也不會自己好），立即不過。
 * prod 與 stage 用同一套判準，沒有任何「prod 放寬」或「stage 放行」的分支。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 與 installer/oauth-prototype/worker.js 的 HOLD_TAG_RE 同一條（worker-readback.test.mjs 會讀該檔比對，兩邊漂移就紅）。
export const HOLD_TAG_RE = /^(rescue|hold)-/i;

export function isHeldTag(tag, manifest) {
  const t = String(tag || '');
  if (!HOLD_TAG_RE.test(t)) return false;
  const sup = manifest && Array.isArray(manifest.supersedes) ? manifest.supersedes.map((x) => String(x).toLowerCase()) : [];
  return !sup.includes(t.toLowerCase());
}

export const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const short = (s) => String(s || '').slice(0, 16) || '（無）';

async function cf(fetchImpl, token, path) {
  const r = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, { headers: { authorization: `Bearer ${token}` } });
  return r;
}
async function cfJson(fetchImpl, token, path) {
  const r = await cf(fetchImpl, token, path);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) { const e = new Error(`HTTP ${r.status} ${path.split('?')[0]}`); e.status = r.status; throw e; }
  return j.result !== undefined ? j.result : j;
}

/** 線上「最近一次上傳程式的版本」的標籤（現役版本可能不只一個：各取一個，回第一個被保留的／否則第一個）。 */
export async function readLiveTag({ fetchImpl, token, accountId, worker }) {
  const base = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(worker)}`;
  const d = await cfJson(fetchImpl, token, `${base}/deployments`);
  const deps = (d && d.deployments) || [];
  const vids = ((deps[0] && deps[0].versions) || []).map((x) => x && x.version_id).filter(Boolean);
  if (!vids.length) throw new Error('沒有現役版本');
  const items = [];
  for (let page = 1; page <= 8; page++) {
    const lr = await cfJson(fetchImpl, token, `${base}/versions?per_page=50&page=${page}`);
    const got = ((lr && lr.items) || []).filter((it) => it && it.id);
    items.push(...got);
    if (got.length < 50) break;
  }
  items.sort((x, y) => (y.number || 0) - (x.number || 0));
  const tags = [];
  for (const vid of vids) {
    const at = items.findIndex((it) => it.id === vid);
    if (at < 0) throw new Error('現役版本不在版本清單');
    let code = null;
    for (let k = at; k < items.length; k++) {
      const ann = items[k].annotations;
      if (!ann || typeof ann !== 'object') throw new Error('版本沒有 annotations 欄位');
      const by = ann['workers/triggered_by'];
      if (by === 'upload' || by === 'version_upload') { code = ann; break; }
    }
    if (!code) throw new Error('版本清單裡找不到上傳程式的版本');
    tags.push(String(code['workers/tag'] || ''));
  }
  return tags;
}

/** 線上主模組內容（單模組回原文；多模組回 multipart，取 mainModule 那一份）。回 Buffer。 */
export async function readLiveContent({ fetchImpl, token, accountId, worker, mainModule }) {
  const r = await cf(fetchImpl, token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(worker)}/content/v2`);
  if (!r.ok) { const e = new Error(`讀內容 HTTP ${r.status}`); e.status = r.status; throw e; }
  const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
  if (/multipart\//i.test(ct)) {
    const buf = Buffer.from(await r.arrayBuffer());
    const fd = await new Response(buf, { headers: { 'content-type': ct } }).formData();
    const f = fd.get(mainModule || 'worker.mjs') || [...fd.values()].find((v) => typeof v !== 'string');
    if (!f || typeof f === 'string') throw new Error('multipart 裡找不到主模組');
    return Buffer.from(await f.arrayBuffer());
  }
  return Buffer.from(await r.arrayBuffer());
}

/** 一輪：逐顆讀回並判定。不重試、不丟例外（每顆的錯都落在該顆的 problems）。 */
export async function inspectOnce({ manifest, accountId, token, fetchImpl = fetch }) {
  const rows = [];
  for (const c of (manifest.core || [])) {
    const row = { name: c.name, expectSha: c.sha256 || c.source_content_sha256 || '', expectBytes: c.bytes || c.js_bytes || null,
      tag: '', held: false, released: false, liveSha: '', liveBytes: null, problems: [], terminal: false };
    try {
      const tags = await readLiveTag({ fetchImpl, token, accountId, worker: c.name });
      const sup = tags.find((t) => HOLD_TAG_RE.test(t));
      row.tag = sup || tags[0] || '';
      for (const t of tags) if (isHeldTag(t, manifest)) { row.held = true; row.tag = t; }
      row.released = !row.held && tags.some((t) => HOLD_TAG_RE.test(t));
      if (row.held) { row.problems.push(`被保留：標籤 ${row.tag}，manifest.supersedes 沒有放行`); row.terminal = true; }
    } catch (e) { row.problems.push(`讀不到線上標籤：${e.message}`); if (e.status === 404) row.terminal = true; }
    try {
      const buf = await readLiveContent({ fetchImpl, token, accountId, worker: c.name, mainModule: c.main_module });
      row.liveSha = sha256Hex(buf); row.liveBytes = buf.length;
      if (!row.expectSha) row.problems.push('manifest 這一顆沒有 sha256，無法比對');
      else if (row.liveSha !== row.expectSha) {
        row.problems.push(`內容不符：線上 sha ${short(row.liveSha)}（${buf.length} bytes）≠ manifest ${short(row.expectSha)}${row.expectBytes ? `（${row.expectBytes} bytes）` : ''}`);
      }
    } catch (e) { row.problems.push(`讀不到線上內容：${e.message}`); if (e.status === 404) row.terminal = true; }
    rows.push(row);
  }
  return rows;
}

/**
 * 整站判定：有任何一顆 problems ⇒ 不過。被保留／404 是終局，立即不過；其餘（內容還沒換到、暫時讀不到）
 * 有界重試到 deadlineMs（預設等同安裝器背景接力上限＋5 分鐘），撞到才判不過。
 */
export async function verifyWorkersLive({ manifest, accountId, token, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), deadlineMs = 25 * 60 * 1000, gapMs = 15000 }) {
  const t0 = now();
  let rows;
  for (;;) {
    rows = await inspectOnce({ manifest, accountId, token, fetchImpl });
    const bad = rows.filter((r) => r.problems.length);
    if (!bad.length || bad.some((r) => r.terminal) || now() - t0 >= deadlineMs) break;
    await sleep(gapMs);
  }
  const bad = rows.filter((r) => r.problems.length);
  const held = rows.filter((r) => r.held);
  const released = rows.filter((r) => r.released);
  const lines = [
    `逐顆讀回線上內容：${rows.length} 顆，符合 manifest ${rows.length - bad.length} 顆，不符 ${bad.length} 顆`,
    `被保留（未放行）：${held.length ? held.map((r) => `${r.name}＝${r.tag}`).join('、') : '無'}`,
    `標籤已被 manifest.supersedes 放行：${released.length ? released.map((r) => `${r.name}＝${r.tag}`).join('、') : '無'}`,
    ...rows.map((r) => `  ${r.problems.length ? '✘' : '✔'} ${r.name}｜sha ${short(r.liveSha)}${r.problems.length ? `｜${r.problems.join('；')}` : ''}`),
  ];
  return { ok: bad.length === 0, rows, held, released, bad, lines, waitedMs: now() - t0 };
}

// ══════════════════════════════════════════════════════════════════════════
// prod 呼叫點（inkstone/arcrun-rag#541）
// ══════════════════════════════════════════════════════════════════════════
// prod 沒有 instance-update 站（正式站引擎由 leo 在 Portal 按「立即更新」），所以第 26 站的呼叫碰不到 prod。
// 這裡讓 prod 也走「同一份」verifyWorkersLive——判準一個字不改、不接受任何放寬參數：
// 登錄簿（ship.targets.json → targets.<t>.workerReadback）只宣告「帳號 id 與鑰匙的環境變數**名字**」（D36：值只在環境），
// 按完更新後跑 `node installer/scripts/worker-readback.mjs --target prod`，被保留未放行或 sha 不符就 exit 1。
// 只發 GET；--dry-run 連 GET 都不發，只印會讀什麼。

/** 依登錄簿宣告解出「讀哪個帳號、用哪把鑰匙」。缺任何一樣就丟（不猜、不退回別的帳號）。只回名字與值，呼叫方不得印值。 */
export function resolveReadbackCoordinates({ T, env = process.env }) {
  const W = T && T.workerReadback;
  if (!W || !W.accountIdEnv || !W.tokenEnv) {
    throw new Error('這個目標沒宣告 workerReadback（installer/ship.targets.json → targets.<目標>.workerReadback：accountIdEnv／tokenEnv 兩個環境變數名字）。');
  }
  const accountId = env[W.accountIdEnv];
  const token = env[W.tokenEnv];
  const missing = [!accountId && W.accountIdEnv, !token && W.tokenEnv].filter(Boolean);
  if (missing.length) throw new Error(`環境變數沒有值：${missing.join('、')}（只寫名字，值由環境給；不退回別的帳號或別把鑰匙）`);
  return { accountId, token, accountIdEnv: W.accountIdEnv, tokenEnv: W.tokenEnv };
}

/**
 * prod／任何宣告了 workerReadback 的目標：讀回並判定。dryRun ⇒ 不發任何請求，只列計畫。
 * @returns {{ ok: boolean, dryRun: boolean, lines: string[], live?: object }}
 */
export async function runTargetReadback({ T, manifest, env = process.env, fetchImpl = fetch, dryRun = false, verifyOpts = {} }) {
  const names = (manifest.core || []).map((c) => c.name);
  if (dryRun) {
    const W = (T && T.workerReadback) || {};
    return { ok: true, dryRun: true, lines: [
      `預演（--dry-run）：不發任何請求、不寫任何東西`,
      `帳號 id 來自環境變數 ${W.accountIdEnv || '（未宣告）'}、鑰匙來自 ${W.tokenEnv || '（未宣告）'}（只列名字）`,
      `manifest release ${manifest.release || '（無）'}，會逐顆讀回 ${names.length} 顆：${names.join('、')}`,
      '每顆做兩次 GET：deployments＋versions（讀標籤）、content/v2（讀內容算 sha256）；判準同出貨線第 26 站，無放寬參數',
    ] };
  }
  const { accountId, token } = resolveReadbackCoordinates({ T, env });
  // 判準不開放覆寫：只轉傳「怎麼等」的參數（deadline／gap／sleep／now），其餘一律用預設。
  const { deadlineMs, gapMs, sleep, now } = verifyOpts;
  const live = await verifyWorkersLive({ manifest, accountId, token, fetchImpl, ...(deadlineMs !== undefined && { deadlineMs }), ...(gapMs !== undefined && { gapMs }), ...(sleep && { sleep }), ...(now && { now }) });
  return { ok: live.ok, dryRun: false, lines: live.lines, live };
}

const expandHome = (p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

async function cli(argv) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const flag = (n) => argv.includes(n);
  const here = dirname(fileURLToPath(import.meta.url));
  const cfg = JSON.parse(readFileSync(join(here, '..', 'ship.targets.json'), 'utf8'));
  const name = opt('--target');
  const T = name && cfg.targets && cfg.targets[name];
  if (!T) { console.error(`用法：node installer/scripts/worker-readback.mjs --target <${Object.keys(cfg.targets).join('|')}> [--manifest <path>] [--dry-run]`); return 2; }
  if (!T.workerReadback) { console.error(`目標 ${name} 沒宣告 workerReadback`); return 2; }
  const manifestPath = resolve(expandHome(opt('--manifest') || join(T.bundles.dir, 'manifest.json')));
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (e) { console.error(`讀不到 manifest（${manifestPath}）：${e.message}`); return 2; }
  try {
    const r = await runTargetReadback({ T, manifest, dryRun: flag('--dry-run') });
    console.log(`━━━ 逐顆讀回線上 worker（${name}，manifest ${manifestPath}）━━━`);
    for (const l of r.lines) console.log(l);
    if (r.dryRun) return 0;
    console.log(r.ok ? `\n✅ ${name} 線上每顆 worker 都與 manifest 一致，無未放行的保留標籤` : `\n❌ ${name} 線上 worker 與 manifest 不一致或有被保留未放行的顆：整班不算過，不要報全過`);
    return r.ok ? 0 : 1;
  } catch (e) { console.error(`❌ ${e.message}`); return 2; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli(process.argv.slice(2)).then((c) => process.exit(c));
}
