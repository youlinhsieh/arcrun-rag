// inkstone/Arcrun#622：rag.arcrun.dev/apps、/apps/<id> 只轉接到 App 專區，頁面程式只有 Arcrun landing 那一份。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { isAppsPath } from '../../landing/worker.js';

test('哪些路徑轉接：/apps、/apps/<id>、/_next/ 靜態檔；其餘不碰', () => {
  for (const p of ['/apps', '/apps/', '/apps/ahub', '/apps/kb_map', '/_next/static/x.js', '/integrations', '/api-docs', '/login', '/dashboard', '/mira', '/mira/chat', '/mira/wiki/abc']) assert.ok(isAppsPath(p), p);
  for (const p of ['/', '/appsx', '/apps/ahub/extra', '/apps/AHub', '/api/health', '/license', '/privacy', '/support', '/api/request-code', '/loginx', '/integrations/x']) assert.ok(!isAppsPath(p), p);
});

test('GET /apps/ahub 不用登入：轉到 APPS_BASE 同一路徑，去掉 set-cookie，狀態與內容原樣回', async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => { seen.push([String(u), init && init.method]); return new Response('<h1>AHub</h1>', { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'a=b' } }); };
  try {
    const res = await worker.fetch(new Request('https://rag.example/apps/ahub?x=1'), { APPS_BASE: 'https://shop.example/' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '<h1>AHub</h1>');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.deepEqual(seen, [['https://shop.example/apps/ahub?x=1', 'GET']]);
  } finally { globalThis.fetch = realFetch; }
});

test('POST /apps 不轉接（只讀頁面）', async () => {
  const realFetch = globalThis.fetch; let called = false;
  globalThis.fetch = async () => { called = true; return new Response('x'); };
  try {
    await worker.fetch(new Request('https://rag.example/apps', { method: 'POST', body: '{}' }), { APPS_BASE: 'https://shop.example' }).catch(() => {});
    assert.equal(called, false);
  } finally { globalThis.fetch = realFetch; }
});

test('inkstone/Arcrun#649：兩站合一——預設轉接目標是 Pages 自己的網址，不是 arcrun.dev（不然 arcrun.dev 改綁後會繞成迴圈）', async () => {
  const realFetch = globalThis.fetch; const seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); return new Response('x', { status: 200, headers: { 'content-type': 'text/html' } }); };
  try {
    await worker.fetch(new Request('https://arcrun.dev/integrations'), {});
    assert.ok(seen[0].startsWith('https://arcrun-landing.pages.dev/integrations'), seen[0]);
    assert.ok(!seen[0].startsWith('https://arcrun.dev'));
  } finally { globalThis.fetch = realFetch; }
});

test('登入相關頁（login／dashboard／mira）帶 cookie 去、讓上游種 cookie；公開頁（apps、integrations）不帶也不種', async () => {
  const realFetch = globalThis.fetch; const sent = [];
  globalThis.fetch = async (u, init) => { sent.push([new URL(String(u)).pathname, init.headers.cookie]); return new Response('x', { status: 200, headers: { 'set-cookie': 'a=b' } }); };
  try {
    const env = { APPS_BASE: 'https://pg.example' };
    const req = (p) => new Request('https://rag.example' + p, { headers: { cookie: 'arcrun_session=s' } });
    const d = await worker.fetch(req('/dashboard'), env);
    assert.equal(d.headers.get('set-cookie'), 'a=b');
    const a = await worker.fetch(req('/apps'), env);
    assert.equal(a.headers.get('set-cookie'), null);
    await worker.fetch(req('/integrations'), env);
    assert.deepEqual(sent, [['/dashboard', 'arcrun_session=s'], ['/apps', undefined], ['/integrations', undefined]]);
  } finally { globalThis.fetch = realFetch; }
});

test('上游導向（沒登入進 dashboard→login）的網址換成這個站的網址，不把使用者帶去 pages.dev', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 307, headers: { location: 'https://pg.example/login?redirect=%2Fdashboard' } });
  try {
    const res = await worker.fetch(new Request('https://arcrun.dev/dashboard'), { APPS_BASE: 'https://pg.example' });
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), 'https://arcrun.dev/login?redirect=%2Fdashboard');
  } finally { globalThis.fetch = realFetch; }
});

test('/privacy、/support、/license 頂端也有同一條 xnav（取自首頁那一份），沒有任何一項亮起', async () => {
  for (const p of ['/privacy', '/support', '/license']) {
    const res = await worker.fetch(new Request('https://rag.example' + p), { INSTALL_BASE: 'https://inst.example', DOCS_BASE: 'https://docs.example/docs' });
    const html = await res.text();
    const nav = html.match(/<nav class="xnav">[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.deepEqual([...nav.matchAll(/<a href="([^"]*)"( class="on")?>([^<]*)<\/a>/g)].map((m) => [m[1], !!m[2], m[3]]),
      [['/', false, '首頁'], ['/apps', false, 'App'], ['https://inst.example/', false, '安裝'], ['https://docs.example/docs/', false, '📖 說明文件']], p);
  }
});

// ---- inkstone/personal-brand#120（W1）：App 頁被收錄所需的 canonical／結構化資料／署名／sitemap ----
const KB_HTML = '<html><head><title>知識庫 — arc &gt;&gt;run</title><meta name="description" content="你的知識都放這裡：一層層資料夾。"/><meta property="og:url" content="https://arcrun.dev"/></head><body><main>x</main></body></html>';
const APPS_HTML = '<a href="/apps/kb">kb</a><a href="/apps/kb_map">m</a><a href="/apps/kb">dup</a><a href="/apps/ahub/extra">no</a>';

test('W1：/apps/<id> 回應帶 canonical、SoftwareApplication（用途取自該頁、免費）、og:url 換成本頁、Leo 署名連 uncle6.me/about', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(KB_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '999' } });
  try {
    const res = await worker.fetch(new Request('https://arcrun.dev/apps/kb/'), {});
    const html = await res.text();
    assert.match(html, /<link rel="canonical" href="https:\/\/arcrun\.dev\/apps\/kb"\/>/);
    assert.match(html, /<meta property="og:url" content="https:\/\/arcrun\.dev\/apps\/kb"\/>/);
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(ld['@type'], 'SoftwareApplication');
    assert.equal(ld.name, '知識庫');
    assert.equal(ld.description, '你的知識都放這裡：一層層資料夾。');
    assert.equal(ld.offers.price, '0');
    assert.equal(ld.author.name, '謝侑霖');
    assert.match(html, /免費使用/);
    assert.match(html, /<a href="https:\/\/uncle6\.me\/about" rel="author">Leo（謝侑霖）<\/a>/);
    assert.equal(res.headers.get('content-length'), null);
  } finally { globalThis.fetch = realFetch; }
});

test('W1：HQ 先不標免費（Leo 12/13）：/apps/hq 有結構化資料與署名，但沒有 isAccessibleForFree、price 0、「免費使用」', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(KB_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
  try {
    const html = await (await worker.fetch(new Request('https://arcrun.dev/apps/hq'), {})).text();
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(ld['@type'], 'SoftwareApplication');
    assert.equal(ld.isAccessibleForFree, undefined);
    assert.equal(ld.offers, undefined);
    assert.ok(!html.includes('免費使用'));
    assert.match(html, /Leo（謝侑霖）/);
  } finally { globalThis.fetch = realFetch; }
});

test('W1：/apps 列表頁有 canonical 與署名，但不放單一 App 的結構化資料', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(KB_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
  try {
    const html = await (await worker.fetch(new Request('https://arcrun.dev/apps'), {})).text();
    assert.match(html, /rel="canonical" href="https:\/\/arcrun\.dev\/apps"/);
    assert.ok(!html.includes('application/ld+json'));
    assert.match(html, /Leo（謝侑霖）/);
  } finally { globalThis.fetch = realFetch; }
});

test('W1：上游不是 200／不是 HTML 時原樣回，不亂補', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } });
  try {
    const res = await worker.fetch(new Request('https://arcrun.dev/apps/zzz'), {});
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'nope');
  } finally { globalThis.fetch = realFetch; }
});

test('W1：/sitemap.xml 含首頁、/apps、每個 /apps/<id>（去重、不收巢狀路徑）；/robots.txt 指向它', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { assert.ok(String(u).startsWith('https://pg.example/apps')); return new Response(APPS_HTML, { status: 200 }); };
  try {
    const res = await worker.fetch(new Request('https://arcrun.dev/sitemap.xml'), { APPS_BASE: 'https://pg.example' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/xml/);
    const locs = [...(await res.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(locs, ['https://arcrun.dev/', 'https://arcrun.dev/apps', 'https://arcrun.dev/apps/kb', 'https://arcrun.dev/apps/kb_map']);
    const rb = await (await worker.fetch(new Request('https://arcrun.dev/robots.txt'), {})).text();
    assert.match(rb, /Sitemap: https:\/\/arcrun\.dev\/sitemap\.xml/);
  } finally { globalThis.fetch = realFetch; }
});

test('W1：/apps 取不到清單時 sitemap 回 503，不回空殼', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('x', { status: 500 });
  try {
    const res = await worker.fetch(new Request('https://arcrun.dev/sitemap.xml'), {});
    assert.equal(res.status, 503);
  } finally { globalThis.fetch = realFetch; }
});
