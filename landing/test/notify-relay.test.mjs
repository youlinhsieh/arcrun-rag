// /api/send-notification（inkstone/Arcrun#800）：驗身份、六格格式、收件人寫死、去重
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
const kv = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; };
const KEY = 'srk_' + 'x'.repeat(40);
const mk = (env = {}) => ({ SIGNUPS: kv(), EMAIL_ENABLED: 'true', SUPPORT_REPLY_KEY: KEY, ...env });
const ev = { to: 'Muse', ticket: 'inkstone/Arcrun#800', comment_no: 8, kind: 'signoff', at: '2026-12-26T07:00:00.000Z', event_id: 'evt_0123456789abcdef01234567' };
const call = (env, body, headers = {}) => worker.fetch(new Request('https://x.test/api/send-notification', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), env);
const auth = { authorization: `Bearer ${KEY}` };
test('沒帶金鑰／金鑰錯 → 401', async () => {
  assert.equal((await call(mk(), ev)).status, 401);
  assert.equal((await call(mk(), ev, { authorization: 'Bearer wrong' })).status, 401);
});
test('沒設金鑰＝503 關閉', async () => {
  assert.equal((await call(mk({ SUPPORT_REPLY_KEY: undefined }), ev, auth)).status, 503);
});
test('GET 405；壞格式 400；未登記工作站 400；自由收件人欄位不被接受', async () => {
  const env = mk();
  assert.equal((await worker.fetch(new Request('https://x.test/api/send-notification'), env)).status, 405);
  assert.equal((await call(env, { ...ev, event_id: 'x' }, auth)).status, 400);
  assert.equal((await call(env, { ...ev, ticket: '../etc' }, auth)).status, 400);
  assert.equal((await call(env, { ...ev, to: 'someone-else' }, auth)).status, 400);
  assert.equal((await call(env, { ...ev, kind: 'a b' }, auth)).status, 400);
});
test('同 event_id 第二次去重不寄', async () => {
  const env = mk(); env.SIGNUPS.m.set('notify:' + ev.event_id, '1');
  const r = await call(env, ev, auth);
  assert.equal(r.status, 200);
  const j = await r.json(); assert.equal(j.deduped, true); assert.equal(j.notified, false);
});
test('stage 收件白名單擋下未允許收件人', async () => {
  const r = await call(mk({ MAIL_TO_ALLOW: 'leo21c@gmail.com' }), ev, auth);
  assert.equal(r.status, 403);
});
