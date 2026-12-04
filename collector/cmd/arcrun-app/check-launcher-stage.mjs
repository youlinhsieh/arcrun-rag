// check-launcher-stage.mjs — 同一支小幫手畫面，指向**真的 stage Portal＋真的 dk1**（inkstone/arcrun-rag#137 第 10 則）
//   用法：STAGE_PORTAL=<Portal 網址> DK1_FILE=<存 dk1 的檔> node check-launcher-stage.mjs <截圖資料夾>
//   小幫手前端是真的 frontend/dist；Wails 的 Go 綁定用假的（只回 dk1 與帳號資料）；Portal 與其後端全是真的 youlin stage。
// （以下是 check-launcher.mjs 的原說明）
// check-launcher.mjs — App 分頁（嵌入 Portal）的**看得見的驗收**（inkstone/arcrun-rag#137）
//
// 🔴 leo 2026-12-04：小幫手自己另養一套 App 畫面＝第二套機制；改成 App 分頁**直接嵌入該帳號的 Portal**，
//    憑證用 postMessage 交（與 inkstone/Arcrun#611 同一份約定）。這支驗的是小幫手這半：
//      · 框載入 `<Portal>/portal/?embed=helper#<路由>`，憑證**不進網址**
//      · 只在「Portal 自己的 origin、現在畫面上那個框」說 embed-ready 時才交 token
//      · token 被拒（Portal 回 embed-reconnect）／本機沒憑證 → 「重新連線」，沒有密碼框、沒有壞掉的登入頁
//      · 首頁釘選的 App 點下去 → 框指到 `#/app/<id>`
//      · 同步／資料夾／用量／設定／版本與更新一項沒少
//    Portal 那半在這裡是一張照約定寫的假頁（另一個 port ＝另一個 origin）；Portal 上 stage 後要再對真的驗一次。
//
// 🔴 leo 2026-08-04：「既然是 Web，你做的時候**無法檢視**？」⇒ 真的把 frontend/dist 渲染出來、真的點。
//    這驗的是**前端這一半**；不等於「在真的桌面 App（Wails WebView）上跑過」，那一格只能在 Mac／Windows 驗。
//
// 跑法：`node check-launcher.mjs`（沒裝 playwright 就自己跳過，不擋別人的流程）
// 產出：截圖在 /tmp/arcrun-launcher-shots/，每一條檢查印一行 ✅／❌
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, 'frontend', 'dist');
const shots = process.argv[2] || '/tmp/arcrun-launcher-stage-shots';
const STAGE = (process.env.STAGE_PORTAL || 'https://arcrun-rag-ui.arcrun-yuga3bse.workers.dev').replace(/\/$/, '');
const DK1 = fs.readFileSync(process.env.DK1_FILE, 'utf8').trim();

// playwright 從哪裡來：本地 node_modules 優先，其次全域安裝（CI／雲端常見）。
// CommonJS 包從 ESM import 進來時，具名匯出可能只在 default 上，兩種都接。
async function loadChromium() {
  const tries = ['playwright', '/opt/node22/lib/node_modules/playwright/index.js'];
  for (const spec of tries) {
    try {
      const m = await import(spec);
      const c = m.chromium || (m.default && m.default.chromium);
      if (c) return c;
    } catch { /* 下一個 */ }
  }
  return null;
}
const chromium = await loadChromium();
if (!chromium) {
  console.log('⚠️  沒有 playwright，跳過畫面驗收（npm i -D playwright && npx playwright install chromium）');
  process.exit(0);
}
if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('❌ 沒有 frontend/dist——先 npm --prefix frontend run build');
  process.exit(1);
}

// ── 靜態伺服器（dist 原樣，不改任何一個 byte）──
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const srv = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]);
  const f = path.join(dist, rel === '/' ? 'index.html' : rel);
  if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${srv.address().port}`;


const portalOrigin = STAGE;
const APPS = [{ id: 'notes', name: '筆記', icon: '🗒️', hasUi: true, version: '' }];
const mock = (scenario) => `
const APPS = ${JSON.stringify(APPS)};
window.__calls = [];
const ACCOUNTS = [{ name:'stage 知識庫', host:'arcrun-cypher-executor.arcrun-yuga3bse.workers.dev', portalUrl:${JSON.stringify(portalOrigin)}, folders:[{path:'/Users/leo/Notes',accIdx:0}], cloudVerKnown:true, cloudVerStale:false, cloudVerMine:'stage', email:'stage' }];
window.go = { main: { App: {
  GetState: async () => ({ version:'v0.18.126', statusBig:'看守中', statusSub:'', syncing:false, engine:'workers-ai', geminiKey:'', accounts: ACCOUNTS,
    steps:[], skipped:null, engineTrouble:false, logFolder:'/x', progress:{total:0,done:0,pending:0,cantSync:0,groups:[]}, quota:null }),
  GetEmbedToken: async (i) => { window.__calls.push(['GetEmbedToken', i]); return { token: ${JSON.stringify(scenario === 'bad' ? 'dk1.WRONG.WRONG' : DK1)}, needsReconnect:false, error:'' }; },
  ListApps: async (i) => ({ accIdx:i, account:'stage 知識庫', host:'stage', apps:APPS, error:'', source:'portal' }),
  SyncNow: async () => {}, PickFolder: async () => '', AddFolder: async () => {}, RemoveFolder: async () => {},
  SetAI: async () => {}, OpenURL: () => {}, OpenLogFolder: async () => {}, Connect: async () => {}, CheckUpdate: async () => ({ latest:'v0.18.126' }),
  DownloadUpdate: async () => ({}), ApplyUpdate: async () => {}, ExportDiagnostics: async () => '',
}}};`;

let fail = 0;
const ok = (m) => console.log('  ✅ ' + m);
const ng = (m) => { console.log('  ❌ ' + m); fail = 1; };
const check = (c, m) => (c ? ok(m) : ng(m));
fs.mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox'], proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost' } : undefined });

async function open(scenario, pins = null) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.addInitScript(`try{localStorage.setItem('arcrun_app_theme','light')}catch(e){}`);
  if (pins) await page.addInitScript(`try{localStorage.setItem('arcrun_app_pins',${JSON.stringify(JSON.stringify(pins))})}catch(e){}`);
  await page.addInitScript(mock(scenario));
  const errs = []; page.on('pageerror', (e) => { errs.push(String(e)); console.log('pageerror:', String(e).slice(0,300)); });
  const apiFails = []; page.on('response', (r) => { if (/\/portal\//.test(r.url()) && r.status() >= 400 && r.request().resourceType() !== 'document') apiFails.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  page.on('console', (m) => { if (m.type() === 'error') console.log('console.error:', m.text().slice(0,200)); });
  await page.goto(origin);
  await page.waitForTimeout(400);
  return { ctx, page, errs, apiFails };
}
const toApps = async (page) => { await page.click('#nav .nav.acct[data-p="lib:0"]'); await page.click('[data-libtab="apps"]'); };
const portalFrame = async (page) => { await page.waitForSelector('#portalFrame', { timeout: 10000 }); const h = await page.$('#portalFrame'); return { el: h, frame: await h.contentFrame() }; };

console.log('━━━ 小幫手 × 真 stage Portal（' + STAGE + '）━━━');

// ① App 分頁免登入、九宮格
{
  const { ctx, page, errs, apiFails } = await open('ok');
  await toApps(page);
  const { el, frame } = await portalFrame(page);
  await frame.waitForSelector('#shell.on', { timeout: 45000 });
  check(await frame.locator('#v-login.on').count() === 0, 'App 分頁免登入：進的是主畫面，不是登入頁');
  const src = await el.getAttribute('src');
  check(!/dk1|token/i.test(src), `憑證不在網址（${src}）`);
  check(await frame.locator('text=知識庫').first().waitFor({ timeout: 25000 }).then(() => true).catch(() => false), '九宮格有「知識庫」磚塊');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${shots}/1-App分頁-九宮格.png` });

  // ② 在小幫手的 App 分頁框裡：知識庫寫一則筆記（點「＋ 寫筆記」→ 打字 → 「記下」），再從列表讀回
  const stamp = 'helper-embed-137-' + Date.now();
  await frame.locator('body').evaluate(() => { location.hash = '#/kb'; });
  await frame.locator('[data-kb-new]').first().click({ timeout: 30000 });
  await frame.locator('#kb-edit-box').fill('小幫手嵌入實測 ' + stamp);
  await page.screenshot({ path: `${shots}/2a-寫筆記.png` });
  await frame.locator('[data-kb-act="edit-save"]').click();
  await frame.locator('text=' + stamp).first().waitFor({ timeout: 30000 });
  check(true, '知識庫寫了一則筆記，畫面讀回得到（' + stamp + '）');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${shots}/2b-筆記讀回.png` });
  // 讀回要讀「後端」：重新載入框，再看一次它還在
  await page.reload(); await page.waitForTimeout(500);
  await toApps(page);
  const f2 = (await portalFrame(page)).frame;
  await f2.waitForSelector('#shell.on', { timeout: 45000 });
  await f2.locator('body').evaluate(() => { location.hash = '#/kb'; });
  await f2.locator('text=我的筆記').first().click({ timeout: 30000 });
  check(await f2.locator('text=' + stamp).first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false), '重新載入後（資料從後端來）：打開「我的筆記」，剛寫的那則還在');
  await page.screenshot({ path: `${shots}/2c-重載後筆記.png` });
  await f2.locator('body').evaluate(() => { location.hash = '#/app/notes'; });
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${shots}/2-筆記App.png` });
  check(await f2.locator('#v-embed.on').count() === 0, '開筆記 App：沒掉到「重新連線」殼');
  console.log('  後端 4xx／5xx 的 Portal 請求：', apiFails.join(' | ') || '（無）');
  check(!apiFails.some((x) => /^401 /.test(x) || /^403 \/portal\/data\//.test(x)), '全程沒有 401／scope 403');
  check(errs.length === 0, `小幫手沒有 JS 例外${errs[0] ? '（' + errs[0] + '）' : ''}`);
  await ctx.close();
}

// ③ 首頁釘選點開
{
  const { ctx, page } = await open('ok', [{ h: 'arcrun-cypher-executor.arcrun-yuga3bse.workers.dev', id: 'notes' }]);
  await page.waitForSelector('.mapp[data-appopen="notes"]', { timeout: 8000 });
  await page.screenshot({ path: `${shots}/3-首頁釘選.png` });
  await page.click('.mapp[data-appopen="notes"]');
  const { el, frame } = await portalFrame(page);
  check((await el.getAttribute('src')).endsWith('?embed=helper#/app/notes'), '點首頁釘選 → 框指到 #/app/notes');
  await frame.waitForSelector('#shell.on', { timeout: 45000 });
  await page.waitForTimeout(4000);
  check(await frame.locator('#v-embed.on').count() === 0 && await frame.locator('#v-login.on').count() === 0, '釘選點開後 Portal 在 App 上運作（沒有登入頁／重新連線殼）');
  await page.screenshot({ path: `${shots}/4-釘選點開的App.png` });
  await ctx.close();
}

// ④ 錯的 token → 重新連線，沒有 Portal 登入頁
{
  const { ctx, page } = await open('bad');
  await toApps(page);
  await page.waitForSelector('[data-reconnect]', { timeout: 45000 });
  check(await page.$('#portalFrame') === null && await page.$('input[type=password]') === null, '真 Portal 拒絕錯的 token → 只有「重新連線」，不留登入頁、沒有密碼框');
  await page.screenshot({ path: `${shots}/5-錯token.png` });
  await ctx.close();
}

await browser.close(); srv.close();
console.log(`\n截圖：${shots}`);
console.log(fail ? '\n❌ 未過' : '\n✅ 全過');
process.exit(fail);
