// inkstone/Arcrun#622：rag.arcrun.dev/apps、/apps/<id> 只轉接到 App 專區，頁面程式只有 Arcrun landing 那一份。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { isAppsPath } from '../../landing/worker.js';

test('哪些路徑轉接：/apps、/apps/<id>、/_next/ 靜態檔；其餘不碰', () => {
  for (const p of ['/apps', '/apps/', '/apps/ahub', '/apps/kb_map', '/_next/static/x.js']) assert.ok(isAppsPath(p), p);
  for (const p of ['/', '/appsx', '/apps/ahub/extra', '/apps/AHub', '/api/health', '/license']) assert.ok(!isAppsPath(p), p);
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
