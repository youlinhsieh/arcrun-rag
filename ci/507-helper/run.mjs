// 小幫手 0.18.154（#507＋#508 第一刀）在真的 Windows 上：靜默安裝 → 三種情境各開一次視窗 → 對 app.log、config.json 下斷言＋截全螢幕圖。
// 只用假伺服器（本機）與假帳號；沒有任何金鑰、不碰任何真服務。截圖與 log 只含假資料。
// 用法：node ci/507-helper/run.mjs <安裝檔> <輸出資料夾>
//   A 網頁在標準埠、API 在別的埠且 /portal/ 回 404、設定檔沒存 portal_url（大前的樣子）→ 要自動找回、開到網頁、資料夾還在
//   B 網頁關掉、API /portal/ 回 404 → 要顯示小幫手自己的離線畫面，不是白底 404
//   C 什麼都連不上（斷網）→ 同 B
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const [setup, outDir] = [process.argv[2], process.argv[3] || 'ci-out'];
if (!setup) { console.error('用法：run.mjs <安裝檔> <輸出資料夾>'); process.exit(2); }
mkdirSync(outDir, { recursive: true });
const ps = (c) => spawnSync('powershell', ['-NoProfile', '-Command', c], { encoding: 'utf8' }).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, fact) => { console.log(`${ok ? 'PASS' : 'FAIL'}　${fact}`); if (!ok) { failed++; console.log(`::error title=真視窗情境沒過::${fact.replace(/[\r\n]+/g, ' ').slice(0, 900)}`); } };

// ── 安裝 ──
const r = spawnSync(setup, ['/S'], { timeout: 300000 });
const exe = ps("Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Arcrun*' } | Select-Object -First 1 -ExpandProperty DisplayIcon").replace(/^"|"$/g, '');
check(r.status === 0 && !!exe && existsSync(exe), `靜默安裝：結束碼 ${r.status}，${exe || '找不到安裝位置'}`);
if (!exe || !existsSync(exe)) process.exit(1);
const fd = openSync(exe, 'r'), hb = Buffer.alloc(4096); readSync(fd, hb, 0, 4096, 0); closeSync(fd);
console.log(`執行檔架構：${{ 0x8664: 'amd64', 0xaa64: 'arm64' }[hb.readUInt16LE(hb.readUInt32LE(0x3c) + 4)] || '?'}；系統：${process.platform} ${process.arch}`);

// ── 假伺服器 ──
const listen = (port, handler) => new Promise((res, rej) => { const s = http.createServer(handler); s.once('error', rej); s.listen(port, '127.0.0.1', () => res(s)); });
const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r()); });
const webHits = [];
const web = () => listen(80, (q, s) => { webHits.push(q.url); s.setHeader('content-type', 'text/html; charset=utf-8'); s.end('<!doctype html><title>FAKE-PORTAL-OK</title><body style="font:24px sans-serif;padding:40px">FAKE-PORTAL-OK 這是假的 Portal 首頁</body>'); });
const api = () => listen(0, (q, s) => {
  if (q.url.startsWith('/portal/') && !q.url.startsWith('/portal/daemon')) { s.statusCode = 404; return s.end('404 Not Found'); }
  s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ success: true, status: 'ok', version: '1.4.394', bundle_version: '1.4.394' }));
});

function shot(name) {
  const f = join(outDir, name).replace(/\//g, '\\');
  ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object Drawing.Bitmap $b.Width,$b.Height; $g=[Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $bmp.Save('${f}')`);
  console.log(`截圖：${name}（${existsSync(f) ? '有' : '沒存到'}）`);
}
const logOf = (home) => { for (const d of readdirSync(home).filter((n) => n.startsWith('.arcrun-rag'))) { const f = join(home, d, 'app.log'); if (existsSync(f)) return readFileSync(f, 'utf8'); } return ''; };
async function waitLog(home, re, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (re.test(logOf(home))) return (Date.now() - t0) / 1000; await sleep(500); } return null; }

async function scenario(name, { webUp, apiUp }) {
  console.log(`\n══ 情境 ${name} ══`);
  spawnSync('taskkill', ['/F', '/IM', 'arcrun-app.exe', '/T']);
  const home = join(os.tmpdir(), `h507-${name}-${Date.now()}`), folder = join(home, '我的資料夾');
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, '一份筆記.md'), '# 測試\n');
  const servers = []; let apiUrl = 'http://127.0.0.1:9';
  if (apiUp) { const a = await api(); servers.push(a); apiUrl = `http://127.0.0.1:${a.address().port}`; }
  if (webUp) { try { servers.push(await web()); } catch (e) { check(false, `綁不到 127.0.0.1:80：${e.message}`); } }
  const cfg = { accounts: [{ instance_name: 'fake507', email: 'fake@example.invalid', cypher_url: apiUrl, namespace: 'fake507', api_key: 'fake507', kbdb_key: 'dk1.fake507', watch_folders: [folder] }], cypher_url: apiUrl, namespace: 'fake507', api_key: 'fake507', kbdb_key: 'dk1.fake507', watch_folders: [folder] };
  for (const d of ['.arcrun-rag', '.arcrun-rag-stage']) { mkdirSync(join(home, d), { recursive: true }); writeFileSync(join(home, d, 'config.json'), JSON.stringify(cfg, null, 2)); }
  const t0 = Date.now();
  const p = spawn(exe, [], { env: { ...process.env, USERPROFILE: home, HOME: home }, stdio: 'ignore' });
  const dom = await waitLog(home, /畫面載入完成/, 90000);
  check(dom !== null, `視窗載入完成：${dom === null ? '90 秒內沒有' : `啟動後 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`}`);
  await sleep(8000); // 讓 loader:hello 跑完、頁面畫出來
  const log = logOf(home);
  writeFileSync(join(outDir, `${name}-app.log`), log);
  shot(`${name}.png`);
  const saved = (() => { for (const d of ['.arcrun-rag', '.arcrun-rag-stage']) { try { const j = JSON.parse(readFileSync(join(home, d, 'config.json'), 'utf8')); if (j.accounts?.[0]?.portal_url) return j; } catch {} } return JSON.parse(readFileSync(join(home, '.arcrun-rag', 'config.json'), 'utf8')); })();
  if (name === 'A-網頁與API不同位址') {
    check(/自動改用 http:\/\/127\.0\.0\.1/.test(log), 'app.log 有「原本的網頁位址打不開，自動改用 http://127.0.0.1」');
    check(saved.accounts?.[0]?.portal_url === 'http://127.0.0.1', `config.json 的 portal_url 被補成 ${saved.accounts?.[0]?.portal_url}`);
    check((saved.accounts?.[0]?.watch_folders || [])[0] === folder, '資料夾還在、帳號還在（不用重新連線）');
    check(/Portal：http:\/\/127\.0\.0\.1\/portal\//.test(log), 'app.log 開的是網頁位址，不是 API 位址加 /portal/');
    check(webHits.some((u) => u.startsWith('/portal/')), '假 Portal 真的被視窗要過 /portal/');
  } else {
    check(/顯示離線畫面/.test(log), 'app.log 有「所有知識庫都連不上，顯示離線畫面」，沒有把 404 頁面開給人看');
    check(!/Portal：http:\/\/127\.0\.0\.1:\d+\/portal\//.test(log), '沒有開到 API 位址的 /portal/（那是 404）');
  }
  spawnSync('taskkill', ['/F', '/PID', String(p.pid), '/T']); spawnSync('taskkill', ['/F', '/IM', 'arcrun-app.exe', '/T']);
  for (const s of servers) await close(s);
  await sleep(1500);
}

await scenario('A-網頁與API不同位址', { webUp: true, apiUp: true });
await scenario('B-網頁關掉API回404', { webUp: false, apiUp: true });
await scenario('C-完全斷網', { webUp: false, apiUp: false });
console.log(failed ? `\n❌ ${failed} 項沒過` : '\n✅ 全部通過');
process.exit(failed ? 1 : 0);
