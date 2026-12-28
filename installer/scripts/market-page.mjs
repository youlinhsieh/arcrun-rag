/**
 * market-page.mjs — 上架後從「App 市集頁」讀回來核對（inkstone/arcrun-rag#483）。
 *
 * 為什麼：App 不會出現在 GitHub，市集頁（<pageBase>/apps/<id>）是用戶與 leo 唯一看得到「這次出了什麼」的地方。
 * verifyLiveMarket 只比 current.json 版號與 index.json 指紋，沒讀頁面；這裡補上頁面那一半。
 * 每個變動的 App 要看到：頁面「版本：X」＝這次的 to；「這一版新增」標題版號＝to 且至少一條；
 * 全頁沒有禁字（verify-app-intro 同一份）與金鑰類字眼（ISEP#348）。
 * 純函式（parsePage／judgePage／checkMarketPages）可單測；瀏覽器那段是 readPagesWithBrowser（注入點 readPage）。
 */
import { createRequire } from 'node:module';
import { forbiddenIn } from './verify-app-intro.mjs';

const VER = '\\d+(?:\\.\\d+)+(?:[-+][0-9A-Za-z.]+)?';
/** 金鑰類字眼（只認形狀，不認名字；頁面是給一般人看的，不該出現任何一種）。 */
export const SECRET_SHAPES = [/sk-[A-Za-z0-9_-]{16,}/, /AIza[0-9A-Za-z_-]{20,}/, /Bearer\s+[A-Za-z0-9._-]{20,}/, /gh[pousr]_[A-Za-z0-9]{20,}/, /xox[abp]-[A-Za-z0-9-]{10,}/, /cfut_[A-Za-z0-9]{10,}/, /\{\{\s*credential\./];
export const secretsIn = (text) => SECRET_SHAPES.filter((re) => re.test(String(text))).map((re) => re.source);

/** 從頁面文字抓出「版本：X」與「這一版新增」區塊（標題版號＋條列）。 */
export function parsePage({ text = '', newsText = '', newsItems = null } = {}) {
  const m = String(text).match(new RegExp(`版本[：:]\\s*(${VER})`));
  const lines = String(newsText).split('\n').map((s) => s.trim()).filter(Boolean);
  const h = lines.findIndex((l) => l.includes('這一版新增'));
  let newsVersion = null; let items = [];
  if (h >= 0) {
    const inline = lines[h].match(new RegExp(`(${VER})`));
    const rest = lines.slice(h + 1);
    if (inline) newsVersion = inline[1];
    else if (rest[0] && new RegExp(`^v?(${VER})$`).test(rest[0])) { newsVersion = rest[0].replace(/^v/, ''); rest.shift(); }
    items = rest;
  }
  if (Array.isArray(newsItems)) items = newsItems.map((s) => String(s).trim()).filter(Boolean);
  return { version: m ? m[1] : null, hasNewsHeading: h >= 0, newsVersion, newsItems: items };
}

/** 判一個 App 的頁面。回 { ok, problems[] }。allowNoNews＝明確放行「這個 App 沒有這一版新增」。 */
export function judgePage({ id, to, page, text = '', status = 200, allowNoNews = false }) {
  const problems = [];
  if (status !== 200) problems.push(`頁面 HTTP ${status}`);
  if (page.version !== to) problems.push(`頁面版本是 ${page.version ?? '（讀不到「版本：」）'}，這次要的是 ${to}`);
  if (!allowNoNews) {
    if (!page.hasNewsHeading) problems.push('頁面沒有「這一版新增」');
    else {
      if (page.newsVersion !== to) problems.push(`「這一版新增」標題版號是 ${page.newsVersion ?? '（沒有）'}，要的是 ${to}`);
      if (page.newsItems.length < 1) problems.push('「這一版新增」沒有任何一條');
    }
  }
  const bad = forbiddenIn(text); if (bad.length) problems.push(`頁面含不該出現的字：${bad.join('、')}`);
  const sec = secretsIn(text); if (sec.length) problems.push(`頁面含金鑰類字眼（${sec.length} 種形狀）`);
  return { ok: problems.length === 0, problems, id };
}

/** 這次要上頁面核對的 App：pointer.changes 裡 updated／added（有 to 的）。 */
export const appsToCheck = (changes) => (changes || []).filter((c) => (c.kind === 'updated' || c.kind === 'added') && c.to).map(({ id, to, kind }) => ({ id, to, kind }));

/** 預演清單用：每個 App 要在頁上看到的版號。 */
export function renderPageExpect(checks, pageBase) {
  if (!checks.length) return '市集頁讀回：這次沒有 updated／added 的 App，不需讀頁。';
  return ['市集頁讀回（上架後會逐個讀，頁面對不上＝這次出貨沒完成）：', ...checks.map((c) => `- ${pageBase}/apps/${c.id} 要看到：版本 ${c.to}、「這一版新增」${c.to}＋至少一條`)].join('\n');
}

/**
 * 逐個讀頁並判。readPage(url) → { status, text, newsText, newsItems }。
 * 失敗會重試（landing 可能還在吃舊快取）；最後仍不對就把每個 App 的問題一次列出來丟錯。
 */
export async function checkMarketPages({ pageBase, checks, readPage, allowNoNews = [], tries = 4, waitMs = 3000, log = () => {} }) {
  const base = String(pageBase).replace(/\/+$/, '');
  const results = [];
  for (const c of checks) {
    let verdict = null;
    for (let k = 1; k <= tries; k++) {
      let r;
      try { r = await readPage(`${base}/apps/${c.id}`); } catch (e) { r = null; verdict = { ok: false, problems: [`讀頁失敗：${e.message}`], id: c.id }; }
      if (r) {
        const page = parsePage(r);
        verdict = { ...judgePage({ id: c.id, to: c.to, page, text: r.text, status: r.status, allowNoNews: allowNoNews.includes(c.id) }), page };
      }
      if (verdict.ok) break;
      if (k < tries) await new Promise((res) => setTimeout(res, waitMs));
    }
    results.push({ ...verdict, to: c.to });
    if (verdict.ok) log(`  ✔ ${c.id}：頁面版本 ${verdict.page.version}｜這一版新增 ${verdict.page.newsVersion ?? '（放行）'}｜${verdict.page.newsItems.length} 條\n${verdict.page.newsItems.map((s) => `      · ${s}`).join('\n')}`);
  }
  const bad = results.filter((r) => !r.ok);
  if (bad.length) throw new Error(`市集頁讀回對不上（${pageBase}/apps/<id>）：\n` + bad.map((r) => `  - ${r.id}：${r.problems.join('；')}`).join('\n'));
  return results;
}

/** 真瀏覽器讀頁（公開頁是 JS 畫的，要等畫完）。回 { readPage, close }。 */
export async function readPagesWithBrowser({ root = process.env.PLAYWRIGHT_ROOT || '/opt/node-tools/node_modules/' } = {}) {
  const { chromium } = createRequire(root)('playwright');
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const readPage = async (url) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const pg = await ctx.newPage();
      const res = await pg.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
      await pg.locator('[data-app-intro=root]').first().waitFor({ timeout: 20000 }).catch(() => {});
      const text = await pg.locator('body').innerText();
      const news = pg.locator('[data-app-intro=news]').first();
      const has = (await news.count()) > 0;
      return { status: res ? res.status() : 0, text, newsText: has ? await news.innerText() : '', newsItems: has ? await pg.locator('[data-app-intro=news] li').allInnerTexts() : [] };
    } finally { await ctx.close(); }
  };
  return { readPage, close: () => browser.close() };
}
