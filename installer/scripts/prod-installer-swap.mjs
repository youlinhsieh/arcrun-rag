#!/usr/bin/env node
/**
 * prod-installer-swap.mjs — 「正式站只換安裝器」與「退回」的固定腳本（inkstone/Arcrun#898）
 *
 * 只動一個東西：install.arcrun.dev 背後那支安裝器 worker（`arcrun-installer`）。
 * 不動引擎、不動 App、不動使用者實例、不動 bundle 釘子以外的任何設定。
 *
 * 用法（預設乾跑：只讀、只印計畫，什麼都不寫）
 *   node installer/scripts/prod-installer-swap.mjs --action swap                    # 乾跑
 *   node installer/scripts/prod-installer-swap.mjs --action swap --confirm          # 真的換
 *   node installer/scripts/prod-installer-swap.mjs --action rollback --to <版本 id> # 退回乾跑
 *   node installer/scripts/prod-installer-swap.mjs --action rollback --to <版本 id> --expect-installer 1.0.143 --expect-sha <installer_sha 前 12 碼> --confirm
 *   --target prod（預設）｜drill（演練：youlin 帳號、獨立名稱 iso-installer-prod-drill，不碰正式站）
 *
 * 金鑰：只用「名字」。prod 讀環境變數 UNCLE6_CF_API_KEY、帳號 id 見下 TARGETS；drill 讀 CLOUDFLARE_API_TOKEN_YOULIN_CC_USE。
 * 這支腳本不印、不存、不接受任何金鑰值當參數；--confirm 時只檢查「那個名字的環境變數有沒有值」。
 * 出 prod 要 AHub 簽核（不是這支腳本的事）；--target prod --confirm 由簽核後的解鎖指令呼叫。
 *
 * 換版前的檢查（任何一條不過就停，不豁免）：
 *   ① 安裝器原始碼指紋 ＝ version.mjs 烙的指紋（版本號跟得上內容）
 *   ② installer/CHANGELOG.md 有這一版的段落
 *   ③ 目標版號 > 線上現役版號（安裝器自己也不准降版）；同版號時 installer_sha 必須一致，不一致就停
 *   ⑤ wrangler.toml 最上層的 BUNDLE_BASE／BUNDLE_BUILT 必須與線上 /api/latest 的釘子一致（整份部署會覆蓋線上 [vars]，
 *      不一致會讓零件包釘子倒退＝引擎降版）；換完讀回釘子、引擎版號也要與換版前相同
 *   ④ wrangler.toml 與要換的 worker 名一致
 * 換完讀回：/api/latest 的 installer.version、installer_sha 必須等於預期；不等就印退回指令並以非 0 結束。
 * 退回＝`wrangler rollback <版本 id>`，換完讀回現役安裝器版號等於 --expect-installer。
 */
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareRelease } from '../oauth-prototype/release-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const WRANGLER_TOML = join(REPO, 'installer/oauth-prototype/wrangler.toml');

/** 目標登錄：只有名字，沒有值。 */
export const TARGETS = {
  prod: {
    worker: 'arcrun-installer',
    accountId: '58309bb90fd93ad6d0fe0aae99170e9d',
    tokenEnv: 'UNCLE6_CF_API_KEY',
    envFlag: null,
    publicBase: 'https://install.arcrun.dev',
  },
  drill: {
    worker: 'iso-installer-prod-drill',
    accountId: '1129efd7df2e8899d537e9c8fbabb6cb',
    tokenEnv: 'CLOUDFLARE_API_TOKEN_YOULIN_CC_USE',
    envFlag: 'youlin-drill',
    publicBase: 'https://iso-installer-prod-drill.arcrun-yuga3bse.workers.dev',
  },
};

export function parseArgs(argv) {
  const o = { action: '', target: 'prod', confirm: false, to: '', expectInstaller: '', expectSha: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--confirm') o.confirm = true;
    else if (a === '--action') o.action = argv[++i] || '';
    else if (a === '--target') o.target = argv[++i] || '';
    else if (a === '--to') o.to = argv[++i] || '';
    else if (a === '--expect-installer') o.expectInstaller = argv[++i] || '';
    else if (a === '--expect-sha') o.expectSha = argv[++i] || '';
    else throw new Error(`不認得的參數：${a}（不接受任何金鑰值當參數）`);
  }
  if (!['swap', 'rollback'].includes(o.action)) throw new Error('--action 必須是 swap 或 rollback');
  if (!TARGETS[o.target]) throw new Error(`--target 必須是 ${Object.keys(TARGETS).join('／')}`);
  if (o.action === 'rollback') {
    if (!/^[0-9a-f-]{8,40}$/i.test(o.to)) throw new Error('rollback 要 --to <版本 id>（swap 前乾跑／確認時會印出現役版本 id）');
    if (!/^\d+\.\d+\.\d+$/.test(o.expectInstaller)) throw new Error('rollback 要 --expect-installer <退回後應有的安裝器版號，例 1.0.143>');
    if (!/^[0-9a-f]{12,64}$/i.test(o.expectSha)) throw new Error('rollback 要 --expect-sha <退回後應有的 installer_sha 前 12 碼以上；swap 時會印出>');
  }
  return o;
}

/** 換版前檢查。回傳問題清單（空＝可換）。純函式，可離線測。 */
export function preflight({ declared, srcSha, computedSha, changelogHas, live, liveSha, tomlPin, livePin }) {
  const problems = [];
  if (!declared) problems.push('讀不到 version.mjs 的安裝器版號');
  if (srcSha !== computedSha) problems.push(`原始碼指紋 ${String(computedSha).slice(0, 12)}… 對不上 version.mjs 烙的 ${String(srcSha).slice(0, 12)}…（版本號沒跟上內容）`);
  if (!changelogHas) problems.push(`installer/CHANGELOG.md 沒有 ${declared} 這一版的段落`);
  if (!live) problems.push('讀不到線上現役安裝器版號（/api/latest），不能確認不是降版');
  else {
    const c = compareRelease(declared, live);
    if (c === null) problems.push(`版號讀不懂：目標 ${declared}／線上 ${live}`);
    else if (c < 0) problems.push(`目標安裝器 ${declared} 比線上現役 ${live} 舊——這是降版，不做`);
    else if (c === 0 && liveSha && computedSha && liveSha !== computedSha) {
      problems.push(`線上和目標都是安裝器 ${live}，但內容不同（installer_sha 線上 ${String(liveSha).slice(0, 12)}…／目標 ${String(computedSha).slice(0, 12)}…），分不出誰新，不換`);
    }
  }
  // 零件包釘子：整份 toml 部署會用檔裡的 [vars] 覆蓋線上，釘子不一致就會把引擎倒退（正式站 1f06fea → ef72bcf 的事故形狀）。
  // 做法同 ship-onprem-prod.mjs 的「線上釘子與 toml 是否一致」那道。
  if (!tomlPin || !tomlPin.base || !tomlPin.built) problems.push('讀不到 wrangler.toml 的 BUNDLE_BASE／BUNDLE_BUILT');
  else if (!livePin || !livePin.base || !livePin.built) problems.push('讀不到線上 /api/latest 的零件包釘子（bundle.base／built），不能確認不會倒退釘子');
  else {
    if (tomlPin.base !== livePin.base) problems.push(`零件包釘子不一致：線上 …${String(livePin.base).slice(-12)}，toml …${String(tomlPin.base).slice(-12)}——整份部署會把線上釘子換掉（引擎可能倒退），不換`);
    if (tomlPin.built !== livePin.built) problems.push(`零件包 built 不一致：線上 ${livePin.built}，toml ${tomlPin.built}，不換`);
  }
  return problems;
}

/** 讀 wrangler.toml 最上層 [vars]（第一個 [env.…] 之前）的字串值；沒有回 ''。 */
export function tomlTopVar(toml, key) {
  const end = toml.search(/^\[(\[)?env\./m);
  const top = end < 0 ? toml : toml.slice(0, end);
  const m = new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(top);
  return m ? m[1] : '';
}

/** 換完讀回比對。 */
export function verifyReadback({ expectVersion, expectSha, got, before }) {
  const problems = [];
  if (before) {
    if (got && got.release !== before.release) problems.push(`讀回引擎 ${got && got.release}，換版前是 ${before.release}——釘子被動到了`);
    if (got && got.pin !== before.pin) problems.push(`讀回釘子 ${got && got.pin}，換版前是 ${before.pin}`);
    const b = got && got.bundle && got.bundle.base;
    if (b !== before.bundleBase) problems.push(`讀回 bundle.base 與換版前不同（…${String(b).slice(-12)} vs …${String(before.bundleBase).slice(-12)}）`);
  }
  const v = got && got.installer && got.installer.version;
  if (v !== expectVersion) problems.push(`讀回安裝器版號 ${v || '(無)'}，預期 ${expectVersion}`);
  if (expectSha && !(got && String(got.installer_sha || '').toLowerCase().startsWith(String(expectSha).toLowerCase()))) problems.push(`讀回 installer_sha ${String(got && got.installer_sha).slice(0, 12)}…，預期 ${expectSha.slice(0, 12)}…`);
  return problems;
}

/** drill 目標：把 youlin-stage 的環境段換成演練名，產生暫存設定檔（不進版控）。 */
export function renderDrillConfig(toml, t) {
  const m = /^\[env\.youlin-stage\]$/m.exec(toml); // 行首才算（註解裡也會提到這個名字）
  const i = m ? m.index : -1;
  if (i < 0) throw new Error('wrangler.toml 找不到 [env.youlin-stage]，無法產生演練設定');
  let blk = toml.slice(i).replace(/youlin-stage\]/g, `${t.envFlag}]`).replace(/env\.youlin-stage\./g, `env.${t.envFlag}.`)
    .replace('name = "arcrun-installer-youlin-stage"', `name = "${t.worker}"`)
    .replace(/INSTALLER_ORIGIN = "[^"]*"/, `INSTALLER_ORIGIN = "${t.publicBase}"`)
    .replace(/^\[env\.[^\]\n]+\.triggers\]\ncrons = .*(\n|$)/m, '');
  // 演練要模擬正式站現況：零件包釘子用最上層（prod）[vars] 的值，不用 stage 自己的 dist 釘子
  for (const k of ['BUNDLE_BASE', 'BUNDLE_BUILT']) {
    const v = tomlTopVar(toml, k);
    if (v) blk = blk.replace(new RegExp(`^${k}\\s*=\\s*"[^"]*"`, 'm'), `${k} = "${v}"`);
  }
  return `${toml.slice(0, i)}${blk}\n[env.${t.envFlag}.triggers]\ncrons = []\n`;
}

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}

function sh(cmd, args, env) {
  const r = spawnSync(cmd, args, { cwd: REPO, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, stdout: r.stdout || '' };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const t = TARGETS[o.target];
  const { installerFingerprint, readInstallerVersion, readInstallerSrcSha, installerChangelogHas } = await import('./installer-line.mjs');
  const mode = o.confirm ? '【真的執行】' : '【乾跑：只讀，不寫任何東西】';
  console.log(`${mode} ${o.action} → ${o.target}（worker ${t.worker}）`);
  const toml = readFileSync(WRANGLER_TOML, 'utf8');
  if (o.target === 'prod' && !/^name = "arcrun-installer"$/m.test(toml)) throw new Error('wrangler.toml 頂層 name 不是 arcrun-installer，停');

  let cfg = WRANGLER_TOML; let envArgs = [];
  if (o.target === 'drill') {
    cfg = join(dirname(WRANGLER_TOML), '.wrangler.drill.generated.toml'); // 要與 worker.js 同目錄（main 是相對路徑）；用完刪
    process.on('exit', () => { try { unlinkSync(cfg); } catch (_) { /* 已刪 */ } });
    writeFileSync(cfg, renderDrillConfig(toml, t));
    envArgs = ['--env', t.envFlag];
  }
  const tokenSet = Boolean(process.env[t.tokenEnv]);
  console.log(`金鑰名：${t.tokenEnv}（${tokenSet ? '環境有值' : '環境沒有值'}；只看有沒有，不印值）｜帳號 ${t.accountId.slice(0, 8)}…`);
  if (o.confirm && !tokenSet) throw new Error(`--confirm 需要環境變數 ${t.tokenEnv}（只給名字，值由環境提供）`);
  const env = { CLOUDFLARE_ACCOUNT_ID: t.accountId, ...(tokenSet ? { CLOUDFLARE_API_TOKEN: process.env[t.tokenEnv] } : {}) };

  let live = null; try { live = await getJson(`${t.publicBase}/api/latest`); } catch (e) { console.log(`線上讀不到：${e.message}`); }
  const liveVer = live && live.installer && live.installer.version;
  console.log(`線上現役：安裝器 ${liveVer || '(讀不到)'}｜installer_sha ${String((live && live.installer_sha) || '').slice(0, 12)}…｜引擎 ${live && live.release}`);

  if (o.action === 'swap') {
    const declared = readInstallerVersion(REPO);
    const srcSha = readInstallerSrcSha(REPO);
    const computed = installerFingerprint(join(REPO, 'installer/oauth-prototype'));
    const tomlPin = { base: tomlTopVar(toml, 'BUNDLE_BASE'), built: tomlTopVar(toml, 'BUNDLE_BUILT') };
    const livePin = { base: live && live.bundle && live.bundle.base, built: live && live.built };
    const problems = preflight({ declared, srcSha, computedSha: computed, changelogHas: installerChangelogHas(REPO, declared), live: liveVer, liveSha: live && live.installer_sha, tomlPin, livePin });
    console.log(`零件包釘子：toml …${String(tomlPin.base).slice(-12)}／${tomlPin.built}｜線上 …${String(livePin.base || '').slice(-12)}／${livePin.built || ''}`);
    console.log(`要換上：安裝器 ${declared}｜指紋 ${computed.slice(0, 12)}…`);
    if (problems.length) { problems.forEach((p) => console.error(`❌ ${p}`)); process.exit(1); }
    console.log('✅ 換版前檢查全過（指紋對得上、changelog 有這一版、不是降版、同版同內容、零件包釘子與線上一致）');
    const deployArgs = ['--yes', 'wrangler@4', 'deploy', ...envArgs, '--config', cfg, ...(o.target === 'drill' ? ['--name', t.worker] : [])];
    console.log(`計畫：先讀現役版本 id（退回用），再 npx wrangler ${deployArgs.slice(2).join(' ')}，最後讀回 ${t.publicBase}/api/latest`);
    if (!o.confirm) { console.log('（乾跑結束：加 --confirm 才會真的換）'); return; }
    const dep = sh('npx', ['--yes', 'wrangler@4', 'deployments', 'list', ...envArgs, '--config', cfg, '--name', t.worker, '--json'], env);
    let prevId = '(讀不到)';
    try { const arr = JSON.parse(dep.stdout.slice(dep.stdout.search(/^\[\s*$/m))); const last = arr[arr.length - 1]; prevId = (last && last.versions && last.versions[0] && last.versions[0].version_id) || prevId; } catch (_) { /* 讀不到就明講 */ }
    console.log(`退回用：換版前現役版本 id＝${prevId}（退回：--action rollback --to ${prevId} --expect-installer ${liveVer || '<舊版號>'} --expect-sha ${String((live && live.installer_sha) || '').slice(0, 12)} --confirm）`);
    if (prevId === '(讀不到)') { console.error('❌ 讀不到現役版本 id，沒辦法保證退得回去，停（沒有動任何東西）'); process.exit(1); }
    const r = sh('npx', deployArgs, env);
    console.log(r.out.split('\n').slice(-6).join('\n'));
    if (r.code !== 0) { console.error('❌ wrangler deploy 失敗'); process.exit(1); }
    await new Promise((res) => setTimeout(res, 5000));
    const got = await getJson(`${t.publicBase}/api/latest`);
    const before = { release: live.release, pin: live.pin, bundleBase: live.bundle && live.bundle.base };
    const bad = verifyReadback({ expectVersion: declared, expectSha: computed, got, before });
    if (bad.length) { bad.forEach((p) => console.error(`❌ ${p}`)); console.error(`→ 退回：--action rollback --to ${prevId} --expect-installer ${liveVer} --expect-sha ${String(live.installer_sha).slice(0, 12)} --confirm`); process.exit(1); }
    console.log(`✅ 讀回：安裝器 ${got.installer.version}｜installer_sha ${got.installer_sha.slice(0, 12)}…｜引擎 ${got.release}／釘子 ${got.pin}／bundle.base 都與換版前相同`);
    return;
  }

  // rollback
  console.log(`退回到版本 id ${o.to}，預期退回後安裝器 ${o.expectInstaller}、installer_sha ${o.expectSha.slice(0, 12)}…`);
  const rbArgs = ['--yes', 'wrangler@4', 'rollback', o.to, ...envArgs, '--config', cfg, '--name', t.worker, '--message', 'rollback installer (inkstone/Arcrun#898)', '--yes'];
  console.log(`計畫：npx wrangler ${rbArgs.slice(2).join(' ')}，最後讀回 ${t.publicBase}/api/latest`);
  if (!o.confirm) { console.log('（乾跑結束：加 --confirm 才會真的退回）'); return; }
  const r = sh('npx', rbArgs, env);
  console.log(r.out.split('\n').slice(-6).join('\n'));
  if (r.code !== 0) { console.error('❌ wrangler rollback 失敗'); process.exit(1); }
  await new Promise((res) => setTimeout(res, 5000));
  const got = await getJson(`${t.publicBase}/api/latest`);
  const bad = verifyReadback({ expectVersion: o.expectInstaller, expectSha: o.expectSha, got, before: live && { release: live.release, pin: live.pin, bundleBase: live.bundle && live.bundle.base } });
  if (bad.length) { bad.forEach((p) => console.error(`❌ ${p}`)); process.exit(1); }
  console.log(`✅ 退回完成：安裝器 ${got.installer.version}｜引擎 ${got.release}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`❌ ${e.message}`); process.exit(1); });
}
void existsSync;
