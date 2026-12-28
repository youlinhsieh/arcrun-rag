#!/usr/bin/env node
// run.mjs：小幫手出貨前驗收（arcrun-rag#499）。用用戶的預設設定，把一份現做的圖片 PDF 從零送到 youlin stage，讀回同一張卡。
//
//   node ci/daemon-acceptance/run.mjs --artifact <安裝檔>        驗這個檔，結果貼回票上（.exe 要在 Windows 上跑，.dmg 要在 Mac 上跑）
//   node ci/daemon-acceptance/run.mjs --probe <執行檔>           打包途中先試；不貼票，也換不到放行
//
// 需要的環境變數（只有名字，值不進版控、不印）：STAGE_USERNAME_YOULIN、STAGE_PASSWORD_YOULIN；貼票另外要 AHUB_TOKEN。
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeImagePdf } from './make-pdf.mjs';
import { configProblems, judgeCards, toComment } from './judge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// stage 是哪一台，只認小幫手自己的那張表，不另外寫一份。
export function stageUrl() {
  const m = /stageCypherURL\s*=\s*"([^"]+)"/.exec(readFileSync(join(ROOT, 'collector', 'channel', 'channel.go'), 'utf8'));
  if (!m) throw new Error('collector/channel/channel.go 找不到 stageCypherURL');
  return m[1].replace(/\/+$/, '');
}

// 和 App 的連線精靈同一個入口（connect.go 的 postDaemonConfig）：拿到的是那個 Portal 帳號自己的空間。
export async function login(url, email, password) {
  const res = await fetch(`${url}/portal/daemon/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(30000) });
  const out = await res.json().catch(() => null);
  if (!out || !out.success) throw new Error(`登入 ${url} 失敗（HTTP ${res.status}）：${(out && out.error) || '回應不是設定'}`);
  return out.config;
}

// 等於新裝的 App 連完帳號、加了一個資料夾之後，寫在硬碟上的那份設定。
export const defaultConfig = (acc, url, watch, manifest) => ({
  accounts: [{ instance_name: acc.instance_name, email: acc.email, cypher_url: url, namespace: acc.namespace, api_key: acc.namespace, watch_folders: [watch], kbdb_key: acc.kbdb_key }],
  extractor: '', extractor_explicit: false, manifest,
});

async function entries(acc, url, q) {
  const headers = { 'X-Arcrun-API-Key': acc.namespace, ...(acc.kbdb_key ? { Authorization: `Bearer ${acc.kbdb_key}` } : {}) };
  const res = await fetch(`${url}/kbdb/entries?${new URLSearchParams(q)}`, { headers, signal: AbortSignal.timeout(30000) });
  const out = await res.json().catch(() => null);
  if (!res.ok || !out || !Array.isArray(out.entries)) throw new Error(`讀雲端失敗（HTTP ${res.status}）`);
  return out.entries.map((e) => ({ content: e.content || '', meta: typeof e.metadata_json === 'string' ? JSON.parse(e.metadata_json || '{}') : e.metadata_json || {} }));
}

// 一張卡在雲端是好幾段（#0、#1…），照順序接回來。已下架的不算。
async function readBack(acc, url, file, page) {
  const parts = [];
  for (let i = 0, n = 1; i < n; i++) {
    const live = (await entries(acc, url, { source: `kb://${file}#${i}`, page_name: page, template: 'block', limit: '10', offset: '0' })).filter((e) => e.meta.status !== 'deprecated');
    if (!live.length) return null;
    if (i === 0) n = Number(live[0].meta.card_blocks) || 1;
    parts.push(live[0].content);
  }
  return parts.join('\n');
}

function localCards(watch, page) {
  const dir = join(watch, '.wiki');
  if (!existsSync(dir)) return [];
  const all = readdirSync(dir).filter((f) => f.endsWith('.md') && !/^(00-INDEX|資料夾總覽|arcrun-)/.test(f)).map((f) => ({ page: f.slice(0, -3), text: readFileSync(join(dir, f), 'utf8') }));
  const doc = all.find((c) => c.page === page);
  return doc ? [doc, ...all.filter((c) => c !== doc)] : [];
}

const KEEP_ENV = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL|TZ|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|PROGRAMFILES.*|PROGRAMDATA|USERNAME|USERDOMAIN|DISPLAY|NUMBER_OF_PROCESSORS|PROCESSOR_.*)$/i;

/** 跑一次：新的家目錄、新的 PDF、預設設定，等到卡讀得回來或時間到。 */
export async function attempt({ exe, args, app = false, url, acc, timeoutMs, onPdf, tamperConfig }) {
  const home = mkdtempSync(join(tmpdir(), 'arcrun-acceptance-')), t0 = Date.now();
  const watch = join(home, 'Documents', 'daemon-acceptance'), dirs = ['.arcrun-rag', '.arcrun-rag-stage'].map((d) => join(home, d));
  for (const d of [watch, ...dirs, join(home, 'AppData', 'Local'), join(home, 'AppData', 'Roaming')]) mkdirSync(d, { recursive: true });
  const made = makeImagePdf(), page = `驗收-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString('hex')}`, file = `${page}.pdf`;
  onPdf?.(made);
  writeFileSync(join(watch, file), made.pdf);
  for (const d of dirs) {
    const cfg = defaultConfig(acc, url, watch, join(d, 'manifest.json'));
    tamperConfig?.(cfg);
    writeFileSync(join(d, 'config.json'), JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  const readCfgs = () => dirs.flatMap((d) => configProblems(JSON.parse(readFileSync(join(d, 'config.json'), 'utf8'))));
  const result = { pdf: file, anchors: made.anchors, checks: [], open: null };
  const before = readCfgs();
  if (before.length) { result.checks.push({ id: '設定是用戶的預設值', ok: false, fact: `多了 ${before.join('、')}` }); result.seconds = 0; return { ...result, ok: false }; }

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP_ENV.test(k)));
  Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming') });
  const child = spawn(exe, app ? [] : [...args, 'direct', '--config', join(dirs[0], 'config.json')], { env, stdio: 'ignore' });
  let exit = null;
  child.on('error', (e) => { exit = e.message; });
  child.on('exit', (c, s) => { exit ??= `結束代碼 ${c ?? s}`; });
  const log = () => dirs.map((d) => join(d, 'app.log')).filter(existsSync).map((f) => readFileSync(f, 'utf8')).join('');

  let verdict, cloud = {}, readError = '';
  try {
    for (;;) {
      if (app && !result.open && Date.now() - t0 > 45000) result.open = windowsWindow(child.pid, exit, log());
      const local = localCards(watch, page);
      try {
        cloud = {};
        for (const c of local) cloud[c.page] = await readBack(acc, url, file, c.page);
        const passages = await entries(acc, url, { source: `kb://${file}#p0`, template: 'source_passage', limit: '1', offset: '0' }).then((e) => e.length > 0, () => false); // 只用來把原因講清楚
        verdict = judgeCards({ local, cloud, anchors: made.anchors, passages });
        readError = '';
      } catch (e) { readError = e.message; verdict = { ok: false, checks: [{ id: '讀得到雲端', ok: false, fact: readError }] }; }
      if ((verdict.ok && (!app || result.open)) || exit !== null || Date.now() - t0 > timeoutMs) break;
      await sleep(2000);
    }
  } finally { // App 會再起一支引擎，要連它一起停
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']); else child.kill();
  }
  const after = readCfgs();
  result.checks.push({ id: '設定是用戶的預設值', ok: !after.length, fact: after.length ? `多了 ${after.join('、')}` : '跑之前和跑完都只有 App 會寫的欄位' });
  if (exit !== null) result.checks.push({ id: '小幫手跑到最後', ok: false, fact: `中途停了：${exit}` });
  result.checks.push(...verdict.checks);
  result.cloudDoc = cloud[page] || '';
  result.log = log().split('\n').slice(-25).map((l) => scrub(l, [acc.kbdb_key, acc.namespace, acc.email, home])).join('\n').trim();
  result.seconds = Math.round((Date.now() - t0) / 1000);
  return { ...result, ok: result.checks.every((c) => c.ok) };
}

const scrub = (s, words) => words.filter(Boolean).reduce((t, w) => t.split(w).join('***'), s);

/** 最多兩次，而且只有「模型答得不好」才准換一份 PDF 再來；送不到、讀不回、設定不對都不重跑。 */
export async function accept(opts) {
  const attempts = [await attempt(opts)];
  if (!attempts[0].ok && attempts[0].checks.filter((c) => !c.ok).every((c) => c.retry)) attempts.push(await attempt(opts));
  return { ok: attempts.at(-1).ok, attempts, open: attempts.at(-1).open };
}

const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
const winArch = () => ({ 9: 'x64', 12: 'arm64' })[ps('(Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture')] || 'unknown';

function windowsWindow(pid, exit, log) {
  let title = '';
  try { title = ps(`(Get-Process -Id ${pid}).MainWindowTitle`); } catch { /* 程式已經不在 */ }
  const engine = log.includes('引擎啟動');
  return { ok: exit === null && !!title && engine, fact: `45 秒後${exit === null ? '還開著' : `已經停了（${exit}）`}，視窗「${title || '沒有'}」，引擎${engine ? '有啟動' : '沒有啟動'}` };
}

/** 安裝檔 → 裡面真正會跑的那支程式。安裝版要真的裝一次。 */
function unpack(artifact) {
  if (/\.dmg$/i.test(artifact)) {
    if (process.platform !== 'darwin') throw new Error('.dmg 要在 Mac 上驗');
    const mnt = mkdtempSync(join(tmpdir(), 'arcrun-dmg-')), dst = mkdtempSync(join(tmpdir(), 'arcrun-app-'));
    execFileSync('hdiutil', ['attach', artifact, '-nobrowse', '-readonly', '-quiet', '-mountpoint', mnt]);
    try { execFileSync('ditto', [mnt, dst]); } finally { execFileSync('hdiutil', ['detach', mnt, '-quiet']); }
    const app = readdirSync(dst).find((f) => f.endsWith('.app')), bin = join(dst, app, 'Contents', 'MacOS');
    return { exe: join(bin, readdirSync(bin)[0]), app: false };
  }
  if (process.platform !== 'win32') throw new Error('Windows 安裝檔要在 Windows 上驗');
  if (/\.msix$/i.test(artifact)) { // 商店版沒有簽章，不能直接裝；拆開來跑裡面的程式
    const dst = mkdtempSync(join(tmpdir(), 'arcrun-msix-')), zip = join(dst, 'a.zip');
    copyFileSync(artifact, zip);
    ps(`Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dst}' -Force`);
    return { exe: join(dst, 'Arcrun.exe'), app: true };
  }
  if (!/setup/i.test(basename(artifact))) return { exe: artifact, app: true };
  const r = spawnSync(artifact, ['/S'], { timeout: 300000 });
  const found = ps("Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Arcrun*' } | Select-Object -First 1 -ExpandProperty DisplayIcon").replace(/^"|"$/g, '');
  if (r.status !== 0 || !found || !existsSync(found)) return { problem: `安裝程式沒有裝起來（結束代碼 ${r.status ?? r.signal ?? r.error?.message}）` };
  return { exe: found, app: true };
}

async function main() {
  const argv = process.argv.slice(2), opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const artifact = opt('--artifact'), probe = opt('--probe'), minutes = Number(opt('--minutes') || 15);
  if (!artifact === !probe) { console.error('用法：run.mjs --artifact <安裝檔> ｜ --probe <執行檔>'); process.exit(2); }
  const need = ['STAGE_USERNAME_YOULIN', 'STAGE_PASSWORD_YOULIN', ...(artifact ? ['AHUB_TOKEN'] : [])].filter((k) => !process.env[k]);
  if (need.length) { console.error(`⛔ 缺環境變數：${need.join('、')}。沒有跑，這不算過。`); process.exit(2); }

  const url = stageUrl(), acc = await login(url, process.env.STAGE_USERNAME_YOULIN, process.env.STAGE_PASSWORD_YOULIN);
  const target = probe ? { exe: probe, app: false } : unpack(artifact);
  const windows = process.platform === 'win32';
  let r;
  if (target.problem) r = { ok: false, open: { ok: false, fact: target.problem }, attempts: [{ pdf: '沒有送出 PDF', seconds: 0, checks: [{ id: '裝得起來', ok: false, fact: target.problem }], anchors: [] }] };
  else r = await accept({ ...target, args: ['--collector'], url, acc, timeoutMs: minutes * 60000 });
  if (windows && artifact && !(r.open && r.open.ok)) r.ok = false;

  const bytes = readFileSync(artifact || probe), v = target.exe ? spawnSync(target.exe, ['--collector', '--version'], { encoding: 'utf8' }).stdout : '';
  Object.assign(r, { file: basename(artifact || probe), sha256: createHash('sha256').update(bytes).digest('hex'), version: String(v || '').split('\n')[0].trim(),
    platform: process.platform, arch: windows ? winArch() : process.arch, cloud: url, at: new Date().toISOString() });
  const body = toComment(r);
  console.log(body);
  if (artifact) {
    const { postRecord } = await import(pathToFileURL(join(ROOT, 'installer', 'scripts', 'daemon-acceptance-gate.mjs')));
    console.log(`\n已貼回票上，並讀回確認：${await postRecord(body, r.sha256)}`);
  } else console.log('\n這是打包途中的試跑，沒有貼票，不能拿來放行。');
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(`⛔ ${e.message}`); process.exit(1); });