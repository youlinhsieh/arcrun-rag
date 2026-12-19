#!/usr/bin/env node
/**
 * no-public-exe-gate.mjs — 正式版（prod）對外不准再出現 Windows exe 下載（inkstone/arcrun-rag#475）。
 *
 * leo 2026-12-19：「徹查所有 exe，正式一律連微軟，exe 只留 stage 測試。」
 * Windows 正式版只走 Microsoft Store（商品 ID 9PD1JJ81FQ5P，arcrun-rag#454）。
 *
 * 兩段檢查，任一段不過就 exit 1（接在 ship.mjs preflight，只擋 prod；stage 要留 exe 測試）：
 *   ① 行為：正式環境（沒有 DIST R2）的 publicDaemon() 輸出，daemon.downloads.win 不得是 .exe／.zip，
 *      且必須是 Microsoft Store 網址；stage 環境（有 DIST）不得被改動（exe 照留）。
 *      這是「看它做了什麼」，不是掃字串——/api/latest 是官網、Portal、市集更新卡共用的唯一源頭。
 *   ② 公開面文字：官網（landing）、說明站、封測說明、安裝手冊不得再教人下載 exe、
 *      「仍要執行」「SmartScreen」「win-unsigned」。真有例外，該行尾加 `exe-ok` 豁免並在 commit 說明。
 *
 * 範圍外（另案）：公開 bundle 倉 manifest.daemon.win（舊 exe 小幫手自更來源，動它會讓舊用戶停止自更）。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(here, '..', '..');

export const PUBLIC_SURFACES = [
  'landing/worker.js',
  'docs-site/src/content/docs',
  'docs/onboarding',
  'docs/manual/cf-install-guide.md',
];
export const FORBIDDEN = [
  { name: '.exe 檔名', re: /\.exe\b/i },
  { name: 'win-unsigned 備援包', re: /win-unsigned/i },
  { name: '「仍要執行」繞警告', re: /仍要執行/ },
  { name: 'SmartScreen 繞警告', re: /SmartScreen/i },
];
export const EXEMPT = 'exe-ok';

function listFiles(abs) {
  if (!existsSync(abs)) return [];
  const st = statSync(abs);
  if (st.isFile()) return [abs];
  return readdirSync(abs).flatMap((n) => (n === 'node_modules' ? [] : listFiles(join(abs, n))))
    .filter((f) => /\.(md|mdx|js|mjs|html|json|txt)$/.test(f));
}

/** 掃文字：回 [{file,line,kind,text}]。 */
export function scanText(files, root = REPO_ROOT) {
  const hits = [];
  for (const f of files) {
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((text, i) => {
      if (text.includes(EXEMPT)) return;
      for (const rule of FORBIDDEN) if (rule.re.test(text)) hits.push({ file: relative(root, f), line: i + 1, kind: rule.name, text: text.trim().slice(0, 100) });
    });
  }
  return hits;
}

/** 行為檢查：回問題清單。publicDaemon 由呼叫端注入（測試可餵假的）。 */
export function checkBehavior({ publicDaemon, MS_STORE_WIN_URL }) {
  const problems = [];
  const daemon = { version: '0.0.0', downloads: { win: 'https://x.example/ArcrunRAG-win.exe', mac: 'https://x.example/a.dmg' } };
  const prod = publicDaemon({}, daemon);
  const win = prod && prod.downloads && prod.downloads.win;
  if (!win || /\.(exe|zip)(\?|$)/i.test(win)) problems.push(`正式環境 /api/latest 的 win 下載還是檔案：${win}`);
  else if (win !== MS_STORE_WIN_URL || !/apps\.microsoft\.com|microsoft\.com\/store|ms-windows-store:/i.test(win)) problems.push(`正式環境 win 下載不是 Microsoft Store 網址：${win}`);
  if (prod.downloads.mac !== daemon.downloads.mac) problems.push('正式環境不該動 mac 下載');
  const stage = publicDaemon({ DIST: {}, DIST_BASE: 'https://dist.example' }, daemon);
  if (stage.downloads.win !== daemon.downloads.win) problems.push('stage 的 exe 被改掉了——exe 只留 stage 測試，要保留');
  return problems;
}

export async function runGate(repoRoot = REPO_ROOT) {
  const sections = [];
  const w = await import(pathToFileURL(join(repoRoot, 'installer/oauth-prototype/worker.js')).href);
  const beh = typeof w.publicDaemon === 'function' ? checkBehavior(w) : ['worker.js 沒有匯出 publicDaemon——正式版 win 下載沒有收口'];
  sections.push({ name: '正式版 /api/latest 的 Windows 只給 Microsoft Store', ok: beh.length === 0, problems: beh });

  const files = PUBLIC_SURFACES.flatMap((p) => listFiles(join(repoRoot, p)));
  const probs = [];
  if (files.length === 0) probs.push('一個公開面檔案都沒掃到——掃描範圍設錯了，這種「全綠」是假的。');
  for (const h of scanText(files, repoRoot)) probs.push(`${h.file}:${h.line} ${h.kind}：${h.text}`);
  sections.push({ name: `公開面沒有 exe 下載／繞警告教學（掃 ${files.length} 檔）`, ok: probs.length === 0, problems: probs });
  return { ok: sections.every((s) => s.ok), sections };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { ok, sections } = await runGate();
  for (const s of sections) {
    console.log(`${s.ok ? '✅' : '❌'} ${s.name}`);
    for (const p of s.problems) console.log(`   - ${p}`);
  }
  if (!ok) { console.error('\n🔴 no-public-exe 閘不過——正式版不准對外給 exe（arcrun-rag#475）。'); process.exit(1); }
  console.log('\n✅ no-public-exe 閘全過。');
}
