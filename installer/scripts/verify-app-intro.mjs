/**
 * verify-app-intro.mjs — App 介紹頁在 stage 上真的長出新字了嗎？（inkstone/Arcrun#622）
 *
 * 市集上架線（ship-market.mjs）放完東西只讀回 index.json；介紹頁真的畫出來、截圖真的載入、
 * 手機不橫向捲動，要開真瀏覽器走一遍才知道（HTTP 200 不算驗過）。
 * 介紹頁畫法只有一份（Arcrun console-ui/public/portal/app-intro.js，Portal 與官網專區共用），
 * 同一份內容出現在三個地方，這支各走一遍（各跑 1280 與 390）：
 *   ① Portal：真登入、從 App 市集清單點名字進介紹頁（#market-list .mk-row[data-info] .mk-main）
 *   ② 小幫手視窗：小幫手只是載入 Portal 的 webview（arcrun-rag#418），網址帶 ?embed=helper，
 *      用視窗大小的瀏覽器開同一頁驗它也是新頁（不是另一份）
 *   ③ rag 公開頁：<STAGE_RAG>/apps/<id>，**不登入**；按「安裝」(#app-install) 有帶去安裝入口
 * 每處檢查：[data-app-intro=root] 在、三格「能幫你做什麼」、「這一版新增」、截圖載入（AHub 不放含「票」的圖，允許零張）、
 *   沒有橫向捲動、沒有頁面錯誤、沒有不該出現的字；Portal／小幫手另看按鈕（#ai-go-install／-open／-update）。
 *
 * 用法（要有 playwright；STAGE_USERNAME_YOULIN／STAGE_PASSWORD_YOULIN 在環境裡，值由 shell 提供，D36）：
 *   node installer/scripts/verify-app-intro.mjs <截圖資料夾> [--need "要讀到的一句話"] [--top-need "<id>=已裝戶介紹頁最上面那行要有的字"] [--only portal|helper|rag]
 *   STAGE_PORTAL、STAGE_RAG（預設 youlin stage landing）、PLAYWRIGHT_ROOT（預設 /opt/node-tools/node_modules/）
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const APPS = [['ahub', 'AHub'], ['kb', '知識庫'], ['kb_search', '知識庫搜尋'], ['kb_map', '知識總圖'], ['company_rules', '規章']];
/** 不放截圖的 App：AHub 本身的畫面每處都有「票」與開發詞，裁不出乾淨的圖（總監裁決 inkstone/Arcrun#622）。 */
export const NO_SHOTS = new Set(['ahub']);
/** 介紹頁面向一般人，不准出現這些詞（leo 2026-12-10 點名）。 */
export const FORBIDDEN = ['里程碑', 'Gitea', 'Python', '三元組', '票'];
/** 回傳文字裡出現的禁字（空陣列＝乾淨）。 */
export const forbiddenIn = (text) => FORBIDDEN.filter((w) => String(text).includes(w));
/** 官網不准再出現的那句（leo 2026-12-10：「不用寫會一起裝好 Arcrun 平台」）。 */
export const GONE_SENTENCE = '連 Arcrun 一起裝好';

const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const out = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '.';
  const need = arg('--need');
  const topNeed = arg('--top-need');
  const only = arg('--only');   // portal｜helper｜rag：只跑其中一處（分段出貨時用）
  const want = (k) => !only || only === k;
  const PORTAL = (process.env.STAGE_PORTAL || 'https://arcrun-rag-ui.arcrun-yuga3bse.workers.dev').replace(/\/$/, '');
  const RAG = (process.env.STAGE_RAG || 'https://arcrun-landing-youlin-stage.arcrun-yuga3bse.workers.dev').replace(/\/$/, '');
  const require = createRequire(process.env.PLAYWRIGHT_ROOT || '/opt/node-tools/node_modules/');
  const { chromium } = require('playwright');
  mkdirSync(out, { recursive: true });
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  let bad = 0; const ok = (l, c, x = '') => { console.log(c ? 'PASS' : 'FAIL', l, c ? '' : x); if (!c) bad++; };
  const measure = (pg, root) => pg.evaluate((r) => {
    const q = (s) => [...document.querySelectorAll(`${r} ${s}`)];
    return { root: q('[data-app-intro=root]').length || (document.querySelector(r + '[data-app-intro=root]') ? 1 : 0),
      feats: q('[data-app-intro=features] .ai-feat').length, news: q('[data-app-intro=news] li').length,
      imgs: q('[data-app-intro=screenshots] img').map((i) => i.naturalWidth), vw: innerWidth, sw: document.documentElement.scrollWidth };
  }, root);
  const judge = (where, tag, name, id, r, text) => {
    ok(`${where} ${tag} ${name}：介紹頁畫出來了（[data-app-intro=root]）`, r.root >= 1, JSON.stringify(r));
    ok(`${where} ${tag} ${name}：三格「能幫你做什麼」`, r.feats === 3, JSON.stringify(r));
    ok(`${where} ${tag} ${name}：有「這一版新增」`, r.news >= 1, JSON.stringify(r));
    if (NO_SHOTS.has(id)) ok(`${where} ${tag} ${name}：不放含「票」的圖（零張）`, r.imgs.length === 0, JSON.stringify(r.imgs));
    else ok(`${where} ${tag} ${name}：截圖真的載入`, r.imgs.length >= 1 && r.imgs.every((n) => n > 0), JSON.stringify(r.imgs));
    ok(`${where} ${tag} ${name}：沒有橫向捲動`, r.sw <= r.vw + 1, `${r.sw}/${r.vw}`);
    ok(`${where} ${tag} ${name}：沒有不該出現的字`, forbiddenIn(text).length === 0, forbiddenIn(text).join('、'));
    if (need) ok(`${where} ${tag} ${name}：讀到「${need}」`, text.includes(need));
  };
  const login = async (pg, query) => {
    await pg.goto(`${PORTAL}/portal/${query}`);
    await pg.locator('#v-login.on').waitFor({ timeout: 30000 });
    await pg.fill('#login-email', process.env.STAGE_USERNAME_YOULIN || ''); await pg.fill('#login-password', process.env.STAGE_PASSWORD_YOULIN || '');
    await pg.press('#login-password', 'Enter');
    await pg.locator('#shell.on').waitFor({ timeout: 30000 });
  };
  const walkPortal = async (where, query, w, h, tag) => {
    const ctx = await b.newContext({ viewport: { width: w, height: h }, hasTouch: w < 500 });
    const pg = await ctx.newPage();
    const errs = []; pg.on('pageerror', (e) => errs.push(String(e)));
    await login(pg, query);
    await pg.goto(`${PORTAL}/portal/${query}#/market`);
    await pg.locator('#market-list .mk-row').first().waitFor({ timeout: 40000 });
    await pg.screenshot({ path: `${out}/${where}-${tag}-0-市集.png`, fullPage: true });
    for (const [id, name] of APPS) {
      await pg.goto(`${PORTAL}/portal/${query}#/market`);
      const link = pg.locator(`#market-list .mk-row[data-info="${id}"] .mk-main`).first();
      await link.waitFor({ timeout: 40000 });
      await link.click();
      await pg.locator('#appintro-body [data-app-intro=root]').waitFor({ timeout: 30000 });
      await pg.waitForFunction(() => { const i = document.querySelector('#appintro-body [data-app-intro=screenshots] img'); return !i || (i.complete && i.naturalWidth > 0); }, null, { timeout: 15000 }).catch(() => {});
      const r = await measure(pg, '#appintro-body');
      const text = await pg.locator('#appintro-body').innerText();
      judge(where, tag, name, id, r, text);
      ok(`${where} ${tag} ${name}：有按鈕（安裝／開啟／更新其一）`, (await pg.locator('#ai-go-install, #ai-go-open, #ai-go-update').count()) === 1);
      if (topNeed && topNeed.startsWith(`${id}=`)) ok(`${where} ${tag} ${name}：最上面那行有「${topNeed.slice(id.length + 1)}」`, text.split('\n').slice(0, 6).join('\n').includes(topNeed.slice(id.length + 1)), text.slice(0, 120));
      await pg.screenshot({ path: `${out}/${where}-${tag}-1-${id}.png`, fullPage: true });
    }
    ok(`${where} ${tag} 沒有頁面錯誤`, errs.length === 0, errs.join('|'));
    await ctx.close();
  };
  // ① Portal ② 小幫手視窗（同一個 Portal，帶 ?embed=helper，視窗大小）
  if (want('portal')) for (const [w, h, tag] of [[1280, 900, '1280'], [390, 844, '390']]) await walkPortal('Portal', '', w, h, tag);
  if (want('helper')) await walkPortal('小幫手', '?embed=helper', 1000, 720, '視窗');
  // ③ rag 公開頁（不登入）
  if (want('rag')) for (const [w, h, tag] of [[1280, 900, '1280'], [390, 844, '390']]) {
    const ctx = await b.newContext({ viewport: { width: w, height: h } });   // 全新、沒有任何登入狀態
    const wp = await ctx.newPage();
    const werrs = []; wp.on('pageerror', (e) => werrs.push(String(e)));
    for (const [id, name] of APPS) {
      const res = await wp.goto(`${RAG}/apps/${id}`); await wp.waitForLoadState('networkidle');
      ok(`rag ${tag} ${name}：不登入就開得到（HTTP 200）`, res && res.status() === 200, String(res && res.status()));
      await wp.waitForFunction(() => [...document.images].every((i) => i.complete), null, { timeout: 15000 }).catch(() => {});
      const r = await measure(wp, 'body');
      const text = await wp.locator('body').innerText();
      judge('rag', tag, name, id, r, text);
      ok(`rag ${tag} ${name}：有「安裝」鈕（#app-install）帶去安裝入口`, (await wp.locator('#app-install').count()) === 1 && new RegExp('/' + id + '$').test((await wp.locator('#app-install').getAttribute('href')) || ''), await wp.locator('#app-install').getAttribute('href').catch(() => ''));
      ok(`rag ${tag} ${name}：沒有「${GONE_SENTENCE}」那句`, !text.includes(GONE_SENTENCE));
      await wp.screenshot({ path: `${out}/rag-${tag}-${id}.png`, fullPage: true });
    }
    ok(`rag ${tag} 沒有頁面錯誤`, werrs.length === 0, werrs.join('|'));
    await ctx.close();
  }
  await b.close();
  console.log(bad ? `${bad} FAIL` : 'ALL PASS');
  return bad ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().then((c) => process.exit(c));
