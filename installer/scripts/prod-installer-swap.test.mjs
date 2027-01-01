import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, preflight, verifyReadback, renderDrillConfig, tomlTopVar, TARGETS } from './prod-installer-swap.mjs';

const PIN = { base: 'https://cdn.jsdelivr.net/gh/x/bundles@1f06feac2da4', built: '2026-12-28' };

test('預設乾跑：沒有 --confirm 就是 false；不認得的參數（含金鑰值）直接拒', () => {
  assert.equal(parseArgs(['--action', 'swap']).confirm, false);
  assert.throws(() => parseArgs(['--action', 'swap', '--token', 'abc']), /不認得/);
  assert.throws(() => parseArgs(['--action', 'x']), /swap 或 rollback/);
});
test('rollback 一定要版本 id 與預期安裝器版號', () => {
  assert.throws(() => parseArgs(['--action', 'rollback']), /版本 id/);
  assert.throws(() => parseArgs(['--action', 'rollback', '--to', 'deadbeef-1234']), /expect-installer/);
  assert.throws(() => parseArgs(['--action', 'rollback', '--to', 'deadbeef-1234', '--expect-installer', '1.0.143']), /expect-sha/);
  assert.equal(parseArgs(['--action', 'rollback', '--to', 'deadbeef-1234', '--expect-installer', '1.0.143', '--expect-sha', '03185c491a31']).to, 'deadbeef-1234');
});
test('換版前檢查：降版、指紋不符、沒 changelog、讀不到線上版都停', () => {
  const ok = { declared: '1.0.153', srcSha: 'aa', computedSha: 'aa', changelogHas: true, live: '1.0.143', liveSha: 'zz', tomlPin: PIN, livePin: PIN };
  assert.deepEqual(preflight(ok), []);
  assert.match(preflight({ ...ok, live: '1.0.160' })[0], /降版/);
  assert.match(preflight({ ...ok, computedSha: 'bb' })[0], /指紋/);
  assert.match(preflight({ ...ok, changelogHas: false })[0], /CHANGELOG/);
  assert.match(preflight({ ...ok, live: null })[0], /讀不到線上/);
});
test('零件包釘子：toml 與線上不同就停（正式站 1f06fea 被倒回 ef72bcf 的事故形狀）', () => {
  const ok = { declared: '1.0.153', srcSha: 'aa', computedSha: 'aa', changelogHas: true, live: '1.0.143', liveSha: 'zz', tomlPin: PIN, livePin: PIN };
  const stale = { base: 'https://cdn.jsdelivr.net/gh/x/bundles@ef72bcf4a005', built: '2026-12-21' };
  const r = preflight({ ...ok, tomlPin: stale });
  assert.equal(r.length, 2);
  assert.match(r.join('\n'), /釘子不一致/);
  assert.match(r.join('\n'), /built 不一致/);
  assert.match(preflight({ ...ok, livePin: null })[0], /讀不到線上/);
  assert.match(preflight({ ...ok, tomlPin: null })[0], /讀不到 wrangler\.toml/);
});
test('同版號但內容不同（installer_sha 不同）要停；同版同內容放行', () => {
  const ok = { declared: '1.0.143', srcSha: 'aa', computedSha: 'aa', changelogHas: true, live: '1.0.143', tomlPin: PIN, livePin: PIN };
  assert.match(preflight({ ...ok, liveSha: 'bb' })[0], /內容不同/);
  assert.deepEqual(preflight({ ...ok, liveSha: 'aa' }), []);
});
test('鎖住：分支 wrangler.toml 最上層釘子 ＝ 正式站線上現值（1f06fea／2026-12-28）', () => {
  const toml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'oauth-prototype', 'wrangler.toml'), 'utf8');
  assert.match(tomlTopVar(toml, 'BUNDLE_BASE'), /@1f06feac2da4fb5d87c7460502894efae8b188a2$/);
  assert.equal(tomlTopVar(toml, 'BUNDLE_BUILT'), '2026-12-28');
});
test('讀回 sha 接受前 12 碼縮寫（rollback 的 --expect-sha）', () => {
  const got = { installer: { version: '1.0.143' }, installer_sha: '03185c491a310e1d1ba2575f60fd889d4acf7b86' };
  assert.deepEqual(verifyReadback({ expectVersion: '1.0.143', expectSha: '03185c491a31', got }), []);
  assert.equal(verifyReadback({ expectVersion: '1.0.143', expectSha: 'deadbeef0000', got }).length, 1);
});
test('讀回：引擎、釘子、bundle.base 與換版前不同就有問題', () => {
  const before = { release: '1.4.498', pin: '1f06fea', bundleBase: 'B' };
  const got = { installer: { version: '1.0.153' }, installer_sha: 'abc', release: '1.4.498', pin: '1f06fea', bundle: { base: 'B' } };
  assert.deepEqual(verifyReadback({ expectVersion: '1.0.153', expectSha: 'abc', got, before }), []);
  assert.equal(verifyReadback({ expectVersion: '1.0.153', expectSha: 'abc', got: { ...got, release: '1.4.477', pin: 'ef72bcf' }, before }).length, 2);
  assert.equal(verifyReadback({ expectVersion: '1.0.153', expectSha: 'abc', got: { ...got, bundle: { base: 'X' } }, before }).length, 1);
});
test('讀回比對：版號或 sha 不符就有問題', () => {
  const got = { installer: { version: '1.0.153' }, installer_sha: 'abc' };
  assert.deepEqual(verifyReadback({ expectVersion: '1.0.153', expectSha: 'abc', got }), []);
  assert.equal(verifyReadback({ expectVersion: '1.0.154', expectSha: 'abc', got }).length, 1);
  assert.equal(verifyReadback({ expectVersion: '1.0.153', expectSha: 'zzz', got }).length, 1);
});
test('演練設定：換名、不帶 cron；腳本裡沒有任何金鑰值（只有環境變數名）', () => {
  const toml = 'BUNDLE_BASE = "PROD_BASE"\nBUNDLE_BUILT = "2026-12-28"\n# 見 `[env.youlin-stage]` 的說明\n[env.youlin-stage]\nname = "arcrun-installer-youlin-stage"\n[[env.youlin-stage.d1_databases]]\nx=1\n[env.youlin-stage.vars]\nBUNDLE_BASE = "STAGE_BASE"\nBUNDLE_BUILT = "2026-09-26"\nINSTALLER_ORIGIN = "https://a"\n[env.youlin-stage.triggers]\ncrons = ["*/2 * * * *"]';
  const out = renderDrillConfig(toml, TARGETS.drill);
  assert.match(out, /name = "iso-installer-prod-drill"/);
  assert.match(out, /\[env\.youlin-drill\.vars\]/);
  assert.ok(!/\*\/2/.test(out));
  assert.match(out, /BUNDLE_BASE = "PROD_BASE"/, '演練用正式站現值當釘子');
  assert.ok(!/STAGE_BASE/.test(out));
  for (const t of Object.values(TARGETS)) assert.match(t.tokenEnv, /^[A-Z0-9_]+$/);
});
