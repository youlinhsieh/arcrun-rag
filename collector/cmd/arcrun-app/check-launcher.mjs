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
const shots = '/tmp/arcrun-launcher-shots';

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

// ── 假 Portal（另一個 port ＝另一個 origin；照 inkstone/Arcrun#611 的約定）──
const PORTAL_HTML = `<!doctype html><meta charset="utf-8"><title>fake portal</title>
<body><div id="route"></div><div id="who">未登入</div>
<script>
const embedMode = new URLSearchParams(location.search).get('embed') === 'helper';
const r = () => { document.getElementById('route').textContent = location.hash; };
r(); window.addEventListener('hashchange', r);
window.addEventListener('message', (e) => {
  if (e.source !== window.parent) return;
  const m = e.data;
  if (m && m.type === 'arcrun:embed-token') {
    if (m.token === 'dk1.good') document.getElementById('who').textContent = '已登入:' + m.token;
    else parent.postMessage({ type: 'arcrun:embed-reconnect' }, '*');
  }
});
if (embedMode) parent.postMessage({ type: 'arcrun:embed-ready' }, '*');
<\/script>`;
const portalHits = [];
const psrv = http.createServer((req, res) => {
  portalHits.push(req.url);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PORTAL_HTML);
});
await new Promise((r) => psrv.listen(0, '127.0.0.1', r));
const portalOrigin = `http://127.0.0.1:${psrv.address().port}`;

// ── 假後端：形狀逐欄對齊 apps.go 的 UIAppList／UIEmbedToken ──
//
// 🔴 這裡**不是**在假裝 Go 那半會怎麼運作（那由 apps_test.go 驗）。
//    這裡只回「Go 已經回過來的東西長什麼樣」，讓畫面有東西可畫。
const mock = (scenario) => `
const scenario = ${JSON.stringify(scenario)};
window.__calls = [];
const APPS = [
  { id: 'note',   name: '筆記', icon: '🗒️', hasUi: true,  version: '0.1.0' },
  { id: 'weekly', name: '週報', icon: '📊', hasUi: false, version: '0.2.0' },
];
const ACCOUNTS = [{
  name:'我的知識庫', host:'arcrun-cypher-executor.demo.workers.dev', portalUrl:${JSON.stringify(portalOrigin)}, folders:[{path:'/Users/leo/Notes',accIdx:0}],
  cloudVerKnown:true, cloudVerStale:false, cloudVerMine:'1.4.42', email:'leo@example.com',
}];
window.go = { main: { App: {
  GetState: async () => ({
    version:'v0.18.34', statusBig:'看守中 · 資料夾有變動就會自動整理', statusSub:'上次檢查 10:21',
    syncing:false, engine:'workers-ai', geminiKey:'',
    accounts: scenario === 'noaccount' ? [] : ACCOUNTS,
    steps:[{title:'看守資料夾',meta:'有變動就自動開始',state:'done'},
           {title:'發現變化',meta:'上次 10:20',state:'done'},
           {title:'用 AI 整理成知識卡',state:'done'},
           {title:'上傳到你的知識庫',meta:'上次 3 份',state:'done'}],
    skipped:null, engineTrouble:false, logFolder:'/Users/leo/.arcrun-rag',
    progress:{total:120,done:117,pending:3,cantSync:0,groups:[]}, quota:null,
  }),
  GetEmbedToken: async (i) => {
    window.__calls.push(['GetEmbedToken', i]);
    if (scenario === 'nokey') return { token:'', needsReconnect:true, error:'「我的知識庫」需要重新連線一次（這台電腦的連線憑證已失效或太舊）' };
    if (scenario === 'rejected') return { token:'dk1.stale', needsReconnect:false, error:'' };
    return { token:'dk1.good', needsReconnect:false, error:'' };
  },
  ListApps: async (i) => {
    window.__calls.push(['ListApps', i]);
    if (scenario === 'listerror') return { accIdx:i, account:'我的知識庫', apps:[], error:'連不上這個知識庫——請確認網路正常' };
    if (scenario === 'noapps')    return { accIdx:i, account:'我的知識庫', apps:[], error:'', source:'portal' };
    return { accIdx:i, account:'我的知識庫', host:'demo', apps:APPS, error:'', source:'portal' };
  },
  SyncNow: async () => {}, PickFolder: async () => '', AddFolder: async () => {}, RemoveFolder: async () => {},
  SetAI: async () => {}, OpenURL: () => { window.__calls.push(['OpenURL']); }, OpenLogFolder: async () => {},
  Connect: async () => {}, CheckUpdate: async () => ({ latest:'v0.18.34' }),
  DownloadUpdate: async () => ({}), ApplyUpdate: async () => {}, ExportDiagnostics: async () => '',
}}};
`;

let fail = 0;
const ok = (m) => console.log('  ✅ ' + m);
const ng = (m) => { console.log('  ❌ ' + m); fail = 1; };
const check = (cond, m) => (cond ? ok(m) : ng(m));

fs.mkdirSync(shots, { recursive: true });
const browser = await chromium.launch();

async function open(scenario, theme = 'light', scheme = undefined, pins = null) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, ...(scheme ? { colorScheme: scheme } : {}) });
  const page = await ctx.newPage();
  // theme=null ＝ 模擬「從沒存過設定」的新用戶（#259）
  if (theme) await page.addInitScript(`try{localStorage.setItem('arcrun_app_theme','${theme}')}catch(e){}`);
  if (pins) await page.addInitScript(`try{localStorage.setItem('arcrun_app_pins',${JSON.stringify(JSON.stringify(pins))})}catch(e){}`);
  await page.addInitScript(mock(scenario));
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(origin);
  await page.waitForTimeout(400);
  return { ctx, page, errs };
}

// #240 c18254：App 不再是側欄的全站頁，而是各帳號分頁裡的「App」分頁。
// 這個 helper 走使用者真的會走的那條路：點側欄的帳號 → 點「App」分頁。
async function toApps(page) {
  await page.click('#nav .nav.acct[data-p="lib:0"]');
  await page.click('[data-libtab="apps"]');
}

console.log('━━━ App 分頁（嵌入 Portal）畫面驗收 ━━━');

const portalFrame = async (page) => {
  await page.waitForSelector('#portalFrame', { timeout: 5000 });
  const h = await page.$('#portalFrame');
  return { el: h, frame: await h.contentFrame() };
};

// ① App 分頁＝這個帳號的 Portal，憑證用 postMessage 交、不進網址
{
  const { ctx, page, errs } = await open('ok');
  await toApps(page);
  const { el, frame } = await portalFrame(page);
  await frame.waitForFunction(() => document.getElementById('who').textContent.startsWith('已登入'), null, { timeout: 5000 });
  check(true, 'App 分頁載入的是該帳號的 Portal，收到憑證後以本人身分運作（不必再登入）');
  const src = await el.getAttribute('src');
  check(src === portalOrigin + '/portal/?embed=helper#/', `框載入 <Portal>/portal/?embed=helper#/（實際：${src}）`);
  check(!/dk1|token/i.test(src), '憑證不在網址裡');
  const calls = await page.evaluate(() => window.__calls.filter((c) => c[0] === 'GetEmbedToken').length);
  check(calls === 1, `憑證只交一次（實際 ${calls} 次）`);
  await page.waitForTimeout(2500);
  const calls2 = await page.evaluate(() => window.__calls.filter((c) => c[0] === 'GetEmbedToken' || c[0] === 'ListApps').length);
  check(calls2 === 1, `2.5 秒後沒有多出請求、框沒被每秒重畫弄得重載（實際 ${calls2}；Portal 被載入 ${portalHits.length} 次）`);
  check(await page.$('.appgrid') === null && await page.$('[data-pin]') === null, '小幫手自己那套九宮格已拿掉（只有 Portal 一份畫面）');
  // 沒有 embed-ready 的人不能拿 token：從小幫手自己的視窗假冒
  const before = calls;
  await page.evaluate(() => window.postMessage({ type: 'arcrun:embed-ready' }, '*'));
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => window.__calls.filter((c) => c[0] === 'GetEmbedToken').length);
  check(after === before, '不是畫面上那個框送的 embed-ready，一律不理（不交憑證）');
  check(errs.length === 0, `沒有 JS 例外${errs.length ? '（' + errs[0] + '）' : ''}`);
  await page.screenshot({ path: `${shots}/01-embed-light.png` });
  await ctx.close();
}

// ①b 深色模式也要對
{
  const { ctx, page } = await open('ok', 'dark');
  await toApps(page);
  await portalFrame(page);
  await page.screenshot({ path: `${shots}/02-embed-dark.png` });
  check(await page.getAttribute('html', 'data-theme') === 'dark', '深色模式渲染得出來');
  await ctx.close();
}

// ② 憑證失效的兩種路：本機沒憑證／Portal 說這把不認 → 只給「重新連線」，沒有密碼框、沒有壞掉的登入頁
{
  const { ctx, page } = await open('nokey');
  await toApps(page);
  await page.waitForSelector('[data-reconnect]', { timeout: 5000 });
  check(await page.$('input[type=password]') === null, '本機沒憑證 → 只有「重新連線」，沒有任何密碼框');
  check(await page.$('#portalFrame') === null, '不留一張壞掉的 Portal 登入頁');
  check((await page.textContent('#page')).includes('需要重新連線'), '說人話：需要重新連線一次');
  await page.screenshot({ path: `${shots}/03-nokey.png` });
  await page.click('[data-reconnect]');
  await page.waitForSelector('#sheet input[type=password]', { timeout: 3000 });
  check(true, '「重新連線」開的是既有的連線精靈（密碼只在那一刻用來換憑證）');
  await ctx.close();
}
{
  const { ctx, page } = await open('rejected');
  await toApps(page);
  await page.waitForSelector('[data-reconnect]', { timeout: 5000 });
  check(await page.$('#portalFrame') === null, 'Portal 回 embed-reconnect → 換成「重新連線」，不留 Portal 的登入頁');
  check(await page.$('input[type=password]') === null, '沒有密碼框');
  const n0 = await page.evaluate(() => window.__calls.filter((c) => c[0] === 'GetEmbedToken').length);
  await page.click('[data-embedretry]');
  await page.waitForFunction((n) => window.__calls.filter((c) => c[0] === 'GetEmbedToken').length > n, n0, { timeout: 4000 });
  check(true, '「重試」會重新載入 Portal 並再交一次憑證');
  await ctx.close();
}

// ③ 首頁釘選的 App 點下去 → 在小幫手裡開 Portal 的那個 App
{
  const { ctx, page } = await open('ok', 'light', undefined, [{ h: 'arcrun-cypher-executor.demo.workers.dev', id: 'note' }]);
  await page.waitForSelector('.mapp[data-appopen="note"]', { timeout: 5000 });
  check((await page.textContent('.mapp[data-appopen="note"]')).includes('筆記'), '首頁釘選的 App 顯示名字（名字問實例要的）');
  await page.click('.mapp[data-appopen="note"]');
  const { el, frame } = await portalFrame(page);
  check((await el.getAttribute('src')).endsWith('?embed=helper#/app/note'), '點下去框指到 #/app/note');
  await frame.waitForFunction(() => document.getElementById('route').textContent === '#/app/note', null, { timeout: 5000 });
  check(true, 'Portal 真的開在那個 App 的路由上');
  // 在框裡走去別處，再點同一個釘選：要真的帶回去
  await frame.evaluate(() => { location.hash = '#/kb'; });
  await page.click('#nav .nav.acct[data-p="lib:0"]');
  await page.click('[data-libtab="apps"]');
  await page.waitForTimeout(200);
  await page.click('#brandHome');
  await page.click('.mapp[data-appopen="note"]');
  const f2 = (await portalFrame(page)).frame;
  await f2.waitForFunction(() => document.getElementById('route').textContent === '#/app/note', null, { timeout: 5000 });
  check(true, '再點一次釘選，仍然帶到那個 App');
  await page.screenshot({ path: `${shots}/04-pin-open.png` });
  await ctx.close();
}

// ③b 挑 App 釘到首頁：清單問實例要，三種狀態各說各的
{
  const { ctx, page } = await open('ok');
  await toApps(page);
  await portalFrame(page);
  await page.click('#apPin');
  await page.waitForSelector('[data-pinx="note"]', { timeout: 3000 });
  check((await page.$$('[data-pinx]')).length === 2, '釘選清單＝實例回的那兩個 App（沒有寫死清單）');
  await page.click('[data-pinx="note"]');
  await page.waitForTimeout(200);
  const pinned = await page.evaluate(() => localStorage.getItem('arcrun_app_pins'));
  check(pinned && pinned.includes('"note"'), '釘選只是畫面偏好（localStorage），不是 App 清單');
  await ctx.close();
}
{
  const { ctx, page } = await open('listerror');
  await toApps(page); await portalFrame(page);
  await page.click('#apPin');
  await page.waitForSelector('#sheet .d', { timeout: 3000 });
  const t = await page.textContent('#sheet');
  check(t.includes('連不上') && !t.includes('還沒有 App'), '問不到 → 說問不到並帶實例原話，不講成「一個都沒裝」');
  await ctx.close();
}
{
  const { ctx, page } = await open('noapps');
  await toApps(page); await portalFrame(page);
  await page.click('#apPin');
  await page.waitForSelector('#sheet .d', { timeout: 3000 });
  const t = await page.textContent('#sheet');
  check(t.includes('還沒有 App') && !t.includes('連不上'), '一個都沒裝 → 說「還沒有 App」，不講成連線失敗');
  await ctx.close();
}
{
  const { ctx, page } = await open('noaccount');
  await page.waitForTimeout(300);
  const txt = await page.textContent('#page');
  check(txt.includes('Arcrun') || txt.includes('開始設定'), '沒連任何實例 → 說人話（連線精靈），不是空白');
  await page.screenshot({ path: `${shots}/05-noaccount.png` });
  await ctx.close();
}

// ④ 驗收條件 3：現有功能一項都沒少，而且資訊架構照 Claude Design 稿（#240 c18254）
{
  const { ctx, page, errs } = await open('ok');
  await page.waitForSelector('#nav .nav.acct');
  const navs = await page.$$eval('#nav .nav.acct .nm', (n) => n.map((e) => e.textContent.trim()));
  check(navs.join('|') === '我的知識庫', `側欄最上面是各個帳號（實際：${navs.join('|')}）`);
  check(await page.$('#navAdd') !== null, '側欄有連結帳號的「＋」');
  check(await page.$('#navUpdate') !== null && await page.$('#helpBtn') !== null && await page.$('#themeBtn') !== null,
    '版本與更新／淺色深色／「?」固定在側欄底');
  check(await page.$('header') === null && await page.$('#statusBig') === null, '沒有全站頁首（同步狀態是各帳號自己的事）');
  // 首頁只放跨帳號的東西
  const home = await page.textContent('#page');
  // #240 c18275：首頁＝常用 App 圖示＋一條細狀態列；沒有「需要你處理」清單、沒有說明段落
  check(await page.$('.strip') !== null && await page.$('.mapps') !== null, '首頁有細狀態列與 App 圖示');
  check(!home.includes('需要你處理') && !home.includes('圖示角上') && !home.includes('在各帳號的 App 分頁'), '首頁沒有「需要你處理」與說明段落');
  check(!home.includes('現在的狀態') && await page.$('[data-synclib]') === null, '同步狀態與同步鈕不在首頁');
  // 帳號頁：第一行是帳號名稱，分頁都在
  await page.click('#nav .nav.acct[data-p="lib:0"]');
  await page.waitForTimeout(200);
  check(await page.$eval('#libHead h1', (e) => e.textContent) === '我的知識庫', '帳號頁第一行＝帳號名稱');
  // 頁籤是圖示（#246 c18651）：名稱在 title／aria-label
  const tabs = await page.$$eval('.tabs .tab', (n) => n.map((e) => e.getAttribute('title')));
  check(tabs.join('|') === '同步|資料夾|App|知識卡|用量|設定', `帳號頁分頁齊全（實際：${tabs.join('|')}）`);
  check(await page.$('[data-synclib]') !== null, '「立刻同步」在帳號頁');
  for (const [tab, marker] of [['folders', '[data-addto]'], ['usage', '.udash'], ['ai', 'leo@example.com']]) {
    await page.click(`[data-libtab="${tab}"]`);
    await page.waitForTimeout(200);
    const t = await page.textContent('#page');
    check(/^[.\[]/.test(marker) ? (await page.$(marker)) !== null : t.includes(marker), `「${tab}」分頁還在（找得到「${marker}」）`);
  }
  for (const [sel, marker] of [['#navUpdate', '版本與更新'], ['#helpBtn', '診斷檔']]) {
    await page.click(sel);
    await page.waitForTimeout(200);
    check((await page.textContent('#page')).includes(marker), `${sel} 還連得到「${marker}」`);
  }
  const all = await page.textContent('body');
  check(!/電量|電池/.test(all), '畫面上沒有「電量」「電池」字樣');
  check(errs.length === 0, `逛完全部頁面沒有 JS 例外${errs.length ? '（' + errs[0] + '）' : ''}`);
  await page.screenshot({ path: `${shots}/09-existing-update.png` });
  await ctx.close();
}

// ⑩ 佈景主題：預設跟著 OS、手動則固定（inkstone/arcrun-rag#259）
{
  const dt = (page) => page.getAttribute('html', 'data-theme');
  const stored = (page) => page.evaluate(() => localStorage.getItem('arcrun_app_theme'));
  // 新用戶（沒存過）：OS 深 → 深；OS 淺 → 淺
  for (const [scheme, want] of [['dark', 'dark'], ['light', 'light']]) {
    const { ctx, page } = await open('ok', null, scheme);
    check(await dt(page) === want, `沒存過設定、OS ${scheme} → 畫面 ${want}`);
    check((await page.textContent('#themeBtn')).includes('自動'), '按鈕顯示「自動」');
    // 跟著系統：執行中切 OS 外觀即時換
    const other = scheme === 'dark' ? 'light' : 'dark';
    await page.emulateMedia({ colorScheme: other });
    await page.waitForTimeout(150);
    check(await dt(page) === other, `自動模式下 OS 切到 ${other} → 畫面即時跟著 ${other}`);
    await page.screenshot({ path: `${shots}/10-theme-auto-${scheme}-to-${other}.png` });
    await ctx.close();
  }
  // 手動：自動 → 淺色 → 深色 → 自動；固定時 OS 變動不理它，重載後仍固定
  {
    const { ctx, page } = await open('ok', null, 'dark');
    await page.click('#themeBtn');
    check(await dt(page) === 'light' && await stored(page) === 'light', '點一下 → 手動淺色（OS 深色也不理）');
    await page.emulateMedia({ colorScheme: 'light' }); await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(150);
    check(await dt(page) === 'light', '手動淺色後切 OS 外觀，畫面不變');
    await page.reload(); await page.waitForTimeout(300);
    check(await dt(page) === 'light', '重開後仍是手動淺色');
    await page.click('#themeBtn');
    check(await dt(page) === 'dark' && await stored(page) === 'dark', '再點 → 手動深色');
    await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(150);
    check(await dt(page) === 'dark', '手動深色後 OS 變淺，畫面不變');
    await page.click('#themeBtn');
    check(await stored(page) === null && await dt(page) === 'light' && (await page.textContent('#themeBtn')).includes('自動'), '再點 → 回到自動（清除儲存，跟 OS 現值）');
    await ctx.close();
  }
  // 舊用戶：已存 light／dark 者升版後照舊，不被改成跟系統
  for (const saved of ['light', 'dark']) {
    const { ctx, page } = await open('ok', saved, saved === 'light' ? 'dark' : 'light');
    check(await dt(page) === saved && await stored(page) === saved, `舊用戶存過 ${saved}（OS 相反）→ 仍是 ${saved}`);
    await ctx.close();
  }
}

await browser.close();
srv.close();
console.log(`\n截圖：${shots}`);
console.log(fail ? '\n❌ 畫面驗收未過' : '\n✅ 畫面驗收全過');
process.exit(fail);
