import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HOLD_TAG_RE, isHeldTag, verifyWorkersLive, sha256Hex } from './worker-readback.mjs';

const CODE = Buffer.from('export default {fetch(){return new Response("new")}}');
const OLD = Buffer.from('export default {fetch(){return new Response("rescue")}}'.repeat(3));
const manifest = (extra = {}) => ({ release: '1.4.505', core: [
  { name: 'arcrun-kbdb', main_module: 'worker.mjs', sha256: sha256Hex(CODE), bytes: CODE.length },
  { name: 'arcrun-cypher-executor', main_module: 'worker.mjs', sha256: sha256Hex(CODE), bytes: CODE.length },
], ...extra });

// 假 CF：live[worker] = { tag, content, trig }
function fakeCf(live) {
  return async (url) => {
    const m = String(url).match(/scripts\/([^/]+)\/(deployments|versions|content\/v2)/);
    const w = decodeURIComponent(m[1]); const L = live[w];
    const J = (o, s = 200) => ({ status: s, ok: s < 300, headers: { get: () => 'application/json' }, async json() { return o; }, async arrayBuffer() { return Buffer.from(JSON.stringify(o)); } });
    if (!L) return J({ success: false }, 404);
    if (m[2] === 'deployments') return J({ success: true, result: { deployments: [{ versions: [{ version_id: 'v2' }] }] } });
    if (m[2] === 'versions') return J({ success: true, result: { items: [
      { id: 'v2', number: 2, annotations: { 'workers/triggered_by': 'secret' } },
      { id: 'v1', number: 1, annotations: { 'workers/triggered_by': 'upload', 'workers/tag': L.tag || '' } } ] } });
    return { status: 200, ok: true, headers: { get: () => 'application/javascript+module' }, async arrayBuffer() { return L.content; } };
  };
}
const run = (live, mf = manifest(), opts = {}) => verifyWorkersLive({ manifest: mf, accountId: 'a', token: 't', fetchImpl: fakeCf(live), sleep: async () => {}, gapMs: 1, deadlineMs: 0, ...opts });

test('全部內容吻合且無保留標籤 ⇒ 過', async () => {
  const r = await run({ 'arcrun-kbdb': { content: CODE }, 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.ok, true); assert.equal(r.held.length, 0);
});
test('1.4.505 重現：KBDB 掛 rescue-897-test、內容不是 manifest 那份 ⇒ 不過，列出被保留與兩邊 sha', async () => {
  const r = await run({ 'arcrun-kbdb': { tag: 'rescue-897-test', content: OLD }, 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.held.map((x) => x.name), ['arcrun-kbdb']);
  const txt = r.lines.join('\n');
  assert.match(txt, /被保留（未放行）：arcrun-kbdb＝rescue-897-test/);
  assert.match(txt, /內容不符：線上 sha .*≠ manifest/);
});
test('manifest.supersedes 明示放行 ⇒ 標籤不算保留，列出放行；內容吻合就過', async () => {
  const r = await run({ 'arcrun-kbdb': { tag: 'rescue-897-test', content: CODE }, 'arcrun-cypher-executor': { content: CODE } }, manifest({ supersedes: ['rescue-897-test'] }));
  assert.equal(r.ok, true); assert.equal(r.released.length, 1);
  assert.match(r.lines.join('\n'), /放行：arcrun-kbdb＝rescue-897-test/);
});
test('放行了但內容仍不符 ⇒ 不過', async () => {
  const r = await run({ 'arcrun-kbdb': { tag: 'rescue-897-test', content: OLD }, 'arcrun-cypher-executor': { content: CODE } }, manifest({ supersedes: ['rescue-897-test'] }));
  assert.equal(r.ok, false); assert.equal(r.held.length, 0);
});
test('被保留是終局：不重試、立即不過', async () => {
  let calls = 0; const f = fakeCf({ 'arcrun-kbdb': { tag: 'hold-x', content: CODE }, 'arcrun-cypher-executor': { content: CODE } });
  const r = await verifyWorkersLive({ manifest: manifest(), accountId: 'a', token: 't', fetchImpl: async (u, i) => { calls++; return f(u, i); }, sleep: async () => { throw new Error('不該等'); }, deadlineMs: 1e9 });
  assert.equal(r.ok, false);
});
test('內容還沒換到（接力中）：重試到換好就過', async () => {
  const live = { 'arcrun-kbdb': { content: OLD }, 'arcrun-cypher-executor': { content: CODE } };
  let sleeps = 0;
  const r = await run(live, manifest(), { deadlineMs: 1e9, sleep: async () => { if (++sleeps === 2) live['arcrun-kbdb'].content = CODE; } });
  assert.equal(r.ok, true); assert.equal(sleeps, 2);
});
test('重試到期仍不符 ⇒ 不過', async () => {
  let t = 0;
  const r = await run({ 'arcrun-kbdb': { content: OLD }, 'arcrun-cypher-executor': { content: CODE } }, manifest(), { deadlineMs: 100, gapMs: 1, now: () => (t += 60) });
  assert.equal(r.ok, false);
});
test('worker 在線上不存在（404）⇒ 不過、終局', async () => {
  const r = await run({ 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.ok, false); assert.match(r.lines.join('\n'), /arcrun-kbdb.*HTTP 404/);
});
test('secret 版本不擋標籤判讀：最近上傳版的標籤才算（與安裝器同法）', async () => {
  const r = await run({ 'arcrun-kbdb': { tag: 'rescue-1', content: CODE }, 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.held[0].tag, 'rescue-1');
});
test('判法與安裝器同一條：HOLD_TAG_RE 與 worker.js 逐字相同', () => {
  const src = readFileSync(new URL('../oauth-prototype/worker.js', import.meta.url), 'utf8');
  assert.ok(src.includes(`const HOLD_TAG_RE = ${HOLD_TAG_RE.toString()};`));
  assert.equal(isHeldTag('Rescue-9', {}), true); assert.equal(isHeldTag('v1', {}), false);
});

// ── inkstone/arcrun-rag#541：prod 呼叫點 ──
import { resolveReadbackCoordinates, runTargetReadback } from './worker-readback.mjs';
const PT = { workerReadback: { accountIdEnv: 'X_ACC', tokenEnv: 'X_TOK' } };
const ENV = { X_ACC: 'acc', X_TOK: 'tok' };
const runProd = (live, mf = manifest(), over = {}) => runTargetReadback({ T: PT, manifest: mf, env: ENV, fetchImpl: fakeCf(live), verifyOpts: { sleep: async () => {}, gapMs: 1, deadlineMs: 0 }, ...over });

test('prod：全符合 ⇒ 過', async () => {
  const r = await runProd({ 'arcrun-kbdb': { content: CODE }, 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.ok, true); assert.equal(r.live.held.length, 0);
});
test('prod：被保留（rescue 標籤沒放行）⇒ 不過，列出是哪顆', async () => {
  const r = await runProd({ 'arcrun-kbdb': { tag: 'rescue-897', content: CODE }, 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.ok, false); assert.deepEqual(r.live.held.map((x) => x.name), ['arcrun-kbdb']);
  assert.match(r.lines.join('\n'), /被保留（未放行）：arcrun-kbdb＝rescue-897/);
});
test('prod：sha 不符 ⇒ 不過', async () => {
  const r = await runProd({ 'arcrun-kbdb': { content: OLD }, 'arcrun-cypher-executor': { content: CODE } });
  assert.equal(r.ok, false); assert.match(r.lines.join('\n'), /內容不符/);
});
test('prod：判準不能被放寬——verifyOpts 塞 supersedes／忽略旗標無效，同一份 manifest 同一個結果', async () => {
  const r = await runProd({ 'arcrun-kbdb': { tag: 'hold-x', content: CODE }, 'arcrun-cypher-executor': { content: CODE } }, manifest(), { verifyOpts: { sleep: async () => {}, gapMs: 1, deadlineMs: 0, ignoreHeld: true, lenient: true } });
  assert.equal(r.ok, false);
});
test('prod：--dry-run 不發任何請求', async () => {
  let calls = 0;
  const r = await runTargetReadback({ T: PT, manifest: manifest(), env: {}, dryRun: true, fetchImpl: async () => { calls++; throw new Error('不該呼叫'); } });
  assert.equal(r.ok, true); assert.equal(r.dryRun, true); assert.equal(calls, 0);
  assert.match(r.lines.join('\n'), /arcrun-kbdb、arcrun-cypher-executor/);
});
test('prod：環境沒給帳號／鑰匙 ⇒ 丟錯且只講名字', () => {
  assert.throws(() => resolveReadbackCoordinates({ T: PT, env: { X_ACC: 'a' } }), /X_TOK/);
  assert.throws(() => resolveReadbackCoordinates({ T: {}, env: ENV }), /沒宣告 workerReadback/);
});
test('登錄簿：prod 宣告了 workerReadback，stage 不需要（stage 走第 26 站）', () => {
  const cfg = JSON.parse(readFileSync(new URL('../ship.targets.json', import.meta.url), 'utf8'));
  assert.ok(cfg.targets.prod.workerReadback.accountIdEnv && cfg.targets.prod.workerReadback.tokenEnv);
  assert.equal(cfg.targets.stage.workerReadback, undefined);
});
