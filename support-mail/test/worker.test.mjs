// support-mail：轉寄先、開票後；票上沒有寄件人地址；開票壞了信不丟；轉寄壞了錯誤要丟出去
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle, buildIntakeBody, scrub, scrubAll, domainOf } from '../worker.js';

const SENDER = 'student.name@example.org';
const RAW = [
  `From: "Student Name" <${SENDER}>`,
  'To: support@arcrun.dev',
  'Subject: Re: 你的辨識碼已備好',
  'Message-ID: <abc@mail.example.org>',
  'In-Reply-To: <kit-123@mail.kit-mail.example>',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  `我是 ${SENDER}，安裝時 Email 打錯了，可以改嗎？`,
  '',
].join('\r\n');

function msg(raw = RAW, over = {}) {
  const calls = { forward: [] };
  const bytes = new TextEncoder().encode(raw);
  return {
    calls,
    from: SENDER,
    to: 'support@arcrun.dev',
    rawSize: bytes.length,
    raw: new Blob([bytes]).stream(),
    headers: new Headers({ subject: 'Re: header-subject' }),
    forward: async (to) => { calls.forward.push(to); if (over.forwardThrows) throw new Error('forward boom'); },
    ...over,
  };
}
const ENV = { FORWARD_TO: 'dest@example.com', INTAKE_URL: 'https://intake.invalid/x', INTAKE_KEY: 'intk_' + 'a'.repeat(40) };
const okFetch = (log) => async (url, init) => { log.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ success: true, data: { success: true, status: 201, body: { ok: true, issue: 'inkstone/arcrun-rag#9' } } })); };

test('轉寄與開票都做；票上沒有寄件人地址；金鑰放 ikey 不放 token', async () => {
  const m = msg(), log = [];
  await handle(m, ENV, okFetch(log));
  assert.deepEqual(m.calls.forward, ['dest@example.com']);
  assert.equal(log.length, 1);
  const sent = log[0].body;
  assert.equal(sent.ikey, ENV.INTAKE_KEY);
  assert.equal(sent.token, undefined);
  const flat = JSON.stringify(sent.body);
  assert.ok(!flat.includes(SENDER), '寄件人地址不能出現在票上');
  assert.ok(flat.includes('[寄件人]'), '內文裡的地址被遮掉');
  assert.equal(sent.body.org, 'example.org');
  assert.equal(sent.body.purpose, 'Re: 你的辨識碼已備好');
  assert.match(sent.body.is_reply, /^是/);
  assert.equal(sent.body.in_reply_to_domain, 'mail.kit-mail.example');
});

test('開票回 500／網路錯誤：信照轉、不丟例外、重試一次', async () => {
  let n = 0;
  const bad = async () => { n++; return new Response('{"success":true,"data":{"status":401}}'); };
  const m = msg();
  await handle(m, ENV, bad);
  assert.equal(m.calls.forward.length, 1);
  assert.equal(n, 2);
  const m2 = msg();
  await handle(m2, ENV, async () => { throw new Error('network down'); });
  assert.equal(m2.calls.forward.length, 1);
});

test('轉寄失敗：還是試著開票，然後把錯誤丟出去（不靜默吞信）', async () => {
  const m = msg(RAW, { forwardThrows: true }), log = [];
  await assert.rejects(() => handle(m, ENV, okFetch(log)), /forward boom/);
  assert.equal(log.length, 1);
});

test('壞掉的 MIME 與超大信：仍轉寄、仍開票（只用標頭）', async () => {
  const m = msg('garbage-without-headers', { rawSize: 10 * 1024 * 1024 }), log = [];
  await handle(m, ENV, okFetch(log));
  assert.equal(m.calls.forward.length, 1);
  assert.equal(log.length, 1);
  assert.match(log[0].body.body.message, /只取標頭/);
  assert.equal(log[0].body.body.purpose, 'Re: header-subject');
});

test('純函式：HTML 信、無主旨、內文截長', () => {
  const b = buildIntakeBody({ subject: '', html: '<p>你好<br>世界</p>', fromAddr: 'x@a.tw', envFrom: '', now: 't', rawSize: 1 });
  assert.equal(b.purpose, '（無主旨）');
  assert.equal(b.message, '你好\n世界');
  assert.equal(b.is_reply, '否');
  const long = buildIntakeBody({ subject: 's', text: 'x'.repeat(9000), fromAddr: 'x@a.tw', envFrom: '', now: 't' });
  assert.ok(long.message.length <= 4001);
  assert.equal(domainOf('A <b@Foo.COM>'), 'foo.com');
  assert.equal(scrub('hi A@b.co and a@B.co', ['a@b.co']), 'hi [寄件人] and [寄件人]');
});

test('#465 開票成功後寫回信對照（票號→地址＋Message-ID＋References）；票上仍無地址', async () => {
  const m = msg(), log = [], puts = [];
  const env = { ...ENV, REPLY_MAP: { put: async (k, v, o) => puts.push({ k, v: JSON.parse(v), o }) } };
  await handle(m, env, okFetch(log));
  assert.equal(puts.length, 1);
  assert.equal(puts[0].k, 'sm:inkstone/arcrun-rag#9');
  assert.equal(puts[0].v.to, SENDER);
  assert.equal(puts[0].v.message_id, '<abc@mail.example.org>');
  assert.match(puts[0].v.references, /<abc@mail\.example\.org>$/);
  assert.ok(!JSON.stringify(log[0].body).includes(SENDER));
});

test('#465 開票失敗不寫對照；寫 KV 壞了信照轉', async () => {
  const bad = async () => new Response('{"success":true,"data":{"status":401}}');
  const puts = [];
  const m1 = msg();
  await handle(m1, { ...ENV, REPLY_MAP: { put: async (k) => puts.push(k) } }, bad);
  assert.equal(puts.length, 0);
  const m2 = msg(), log = [];
  await handle(m2, { ...ENV, REPLY_MAP: { put: async () => { throw new Error('kv boom'); } } }, okFetch(log));
  assert.equal(m2.calls.forward.length, 1);
});

test('帶不同 Reply-To／Sender、內文夾別人地址、主旨有地址：票上任何欄位都沒有 @', async () => {
  const raw = [
    `From: "Student Name" <${SENDER}>`,
    'Reply-To: other.person@reply.example.net',
    'Sender: bounce-7@relay.example.com',
    'To: support@arcrun.dev',
    'Subject: Re: 請寄到 foo@subject.example 謝謝',
    'In-Reply-To: <kit-123@mail.kit-mail.example>',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `請聯絡 friend@body.example.org 或 ${SENDER}，也可 other.person@reply.example.net`,
    '',
  ].join('\r\n');
  const m = msg(raw), log = [];
  await handle(m, ENV, okFetch(log));
  const flat = JSON.stringify(log[0].body.body);
  assert.ok(!flat.includes('@'), '票上不能有任何 @：' + flat);
  assert.ok(flat.includes('[地址 body.example.org]'));
  assert.equal(log[0].body.body.in_reply_to_domain, 'mail.kit-mail.example');
  assert.equal(scrubAll('a.b@c.io, x@y.tw'), '[地址 c.io], [地址 y.tw]');
});
