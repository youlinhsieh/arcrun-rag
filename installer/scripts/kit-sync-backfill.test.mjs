import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eligibleFromKv } from './kit-sync-backfill.mjs';
test('補「所有 activated」（不看 subscribe）；測試網域與空 email 排除；沒驗證的不補；去重', () => {
  const rows = [
    { email: 'a@real.org', record: { activated: true, subscribe: true } },
    { email: 'b@real.org', record: { activated: true, subscribe: false } },
    { email: 'c@real.org', record: { activated: false, subscribe: true } },
    { email: 'd@example.com', record: { activated: true, subscribe: true } },
    { email: 'e@foo.test', record: { activated: true, subscribe: true } },
    { email: 'f@real.org', record: null },
    { email: '', record: { activated: true } },
    { email: 'A@Real.org', record: { activated: true } },
  ];
  const r = eligibleFromKv(rows);
  assert.deepEqual(r.eligible, ['a@real.org', 'b@real.org']);
  assert.deepEqual([r.activated, r.testExcluded], [6, 3]);
});

import { assertTestTarget } from './kit-sync.mjs';
const page = (emails, next) => async () => new Response(JSON.stringify({ subscribers: emails.map((e) => ({ email_address: e })), pagination: { has_next_page: !!next, end_cursor: next || null } }), { status: 200 });
test('assertTestTarget：空 email／沒測試標籤／沒金鑰／不是標籤成員／查詢失敗 ⇒ 全部中止；是成員（含第二頁）才放行', async () => {
  const ok = page(['t@real.org']);
  await assert.rejects(assertTestTarget({ email: '', testTagId: '1', apiKey: 'k', fetchImpl: ok }), /空的/);
  await assert.rejects(assertTestTarget({ email: 't@real.org', testTagId: '', apiKey: 'k', fetchImpl: ok }), /測試標籤 id/);
  await assert.rejects(assertTestTarget({ email: 't@real.org', testTagId: '1', apiKey: '', fetchImpl: ok }), /金鑰/);
  await assert.rejects(assertTestTarget({ email: 'reader@real.org', testTagId: '1', apiKey: 'k', fetchImpl: ok }), /不屬於測試標籤/);
  await assert.rejects(assertTestTarget({ email: 't@real.org', testTagId: '1', apiKey: 'k', fetchImpl: async () => new Response('x', { status: 500 }) }), /HTTP 500/);
  assert.equal(await assertTestTarget({ email: ' T@Real.org ', testTagId: '1', apiKey: 'k', fetchImpl: ok }), true);
  let n = 0;
  const two = async () => new Response(JSON.stringify(n++ === 0 ? { subscribers: [{ email_address: 'x@real.org' }], pagination: { has_next_page: true, end_cursor: 'c' } } : { subscribers: [{ email_address: 't@real.org' }], pagination: { has_next_page: false } }), { status: 200 });
  assert.equal(await assertTestTarget({ email: 't@real.org', testTagId: '1', apiKey: 'k', fetchImpl: two }), true);
});
