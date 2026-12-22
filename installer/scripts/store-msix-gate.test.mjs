// exe 與 msix 版號一致閘（inkstone/arcrun-collector#2）。跑法：node --test installer/scripts/store-msix-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireStoreMsix } from './store-msix-gate.mjs';

function fixture({ manifestVer = '0.18.142.0', inner = 'build 0.18.142', exe = 'build 0.18.142', msix = true, submissions = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'msixgate-'));
  const dist = join(root, 'collector/cmd/arcrun-app/dist');
  const stage = join(root, 'collector/cmd/arcrun-app/dist-stage');
  mkdirSync(dist, { recursive: true }); mkdirSync(stage, { recursive: true }); mkdirSync(join(root, 'installer'));
  if (msix) {
    const src = join(root, 'src'); mkdirSync(src);
    writeFileSync(join(src, 'AppxManifest.xml'), `<Package><Identity Name="x" Version="${manifestVer}" /></Package>`);
    writeFileSync(join(src, 'Arcrun.exe'), inner);
    execFileSync('zip', ['-q', join(dist, 'Arcrun-0.18.142.msix'), 'AppxManifest.xml', 'Arcrun.exe'], { cwd: src });
  }
  writeFileSync(join(stage, 'Arcrun-win-0.18.142.exe'), exe);
  if (submissions) writeFileSync(join(root, 'installer/store-submissions.json'), JSON.stringify(submissions));
  const run = (requireSubmission = false) => requireStoreMsix({ repoRoot: root, version: '0.18.142', exeDir: stage, requireSubmission, worktrees: [root] });
  return { root, run, done: () => rmSync(root, { recursive: true, force: true }) };
}
const check = (opts, fn) => { const f = fixture(opts); try { fn(f.run); } finally { f.done(); } };

test('同版號放行', () => check({}, (run) => assert.ok(run().msix.endsWith('Arcrun-0.18.142.msix'))));
test('沒有 msix 擋', () => check({ msix: false }, (run) => assert.throws(() => run(), /沒有同版號/)));
test('msix 宣告版號不同擋', () => check({ manifestVer: '0.18.126.0' }, (run) => assert.throws(() => run(), /版號不一致/)));
test('msix 裡是舊 exe 擋', () => check({ inner: 'build 0.18.126' }, (run) => assert.throws(() => run(), /舊的執行檔/)));
test('要出的 exe 版號不同擋', () => check({ exe: 'build 0.18.141' }, (run) => assert.throws(() => run(), /版號不一致/)));
test('正式版沒開送審簽核擋', () => check({}, (run) => assert.throws(() => run(true), /送審簽核/)));
test('正式版有簽核單號放行', () => check({ submissions: { versions: { '0.18.142': { signoff: 'inkstone/arcrun-collector#4 第 30 則' } } } },
  (run) => assert.equal(run(true).signoff, 'inkstone/arcrun-collector#4 第 30 則')));
