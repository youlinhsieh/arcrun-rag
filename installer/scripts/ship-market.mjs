#!/usr/bin/env node
/**
 * ship-market.mjs — 市集上架線（inkstone/arcrun-rag#381）。只出「市集目錄＋App 包」，不碰主程式。
 *
 * 用法（在 repo 根目錄）：
 *   node installer/scripts/ship-market.mjs --target stage                 預演：列出這次哪些 App 從幾版到幾版（簽核單要貼的內容）
 *   node installer/scripts/ship-market.mjs --target stage --confirm       上架 stage 市集（班車，不查簽核）
 *   node installer/scripts/ship-market.mjs --target prod --ticket <票>    預演（prod）
 *   node installer/scripts/ship-market.mjs --target prod --confirm --ticket <owner/repo#N>
 *                                                                          prod：先問 AHub 這個**市集版**有沒有被簽核人放行，沒簽不翻指標
 *   node installer/scripts/ship-market.mjs --target stage --verify-page [--app kb,ahub]
 *                                                                          只讀不寫：重讀市集頁核對版號與「這一版新增」（stage 驗收／prod 簽核後單獨重讀）。
 *                                                                          不給 --app＝讀線上指標 changes 裡 updated／added 的 App；給了＝讀那幾個（版號取線上目錄）
 *   --allow-no-news <id,id>   明確放行「這個 App 這一版沒有『這一版新增』」（預設沒有就擋，inkstone/arcrun-rag#483）
 *   --source <Arcrun repo 路徑>  App 原稿來源（預設取 ship.targets.json 的 source.arcrunRepo，或環境變數 ARCRUN_SOURCE）
 *
 * 不做的事（刻意）：不重打零件包、不部署安裝器、不跑主程式出貨線、不動主程式版號與 /health。
 * 簽核對象是「市集版號」（例 2026.11.22-ab12cd3），不是主程式版號；簽核單內文用 renderDiff 的輸出。
 * 原則見 ADR 2026-11-22-market-line（InkStoneCo system-dev/docs/2-architecture/decisions/）。
 */
import { readFileSync, writeFileSync, existsSync, mkdtempSync, realpathSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  marketVersionOf, diffMarket, hasChanges, renderDiff, planMarket, publishMarket, assertMarketDeclared,
  readLiveMarket, verifyLiveMarket, appVersions, appendMarketLedger, readMarketLedger,
} from './market-line.mjs';
import { cloudflareDeployEnv } from './cf-credential.mjs';
import { appsToCheck, renderPageExpect, checkMarketPages, readPagesWithBrowser } from './market-page.mjs';
import { checkTicketArmed, resolveArmTicket } from './ticket-arm-guard.mjs';
// inkstone/Arcrun#613：市集線與主線（ship.mjs）用同一個 prepareShipEnv 取 AHub 權杖與 Artifacts 認證（D36，只碰名字）。
//   以前市集線沒呼叫它 ⇒ 在雲端讀簽核看板永遠 401（token is required）。
import { prepareShipEnv } from './ship-env.mjs';
import { ticketForge } from './forge-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const flag = (name) => process.argv.includes(name);

async function main() {
  prepareShipEnv({ repoRoot: REPO_ROOT, forgeKind: ticketForge().kind });
  const targetName = arg('--target');
  const confirm = flag('--confirm');
  const cfg = JSON.parse(readFileSync(join(REPO_ROOT, 'installer', 'ship.targets.json'), 'utf8'));
  const T = cfg.targets && cfg.targets[targetName];
  if (!T) { console.error('用法：--target <stage|prod>（登錄簿 installer/ship.targets.json 的目標）'); return 2; }
  if (!T.market) {
    console.error(`目標 ${targetName} 還沒宣告 market（市集的家）——這個目標的市集仍跟著主程式釘子走。\n`
      + '  要建立：在 ship.targets.json 的該目標加 market 區塊（bucket／accountId／publicBase／installerBase），並讓它的安裝站綁同一個 bucket 或設 MARKET_BASE。');
    return 2;
  }
  assertMarketDeclared(T.market);
  const allowNoNews = (arg('--allow-no-news') || '').split(',').map((x) => x.trim()).filter(Boolean);
  // 市集頁讀回（inkstone/arcrun-rag#483）：App 不會出現在 GitHub，市集頁是唯一看得到「這次出了什麼」的地方。stage 與 prod 同一段。
  const readBackPages = async (checks) => {
    if (!checks.length) { console.log('市集頁讀回：這次沒有 updated／added 的 App，略過。'); return; }
    if (!T.market.pageBase) throw new Error(`目標 ${targetName} 的 market 沒宣告 pageBase（市集頁網址，installer/ship.targets.json），無法讀頁核對。`);
    console.log(`市集頁讀回｜${T.market.pageBase}/apps/<id>`);
    const br = await readPagesWithBrowser();
    try { await checkMarketPages({ pageBase: T.market.pageBase, checks, readPage: br.readPage, allowNoNews: allowNoNews, log: console.log }); }
    finally { await br.close(); }
    console.log(`✔ 市集頁讀回：${checks.map((c) => `${c.id}@${c.to}`).join('、')}`);
  };

  if (flag('--verify-page')) {
    const live = await readLiveMarket({ installerBase: T.market.installerBase });
    if (!live || !live.pointer) { console.error('線上還沒有市集指標，沒有可核對的上架。'); return 1; }
    const only = (arg('--app') || '').split(',').map((x) => x.trim()).filter(Boolean);
    const vers = appVersions(live.index);
    const checks = only.length
      ? only.map((id) => ({ id, to: vers[id] && vers[id].version, kind: 'named' }))
      : appsToCheck(live.pointer.changes);
    const miss = checks.filter((c) => !c.to);
    if (miss.length) { console.error(`線上目錄找不到這些 App 的版本：${miss.map((c) => c.id).join('、')}`); return 1; }
    console.log(`只讀核對｜目標 ${targetName}｜市集版 ${live.pointer.version}`);
    await readBackPages(checks);
    return 0;
  }

  const source = resolve(arg('--source') || process.env.ARCRUN_SOURCE || resolve(REPO_ROOT, cfg.source.arcrunRepo));
  const feedScript = join(source, 'app-market', 'build-feed.mjs');
  if (!existsSync(feedScript)) { console.error(`來源沒有 app-market/build-feed.mjs：${feedScript}`); return 2; }

  // ① 產出目錄與包。
  //   🔴 市集版號＝日期＋index.json 的雜湊，而 index.json／各包內含時間戳（feed-lib 的 exportedAt，沒給就用現在）。
  //   以前每次跑都用「現在」⇒ 預演給人簽的版號與 --confirm 重新產的版號一定不同，prod 簽核閘永遠對不上（inkstone/Arcrun#579）。
  //   現在時間戳固定取「來源 commit 的時間」⇒ 同一份來源，預演與 --confirm 得到同一個版號。
  //   先跑 build-feed --check 守原有的閘（目錄與宣告對得上、code 節點棘輪），再用來源自己的 loadApps／buildFeed 產出。
  const exportedAt = new Date(execFileSync('git', ['-C', source, 'show', '-s', '--format=%cI', 'HEAD'], { encoding: 'utf8' }).trim()).toISOString();
  execFileSync('node', [realpathSync(feedScript), '--check'], { cwd: source, stdio: 'pipe' });
  const feedMod = await import(pathToFileURL(realpathSync(feedScript)).href);
  const feedLib = await import(pathToFileURL(join(dirname(realpathSync(feedScript)), 'feed-lib.mjs')).href);
  const { apps, problems } = feedMod.loadApps(dirname(realpathSync(feedScript)));
  if (problems.length) { console.error('目錄原稿有問題：\n' + problems.map((p) => '  - ' + p).join('\n')); return 1; }
  const feedDir = mkdtempSync(join(tmpdir(), 'market-feed-'));
  const { files: feedFiles } = await feedLib.buildFeed(apps, { exportedAt });
  for (const [rel, text] of Object.entries(feedFiles)) {
    const fp = join(feedDir, rel);
    mkdirSync(dirname(fp), { recursive: true });
    writeFileSync(fp, text);
  }
  const indexText = readFileSync(join(feedDir, 'index.json'), 'utf8');
  const index = JSON.parse(indexText);
  if (index.generated_at !== exportedAt) { console.error(`來源的 buildFeed 沒採用固定時間戳（${index.generated_at} ≠ ${exportedAt}），版號不可重現，停。`); return 1; }

  // ② 跟線上現在那份比（從用戶會走的 /apps 讀）
  const live = await readLiveMarket({ installerBase: T.market.installerBase });
  const diff = diffMarket(live ? live.index : null, index);
  const marketVersion = marketVersionOf(indexText, new Date(exportedAt));
  console.log(`市集上架線｜目標 ${targetName}｜${T.market.installerBase}/apps`);
  console.log(`線上現在：${live && live.pointer ? live.pointer.version : live ? '（還沒有市集指標；比較基準＝舊路目錄，即跟著零件包釘子走的那份）' : '（什麼都沒有，第一次上架）'}`);
  console.log(renderDiff(diff, marketVersion));
  const pageChecks = appsToCheck(diff);
  console.log('\n' + renderPageExpect(pageChecks, T.market.pageBase || '<pageBase 未宣告>'));
  const down = diff.filter((d) => d.kind === 'downgraded');
  if (down.length && !flag('--allow-downgrade')) {
    console.error(`\n✖ 這次會把線上的 ${down.map((d) => `${d.id} ${d.from}→${d.to}`).join('、')} 降版。多半是 App 原稿來源（${source}）不是最新的 main。\n  確定要降版（例如回退）才加 --allow-downgrade。`);
    return 1;
  }
  if (live && live.pointer && !hasChanges(diff)) { console.log('\n沒有 App 變動，不上架。'); return 0; }

  // ③ 簽核（prod）：簽的是市集版號；沒簽不翻指標
  const needSign = targetName === 'prod' || T.market.requiresSignoff === true;
  let ticket = null;
  if (needSign) {
    const t = resolveArmTicket({ armTicket: T.armTicket, shipTicket: arg('--ticket') });
    if (!t) { console.error('\nprod 市集上架需要簽核單：--ticket owner/repo#N（簽核版號填上面的市集版號）。'); return 2; }
    ticket = `${t.repo}#${t.issue}`;
    if (confirm) {
      const armed = await checkTicketArmed({ version: marketVersion, repo: t.repo, issue: t.issue });
      console.log(`簽核：${armed.mission}`);
    }
  }
  if (!confirm) {
    console.log(`\n（預演，沒有放任何東西。${needSign ? `請在簽核單 ${ticket || '<票>'} 用 AHub 簽核工具為版本 ${marketVersion} 請簽，貼上面的清單。` : '加 --confirm 上架。'}）`);
    return 0;
  }

  // ④ 放上去：包 → 這一版目錄 → 指標最後
  const cred = cloudflareDeployEnv({ cfg, accountId: T.market.accountId, startDir: REPO_ROOT });
  const plan = planMarket({ feedDir, marketVersion, diff, ticket, previous: live && live.pointer ? live.pointer.version : null });
  // cwd 用系統暫存目錄：r2 object put 是帳號層級指令，不需要任何 worker 設定；在 installer/ 底下跑時
  //   wrangler 會讀到 installer/wrangler.jsonc（安裝器範本，KV id 是空的）而整條設定檢查失敗（2026-11-22 實撞）。
  const run = (args, { label }) => {
    for (let i = 1; i <= 8; i++) {
      try { execFileSync('npx', args, { cwd: tmpdir(), env: { ...process.env, ...cred.env }, stdio: 'pipe' }); return; }
      catch (e) { if (i === 8) throw new Error(`上傳 ${label} 失敗：${String(e.stderr || e.message).slice(0, 300)}`); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); }
    }
  };
  const r = publishMarket({ plan, market: T.market, run, writePointer: (j) => { const p = join(feedDir, 'current.json'); writeFileSync(p, JSON.stringify(j, null, 2)); return p; } });
  console.log(`已放 ${r.count} 個物件＋指標 ${r.pointerKey}`);

  // ⑤ 從用戶會走的那條路讀回來
  await verifyLiveMarket({ installerBase: T.market.installerBase, expect: plan.pointer });
  console.log(`✔ 從 ${T.market.installerBase}/apps 讀回：市集版 ${plan.pointer.version}`);

  // ⑤之二 讀市集頁（版號＋這一版新增＋禁字）。對不上＝這次出貨沒完成，不落帳。
  await readBackPages(pageChecks);

  // ⑥ 落帳（市集自己的帳，不進主程式的 release-ledger）
  const ledgerPath = join(REPO_ROOT, 'installer', 'market-ledger.json');
  const ledger = appendMarketLedger(readMarketLedger(REPO_ROOT), {
    version: marketVersion, target: targetName, at: plan.pointer.published_at, ticket, previous: plan.pointer.previous,
    changes: plan.pointer.changes,
  });
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
  console.log(`落帳：installer/market-ledger.json（記得 commit；主程式版號沒動）`);
  return 0;
}

main().then((c) => process.exit(c), (e) => { console.error('✖ ' + e.message); process.exit(1); });
