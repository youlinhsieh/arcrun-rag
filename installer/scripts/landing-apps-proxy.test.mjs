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
