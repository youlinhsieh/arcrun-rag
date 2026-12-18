#!/usr/bin/env node
/**
 * render-kit-release-mail.mjs — 渲染／部署 workflows/kit-release-mail-daily.yaml（inkstone/arcrun-rag#361）
 *
 *   render  [--stage|--prod] --tag-id <id> [--cron "30 1 * * *"] [--from support@arcrun.dev] [--window-hours 24] [--open-trigger]   印出渲染後 YAML
 *   deploy  同上參數；把渲染結果推到 KIT_SYNC_BASE 的 namespace `kit-sync`（沿用 kit-sync.mjs 的 deployInbox）
 *
 * 🔴 收件標籤是渲染時決定的，不是輸入：
 *   · --stage（預設）只准測試標籤 26143390（arcrun-updates-test，只有 leo）。正式標籤 26143392 在 --stage 一律丟錯。
 *   · --prod 才准正式標籤；而且 deploy --prod 要環境變數 KIT_RELEASE_MAIL_PROD_OK=<簽核留言編號>（沒有簽核不准推）。
 *   · --open-trigger（caller:true，讓人能匿名手動觸發）只准搭測試標籤：最壞只是多寄一封給 leo 的測試標籤。
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const FILE = new URL('../../workflows/kit-release-mail-daily.yaml', import.meta.url);
export const WORKFLOW = 'kit_release_mail_daily';
export const TEST_TAG = '26143390';
export const PROD_TAG = '26143392';
export const DEFAULTS = { cron: '30 1,7 * * *', from: 'support@arcrun.dev', windowHours: 24 };

export function renderReleaseMail(opts = {}, { readFile = (u) => readFileSync(u, 'utf8') } = {}) {
  const o = { ...DEFAULTS, mode: 'stage', openTrigger: false, ...opts };
  const tag = String(o.tagId ?? '');
  if (!/^\d{1,12}$/.test(tag)) throw new Error('tagId 要是數字');
  if (o.mode !== 'stage' && o.mode !== 'prod') throw new Error('mode 要是 stage 或 prod');
  if (o.mode === 'stage' && tag !== TEST_TAG) throw new Error(`stage 只准測試標籤 ${TEST_TAG}（收到 ${tag}）：測試不寄給正式名單`);
  if (o.mode === 'prod' && tag !== PROD_TAG) throw new Error(`prod 只准正式標籤 ${PROD_TAG}（收到 ${tag}）`);
  if (o.openTrigger && tag !== TEST_TAG) throw new Error('--open-trigger（匿名可觸發）只准搭測試標籤');
  if (String(o.cron).trim().split(/\s+/).length !== 5) throw new Error('cron 要 5 欄');
  if (o.from && !/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]{2,}$/.test(o.from)) throw new Error('from 不是 email');
  const wh = Number(o.windowHours);
  if (!Number.isInteger(wh) || wh < 1 || wh > 720) throw new Error('windowHours 要是 1～720 的整數');
  const subs = { __TAG_ID__: tag, __CRON__: String(o.cron).trim(), __FROM__: o.from || '', __FIRST_WINDOW_HOURS__: String(wh), __CALLER__: o.openTrigger ? 'true' : 'false' };
  let yaml = readFile(FILE);
  for (const [k, v] of Object.entries(subs)) yaml = yaml.split(k).join(v);
  const live = yaml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  const left = [...new Set(live.match(/__[A-Z][A-Z0-9_]*__/g) || [])];
  if (left.length) throw new Error(`kit-release-mail-daily.yaml 渲染後仍有未代換的佔位：${left.join('、')}`);
  return { yaml };
}

function argv(args) {
  const get = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  return { mode: args.includes('--prod') ? 'prod' : 'stage', tagId: get('--tag-id'), cron: get('--cron') || undefined, from: get('--from') ?? undefined, windowHours: get('--window-hours') || undefined, openTrigger: args.includes('--open-trigger') };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  try {
    const a = argv(process.argv.slice(3));
    for (const k of Object.keys(a)) if (a[k] === undefined) delete a[k];
    const { yaml } = renderReleaseMail(a);
    if (cmd === 'render') process.stdout.write(yaml);
    else if (cmd === 'deploy') {
      const base = (process.env.KIT_SYNC_BASE || '').replace(/\/+$/, '');
      if (!base) throw new Error('缺 KIT_SYNC_BASE（沒有預設：不准默默打到 prod）');
      if (a.mode === 'prod' && !process.env.KIT_RELEASE_MAIL_PROD_OK) throw new Error('推正式要 KIT_RELEASE_MAIL_PROD_OK=<AHub 簽核留言編號>；沒簽核不推');
      const { deployInbox } = await import('./feedback-inbox.mjs');
      const require = createRequire(fileURLToPath(import.meta.url));
      const r = await deployInbox({ base, ns: 'kit-sync', loadYaml: (t) => require('js-yaml').load(t), yamlText: yaml });
      console.log(`✅ ${WORKFLOW}（${a.mode}，標籤 ${a.tagId}）已推到 ${base} 的 kit-sync（HTTP ${r.status}）`);
    } else throw new Error('用法：node render-kit-release-mail.mjs render|deploy [--stage|--prod] --tag-id <id> ...');
  } catch (e) { console.error('❌ ' + e.message); process.exit(2); }
}
