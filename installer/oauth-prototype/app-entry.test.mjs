/**
 * inkstone/arcrun-rag#379：每個 App 一個入口網址。
 * 用真的 worker.fetch、假的 KV／R2／實例，把兩條路都走一遍：
 *   (a) 已有 Arcrun：只裝 App，不碰 Cloudflare、不重裝主程式
 *   (b) 沒有 Arcrun：導去原本的 OAuth（到授權頁前停），且 state 帶著 app，授權後 sess 帶著 app
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from './worker.js';
import * as AppEntry from './app-entry.mjs';

const realFetch = globalThis.fetch;
const restore = () => { globalThis.fetch = realFetch; };
const kv = () => {
  const s = new Map();
  return {
    s,
    async get(k, t) { const v = s.has(k) ? s.get(k) : null; return v !== null && t === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { s.set(k, v); },
    async delete(k) { s.delete(k); },
    async list({ prefix = '' } = {}) { return { keys: [...s.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }; },
  };
};
const sha = (t) => createHash('sha256').update(t).digest('hex');
const PKG = JSON.stringify({ format: 'arcrun-app-package', format_version: 1, app: { id: 'notes' }, declaration: { id: 'notes', version: '1.4.0', workflows: [] } });
const INDEX = JSON.stringify({
  schema: 1,
  apps: [
    { id: 'notes', name: '筆記', icon: '📝', summary: '隨手寫一則筆記', version: '1.4.0', author: 'Arcrun 內建', package: { url: 'packages/notes-1.4.0.json', sha256: sha(PKG) } },
    { id: 'old_one', name: '舊的', icon: '📦', summary: 'x', version: '1.0.0', author: 'a', retired: true, package: { url: 'packages/old_one-1.0.0.json' } },
  ],
});
const OBJS = { 'apps/index.json': INDEX, 'apps/packages/notes-1.4.0.json': PKG };
function fakeR2(objs) {
  const meta = (key) => ({ size: objs[key].length, httpEtag: '"e"', writeHttpMetadata(h) { h.set('content-type', 'application/json'); } });
  return { async head(k) { return objs[k] ? { ...meta(k), body: null } : null; }, async get(k) { const o = objs[k]; return o ? { ...meta(k), body: o, text: async () => o } : null; } };
}
const env = (extra = {}) => ({ INSTALLER_KV: kv(), DIST: fakeR2(OBJS), DIST_BASE: 'https://inst.test/dist', ...extra });
const call = (e, path, init) => worker.fetch(new Request('https://inst.test' + path, init), e, { waitUntil() {} });
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];

test('清單與 App 頁只從 /apps/index.json 來；目錄沒有或已下架的 id 給說明頁（404）', async () => {
  const e = env();
  const list = await (await call(e, '/app')).text();
  assert.match(list, /筆記/);
  assert.doesNotMatch(list, /舊的/);
  const page = await call(e, '/notes');
  assert.equal(page.status, 200);
  const t = await page.text();
  assert.match(t, /<title>安裝 筆記<\/title>/);
  assert.match(t, /<h2[^>]*>安裝 筆記<\/h2>/);
  assert.match(t, /action="\/notes\/go"/);
  for (const id of ['nope', 'old_one', 'x%20y', 'NOTES']) {
    const r = await call(e, '/' + id);
    assert.equal(r.status, 404, id);
    if (/^[a-z_]+$/.test(id)) assert.match(await r.text(), /市集裡沒有這個 App/); // 像 App id 的給說明頁；其餘維持一般 404
  }
});

test('目錄讀不到：誠實說讀不到（503），不回「沒有這個 App」', async () => {
  const e = { INSTALLER_KV: kv(), APP_FEED_BASE: 'https://feed.test' };
  globalThis.fetch = async () => new Response('boom', { status: 500 });
  try {
    const r = await call(e, '/app/notes');
    assert.equal(r.status, 503);
    assert.doesNotMatch(await r.text(), /市集裡沒有這個 App/);
    const root = await call(e, '/notes'); // /<id> 形狀讀不到目錄：一般 404，不假裝知道有沒有這個 App
    assert.equal(root.status, 404);
    assert.doesNotMatch(await root.text(), /市集裡沒有這個 App/);
  } finally { restore(); }
});

async function seedInstalled(e, { gone = false } = {}) {
  const email = 'a@b.co';
  const idx = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('arcrun-rag:grantmail:' + email));
  const hex = Array.from(new Uint8Array(idx), (b) => b.toString(16).padStart(2, '0')).join('');
  await e.INSTALLER_KV.put('grantmail:' + hex, 'ACC1');
  await e.INSTALLER_KV.put('grant:ACC1', JSON.stringify({ refresh_token: 'r', accountId: 'ACC1', email }));
  await e.INSTALLER_KV.put('instance:ACC1', JSON.stringify({ at: 1, bundleBase: 'x', result: { apiUrl: 'https://cy.test', url: 'https://ui.test/portal/', tenant: 'ten1', suffix: 's' } }));
  await e.INSTALLER_KV.put('kbdbtok:ACC1', 'kbdbsecret');
  return email;
}

test('(a) 已有 Arcrun：辨識碼對 → 只對實例的 /apps/import 送 App 包，完全沒打 Cloudflare、沒重裝', async () => {
  const e = env();
  const email = await seedInstalled(e);
  const seen = [];
  globalThis.fetch = async (u, init) => {
    u = String(u); seen.push(u);
    if (u.endsWith('/api/verify-code')) return Response.json({ ok: true });
    if (u.startsWith('https://api.cloudflare.com')) return Response.json({ success: true, result: { access_token: 't' } }); // instanceIsGone 的探測
    if (u === 'https://cy.test/apps/import') {
      assert.equal(init.headers['X-Arcrun-API-Key'], 'ten1');
      assert.match(init.headers.Authorization, /^Bearer [0-9a-f]{64}$/);
      assert.equal(JSON.parse(init.body).declaration.id, 'notes');
      return Response.json({ installed: true, changed: true, missing_credentials: [] });
    }
    throw new Error('unexpected ' + u);
  };
  try {
    const go = await call(e, `/notes/go?email=${email}&code=ABC&agree=1`);
    assert.equal(go.status, 200);
    const gt = await go.text();
    assert.match(gt, /安裝 筆記/);
    assert.match(gt, /data-s="3"[^>]*aria-current="step"/); // #448：三步條停在第 3 步
    assert.doesNotMatch(gt, /請稍候，不用做任何事/);
    const ck = cookieOf(go);
    assert.ok(ck.startsWith('arcrun_sid='));
    const r = await call(e, '/api/app/install', { method: 'POST', headers: { cookie: ck, 'content-type': 'application/json' }, body: '{}' });
    const j = await r.json();
    assert.equal(j.state, 'done');
    assert.equal(j.url, 'https://ui.test/portal/#/app/notes'); // #420：裝完落在那個 App，不是 Portal 首頁
    assert.equal(j.open_label, '打開「筆記」');
    assert.match(r.headers.get('set-cookie') || '', /arcrun_known=1/);
    assert.ok(seen.includes('https://cy.test/apps/import'));
    // 不碰授權同意頁、沒有任何部署動作：只允許 verify-code、既有授權的換票／唯讀探測、/apps/import
    assert.ok(!seen.some((u) => /oauth2\/auth(?!\w)|consent/.test(u)), seen.join('\n'));
    assert.ok(seen.every((u) => /verify-code|cloudflare\.com|cy\.test\/apps\/import/.test(u)), seen.join('\n'));
  } finally { restore(); }
});

test('(a) 只知道 Email 不行：辨識碼不對 → 導回 App 頁、不發憑條、不打實例', async () => {
  const e = env();
  const email = await seedInstalled(e);
  globalThis.fetch = async (u) => {
    u = String(u);
    if (u.endsWith('/api/verify-code')) return Response.json({ ok: false }, { status: 403 });
    if (u.startsWith('https://api.cloudflare.com')) return Response.json({ success: true, result: {} });
    throw new Error('unexpected ' + u);
  };
  try {
    const go = await call(e, `/notes/go?email=${email}&code=BAD&agree=1`);
    assert.equal(go.status, 302);
    assert.match(go.headers.get('location'), /\/notes\?error=code&email=a%40b\.co$/);
    assert.ok(![...e.INSTALLER_KV.s.keys()].some((k) => k.startsWith('appins:')));
    // 沒憑條就打 API → 401
    const r = await call(e, '/api/app/install', { method: 'POST', body: '{}' });
    assert.equal(r.status, 401);
  } finally { restore(); }
});

test('(a) 大 App 分段：實例回 in_progress 帶接續點，後端接著打；平台太舊給白話', async () => {
  const calls = [];
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    return calls.length < 3 ? Response.json({ installed: false, in_progress: true, resume_from: calls.length * 10, resume_hash: 'h' + calls.length })
      : Response.json({ installed: true, changed: true });
  };
  try {
    const r = await AppEntry.importIntoInstance({ apiUrl: 'https://cy.test/', authHeaders: {}, pkg: {}, name: '筆記' });
    assert.equal(r.state, 'done');
    assert.deepEqual(calls, ['https://cy.test/apps/import', 'https://cy.test/apps/import?from=10&h=h1', 'https://cy.test/apps/import?from=20&h=h2']);
    globalThis.fetch = async () => Response.json({ code: 'engine_too_old', needs: '1.4.300', have: '1.4.200' }, { status: 409 });
    const old = await AppEntry.importIntoInstance({ apiUrl: 'https://cy.test', authHeaders: {}, pkg: {}, name: '筆記' });
    assert.equal(old.state, 'engine_old');
    assert.match(old.message, /1\.4\.300/);
    globalThis.fetch = async () => { throw new Error('boom'); };
    assert.equal((await AppEntry.importIntoInstance({ apiUrl: 'https://cy.test', authHeaders: {}, pkg: {}, name: 'x' })).state, 'retry');
  } finally { restore(); }
});

test('App 包的雜湊對不上目錄 → 不送出去', async () => {
  const bad = { ...OBJS, 'apps/packages/notes-1.4.0.json': PKG + ' ' };
  const e = { INSTALLER_KV: kv(), DIST: fakeR2(bad), DIST_BASE: 'https://inst.test/dist' };
  const email = await seedInstalled(e);
  globalThis.fetch = async (u) => {
    u = String(u);
    if (u.endsWith('/api/verify-code')) return Response.json({ ok: true });
    if (u.startsWith('https://api.cloudflare.com')) return Response.json({ success: true, result: {} });
    throw new Error('不該打到實例 ' + u);
  };
  try {
    const go = await call(e, `/notes/go?email=${email}&code=ABC&agree=1`);
    const r = await call(e, '/api/app/install', { method: 'POST', headers: { cookie: cookieOf(go) }, body: '{}' });
    const j = await r.json();
    assert.equal(j.state, 'error');
    assert.match(j.message, /對不上/);
  } finally { restore(); }
});

test('(b) 沒有 Arcrun：導去原本的安裝流程（帶 app）→ 走到 Cloudflare 授權頁前，state 帶著 app', async () => {
  const e = env();
  globalThis.fetch = async (u) => {
    if (String(u).endsWith('/api/verify-code')) return Response.json({ ok: true });
    throw new Error('unexpected ' + u);
  };
  try {
    const go = await call(e, '/notes/go?email=new@user.co&code=ABC&agree=1');
    assert.equal(go.status, 302);
    const loc = new URL(go.headers.get('location'));
    assert.equal(loc.pathname, '/auth/start');
    assert.equal(loc.searchParams.get('app'), 'notes');
    const start = await call(e, loc.pathname + loc.search);
    assert.equal(start.status, 302);
    const cf = new URL(start.headers.get('location'));
    assert.match(cf.hostname, /cloudflare/);          // 停在授權頁前
    const stateKey = [...e.INSTALLER_KV.s.keys()].find((k) => k.startsWith('state:'));
    assert.equal(JSON.parse(e.INSTALLER_KV.s.get(stateKey)).app, 'notes');
    // 目錄裡沒有的 app 不會被帶進 state
    const e2 = env();
    const s2 = await call(e2, '/auth/start?email=n@u.co&code=ABC&agree=1&app=evil');
    assert.equal(s2.status, 302);
    const k2 = [...e2.INSTALLER_KV.s.keys()].find((k) => k.startsWith('state:'));
    assert.equal(JSON.parse(e2.INSTALLER_KV.s.get(k2)).app, null);
  } finally { restore(); }
});

test('(b) 授權回來後：sess 帶著 app；/install 頁出現 App 進度區與接力腳本；主程式裝完才會輪到 App', async () => {
  const e = env();
  const sid = 'SID1';
  await e.INSTALLER_KV.put(`sess:${sid}`, JSON.stringify({ access_token: 'a', inviteVerified: true, app: 'notes', createdAt: Date.now() }));
  const page = await call(e, '/install', { headers: { cookie: `arcrun_sid=${sid}` } });
  const t = await page.text();
  assert.match(t, /安裝 筆記/);
  assert.match(t, /data-s="2"[^>]*aria-current="step"/); // #448：新裝時三步條停在第 2 步（AR），App 進度條等主程式裝完才露出
  assert.match(t, /id="app-wrap" hidden/);
  assert.match(t, /"wait":true/);
  assert.match(t, /\/app-install\.js/);
  // 主程式還沒裝完 → 不准裝 App
  const r0 = await call(e, '/api/app/install', { method: 'POST', headers: { cookie: `arcrun_sid=${sid}` }, body: '{}' });
  assert.equal(r0.status, 401);
  // 裝完（progress done＋快照）→ 才打得過
  await e.INSTALLER_KV.put(`progress:${sid}`, JSON.stringify({ state: 'done', result: { accountId: 'ACC9' } }));
  const js = await (await call(e, '/app-install.js')).text();
  assert.match(js, /\/api\/app\/install/);
});

test('#420 App 頁：標題、圖示是那個 App；頁面不解釋平台、不叫人去別處申請；CF 那句只講接下來做什麼、裝過的不出現', async () => {
  const e = env();
  const fresh = await (await call(e, '/notes')).text();
  assert.match(fresh, /<title>安裝 筆記<\/title>/);
  assert.match(fresh, /rel="icon" href="data:image\/svg\+xml,/);
  assert.match(fresh, /class="in-tile"[^>]*>[^]*?📝</);
  assert.doesNotMatch(fresh, /Arcrun 知識庫/); // 頁首不是 Arcrun 品牌
  assert.doesNotMatch(fresh, /會一起裝好|裝在你自己的 Cloudflare|平台/);
  assert.doesNotMatch(fresh, /重新申請|你登記|登記那封信/); // 第一次來的人沒有登記過
  assert.match(fresh, /id="in-go"[^>]*>繼續</); // #448：就在這頁拿碼，同一顆按鈕、字固定叫「繼續」
  assert.doesNotMatch(fresh, /取得辨識碼|前往授權|下一步/); // 字不隨狀態換、沒有像按鈕的「下一步」框
  assert.doesNotMatch(fresh, /textContent='安裝 |textContent=known/); // 前端腳本也不改按鈕字
  assert.match(fresh, /data-s="1"[^>]*aria-current="step"/); // 三步條 CF → AR → 筆記，現在在 CF
  assert.match(fresh, /class="in-sl">CF<[^]*class="in-sl">AR<[^]*class="in-sl">筆記</);
  const known = await (await call(e, '/notes', { headers: { cookie: 'arcrun_known=1' } })).text();
  assert.match(known, /data-s="3"[^>]*aria-current="step"/); // 裝過的人：CF、AR 已完成，直接在第 3 步
  assert.match(known, /<h2[^>]*>安裝 筆記<\/h2>/);
});

test('#420 toast 窄螢幕：可換行、長 Email 會斷行、寬度不超過螢幕（不再 nowrap 被切）', async () => {
  const html = await (await call(env(), '/notes')).text();
  const css = (html.match(/\.in-toast\{[^}]*\}/) || [''])[0];
  assert.ok(css, '找得到 .in-toast 樣式');
  assert.doesNotMatch(css, /white-space:nowrap/);
  assert.match(css, /overflow-wrap:anywhere/);
  assert.match(css, /max-width:calc\(100vw - 32px\)/);
});

test('#420 寄辨識碼：Email 當場要碼；信真的寄出才說已寄到，沒開寄信的環境不假裝成功', async () => {
  const mk = (resp, status = 200) => async (url, init) => {
    mk.last = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify(resp), { status });
  };
  const L = 'https://landing.example';
  const ok = await AppEntry.requestCode({ landingBase: L, email: ' Leo@Example.com ', fetchImpl: mk({ ok: true, email_sent: true }) });
  assert.deepEqual([ok.status, ok.sent, ok.message], [200, true, '已寄到 leo@example.com']);
  assert.equal(mk.last.url, `${L}/api/request-code`);
  assert.equal(mk.last.body.email, 'leo@example.com');
  const off = await AppEntry.requestCode({ landingBase: L, email: 'a@b.co', fetchImpl: mk({ ok: true, message: '已登記！' }) });
  assert.equal(off.sent, false);
  assert.match(off.message, /沒開寄信/);
  const bad = await AppEntry.requestCode({ landingBase: L, email: 'nope', fetchImpl: mk({}) });
  assert.equal(bad.status, 400);
  const rate = await AppEntry.requestCode({ landingBase: L, email: 'a@b.co', fetchImpl: mk({ ok: false }, 429) });
  assert.equal(rate.status, 429);
  const down = await AppEntry.requestCode({ landingBase: L, email: 'a@b.co', fetchImpl: async () => { throw new Error('x'); } });
  assert.equal(down.sent, false);
});

test('#420 /api/app/request-code：走 worker 打到 landing /api/request-code', async () => {
  const e = env({ LANDING_BASE: 'https://landing.example' });
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push(String(url)); return new Response(JSON.stringify({ ok: true, email_sent: true }), { status: 200 }); };
  try {
    const r = await call(e, '/api/app/request-code', { method: 'POST', body: JSON.stringify({ email: 'x@y.co' }) });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { sent: true, message: '已寄到 x@y.co' });
    assert.ok(seen.includes('https://landing.example/api/request-code'));
  } finally { restore(); }
});

test('#420 App 名稱圖示只讀市集目錄：換目錄那一行，頁面跟著換（沒有第二份清單）', async () => {
  const idx2 = JSON.stringify({ schema: 1, apps: [{ id: 'ahub', name: 'AHub', icon: '🧭', summary: '票與簽核', version: '1.0.0', author: 'x', package: { url: 'packages/ahub-1.0.0.json' } }] });
  const e = env({ DIST: fakeR2({ 'apps/index.json': idx2 }) });
  const t = await (await call(e, '/ahub')).text();
  assert.match(t, /<title>安裝 AHub<\/title>/);
  assert.match(t, /<h2[^>]*>安裝 AHub<\/h2>/);
  assert.match(t, /class="in-tile"[^>]*>[^]*?🧭</);
});

test('#420 沒有 Arcrun 的人授權回來走 /install：頁籤與頁首也是那個 App；有 Arcrun 的人 /go 頁同樣', async () => {
  const e = env();
  const sid = 'SID420';
  await e.INSTALLER_KV.put(`sess:${sid}`, JSON.stringify({ access_token: 'a', inviteVerified: true, app: 'notes', createdAt: Date.now() }));
  const t = await (await call(e, '/install', { headers: { cookie: `arcrun_sid=${sid}` } })).text();
  assert.match(t, /<title>安裝 筆記<\/title>/);
  assert.match(t, /class="in-tile"[^>]*>[^]*?📝</);
});

test('#420 安裝頁照設計稿：大圖示取目錄 intro 的 tile／icon_path、一顆主按鈕、勾選框保留、清單頁不說會一起裝好', async () => {
  const intro = { tile: '#3B3E44', icon_path: 'M4 5.5A1.5 1.5 0 015.5 4H10' };
  const idx2 = JSON.stringify({ schema: 1, apps: [{ id: 'kb', name: '知識庫', icon: '📁', summary: 'x', version: '1.0.0', author: 'x', intro, package: { url: 'packages/kb-1.0.0.json' } }] });
  const e = env({ DIST: fakeR2({ 'apps/index.json': idx2 }) });
  const t = await (await call(e, '/kb')).text();
  assert.match(t, /class="in-tile"[^>]*background:#3B3E44/);
  assert.match(t, /<path d="M4 5\.5A1\.5 1\.5 0 015\.5 4H10">/);
  assert.equal((t.match(/class="in-btn"/g) || []).length, 1); // 一個動作只有一顆按鈕（重寄是圖示鈕，在冷卻後才出現）
  assert.match(t, /id="agree" name="agree" type="checkbox"/);
  assert.match(t, /id="in-code-row" hidden/); // 第一步只有 Email
  const idx = await (await call(e, '/app')).text();
  assert.doesNotMatch(idx, /一起幫你裝好|沒有 Arcrun/);
  const bad = await (await call(env({ DIST: fakeR2({ 'apps/index.json': idx2.replace('#3B3E44', 'red;x') }) }), '/kb')).text();
  assert.doesNotMatch(bad, /red;x/); // 壞色碼丟掉，不進頁面
});

// ── #447：從 App 入口進來的任何錯誤都回那個 App 自己的頁，Email 帶著 ─────────────────
const back447 = (res) => { const u = new URL(res.headers.get('location')); return { path: u.pathname, error: u.searchParams.get('error'), email: u.searchParams.get('email') }; };

test('#447 /auth/start 帶 app：辨識碼不對／沒勾同意 → 回 /notes（不是首頁），Email 帶著', async () => {
  const e = env();
  globalThis.fetch = async (u) => {
    if (String(u).endsWith('/api/verify-code')) return Response.json({ ok: false }, { status: 403 });
    throw new Error('unexpected ' + u);
  };
  try {
    const bad = back447(await call(e, '/auth/start?email=x@y.co&code=BAD&agree=1&app=notes'));
    assert.deepEqual(bad, { path: '/notes', error: 'code', email: 'x@y.co' });
    const noAgree = back447(await call(e, '/auth/start?email=x@y.co&code=OK&app=notes'));
    assert.deepEqual(noAgree, { path: '/notes', error: 'agree', email: 'x@y.co' });
    // 沒有 app（直接從安裝器首頁來）：行為不變，回首頁、不帶 email
    const home = await call(e, '/auth/start?email=x@y.co&code=BAD&agree=1');
    assert.equal(home.headers.get('location'), 'https://inst.test/?error=code');
    // 假的 app id 不能把人導去別處：當成沒有 app
    const fake = await call(e, '/auth/start?email=x@y.co&code=BAD&agree=1&app=nope');
    assert.equal(fake.headers.get('location'), 'https://inst.test/?error=code');
  } finally { restore(); }
});

test('#447 授權被拒／state 過期（callback）：有 app 的回 App 頁；沒有的回首頁', async () => {
  const e = env();
  await e.INSTALLER_KV.put('state:S1', JSON.stringify({ verifier: 'v', sid: 'sid1', inviteEmail: 'x@y.co', app: 'notes', createdAt: Date.now() }));
  const denied = back447(await call(e, '/auth/callback?error=access_denied&state=S1'));
  assert.deepEqual(denied, { path: '/notes', error: 'denied', email: 'x@y.co' });
  // state 找不到，但這個瀏覽器有續做紀錄（resume cookie）→ 一樣回 App 頁
  await e.INSTALLER_KV.put('resume:sidR', JSON.stringify({ email: 'r@y.co', app: 'notes', hadCode: true, createdAt: Date.now() }));
  const gone = back447(await call(e, '/auth/callback?code=c&state=NOPE', { headers: { cookie: 'arcrun_sid=sidR' } }));
  assert.deepEqual(gone, { path: '/notes', error: 'state', email: 'r@y.co' });
  // 完全沒有線索：回首頁
  const none = await call(e, '/auth/callback?code=c&state=NOPE');
  assert.equal(none.headers.get('location'), 'https://inst.test/?error=state');
});

test('#447 App 頁帶 error＋email：Email 已填好、直接站在第二步，Email 被跳脫', async () => {
  const e = env();
  const t = await (await call(e, '/notes?error=code&email=' + encodeURIComponent('x"><b@y.co'))).text();
  assert.match(t, /id="email"[^>]*value="x&quot;&gt;&lt;b@y\.co"/);
  assert.match(t, /data-step="2"/);
  const plain = await (await call(e, '/notes')).text();
  assert.doesNotMatch(plain, /id="email"[^>]*value=/);
});

test('#448 錯誤退回：只有一句 toast＋出錯那格標紅，沒有錯誤卡、沒有第二顆按鈕', async () => {
  const e = env();
  const t = await (await call(e, '/notes?error=code&email=a%40b.co')).text();
  assert.match(t, /id="in-toast"[^>]*data-field="code">Email 或辨識碼不對</);
  assert.doesNotMatch(t, /data-recovery=|回去重填|還沒有開始安裝/);
  assert.equal((t.match(/class="in-btn"/g) || []).length, 1);
  assert.match(t, />繼續</);
  const plain = await (await call(e, '/notes')).text();
  assert.match(plain, /id="in-toast"[^>]*hidden>/);
});

test('#385 新裝 App：建完管理員不准在 App 裝完前跳走；裝好進那個 App，裝失敗就收起彈窗留在頁上', async () => {
  const src = await (await call(env(), '/install.js')).text();
  const start = src.indexOf('function showAccountModal(r){');
  const end = src.indexOf('\nfunction renderError', start);
  assert.ok(start > 0 && end > start, 'install.js 要有 showAccountModal');
  const fnSrc = src.slice(start, end);
  const run = async (appResultLater) => {
    const els = {}; const listeners = {};
    const mk = (id) => (els[id] = els[id] || { id, value: '', textContent: '', disabled: false, ev: {}, addEventListener(t, f) { this.ev[t] = f; }, remove() { this.removed = true; }, parentNode: { appendChild() {} } });
    const doc = {
      getElementById: (id) => (id === 'acct-modal-overlay' ? null : (id === 'acct-skip' ? null : mk(id))),
      createElement: () => { const o = mk('acct-modal-overlay-node'); return o; },
      body: { appendChild() {} },
    };
    const win = { ARCRUN_APP: { id: 'ahub', name: 'AHub', wait: true }, ARCRUN_APP_RESULT: null, location: { href: 'about:blank' },
      addEventListener(t, f) { listeners[t] = f; } };
    const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
    // eslint-disable-next-line no-new-func -- 原地執行 install.js 裡的同一份函式（不是另寫一份）
    const showAccountModal = new Function('document', 'window', 'fetch', 'clip', fnSrc + '\nreturn showAccountModal;')(doc, win, fakeFetch, (s) => s);
    showAccountModal({ url: 'https://portal.test/portal/', health: { auth_store: { console: { configured: false } } } });
    mk('acct-email').value = 'a@b.test'; mk('acct-pw').value = 'pw123456'; mk('acct-pw2').value = 'pw123456';
    els['acct-submit'].ev.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(win.location.href, 'about:blank', 'App 還在裝，不准跳走');
    assert.match(els['acct-status'].textContent, /正在裝 AHub/);
    win.ARCRUN_APP_RESULT = appResultLater;
    listeners['arcrun:app-done']();
    return { win, els };
  };
  const ok = await run({ ok: true, url: 'https://portal.test/portal/#/app/ahub' });
  assert.equal(ok.win.location.href, 'https://portal.test/portal/#/app/ahub', '裝好直接進那個 App');
  const bad = await run({ ok: false, url: '' });
  assert.equal(bad.win.location.href, 'about:blank', '裝失敗不跳走');
  assert.equal(bad.els['acct-modal-overlay-node'].removed, true, '收起彈窗，讓「再試一次」看得到');
});

test('#385 app-install.js 結束時把結果交給 install.js（ARCRUN_APP_RESULT＋arcrun:app-done）', () => {
  const js = AppEntry.appInstallScript();
  assert.match(js, /window\.ARCRUN_APP_RESULT = \{ ok: !!ok, url: url \|\| '' \}/);
  assert.match(js, /arcrun:app-done/);
});
