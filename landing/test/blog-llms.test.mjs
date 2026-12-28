// inkstone/Arcrun#833：Blog／llms.txt 路由回歸測試（2026-12-23 直接改 prod 被部署蓋掉）。
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { buildSitemap } from '../worker.js';

const env = { INSTALL_BASE: 'https://install.example', DOCS_BASE: 'https://docs.example', APPS_BASE: 'https://apps.example', SIGNUPS: { get: async () => null, put: async () => {} } };
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/api/latest')) return Response.json({ release: '1.4.494', daemon: { version: '0.18.155', downloads: { win: 'https://dl.example/win', mac: 'https://dl.example/mac' } } });
  if (u.endsWith('/apps')) return new Response('<a href="/apps/kb">kb</a>', { headers: { 'content-type': 'text/html' } });
  return new Response('not found', { status: 404 });
};
const get = (p) => worker.fetch(new Request('https://stage.example' + p), env, {});

test('blog index, article, llms.txt restored', async () => {
  for (const [p, needle] of [['/blog', 'Arcrun Blog'], ['/blog/planes-need-a-tower', '飛機沒有塔台'], ['/llms.txt', '# Arcrun']]) {
    const r = await get(p); assert.equal(r.status, 200, p); assert.ok((await r.text()).includes(needle), p);
  }
});
test('infographic bytes restored', async () => {
  const r = await get('/blog/planes-need-a-tower/infographic.webp');
  assert.equal(r.status, 200); assert.equal((await r.arrayBuffer()).byteLength, 507142);
});
test('homepage xnav has Blog and install entry intact', async () => {
  const t = await (await get('/')).text();
  for (const n of ['href="/blog"', 'href="/apps"', '馬上開始安裝']) assert.ok(t.includes(n), n);
});
test('sitemap includes blog', () => assert.ok(buildSitemap(['kb']).includes('https://arcrun.dev/blog/planes-need-a-tower')));
