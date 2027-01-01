// inkstone/arcrun-rag#511：邀請碼（發碼、記來源、後台統計）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
const kv = () => { const m = new Map(); return { m,
  get: async (k, t) => { const v = m.get(k); if (v == null) return null; return t === 'json' ? JSON.parse(v) : v; },
  put: async (k, v) => { m.set(k, v); },
  list: async ({ prefix }) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }) }; };
const KEY = 'srk_' + 'y'.repeat(40);
const mk = (env = {}) => ({ SIGNUPS: kv(), EMAIL_ENABLED: 'false', SUPPORT_REPLY_KEY: KEY, INVITE_BASE: 'https://invite.test', ...env });
const post = (env, path, body, headers = {}) => worker.fetch(new Request('https://x.test' + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}) }), env);
const get = (env, path, headers = {}) => worker.fetch(new Request('https://x.test' + path, { headers }), env);
const auth = { authorization: `Bearer ${KEY}` };
const signup = (env, email, ref) => post(env, '/api/request-code', { email, ref });
const activate = async (env, email) => {
  const rec = JSON.parse(env.SIGNUPS.m.get('email:' + email));
  return post(env, '/api/verify-code', { email, code: rec.code });
};
const rec = (env, email) => JSON.parse(env.SIGNUPS.m.get('email:' + email));

async function seeded() {
  const env = mk();
  await signup(env, 'a@ex.com'); await activate(env, 'a@ex.com');
  return { env, code: env.SIGNUPS.m.get('inv:a@ex.com') };
}

test('驗證通過的新用戶自動有邀請碼；未驗證沒有；重驗不換碼', async () => {
  const env = mk();
  await signup(env, 'a@ex.com');
  assert.equal(env.SIGNUPS.m.get('inv:a@ex.com'), undefined);
  await activate(env, 'a@ex.com');
  const c = env.SIGNUPS.m.get('inv:a@ex.com');
  assert.match(c, /^[A-Z0-9]+$/);
  assert.equal(env.SIGNUPS.m.get('invref:' + c), 'a@ex.com');
  await activate(env, 'a@ex.com');
  assert.equal(env.SIGNUPS.m.get('inv:a@ex.com'), c);
});

test('帶有效碼報名 → 記 invited_by_code（碼，不是 email）', async () => {
  const { env, code } = await seeded();
  await signup(env, 'b@ex.com', code);
  assert.equal(rec(env, 'b@ex.com').invited_by_code, code);
  assert.ok(!JSON.stringify(rec(env, 'b@ex.com')).includes('a@ex.com'));
});

test('沒帶碼／碼打錯／格式怪／自己邀請自己：報名成功、不算來源', async () => {
  const { env, code } = await seeded();
  for (const [e, ref] of [['c1@ex.com', undefined], ['c2@ex.com', 'ZZZZZZZZ'], ['c3@ex.com', '<script>']]) {
    const r = await signup(env, e, ref);
    assert.equal(r.status, 200); assert.equal((await r.json()).ok, true);
    assert.equal(rec(env, e).invited_by_code, undefined);
  }
  // 自己邀請自己：a 已存在，再報名一次帶自己的碼 → 仍成功且無來源
  const r = await signup(env, 'a@ex.com', code);
  assert.equal((await r.json()).ok, true);
  assert.equal(rec(env, 'a@ex.com').invited_by_code, undefined);
  // 全新信箱先取得自己的碼再自報：先建立、驗證，再用碼對自己（已存在不覆蓋）
});

test('已存在的報名不會被事後帶碼改寫來源', async () => {
  const { env, code } = await seeded();
  await signup(env, 'b@ex.com');
  await signup(env, 'b@ex.com', code);
  assert.equal(rec(env, 'b@ex.com').invited_by_code, undefined);
});

test('補碼：只回人數、重跑不換碼、未驗證不補', async () => {
  const env = mk();
  for (const e of ['a@ex.com', 'b@ex.com', 'c@ex.com']) await signup(env, e);
  await activate(env, 'a@ex.com'); await activate(env, 'b@ex.com');
  env.SIGNUPS.m.delete('inv:b@ex.com'); // 模擬既有用戶（上線前驗證過、沒有碼）
  const before = env.SIGNUPS.m.get('inv:a@ex.com');
  const r1 = await (await post(env, '/api/invite/backfill', {}, auth)).json();
  assert.deepEqual([r1.total, r1.eligible, r1.newly_issued, r1.had_code, r1.with_code], [3, 2, 1, 1, 2]);
  assert.ok(!JSON.stringify(r1).includes('@'));
  const codeB = env.SIGNUPS.m.get('inv:b@ex.com');
  const r2 = await (await post(env, '/api/invite/backfill', {}, auth)).json();
  assert.equal(r2.newly_issued, 0);
  assert.equal(env.SIGNUPS.m.get('inv:b@ex.com'), codeB);
  assert.equal(env.SIGNUPS.m.get('inv:a@ex.com'), before);
  assert.equal(env.SIGNUPS.m.get('inv:c@ex.com'), undefined);
});

test('後台統計：誰邀請了誰、各帶幾位、幾位裝好', async () => {
  const { env, code } = await seeded();
  await signup(env, 'b@ex.com', code); await signup(env, 'c@ex.com', code);
  await activate(env, 'b@ex.com');
  const j = await (await get(env, '/api/invite/stats', auth)).json();
  assert.equal(j.inviters.length, 1);
  assert.equal(j.inviters[0].inviter, 'a@ex.com');
  assert.equal(j.inviters[0].invited, 2); assert.equal(j.inviters[0].installed, 1);
  assert.equal(j.inviters[0].reward, null);
  assert.deepEqual(j.totals, { inviters: 1, invited: 2, installed: 1 });
});

test('取回邀請連結：用 INVITE_BASE，沒設就用請求 origin；連結裡沒有 email', async () => {
  const { env, code } = await seeded();
  const j = await (await get(env, '/api/invite/link?email=A@ex.com', auth)).json();
  assert.equal(j.link, `https://invite.test/?ref=${code}`);
  assert.ok(!j.link.includes('@'));
  delete env.INVITE_BASE;
  assert.equal((await (await get(env, '/api/invite/link?email=a@ex.com', auth)).json()).link, `https://x.test/?ref=${code}`);
  env.INVITE_BASE = '';
  assert.equal((await (await get(env, '/api/invite/link?email=a@ex.com', auth)).json()).link, `https://x.test/?ref=${code}`);
  assert.equal((await get(env, '/api/invite/link?email=nobody@ex.com', auth)).status, 404);
  assert.equal((await get(env, '/api/invite/link?email=bad', auth)).status, 400);
});

test('後台三支：沒金鑰 401、金鑰錯 401、沒設金鑰 503、方法不對 405', async () => {
  const env = mk();
  for (const [m, p] of [['POST', '/api/invite/backfill'], ['GET', '/api/invite/stats'], ['GET', '/api/invite/link?email=a@ex.com']]) {
    const f = (e, h) => worker.fetch(new Request('https://x.test' + p, { method: m, headers: h }), e);
    assert.equal((await f(env, {})).status, 401);
    assert.equal((await f(env, { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await f(mk({ SUPPORT_REPLY_KEY: undefined }), auth)).status, 503);
  }
  assert.equal((await get(env, '/api/invite/backfill', auth)).status, 405);
});

test('首頁：?ref 由頁面帶進報名；頁面本身不含任何 email', async () => {
  const { env, code } = await seeded();
  const html = await (await get(env, '/?ref=' + code)).text();
  assert.ok(html.includes('inviteRef'));
  assert.ok(!html.includes('a@ex.com'));
});
