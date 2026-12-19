/**
 * inkstone/arcrun-rag#475：正式版 Windows 一律連 Microsoft Store、不給 exe；stage 保留 exe。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { MS_STORE_WIN_URL, publicDaemon } from './worker.js';

const makeKV = () => { const m = new Map(); return { async get(k) { return m.get(k) ?? null; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); }, async list() { return { keys: [] }; } }; };

// inkstone/arcrun-rag#475：正式版（沒有 DIST）Windows 一律連 Microsoft Store，不給 exe；stage（有 DIST）照給 exe
test('475: prod /download/win 轉去 Microsoft Store、/api/latest 的 win 不含 .exe', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const s = String(u);
    if (s.endsWith('/manifest.json')) {
      return new Response(JSON.stringify({ daemon: { version: '9.9.9', mac: { file: 'Arcrun-9.9.9.dmg' }, win: { file: 'Arcrun-win-v9.9.9.exe' } } }));
    }
    return new Response('BIN', { headers: { 'content-length': '3' } });
  };
  try {
    const env = { INSTALLER_KV: makeKV(), BUNDLE_BASE: 'https://bundles.test/raw/commit/abc1234' };
    const res = await worker.fetch(new Request('https://x.test/download/win'), env, { waitUntil() {} });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), MS_STORE_WIN_URL);
    const api = await worker.fetch(new Request('https://x.test/api/latest'), env, { waitUntil() {} });
    const j = await api.json();
    assert.equal(j.daemon.downloads.win, MS_STORE_WIN_URL);
    assert.doesNotMatch(JSON.stringify(j), /\.exe/);
    assert.match(j.daemon.downloads.mac, /\.dmg$/);
  } finally { globalThis.fetch = realFetch; }
});

test('475: publicDaemon 在 stage（有 DIST）保留 exe', () => {
  const d = { version: '1', downloads: { mac: 'm.dmg', win: 'https://d/win.exe' } };
  assert.equal(publicDaemon({ DIST: {}, DIST_BASE: 'https://d' }, d).downloads.win, 'https://d/win.exe');
  assert.equal(publicDaemon({}, d).downloads.win, MS_STORE_WIN_URL);
});
