// inkstone/Arcrun#649：官網與安裝站共用的頂端導覽（xnav）都要有通往 App 頁的入口。
// node --test installer/oauth-prototype/nav-apps-649.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const navOf = (src) => src.match(/<nav class="xnav">[\s\S]*?<\/nav>/)?.[0] ?? '';

test('官網首頁的導覽有「App」入口，指向 /apps，排在「安裝」前面', () => {
  const nav = navOf(read('../../landing/worker.js'));
  assert.match(nav, /<a href="\/apps">App<\/a>/);
  assert.ok(nav.indexOf('>App<') < nav.indexOf('>安裝<'));
});

test('安裝站的導覽有「App」入口，指向官網 /apps（用跟「首頁」同一個站台網址），且「安裝」仍是亮起來的那個', () => {
  const nav = navOf(read('./worker.js'));
  assert.match(nav, /<a href="\$\{navSite\}\/apps">App<\/a>/);
  assert.match(nav, /<a href="\/" class="on">安裝<\/a>/);
  assert.equal((nav.match(/class="on"/g) || []).length, 1, '只有一個亮起來的入口');
});
