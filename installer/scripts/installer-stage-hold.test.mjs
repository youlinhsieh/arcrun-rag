/** 跑法：node --test installer/scripts/installer-stage-hold.test.mjs  （inkstone/arcrun-rag#540） */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkInstallerStageHold, HOLD_REL } from './installer-stage-hold.mjs';
import { checkShipLineOnMain } from './ship-line-main-gate.mjs';

const stageT = { installer: { cwd: 'installer/oauth-prototype' }, stageQueue: {} };
const prodT = { installer: { cwd: 'installer/oauth-prototype' } };
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'hold-')); mkdirSync(join(d, 'installer'), { recursive: true }); return d; };

test('沒有暫停檔：放行', () => {
  const r = checkInstallerStageHold({ repoRoot: dir(), targetName: 'stage', T: stageT });
  assert.equal(r.ok, true); assert.equal(r.status, 'clear');
});
test('暫停檔存在：測試站整班中止並帶出原因與解除方式', () => {
  const d = dir(); writeFileSync(join(d, HOLD_REL), '缺「確認投稿」頁；解除：補回後刪檔（arcrun-rag#540）\n');
  const r = checkInstallerStageHold({ repoRoot: d, targetName: 'stage', T: stageT });
  assert.equal(r.ok, false); assert.equal(r.status, 'held');
  assert.match(r.message, /確認投稿/); assert.match(r.message, /刪掉 installer\/INSTALLER_STAGE_HOLD/);
});
test('暫停檔是空的：照擋（fail closed），講明沒寫原因', () => {
  const d = dir(); writeFileSync(join(d, HOLD_REL), '');
  const r = checkInstallerStageHold({ repoRoot: d, targetName: 'stage', T: stageT });
  assert.equal(r.ok, false); assert.match(r.message, /沒寫原因/);
});
test('prod（沒有 stageQueue）不受影響，即使檔案存在', () => {
  const d = dir(); writeFileSync(join(d, HOLD_REL), 'x');
  const r = checkInstallerStageHold({ repoRoot: d, targetName: 'prod', T: prodT });
  assert.equal(r.ok, true); assert.equal(r.status, 'not-applicable');
});
test('沒有安裝器的目標不適用', () => {
  const d = dir(); writeFileSync(join(d, HOLD_REL), 'x');
  assert.equal(checkInstallerStageHold({ repoRoot: d, targetName: 'selftest', T: { stageQueue: {} } }).ok, true);
});

// ── 出貨線來源含 main／帳不落後 main ──
const g = (d, a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: d, encoding: 'utf8' }).trim();
function repo() {
  const d = dir(); g(d, ['init', '-q', '-b', 'main']);
  writeFileSync(join(d, 'installer/release-ledger.json'), JSON.stringify({ releases: { '1.4.1': {}, '1.4.2': {} } }));
  g(d, ['add', '-A']); g(d, ['commit', '-q', '-m', 'base']);
  return d;
}
test('HEAD 就是 main：放行', () => {
  const d = repo();
  const r = checkShipLineOnMain({ repoRoot: d, mainRefs: ['main'] });
  assert.equal(r.ok, true, r.message);
});
test('分支領先 main 且含 main：放行', () => {
  const d = repo(); g(d, ['checkout', '-q', '-b', 'work']);
  writeFileSync(join(d, 'a.txt'), '1'); g(d, ['add', '-A']); g(d, ['commit', '-q', '-m', 'w']);
  assert.equal(checkShipLineOnMain({ repoRoot: d, mainRefs: ['main'] }).ok, true);
});
test('旁邊分支不含 main：中止並說少幾筆', () => {
  const d = repo(); g(d, ['checkout', '-q', '-b', 'side']);
  g(d, ['checkout', '-q', 'main']); writeFileSync(join(d, 'm.txt'), '1'); g(d, ['add', '-A']); g(d, ['commit', '-q', '-m', 'm1']);
  g(d, ['checkout', '-q', 'side']);
  const r = checkShipLineOnMain({ repoRoot: d, mainRefs: ['main'] });
  assert.equal(r.ok, false); assert.equal(r.status, 'not-on-main'); assert.match(r.message, /少了 main/); assert.match(r.message, /1 筆/);
});
test('帳被改掉少了 main 的版號：中止', () => {
  const d = repo();
  writeFileSync(join(d, 'installer/release-ledger.json'), JSON.stringify({ releases: { '1.4.1': {} } }));
  const r = checkShipLineOnMain({ repoRoot: d, mainRefs: ['main'] });
  assert.equal(r.ok, false); assert.equal(r.status, 'ledger-behind'); assert.match(r.message, /1\.4\.2/);
});
test('找不到 main：fail closed', () => {
  const r = checkShipLineOnMain({ repoRoot: repo(), mainRefs: ['nope/main'] });
  assert.equal(r.ok, false); assert.equal(r.status, 'no-main');
});
test('ship.mjs 真的在 preflight 接了這兩道（防被拔掉）', () => {
  const s = readFileSync(new URL('./ship.mjs', import.meta.url), 'utf8');
  assert.match(s, /checkInstallerStageHold\(\{ repoRoot: REPO_ROOT/);
  assert.match(s, /checkShipLineOnMain\(\{ repoRoot: REPO_ROOT/);
  const pre = s.indexOf("id: 'preflight'"); assert.ok(s.indexOf('checkInstallerStageHold({', pre) > pre);
});
