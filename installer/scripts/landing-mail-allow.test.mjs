// inkstone/ISEP#356：測試站（staging landing）只寄給測試信箱；prod 不設 MAIL_TO_ALLOW ＝不限制。
// 跑法：node --test installer/scripts/landing-mail-allow.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { mailRecipientAllowed } from '../../landing/worker.js';

const kv = () => { const m = new Map(); return { m,
  async get(k, t) { const v = m.get(k); if (v === undefined) return null; return t === 'json' ? JSON.parse(v) : v; },
  async put(k, v) { m.set(k, String(v)); } }; };
const post = (path, body) => new Request('https://rag.example' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' }, body: JSON.stringify(body) });
const mailer = () => { const sent = []; return { sent, async send(m) { sent.push(m); } }; };

test('判準：沒設＝不限制（prod）', () => {
  assert.equal(mailRecipientAllowed({}, 'anyone@real.org'), true);
  assert.equal(mailRecipientAllowed({ MAIL_TO_ALLOW: '' }, 'anyone@real.org'), true);
});

test('判準：有設只認清單；a@b 涵蓋 a+x@b；@網域 整個網域；大小寫不分', () => {
  const env = { MAIL_TO_ALLOW: 'tester@mail.test, @qa.example' };
  assert.equal(mailRecipientAllowed(env, 'tester@mail.test'), true);
  assert.equal(mailRecipientAllowed(env, 'Tester+stage420@Mail.Test'), true);
  assert.equal(mailRecipientAllowed(env, 'who@qa.example'), true);
  assert.equal(mailRecipientAllowed(env, 'reader@real.org'), false);
  assert.equal(mailRecipientAllowed(env, 'tester@mail.test.evil.org'), false);
  assert.equal(mailRecipientAllowed(env, ''), false);
});

test('測試站：真讀者的信箱要辨識碼 ⇒ 不寄、照實回 403（不假裝寄出）', async () => {
  const SEND_EMAIL = mailer();
  const env = { SIGNUPS: kv(), EMAIL_ENABLED: 'true', MAIL_TO_ALLOW: 'tester@mail.test', SEND_EMAIL };
  const r = await worker.fetch(post('/api/request-code', { email: 'reader@real.org' }), env, { waitUntil() {} });
  assert.equal(r.status, 403);
  const body = await r.json();
  assert.equal(body.code, 'stage_recipient_not_allowed');
  assert.equal(SEND_EMAIL.sent.length, 0);
});
