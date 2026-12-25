// /api/support-reply：驗身份、輸入檢查（寄出那一步用 cloudflare:email，離線測不了，改在 stage 實寄驗）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

const kv = () => { const m = new Map(); return { m, get: async (k, t) => { const v = m.get(k); return v == null ? null : (t === 'json' ? JSON.parse(v) : v); }, put: async (k, v) => { m.set(k, v); } }; };
const KEY = 'srk_' + 'x'.repeat(40);
const mk = (env = {}) => ({ SIGNUPS: kv(), EMAIL_ENABLED: 'true', SUPPORT_REPLY_KEY: KEY, ...env });
const call = (env, body, headers = {}) => worker.fetch(new Request('https://x.test/api/support-reply', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), env);
const auth = { authorization: `Bearer ${KEY}` };

test('沒帶金鑰／金鑰錯 → 401，且不碰信箱', async () => {
  const env = mk();
  assert.equal((await call(env, { to: 'a@b.co', body: 'hi' })).status, 401);
  assert.equal((await call(env, { to: 'a@b.co', body: 'hi' }, { authorization: 'Bearer nope' })).status, 401);
});
test('沒設金鑰＝入口關閉 503（不退化成開放）', async () => {
  const env = mk({ SUPPORT_REPLY_KEY: undefined });
  assert.equal((await call(env, { to: 'a@b.co', body: 'hi' }, auth)).status, 503);
});
test('GET 405；空 body／壞收件人／換行注入／壞 Message-ID 都 400', async () => {
  const env = mk();
  assert.equal((await worker.fetch(new Request('https://x.test/api/support-reply'), env)).status, 405);
  assert.equal((await call(env, { to: 'a@b.co', body: '  ' }, auth)).status, 400);
  assert.equal((await call(env, { to: 'not-mail', body: 'hi' }, auth)).status, 400);
  assert.equal((await call(env, { to: 'a@b.co', subject: 'x\r\nBcc: z@z.co', body: 'hi' }, auth)).status, 400);
  assert.equal((await call(env, { to: 'a@b.co', body: 'hi', in_reply_to: 'abc' }, auth)).status, 400);
});
test('票號對不到紀錄 → 404；格式錯 → 400', async () => {
  const env = mk();
  assert.equal((await call(env, { ticket: 'inkstone/arcrun-rag#99', body: 'hi' }, auth)).status, 404);
  assert.equal((await call(env, { ticket: '../etc', body: 'hi' }, auth)).status, 400);
});
test('EMAIL_ENABLED 不是 true → 503，不假綠', async () => {
  const env = mk({ EMAIL_ENABLED: 'false' });
  const r = await call(env, { to: 'a@b.co', body: 'hi' }, auth);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).code, 'email_disabled');
});

test('工作流沒給的選填欄位以字面 {{input.x}} 送來＝當作沒給（to 與 ticket 都沒有 → 400 收件人錯，不是 ticket 格式錯）', async () => {
  const env = mk();
  const r = await call(env, { ticket: '{{input.ticket}}', to: '{{input.to}}', body: 'hi' }, auth);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /收件人/);
});

// inkstone/arcrun-rag#465 第 8 則：CF 會換掉我們寫的 Message-ID，回報的 ID 一律取 send() 的回傳
import { sentMessageId } from '../worker.js';
test('sentMessageId：取 send() 回的 ID、補角括號與網域；拿不到回空字串（不拿自己寫的頂替）', () => {
  assert.equal(sentMessageId({ messageId: '<UJKD@arcrun.dev>' }, 'arcrun.dev'), '<UJKD@arcrun.dev>');
  assert.equal(sentMessageId({ messageId: 'UJKD@arcrun.dev' }, 'arcrun.dev'), '<UJKD@arcrun.dev>');
  assert.equal(sentMessageId({ messageId: 'UJKD' }, 'arcrun.dev'), '<UJKD@arcrun.dev>');
  assert.equal(sentMessageId(undefined, 'arcrun.dev'), '');
  assert.equal(sentMessageId({}, 'arcrun.dev'), '');
  assert.equal(sentMessageId({ messageId: 'a b' }, 'arcrun.dev'), '');
});
