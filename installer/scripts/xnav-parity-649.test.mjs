// inkstone/Arcrun#649：官網首頁的 xnav 與 App 頁（Arcrun landing 的 XNav）必須同一組——項目、順序、名稱、樣式一致。
// App 頁住在 Arcrun landing（`app/components/XNav.tsx`）；這裡讀那份原始碼對照，一邊改了另一邊沒改就紅。
// node --test installer/scripts/xnav-parity-649.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rel = (p) => fileURLToPath(new URL(p, import.meta.url));
const homeSrc = readFileSync(rel('../../landing/worker.js'), 'utf8');
const xnavFile = rel('../../matrix/arcrun/landing/app/components/XNav.tsx');
const storeShell = rel('../../matrix/arcrun/landing/app/components/StoreShell.tsx');
const have = existsSync(xnavFile);

const homeCss = homeSrc.match(/\.xnav\{[\s\S]*?\.xnav a\.on\{[^}]*\}/)?.[0] ?? '';
const homeLabels = [...(homeSrc.match(/<nav class="xnav">[\s\S]*?<\/nav>/)?.[0] ?? '').matchAll(/<a href="[^"]*"[^>]*>([^<]*)<\/a>/g)].map((m) => m[1]);

test('首頁的導覽有四項：首頁／App／安裝／說明文件', () => {
  assert.deepEqual(homeLabels, ['首頁', 'App', '安裝', '📖 說明文件']);
});

test('App 頁的 XNav：同樣四項、同樣順序、同一份樣式', { skip: !have && 'matrix/arcrun 不在這個 checkout' }, () => {
  const src = readFileSync(xnavFile, 'utf8');
  const labels = [...src.matchAll(/<a href=\{[^}]*\}[^>]*>([^<]*)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(labels, homeLabels);
  const css = src.match(/const CSS = `([\s\S]*?)`;/)?.[1] ?? '';
  assert.equal(css.trim(), homeCss.trim());
});

test('App 頁自己的白色頂列已刪：StoreShell 不再有 <header>，改用 XNav', { skip: !have && 'matrix/arcrun 不在這個 checkout' }, () => {
  const s = readFileSync(storeShell, 'utf8');
  assert.ok(!/<header[\s>]/.test(s));
  assert.ok(/<XNav on="apps"/.test(s));
});

test('兩站合一：Next 那邊只剩 XNav 一條導覽——SiteNav／AppLauncher／英文首頁 app/page.tsx 都已刪，所有頁都用 XNav', { skip: !have && 'matrix/arcrun 不在這個 checkout' }, () => {
  const dir = rel('../../matrix/arcrun/landing/app/');
  for (const f of ['components/SiteNav.tsx', 'components/AppLauncher.tsx', 'page.tsx']) assert.ok(!existsSync(dir + f), `${f} 應該已刪除`);
  for (const f of ['integrations/page.tsx', 'api-docs/page.tsx', 'login/page.tsx', 'dashboard/page.tsx', 'mira/layout.tsx', 'components/StoreShell.tsx']) {
    const s = readFileSync(dir + f, 'utf8');
    assert.ok(/<XNav[ />]/.test(s), `${f} 要用 XNav`);
    assert.ok(!/SiteNav/.test(s), `${f} 不可再有 SiteNav`);
  }
});
