// inkstone/arcrun-rag#360：landing 何時、怎麼把「訂閱產品更新」交給 Kit 同步工作流。
// 跑法：node --test installer/scripts/landing-kit-sync.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../landing/worker.js';

const kv = () => { const m = new Map(); return { m,
  async get(k, t) { const v = m.get(k); if (v === undefined) return null; return t === 'json' ? JSON.parse(v) : v; },
  async put(k, v) { m.set(k, String(v)); } }; };
const CFG = { KIT_SYNC_URL: 'https://cypher.example/webhooks/named/kit-sync/kit_subscriber_sync/query', KIT_SYNC_TAG_ID: '26143390', KIT_SYNC_KEY: 'sekret-not-real' };
const post = (path, body) => new Request('https://rag.example' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' }, body: JSON.stringify(body) });
const ctxOf = () => { const q = []; return { q, waitUntil: (p) => q.push(p) }; };
async function withFetch(reply, fn) {
  const real = globalThis.fetch; const calls = [];
  globalThis.fetch = async (u, init) => { calls.push({ url: String(u), body: init && init.body ? JSON.parse(init.body) : null }); return reply(); };
  try { await fn(calls); } finally { globalThis.fetch = real; }
}
const okReply = () => new Response(JSON.stringify({ success: true, data: { success: true, data: { ok: true, action: 'tagged' } } }), { status: 200 });

test('報名（還沒驗證）：不打 Kit（沒驗證的 email 不進名單）', async () => {
  await withFetch(okReply, async (calls) => {
    const env = { SIGNUPS: kv(), ...CFG }; const ctx = ctxOf();
    const r = await worker.fetch(post('/api/request-code', { email: 'A@Real.org' }), env, ctx);
    assert.equal(r.status, 200); await Promise.all(ctx.q);
    assert.equal(calls.length, 0);
  });
});

test('辨識碼驗證通過 ⇒ 打一次工作流（不論有沒有帶 subscribe；email 小寫、tag_id 來自環境、暗號帶上、subscribe=true）；再驗不重打', async () => {
  for (const payload of [{ email: 'A@Real.org' }, { email: 'A@Real.org', subscribe: false }, { email: 'A@Real.org', subscribe: true }]) {
    await withFetch(okReply, async (calls) => {
      const env = { SIGNUPS: kv(), ...CFG }; const ctx = ctxOf();
      await worker.fetch(post('/api/request-code', payload), env, ctx);
      const rec = JSON.parse(env.SIGNUPS.m.get('email:a@real.org'));
      const r = await worker.fetch(post('/api/verify-code', { email: 'a@real.org', code: rec.code }), env, ctx);
      assert.deepEqual(await r.json(), { ok: true });
      await worker.fetch(post('/api/verify-code', { email: 'a@real.org', code: rec.code }), env, ctx);
      await Promise.all(ctx.q);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, CFG.KIT_SYNC_URL);
      assert.deepEqual(calls[0].body, { email: 'a@real.org', subscribe: true, tag_id: '26143390', key: 'sekret-not-real' });
    });
  }
});

test('測試網域（example.com 等）驗證通過 ⇒ 不打 Kit', async () => {
  await withFetch(okReply, async (calls) => {
    const env = { SIGNUPS: kv(), ...CFG }; const ctx = ctxOf();
    await worker.fetch(post('/api/request-code', { email: 'b@example.com' }), env, ctx);
    const rec = JSON.parse(env.SIGNUPS.m.get('email:b@example.com'));
    await worker.fetch(post('/api/verify-code', { email: 'b@example.com', code: rec.code }), env, ctx);
    await Promise.all(ctx.q);
    assert.equal(calls.length, 0);
  });
});

test('已驗證的人再送一次報名 ⇒ 不重打（沒有勾選可改了）', async () => {
  await withFetch(okReply, async (calls) => {
    const env = { SIGNUPS: kv(), ...CFG }; const ctx = ctxOf();
    await worker.fetch(post('/api/request-code', { email: 'c@real.org' }), env, ctx);
    const rec = JSON.parse(env.SIGNUPS.m.get('email:c@real.org'));
    await worker.fetch(post('/api/verify-code', { email: 'c@real.org', code: rec.code }), env, ctx);
    await worker.fetch(post('/api/request-code', { email: 'c@real.org', subscribe: false }), env, ctx);
    await Promise.all(ctx.q);
    assert.equal(calls.length, 1);
  });
});

test('報名頁／辨識碼信／隱私頁：新承諾文字在，舊承諾與勾選框不在', async () => {
  const env = { SIGNUPS: kv(), ...CFG, EMAIL_ENABLED: 'false' };
  const get = async (p) => (await worker.fetch(new Request('https://rag.example' + p), env, ctxOf())).text();
  const home = await get('/'); const priv = await get('/privacy');
  assert.ok(!home.includes('id="subscribe"') && !home.includes('訂閱產品更新'), '報名頁不該再有訂閱勾選');
  assert.ok(home.includes('新版通知') && home.includes('一鍵退訂'));
  assert.ok(priv.includes('你留的 Email 用在哪裡') && priv.includes('一鍵退訂'));
  for (const t of [home, priv]) assert.ok(!t.includes('不會用你的 email 做別的事'));
});

test('設定缺任何一項（含 prod 預設的空字串）⇒ 整件事關閉，報名照常', async () => {
  for (const drop of ['KIT_SYNC_URL', 'KIT_SYNC_TAG_ID', 'KIT_SYNC_KEY']) {
    await withFetch(okReply, async (calls) => {
      const env = { SIGNUPS: kv(), ...CFG, [drop]: '' }; const ctx = ctxOf();
      await worker.fetch(post('/api/request-code', { email: 'd@real.org' }), env, ctx);
      const rec = JSON.parse(env.SIGNUPS.m.get('email:d@real.org'));
      const r = await worker.fetch(post('/api/verify-code', { email: 'd@real.org', code: rec.code }), env, ctx);
      assert.deepEqual(await r.json(), { ok: true }); await Promise.all(ctx.q);
      assert.equal(calls.length, 0, `缺 ${drop} 時不該打`);
    });
  }
});

test('工作流壞了（網路丟錯／回 ok:false）⇒ 驗證回應照樣 ok:true，不影響用戶', async () => {
  for (const reply of [() => { throw new Error('boom'); }, () => new Response(JSON.stringify({ success: true, data: { data: { ok: false, reason: 'bad_key' } } }), { status: 200 }), () => new Response('x', { status: 502 })]) {
    await withFetch(reply, async () => {
      const env = { SIGNUPS: kv(), ...CFG }; const ctx = ctxOf();
      await worker.fetch(post('/api/request-code', { email: 'e@real.org' }), env, ctx);
      const rec = JSON.parse(env.SIGNUPS.m.get('email:e@real.org'));
      const r = await worker.fetch(post('/api/verify-code', { email: 'e@real.org', code: rec.code }), env, ctx);
      assert.deepEqual(await r.json(), { ok: true }); await Promise.all(ctx.q);
    });
  }
});
