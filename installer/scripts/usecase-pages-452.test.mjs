// inkstone/arcrun-rag#452：三個使用案例頁（大前案例區塊）。守住票上定的字與禁用字。
import test from 'node:test';
import assert from 'node:assert/strict';
import w from '../../landing/worker.js';

const env = { INSTALL_BASE: 'https://inst.example', DOCS_BASE: 'https://docs.example' };
const get = async (p) => { const r = await w.fetch(new Request('https://arcrun.dev' + p), env); return { r, t: r.headers.get('content-type').includes('html') ? await r.text() : '' }; };
const PAGES = ['/use/line-auto-reply', '/use/ai-knowledge-base', '/use/utm-short-link'];

test('三頁都有大前案例區塊、安裝按鈕、現有頁尾與頂端導覽', async () => {
  for (const p of PAGES) {
    const { r, t } = await get(p);
    assert.equal(r.status, 200, p);
    for (const k of ['大前科技：售服知識庫', '近 3,000 筆', '約 30 分鐘 → 約 3 分鐘', '90%',
      'https://money.udn.com/money/story/5737/9926089', 'https://youtu.be/nhypVKbiS94', '資料來源：經濟日報，2026-12-16。',
      '>安裝 Arcrun<', 'href="https://inst.example/"', 'href="/privacy"', 'href="https://docs.example/"', 'class="xnav"'])
      assert.ok(t.includes(k), `${p} 缺 ${k}`);
    for (const bad of ['免費', 'Tiger', '虎智', '召回率', '70%', '<iframe', '© 2025'])
      assert.ok(!t.includes(bad), `${p} 不該有 ${bad}`);
  }
});

test('知識庫頁按鈕下那行照 leo 12-17 的字', async () => {
  const { t } = await get('/use/ai-knowledge-base');
  assert.ok(t.includes('要跟同事一起用？HQ 企業版封測中，開放申請。'));
  for (const bad of ['不用整理資料', '自動取回']) assert.ok(!t.includes(bad), bad);
});

test('頁上的圖都拿得到', async () => {
  for (const p of PAGES) {
    const { t } = await get(p);
    for (const [, src] of t.matchAll(/src="(\/use\/img\/[^"]+)"/g)) {
      const r = await w.fetch(new Request('https://arcrun.dev' + src), env);
      assert.equal(r.status, 200, src);
      assert.equal(r.headers.get('content-type'), 'image/webp');
    }
  }
});
