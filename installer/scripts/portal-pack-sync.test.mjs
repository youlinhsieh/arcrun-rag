// inkstone/arcrun-rag#406：畫面包要跟這一版內嵌的畫面對齊——判準與上架（假檔案、假網路演練）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decidePortalSync, portalNeedsSignoff, inspectPortal, publishInspected } from './portal-pack-sync.mjs';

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
