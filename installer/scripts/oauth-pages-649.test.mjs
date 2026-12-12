// inkstone/Arcrun#649：arcrun.dev/privacy 與 /terms 是 Google OAuth「arcrun」同意畫面連結的頁，
// 換站時漏掉過一次（舊頁不在任何 repo）。這支測試守住兩頁內容不再掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import w from '../../landing/worker.js';

const get = async (p) => { const r = await w.fetch(new Request('https://arcrun.dev' + p), {}); return { r, t: await r.text() }; };

test('/privacy 同時涵蓋 Arcrun RAG 桌面程式與 Google OAuth', async () => {
  const { r, t } = await get('/privacy');
  assert.equal(r.status, 200);
  for (const k of ['Arcrun RAG', 'Limited Use', 'yt-analytics.readonly', 'youtube.readonly', 'youtube.upload',
    'myaccount.google.com/permissions', 'API Services User Data Policy', 'class="xnav"']) assert.ok(t.includes(k), k);
});

test('/terms 200、有 YouTube 服務條款連結與頂端導覽', async () => {
  const { r, t } = await get('/terms');
  assert.equal(r.status, 200);
  assert.ok(t.includes('https://www.youtube.com/t/terms'));
  assert.ok(t.includes('YouTube 服務條款'));
  assert.ok(t.includes('class="xnav"'));
});
