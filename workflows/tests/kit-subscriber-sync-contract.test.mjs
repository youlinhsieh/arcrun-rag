// kit-subscriber-sync.yaml 的契約（inkstone/arcrun-rag#360）
// 跑法：NODE_PATH=<含 js-yaml 的 node_modules> node workflows/tests/kit-subscriber-sync-contract.test.mjs
// 跑的是 YAML 裡「真的那段 code」（不是抄一份），再加圖形與金鑰紅線的靜態檢查。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { codeOf } from './_yaml-code.mjs';
const yamlText = fs.readFileSync(new URL('../kit-subscriber-sync.yaml', import.meta.url), 'utf8');
const wf = createRequire(import.meta.url)('js-yaml').load(yamlText);
let pass = 0, fail = 0;
const t = (l, c, x = '') => { if (c) { console.log('PASS:', l); pass++; } else { console.log('FAIL:', l, x); fail++; } };
const run = (node, input) => new Function('input', codeOf(yamlText, node))(input);
const live = yamlText.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

// ── 圖形與紅線 ──
const nodes = new Set(['input', ...Object.keys(wf.config)]);
const edgeNodes = wf.flow.flatMap((e) => e.split('>>').map((x) => x.trim())).filter((x) => !/^ON_/.test(x));
t('flow 裡每個節點都有設定（或是 input）', edgeNodes.every((n) => nodes.has(n)), edgeNodes.filter((n) => !nodes.has(n)).join(','));
t('每個設定的節點都在 flow 裡（沒有孤兒）', Object.keys(wf.config).every((n) => edgeNodes.includes(n)));
t('宣告 caller: true（公開觸發點，真偽由 check 驗暗號）', wf.caller === true);
t('金鑰只寫名字：kit_api_key、kit_sync_key', /\{\{credential\.kit_api_key\}\}/.test(live) && /\{\{credential\.kit_sync_key\}\}/.test(live));
t('沒有寫死的金鑰／email／標籤 id', !/Bearer\s+[A-Za-z0-9]{20,}/.test(live) && !/@[a-z0-9-]+\.[a-z]{2,}/i.test(live.replace(/api\.kit\.com/g, '')) && !/\b2614339[02]\b/.test(live));
t('只打 api.kit.com', [...live.matchAll(/https?:\/\/[^\s"]+/g)].every((m) => m[0].startsWith('https://api.kit.com/v4/')));
t('每個 code 節點都回 success:true（用 route 分流，不靠 success:false）', Object.keys(wf.config).filter((n) => wf.config[n].component === 'code').every((n) => !/success:\s*false/.test(codeOf(yamlText, n))));

// ── check ──
const base = { key: 'K', expected: 'K', email: ' A@Example.com ', tag_id: 26143390, subscribe: true };
let r = run('check', base);
t('check：暗號對、輸入合法 ⇒ ok，email 轉小寫、tag_id 轉字串、want=true', r.route === 'ok' && r.email === 'a@example.com' && r.tag_id === '26143390' && r.want === true && r.email_enc === 'a%40example.com', JSON.stringify(r));
t('check：subscribe 字串 "false" ⇒ want=false', run('check', { ...base, subscribe: 'false' }).want === false);
t('check：暗號不對 ⇒ reject bad_key', (r = run('check', { ...base, key: 'x' })).route === 'reject' && r.reason === 'bad_key');
t('check：金鑰中心沒有暗號（字面 {{credential…}} 沒被代換）⇒ reject not_configured，不是放行', (r = run('check', { ...base, expected: '{{credential.kit_sync_key}}' })).route === 'reject' && r.reason === 'not_configured');
t('check：呼叫端沒給暗號（字面 {{input.key}}）⇒ reject', run('check', { ...base, key: '{{input.key}}' }).route === 'reject');
t('check：兩邊都空字串 ⇒ reject（不能空對空放行）', run('check', { ...base, key: '', expected: '' }).route === 'reject');
t('check：壞 email／壞 tag／壞 subscribe ⇒ reject', run('check', { ...base, email: 'nope' }).reason === 'bad_email' && run('check', { ...base, tag_id: 'x' }).reason === 'bad_tag' && run('check', { ...base, subscribe: 'yes' }).reason === 'bad_subscribe');
t('check：tag_id 夾帶路徑字元（../）⇒ reject（不讓呼叫端改打別的 Kit 端點）', run('check', { ...base, tag_id: '1/../x' }).reason === 'bad_tag');

// ── plan ──
const lk = (subs) => JSON.stringify({ subscribers: subs });
const P = (o) => run('plan', { want: true, email: 'a@example.com', lookup_body: lk([]), ...o });
t('plan：想訂閱、Kit 沒這個人 ⇒ add＋create_flag=yes', (r = P({})).route === 'add' && r.create_flag === 'yes');
t('plan：想訂閱、Kit 有（active）⇒ add＋create_flag=no', (r = P({ lookup_body: lk([{ id: 1, state: 'active', email_address: 'A@example.com' }]) })).route === 'add' && r.create_flag === 'no');
for (const st of ['cancelled', 'bounced', 'complained']) t(`plan：Kit 端是 ${st} ⇒ skip，絕不加回`, (r = P({ lookup_body: lk([{ id: 1, state: st, email_address: 'a@example.com' }]) })).route === 'skip' && r.reason === 'kit_unsubscribed');
t('plan：取消勾選、Kit 有 ⇒ remove＋sub_id', (r = P({ want: false, lookup_body: lk([{ id: 77, state: 'active', email_address: 'a@example.com' }]) })).route === 'remove' && r.sub_id === '77');
t('plan：取消勾選、Kit 沒有 ⇒ skip not_in_kit', (r = P({ want: false })).route === 'skip' && r.reason === 'not_in_kit');
t('plan：email 空 ⇒ fail empty_email（防誤動作，不論想加或想拿）', run('plan', { want: true, email: '', lookup_body: lk([]) }).reason === 'empty_email' && run('plan', { want: false, email: '', lookup_body: lk([{ id: 5, state: 'active', email_address: '' }]) }).route === 'fail');
t('plan：Kit 回應不是 {subscribers:[]}（查詢失敗）⇒ fail，不會誤加', (r = P({ lookup_body: '{"error":"x"}', lookup_err: 'HTTP 401' })).route === 'fail');
t('plan：查詢結果裡沒有同 email 的人（只回別人）⇒ 當作沒有，不拿別人的 id', (r = P({ want: false, lookup_body: lk([{ id: 9, state: 'active', email_address: 'other@example.com' }]) })).route === 'skip');

// ── done_* ──
t('done_add：回 subscriber ⇒ ok tagged', run('done_add', { body: JSON.stringify({ subscriber: { id: 1, state: 'active' } }) }).ok === true);
t('done_add：沒有 subscriber ⇒ ok:false tag_failed；建人失敗 ⇒ create_failed', run('done_add', { body: '', err: 'HTTP 404' }).action === 'tag_failed' && run('done_add', { body: '{{add_tag.data.body}}', create_err: 'HTTP 422' }).action === 'create_failed');
t('done_remove：沒有錯誤 ⇒ ok；有錯誤 ⇒ ok:false', run('done_remove', { err: '{{remove_tag.error}}' }).ok === true && run('done_remove', { err: 'HTTP 401' }).ok === false);
t('done_skip：被 check 擋下 ⇒ ok:false rejected；plan skip ⇒ ok:true；plan fail ⇒ ok:false', run('done_skip', { check_route: 'reject', check_reason: 'bad_key' }).action === 'rejected' && run('done_skip', { check_route: 'ok', plan_route: 'skip', plan_reason: 'not_in_kit' }).ok === true && run('done_skip', { check_route: 'ok', plan_route: 'fail', plan_reason: 'kit_lookup_failed' }).ok === false);
t('輸出不含 email 與金鑰（done_* 的回傳欄位只有 ok／action／reason／state／error）', ['done_add', 'done_remove', 'done_skip'].every((n) => !/email|key/i.test(codeOf(yamlText, n).split('\n').filter((l) => /return \{/.test(l)).join('\n').replace(/kit_[a-z_]+/g, ''))));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
