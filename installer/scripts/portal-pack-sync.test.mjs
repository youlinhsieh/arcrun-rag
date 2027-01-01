// inkstone/arcrun-rag#406：畫面包要跟這一版內嵌的畫面對齊——判準與上架（假檔案、假網路演練）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { decidePortalSync, portalNeedsSignoff, inspectPortal, publishInspected, checkPortalQueue, floorLower, liveSourceCommit, checkStagePortalSource } from './portal-pack-sync.mjs';

const OLD = 'cae20cce'.repeat(8);
const NEW = 'd00a47bb'.repeat(8);
const MARKET = { bucket: 'b', accountId: 'a', publicBase: 'https://x/dist', installerBase: 'https://x' };
const T = { market: MARKET };
const GOOD = { schema: 1, files: { '/portal/index.html': { type: 'text/html', b64: false, data: '<html/>' } } };
const fakeBuild = (fp) => ({ packPath }) => { writeFileSync(packPath, JSON.stringify(GOOD)); return { ui_fingerprint: fp, file_count: 1, bytes: 10 }; };

test('判準：同一份不動；不同＋stage 順手上架；不同＋要簽核（prod）當場擋', () => {
  assert.equal(decidePortalSync({ live: { ui_fingerprint: NEW }, uiFingerprint: NEW, needSign: false }), 'same');
  assert.equal(decidePortalSync({ live: { ui_fingerprint: OLD }, uiFingerprint: NEW, needSign: false }), 'publish');
  assert.equal(decidePortalSync({ live: null, uiFingerprint: NEW, needSign: false }), 'publish');
  assert.equal(decidePortalSync({ live: { ui_fingerprint: OLD }, uiFingerprint: NEW, needSign: true }), 'blocked');
  assert.equal(decidePortalSync({ live: { ui_fingerprint: NEW }, uiFingerprint: NEW, needSign: true }), 'same');
});

test('prod 與宣告 requiresSignoff 的目標算要簽核；stage 班車不用', () => {
  assert.equal(portalNeedsSignoff('prod', T), true);
  assert.equal(portalNeedsSignoff('stage', T), false);
  assert.equal(portalNeedsSignoff('stage', { market: { ...MARKET, requiresSignoff: true } }), true);
});

test('stage 實撞重現：線上是舊畫面包、這一版內嵌的是新畫面 ⇒ 判 publish，上架後指標＝新指紋、floor＝這一版，並落帳', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'pps406-'));
  mkdirSync(join(repo, 'installer'));
  const insp = await inspectPortal({
    T, source: '/x', build: fakeBuild(NEW), now: new Date('2026-11-28T22:00:00Z'),
    readLive: async () => ({ version: '2026.11.28-cae20cc', ui_fingerprint: OLD, floor_bundle_version: '1.4.346' }),
  });
  assert.equal(decidePortalSync({ live: insp.live, uiFingerprint: insp.info.ui_fingerprint, needSign: false }), 'publish');
  const puts = [];
  let verified = null;
  const r = await publishInspected({
    inspected: insp, cfg: {}, T, targetName: 'stage', repoRoot: repo, floor: '1.4.351',
    run: (args, { label }) => puts.push(label),
    verify: async ({ expect }) => { verified = expect; },
    readLive: async () => ({ version: '2026.11.28-cae20cc', ui_fingerprint: OLD, floor_bundle_version: '1.4.346' }),
  });
  assert.deepEqual(puts, ['market/portal/packs/2026.11.28-d00a47b.json', 'market/portal/current.json']); // 包先、指標最後
  assert.equal(r.plan.pointer.ui_fingerprint, NEW);
  assert.equal(r.plan.pointer.floor_bundle_version, '1.4.351');
  assert.equal(r.plan.pointer.previous, '2026.11.28-cae20cc');
  assert.equal(verified.version, '2026.11.28-d00a47b');
  const led = JSON.parse(readFileSync(join(repo, 'installer', 'market-ledger.json'), 'utf8'));
  assert.ok(JSON.stringify(led).includes('2026.11.28-d00a47b'));
});

test('線上已是同一份畫面 ⇒ same，不上架', async () => {
  const insp = await inspectPortal({ T, source: '/x', build: fakeBuild(NEW), readLive: async () => ({ version: 'v', ui_fingerprint: NEW }) });
  assert.equal(decidePortalSync({ live: insp.live, uiFingerprint: insp.info.ui_fingerprint, needSign: true }), 'same');
});

test('同一份畫面已上過架 ⇒ 沿用那個包版，跨過 UTC 午夜也不換號（2026-12-12 1.4.425 實撞）', async () => {
  const { reusedPackVersion } = await import('./portal-pack-sync.mjs');
  const fp = 'b03bdc72f35d55795042631f6bd00fd1f9d53893c04bf9eea87dcef6d2167cc3';
  const ledger = { entries: [
    { kind: 'portal', version: '2026.12.11-2e00e98', ui_fingerprint: '2e00e98aaaa' },
    { kind: 'portal', version: '2026.12.11-b03bdc7', ui_fingerprint: fp },
    { kind: 'app', version: '2026.12.12-b03bdc7', ui_fingerprint: fp },
  ] };
  assert.equal(reusedPackVersion(ledger, fp), '2026.12.11-b03bdc7');
  assert.equal(reusedPackVersion(ledger, 'ffffffff'), null);
  assert.equal(reusedPackVersion({ entries: [] }, fp), null);
});

// ── inkstone/arcrun-rag#469：後上的包含先上的 ─────────────────────────────────
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
function mkArcrun() {
  const d = mkdtempSync(join(tmpdir(), 'arcrun469-'));
  sh(d, 'init', '-q', '-b', 'main');
  const c = (msg) => { writeFileSync(join(d, 'f'), msg); sh(d, 'add', '.'); sh(d, 'commit', '-q', '-m', msg); return sh(d, 'rev-parse', 'HEAD'); };
  const base = c('base');
  const a = c('畫面 A（inkstone/Arcrun#675）');
  sh(d, 'checkout', '-q', '-b', 'side', base);
  const b = c('畫面 B（inkstone/arcrun-rag#459）');
  sh(d, 'checkout', '-q', 'main');
  const a2 = c('A 之後');
  return { d, base, a, a2, b };
}
const liveAt = (src, floor = '1.4.448') => ({ version: '2026.12.17-45536b5', ticket: 'inkstone/Arcrun#675', floor_bundle_version: floor, ui_fingerprint: OLD, source_commit: src });
const gate = (o) => checkPortalQueue({ installerBase: 'https://x', floor: '1.4.448', ...o, readLive: o.readLive || (async () => o.packedLive) });

test('floorLower：按 x.y.z 數字比，不按字串', () => {
  assert.equal(floorLower('1.4.447', '1.4.448'), true);
  assert.equal(floorLower('1.4.448', '1.4.447'), false);
  assert.equal(floorLower('1.4.448', '1.4.448'), false);
  assert.equal(floorLower('1.4.99', '1.4.100'), true);
});

test('後代放行；同一顆放行', async () => {
  const g = mkArcrun();
  const r1 = await gate({ repo: g.d, sourceCommit: g.a2, packedLive: liveAt(g.a) });
  assert.equal(r1.ok, true); assert.equal(r1.status, 'descendant');
  const r2 = await gate({ repo: g.d, sourceCommit: g.a, packedLive: liveAt(g.a) });
  assert.equal(r2.ok, true);
});

test('實撞重現：非後代 ⇒ 擋，並列少掉的 commit 與票', async () => {
  const g = mkArcrun();
  const r = await gate({ repo: g.d, sourceCommit: g.b, packedLive: liveAt(g.a) });
  assert.equal(r.ok, false); assert.equal(r.status, 'missing-live');
  assert.match(r.message, /inkstone\/Arcrun#675/);
  assert.match(r.message, /2026\.12\.17-45536b5/);
  assert.match(r.message, /--with/);
});

test('打包後線上被別條線換掉 ⇒ 擋', async () => {
  const g = mkArcrun();
  const r = await gate({ repo: g.d, sourceCommit: g.a2, packedLive: liveAt(g.a), readLive: async () => ({ ...liveAt(g.a), version: '2026.12.17-65c32bc' }) });
  assert.equal(r.ok, false); assert.equal(r.status, 'live-changed');
});

test('floor 往下 ⇒ 擋；--floor-down 放行並回報理由', async () => {
  const g = mkArcrun();
  const r = await gate({ repo: g.d, sourceCommit: g.a2, packedLive: liveAt(g.a), floor: '1.4.447' });
  assert.equal(r.ok, false); assert.equal(r.status, 'floor-down'); assert.match(r.message, /--floor-down/);
  const r2 = await gate({ repo: g.d, sourceCommit: g.a2, packedLive: liveAt(g.a), floor: '1.4.447', floorDown: '舊主程式也能套' });
  assert.equal(r2.ok, true); assert.equal(r2.floorDown, '舊主程式也能套');
});

test('舊指標沒 source_commit ⇒ 用帳本同版號反查；反查不到才放行並寫明無法比對', async () => {
  const g = mkArcrun();
  const old = { ...liveAt(g.a) }; delete old.source_commit;
  const ledger = { entries: [{ kind: 'portal', version: old.version, source_commit: g.a }] };
  assert.equal(liveSourceCommit(old, ledger), g.a);
  const blocked = await gate({ repo: g.d, sourceCommit: g.b, packedLive: old, ledger });
  assert.equal(blocked.ok, false);
  const unknown = await gate({ repo: g.d, sourceCommit: g.b, packedLive: old, ledger: { entries: [] } });
  assert.equal(unknown.ok, true); assert.equal(unknown.status, 'unknown-live-source'); assert.match(unknown.message, /無法比對/);
});

test('fail closed：這一包查不到來源、或線上來源 repo 裡找不到 ⇒ 擋', async () => {
  const g = mkArcrun();
  assert.equal((await gate({ repo: g.d, sourceCommit: null, packedLive: liveAt(g.a) })).status, 'no-source');
  assert.equal((await gate({ repo: g.d, sourceCommit: g.a2, packedLive: liveAt('f'.repeat(40)) })).status, 'live-not-in-repo');
});

test('線上還沒有畫面包 ⇒ 放行', async () => {
  const r = await gate({ repo: '/x', sourceCommit: null, packedLive: null, readLive: async () => null });
  assert.equal(r.ok, true);
});

test('publishInspected 被閘擋下時：什麼都不上傳、不落帳；放行時指標與帳本都記 source_commit（與 floor_down）', async () => {
  const g = mkArcrun();
  const repo = mkdtempSync(join(tmpdir(), 'pps469-'));
  mkdirSync(join(repo, 'installer'));
  const mk = (commit) => inspectPortal({ T, source: g.d, build: fakeBuild(NEW), readSourceCommit: () => commit, now: new Date('2026-12-17T13:00:00Z'), ledger: { entries: [] },
    readLive: async () => liveAt(g.a) });
  const puts = [];
  const common = { cfg: {}, T, targetName: 'stage', repoRoot: repo, run: (a, { label }) => puts.push(label), verify: async () => {}, readLive: async () => liveAt(g.a) };
  await assert.rejects(publishInspected({ ...common, inspected: await mk(g.b), floor: '1.4.448' }), /不包含線上畫面包/);
  assert.deepEqual(puts, []);
  const r = await publishInspected({ ...common, inspected: await mk(g.a2), floor: '1.4.447', floorDown: '測試降 floor' });
  assert.equal(r.plan.pointer.source_commit, g.a2);
  const led = JSON.parse(readFileSync(join(repo, 'installer', 'market-ledger.json'), 'utf8'));
  const e = led.entries[led.entries.length - 1];
  assert.equal(e.source_commit, g.a2); assert.equal(e.floor_down, '測試降 floor');
});

test('單一 Stage 班車前置閘：現行引擎在 main 但畫面另支，先擋；實際併入後通過', async () => {
  const g = mkArcrun();
  const live = liveAt(g.b);
  const args = { repo: g.d, installerBase: 'https://x', readLive: async () => live, ledger: { entries: [] } };
  const blocked = await checkStagePortalSource({ ...args, sourceCommit: g.a2 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'missing-live');
  // Fixture branches edit the same file; keep both actual values in the resolution.
  try { sh(g.d, 'merge', '--no-ff', g.b); } catch { writeFileSync(join(g.d, 'f'), 'A 之後\n畫面 B'); sh(g.d, 'add', 'f'); sh(g.d, 'commit', '-m', 'fixture: preserve both'); }
  const merged = sh(g.d, 'rev-parse', 'HEAD');
  const ok = await checkStagePortalSource({ ...args, sourceCommit: merged });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'descendant');
});

test('單一 Stage 班車前置閘：讀取期間 Portal 指標被換，先擋', async () => {
  const g = mkArcrun(); let reads = 0;
  const live = liveAt(g.a);
  const r = await checkStagePortalSource({ repo: g.d, sourceCommit: g.a2, installerBase: 'https://x',
    readLive: async () => (++reads === 1 ? live : { ...live, version: '2026.12.18-1234567' }) });
  assert.equal(r.ok, false); assert.equal(r.status, 'live-changed');
});
