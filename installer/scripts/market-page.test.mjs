import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePage, judgePage, appsToCheck, checkMarketPages, renderPageExpect } from './market-page.mjs';

const GOOD = { status: 200, text: '知識庫\n版本：1.11.2\n提供者：Arcrun', newsText: '這一版新增\n1.11.2\n可以上傳文件。\n切換列對齊。', newsItems: ['可以上傳文件。', '切換列對齊。'] };
const run = (r, opts = {}) => checkMarketPages({ pageBase: 'https://x', checks: [{ id: 'kb', to: '1.11.2' }], readPage: async () => r, tries: 1, waitMs: 0, ...opts });

test('parsePage 抓到版本與新增', () => {
  const p = parsePage(GOOD);
  assert.equal(p.version, '1.11.2'); assert.equal(p.newsVersion, '1.11.2'); assert.equal(p.newsItems.length, 2);
});
test('appsToCheck 只取 updated／added', () => {
  assert.deepEqual(appsToCheck([{ id: 'a', to: '1.0.1', kind: 'updated' }, { id: 'b', to: '1.0.0', kind: 'added' }, { id: 'c', to: '1.0.0', kind: 'intro' }, { id: 'd', to: null, kind: 'removed' }]).map((c) => c.id), ['a', 'b']);
});
test('全對通過', async () => { assert.equal((await run(GOOD))[0].ok, true); });
test('版號不符失敗', async () => {
  await assert.rejects(run({ ...GOOD, text: '版本：1.11.1' }), /頁面版本是 1\.11\.1，這次要的是 1\.11\.2/);
});
test('新增標題版號不符失敗', async () => {
  await assert.rejects(run({ ...GOOD, newsText: '這一版新增\n1.11.1\n舊的。', newsItems: ['舊的。'] }), /標題版號是 1\.11\.1/);
});
test('沒有新增條列失敗；--allow-no-news 可放行', async () => {
  const none = { ...GOOD, newsText: '這一版新增\n1.11.2', newsItems: [] };
  await assert.rejects(run(none), /沒有任何一條/);
  assert.equal((await run({ ...none, newsText: '', newsItems: [] }, { allowNoNews: ['kb'] }))[0].ok, true);
  await assert.rejects(run({ ...GOOD, newsText: '', newsItems: [] }), /沒有「這一版新增」/);
});
test('含禁字失敗', async () => {
  await assert.rejects(run({ ...GOOD, text: GOOD.text + '\n用 Gitea 開票' }), /不該出現的字：Gitea、票/);
});
test('含金鑰形狀失敗', async () => {
  await assert.rejects(run({ ...GOOD, text: GOOD.text + '\nBearer abcdefghijklmnopqrstuvwxyz123' }), /金鑰類字眼/);
});
test('HTTP 非 200 失敗；讀頁丟錯也失敗', async () => {
  await assert.rejects(run({ ...GOOD, status: 404 }), /HTTP 404/);
  await assert.rejects(checkMarketPages({ pageBase: 'https://x', checks: [{ id: 'kb', to: '1.11.2' }], readPage: async () => { throw new Error('boom'); }, tries: 1, waitMs: 0 }), /讀頁失敗：boom/);
});
test('重試：第二次讀到對的就過', async () => {
  let n = 0;
  const r = await checkMarketPages({ pageBase: 'https://x', checks: [{ id: 'kb', to: '1.11.2' }], readPage: async () => (++n < 2 ? { ...GOOD, text: '版本：1.11.1' } : GOOD), tries: 3, waitMs: 0 });
  assert.equal(r[0].ok, true); assert.equal(n, 2);
});
test('預演清單列出每個 App 的版號', () => {
  assert.match(renderPageExpect([{ id: 'kb', to: '1.11.2' }], 'https://x'), /https:\/\/x\/apps\/kb 要看到：版本 1\.11\.2/);
});
