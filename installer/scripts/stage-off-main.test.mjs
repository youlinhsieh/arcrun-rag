/**
 * stage-off-main.test.mjs — 單獨班（來源不是 main 後代）正式放行進 stage（inkstone/arcrun-rag#494）
 * 跑法：node --test installer/scripts/stage-off-main.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStageQueue, offMainFromEnv, offMainNote } from './stage-queue-gate.mjs';
import { recordRun, renderComparisonTable, readLedger } from './ship-report.mjs';

const git = (repo, args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' }).trim();
let n = 0;
function commit(dir, msg) {
  writeFileSync(join(dir, `f${n++}.txt`), String(n));
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}
const track = (dir, branch) => git(dir, ['update-ref', `refs/remotes/origin/${branch}`, branch]);

/** #756 的形狀：prod 現版 p1；main 之後又多 3 筆（stage 線上＝main 頂端 m3）；solo 從 p1 切出、只含 #756 兩筆。 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'off-main-'));
  git(dir, ['init', '-q', '-b', 'main']);
  const p0 = commit(dir, 'base');
  const p1 = commit(dir, 'prod 現版 (inkstone/Arcrun#716)');
  git(dir, ['checkout', '-q', '-b', 'solo']);
  const s1 = commit(dir, 'feat (inkstone/Arcrun#756)');
  const s2 = commit(dir, 'build (inkstone/Arcrun#756)');
  track(dir, 'solo');
  git(dir, ['checkout', '-q', 'main']);
  const m1 = commit(dir, '別件 (inkstone/Arcrun#731)');
  commit(dir, '別件 (inkstone/Arcrun#765)');
  const m3 = commit(dir, '別件 (inkstone/Arcrun#740)');
  track(dir, 'main');
  return { dir, p0, p1, s1, s2, m1, m3 };
}
const live = (sha) => async () => ({ ok: true, json: async () => ({ bundle_version: '1.4.481', bundle_commit: sha.slice(0, 12) }) });
const STAGE = { allowBranchOnMain: true, allowOffMain: true };
const PROD = { gateName: 'prod', liveName: 'leo21c', discardEnv: 'PROD_QUEUE_DISCARD_LIVE' };
const run = (f, cur, liveSha, extra = {}) => checkStageQueue({ repo: f.dir, currentSha: cur, liveHealthUrl: 'https://x', fetchImpl: live(liveSha), ...extra });
const REASON = 'inkstone/Arcrun#756 第 36 則';
const good = (f, over = {}) => ({ source: f.s2.slice(0, 8), branch: 'solo', behind: '3', reason: REASON, ...over });

test('🔴 不帶放行 ⇒ 照擋（not-on-main），就算 stage 開了 allowOffMain', async () => {
  const f = fixture();
  const r = await run(f, f.s2, f.m3, STAGE);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'not-on-main');
  assert.equal(r.offMain, undefined);
});

test('🔴 放行對不上 ⇒ 擋：來源、前綴太短、分支頂端、分支不存在、差幾筆', async () => {
  const f = fixture();
  const cases = [
    [{ source: f.s1.slice(0, 8) }, 'off-main-source-mismatch', /不是這次的來源/],
    [{ source: f.s2.slice(0, 6) }, 'off-main-source-mismatch', /至少 7 碼/],
    [{ branch: 'main' }, 'off-main-branch-mismatch', /頂端是/],
    [{ branch: 'nope' }, 'off-main-branch-mismatch', /找不到分支/],
    [{ behind: '2' }, 'off-main-count-mismatch', /實際少 origin\/main（[0-9a-f]{7}）3 筆/],
    [{ behind: '3 筆' }, 'off-main-count-mismatch', /實際少/],
  ];
  for (const [over, status, msg] of cases) {
    const r = await run(f, f.s2, f.m3, { ...STAGE, offMain: good(f, over), discard: f.m3.slice(0, 7) });
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.equal(r.status, status, JSON.stringify(over));
    assert.match(r.message, msg);
  }
});

test('🔴 四樣缺一樣、或理由不是出處 ⇒ 擋', async () => {
  const f = fixture();
  for (const k of ['source', 'branch', 'behind', 'reason']) {
    const r = await run(f, f.s2, f.m3, { ...STAGE, offMain: good(f, { [k]: '' }), discard: f.m3.slice(0, 7) });
    assert.equal(r.status, 'off-main-incomplete', k);
    assert.match(r.message, new RegExp(`STAGE_OFF_MAIN_${k.toUpperCase()}`));
  }
  const r = await run(f, f.s2, f.m3, { ...STAGE, offMain: good(f, { reason: '總管說可以' }), discard: f.m3.slice(0, 7) });
  assert.equal(r.status, 'off-main-no-reason');
});

test('🔴 放行成立、但沒明講丟掉線上那一顆（或丟錯顆）⇒ 仍擋，列出會蓋掉什麼', async () => {
  const f = fixture();
  for (const discard of ['', f.m1.slice(0, 7)]) {
    const r = await run(f, f.s2, f.m3, { ...STAGE, offMain: good(f), discard });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'off-main-live-not-discarded');
    assert.match(r.message, /#731/);
    assert.match(r.message, new RegExp(`STAGE_QUEUE_DISCARD_LIVE=${f.m3.slice(0, 7)}`));
  }
});

test('✅ 放行正確 ⇒ 過；訊息、帳本、出貨報告、stage 現況那行都有分支、差幾筆與理由', async () => {
  const f = fixture();
  const r = await run(f, f.s2, f.m3, { ...STAGE, offMain: good(f), discard: f.m3.slice(0, 7) });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.status, 'off-main');
  assert.equal(r.offMain.behind, 3);
  assert.equal(r.offMain.ahead, 2);
  assert.equal(r.discarded.commits.length, 3);
  assert.match(r.message, /理由出處：inkstone\/Arcrun#756 第 36 則/);
  assert.match(offMainNote(r.offMain), /分支 solo，少 main 3 筆、多 2 筆，理由 inkstone\/Arcrun#756 第 36 則/);

  const root = mkdtempSync(join(tmpdir(), 'off-main-rep-'));
  recordRun(root, { release: '1.4.482', target: 'stage', results: [{ id: 'preflight', title: '對齊目標', status: 'done' }], sourceCommit: `Arcrun@${f.s2.slice(0, 12)}`,
    queue: { status: r.status, live: r.live, carried: r.carried || null, discarded: r.discarded, offMain: r.offMain } });
  const saved = readLedger(root)['1.4.482'].stage.queue.offMain;
  assert.equal(saved.reason, REASON);
  assert.equal(saved.branch, 'solo');
  assert.equal(saved.behind, 3);
  const table = renderComparisonTable(root, '1.4.482');
  assert.match(table, /正式放行的單獨班/);
  assert.match(table, /理由出處：inkstone\/Arcrun#756 第 36 則/);
  assert.match(table, /明講丟掉\*\*線上 [0-9a-f]{12}：被蓋掉的票/); // 線上那顆在 main 上，不准寫「不在 main」
});

test('✅ 線上那一顆已在這班裡（從它切出、或同一班再出一次）⇒ 不必丟誰，但放行照記', async () => {
  const f = fixture();
  const r = await run(f, f.s2, f.p1, { ...STAGE, offMain: good(f) });
  assert.equal(r.status, 'off-main');
  assert.deepEqual(r.carried.tickets, ['inkstone/Arcrun#756']);
  assert.equal(r.discarded, undefined);
  const again = await run(f, f.s2, f.s2, { ...STAGE, offMain: good(f) });
  assert.equal(again.ok, true);
});

test('單獨班上了 stage 之後，下一班從 main 出 ⇒ 照舊被擋，要先併 main 或明講丟掉', async () => {
  const f = fixture();
  const r = await run(f, f.m3, f.s2, STAGE);
  assert.equal(r.status, 'live-not-on-main');
});

test('來源本來就合格時帶著放行 ⇒ 不起作用、不標放行', async () => {
  const f = fixture();
  const r = await run(f, f.m3, f.p1, { ...STAGE, offMain: good(f) });
  assert.equal(r.status, 'descendant');
  assert.equal(r.offMain, undefined);
});

test('查不到線上那一顆 ⇒ 有放行也照擋（fail closed）', async () => {
  const f = fixture();
  const r = await run(f, f.s2, f.m3, { ...STAGE, offMain: good(f), discard: f.m3.slice(0, 7), fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(r.status, 'live-unknown');
});

test('🔴 prod 不收：硬塞放行、甚至誤開 allowOffMain 都擋', async () => {
  const f = fixture();
  for (const extra of [{}, { allowOffMain: true }]) {
    const r = await run(f, f.s2, f.p1, { ...PROD, offMain: good(f), ...extra });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'off-main-not-allowed');
  }
});

test('prod 怎麼看單獨班：分支沒併 main ⇒ 照擋；驗完真的併進 main ⇒ 同一顆 commit 過，且不帶別件', async () => {
  const f = fixture();
  const before = await run(f, f.s2, f.p1, PROD);
  assert.equal(before.ok, false);
  assert.equal(before.status, 'not-on-main');
  git(f.dir, ['merge', '-q', '--no-ff', '-m', 'merge solo', 'solo']); // 一般的合併，內容真的進 main
  track(f.dir, 'main');
  const after = await run(f, f.s2, f.p1, PROD);
  assert.equal(after.ok, true, after.message);
  assert.equal(after.status, 'descendant');
  assert.deepEqual(after.carried.tickets, ['inkstone/Arcrun#756']);
});

test('offMainFromEnv：沒設 ⇒ null；設一個就算有帶（缺的由閘擋）', () => {
  assert.equal(offMainFromEnv({}), null);
  assert.equal(offMainFromEnv({ STAGE_OFF_MAIN_REASON: ' ' }), null);
  assert.deepEqual(offMainFromEnv({ STAGE_OFF_MAIN_SOURCE: 'abc1234' }), { source: 'abc1234', branch: '', behind: '', reason: '' });
  assert.equal(offMainNote(null), '');
});