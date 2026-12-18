// kit-release-mail-daily.yaml 的契約（inkstone/arcrun-rag#361）
// 跑法：NODE_PATH=<含 js-yaml 的 node_modules> node workflows/tests/kit-release-mail-contract.test.mjs
// 跑的是渲染後 YAML 裡「真的那段 code」（不是抄一份），再加圖形、金鑰、收件標籤的靜態檢查。
import { createRequire } from 'node:module';
import { codeOf } from './_yaml-code.mjs';
import { renderReleaseMail, TEST_TAG, PROD_TAG } from '../../installer/scripts/render-kit-release-mail.mjs';
const wfLoad = createRequire(import.meta.url)('js-yaml').load;
let pass = 0, fail = 0;
const t = (l, c, x = '') => { if (c) { console.log('PASS:', l); pass++; } else { console.log('FAIL:', l, x); fail++; } };
const throws = (f) => { try { f(); return false; } catch { return true; } };

// ── 渲染護欄 ──
t('stage 拒絕正式標籤', throws(() => renderReleaseMail({ tagId: PROD_TAG })));
t('prod 拒絕測試標籤', throws(() => renderReleaseMail({ tagId: TEST_TAG, mode: 'prod' })));
t('匿名可觸發只准搭測試標籤', throws(() => renderReleaseMail({ tagId: PROD_TAG, mode: 'prod', openTrigger: true })));
t('壞 tag／壞 cron／壞 from 都丟錯', throws(() => renderReleaseMail({ tagId: '1/../2' })) && throws(() => renderReleaseMail({ tagId: TEST_TAG, cron: '* *' })) && throws(() => renderReleaseMail({ tagId: TEST_TAG, from: 'x" y' })));
const { yaml } = renderReleaseMail({ tagId: TEST_TAG });
const prod = renderReleaseMail({ tagId: PROD_TAG, mode: 'prod' }).yaml;
t('正式渲染 caller:false（不可匿名觸發），測試渲染 openTrigger 才 true', /^caller: false$/m.test(prod) && /^caller: true$/m.test(renderReleaseMail({ tagId: TEST_TAG, openTrigger: true }).yaml));
const wf = wfLoad(yaml);
const live = yaml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

// ── 圖形與紅線 ──
const nodes = new Set(['input', ...Object.keys(wf.config)]);
const edgeNodes = wf.flow.flatMap((e) => e.split('>>').map((x) => x.trim())).filter((x) => !/^ON_/.test(x));
t('flow 裡每個節點都有設定', edgeNodes.every((n) => nodes.has(n)), edgeNodes.filter((n) => !nodes.has(n)).join(','));
t('沒有孤兒節點', Object.keys(wf.config).every((n) => edgeNodes.includes(n)));
t('首節點是 cron', wf.config.daily_cron.component === 'cron' && wf.flow[0].startsWith('daily_cron'));
t('金鑰只寫名字、沒有寫死的金鑰', /\{\{credential\.kit_api_key\}\}/.test(live) && !/Bearer\s+[A-Za-z0-9]{20,}/.test(live) && !/kit_[a-z0-9]{20,}/i.test(live));
t('只打 api.kit.com、api.github.com/repos/youlinhsieh/arcrun-rag、jsDelivr 上的同一個 repo', [...live.matchAll(/https?:\/\/[^\s"]+/g)].every((m) => m[0].startsWith('https://api.kit.com/v4/') || m[0].startsWith('https://api.github.com/repos/youlinhsieh/arcrun-rag/releases') || m[0].startsWith('https://cdn.jsdelivr.net/gh/youlinhsieh/arcrun-rag@main/CHANGELOG.md')));
t('每個 code 節點都回 success:true', Object.keys(wf.config).filter((n) => wf.config[n].component === 'code').every((n) => !/success:\s*false/.test(codeOf(yaml, n))));
t('收件標籤不是輸入（程式碼不讀 input.tag）', !/input\.tag/.test(live));

const run = (node, input, y = yaml) => new Function('input', codeOf(y, node))(input);
const NOW = '2026-12-17T12:00:00Z';
const rel = (ver, at, body) => ({ tag_name: ver, published_at: at, draft: false, prerelease: false, body });
const body1 = '- **這版完成：知識庫的留言接在內文下面（inkstone/Arcrun#657）**\n  筆記、規章的留言都跟 AHub 票一樣由上往下排。\n\n- **順帶修好**：Portal 背景更新失敗不再掛紅字（inkstone/Arcrun#657）\n\n### 版本對應\n\n- **對外版本**：Arcrun RAG 1.4.447\n- **內部版本**：`RAG-20261214-003-ad43ffd`\n- **上游來源**：`Arcrun@e18a60c2b7f0`\n';
const body2 = '- **這版完成：深淺色跟著系統（inkstone/Arcrun#380）**\n\n- **順帶修好**\n  - 無\n\n### 版本對應\n\n- **內部版本**：`RAG-20261214-002-aaaaaaa`\n';
const GH = JSON.stringify([rel('1.4.447', '2026-12-17T01:34:37Z', body1), rel('1.4.446', '2026-12-17T00:03:34Z', body2), rel('1.4.300', '2026-12-01T00:00:00Z', body2), { ...rel('1.4.448', '2026-12-17T02:00:00Z', body2), draft: true }]);
const mk = (o) => JSON.stringify({ broadcasts: o, pagination: { has_next_page: false } });
const mark = (tag, last, day, status = 'completed', created = '2026-12-16T02:00:00Z') => ({ id: 1, status, created_at: created, description: `arcrun-release-mail|tag=${tag}|last=${last}|day=${day}` });
const P = (o) => run('plan', { now: NOW, kit_body: mk([]), gh_body: GH, ...o });
let r;

// ── plan：寄／不寄 ──
r = P({});
t('第一封（沒記號）：只合併視窗內的版本（1.4.446、1.4.447），不含舊的 1.4.300 與草稿', r.route === 'send' && r.versions === '1.4.446,1.4.447', JSON.stringify(r).slice(0, 200));
const req = JSON.parse(r.body);
t('subject 寫版本範圍與版數', req.subject === 'Arcrun 更新：1.4.446 到 1.4.447（共 2 版）', req.subject);
t('內文：兩版都在、看得懂', req.content.includes('1.4.446') && req.content.includes('1.4.447') && req.content.includes('知識庫的留言接在內文下面') && req.content.includes('深淺色跟著系統'));
t('內文：沒有內部票號、沒有內部版本、沒有「版本對應」', !/#\d+/.test(req.content) && !/inkstone\//.test(req.content) && !/RAG-2026/.test(req.content) && !/版本對應|上游來源|Arcrun@/.test(req.content), req.content);
t('內文：「順帶修好：無」不出現', !/<li>無<\/li>/.test(req.content) && !/順帶修好<\/strong>：無/.test(req.content));
t('內文：有退訂連結（Kit 的 unsubscribe_url）', req.content.includes('{{ unsubscribe_url }}'));
t('收件條件只有測試標籤；public:false；沒有 send_at（先是草稿）', JSON.stringify(req.subscriber_filter) === JSON.stringify([{ all: [{ type: 'tag', ids: [26143390] }] }]) && req.public === false && !('send_at' in req));
t('description 記號帶標籤、最新版、臺北日', req.description === 'arcrun-release-mail|tag=26143390|last=1.4.447|day=2026-12-17', req.description);
t('臺北日跨日：UTC 12-16 17:00 ＝臺北 12-17', run('plan', { now: '2026-12-16T17:00:00Z', kit_body: mk([]), gh_body: GH }).day === '2026-12-17');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.446', '2026-12-16')]) });
t('已有上次記號 1.4.446：只合併更新的 1.4.447', r.route === 'send' && r.versions === '1.4.447');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.445', '2026-12-17', 'completed', '2026-12-17T01:00:00Z')]) });
t('同一臺北日已寄過 ⇒ skip already_sent_today（硬規則）', r.route === 'skip' && r.reason === 'already_sent_today');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.445', '2026-12-17', 'scheduled', '2026-12-17T01:00:00Z')]) });
t('已排程未寄出的信也算今天已寄', r.reason === 'already_sent_today');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.445', '2026-12-17', 'draft', '2026-12-17T11:50:00Z')]) });
t('30 分鐘內的草稿（別人正在搶位）算今天已寄', r.reason === 'already_sent_today');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.445', '2026-12-17', 'draft', '2026-12-17T08:00:00Z')]) });
t('超過 30 分鐘的草稿是失敗殘留，不擋', r.route === 'send');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.445', '2026-12-17', 'aborted', '2026-12-17T01:00:00Z')]) });
t('被中止的信不算', r.route === 'send');
r = P({ kit_body: mk([mark('26143392', '1.4.445', '2026-12-17', 'completed', '2026-12-17T01:00:00Z')]) });
t('別的標籤（正式）的記號不影響測試標籤', r.route === 'send');
r = P({ kit_body: mk([mark(TEST_TAG, '1.4.447', '2026-12-16')]) });
t('沒有比上次更新的版本 ⇒ skip no_new_version', r.route === 'skip' && r.reason === 'no_new_version');
r = P({ kit_body: JSON.stringify({ broadcasts: [], pagination: { has_next_page: true } }) });
t('清單超過一頁又找不到記號 ⇒ fail（狀態不明不寄）', r.route === 'fail' && r.reason === 'kit_state_unknown');
t('Kit 讀失敗 ⇒ fail，不寄', P({ kit_body: '{"error":"x"}', kit_err: 'HTTP 401' }).route === 'fail');
t('GitHub 讀失敗 ⇒ fail，不寄', P({ gh_body: '{"message":"rate limit"}', gh_err: 'HTTP 403' }).route === 'fail');
t('字面 {{…}}（節點沒跑到）當作沒有值 ⇒ fail，不寄', P({ kit_body: '{{kit_list.data.body}}' }).route === 'fail');
t('輸入來不及回（gh 空清單）⇒ skip', P({ gh_body: '[]' }).route === 'skip');
t('版本比較用數字（1.4.1000 > 1.4.999）', P({ kit_body: mk([mark(TEST_TAG, '1.4.999', '2026-12-16')]), gh_body: JSON.stringify([rel('1.4.1000', '2026-12-17T01:00:00Z', body2)]) }).versions === '1.4.1000');
t('正式渲染：記號用正式標籤、from 帶入', (() => { const p = run('plan', { now: NOW, kit_body: mk([]), gh_body: GH }, prod); const q = JSON.parse(p.body); return q.description.startsWith(`arcrun-release-mail|tag=${PROD_TAG}|`) && q.email_address === 'support@arcrun.dev' && q.subscriber_filter[0].all[0].ids[0] === 26143392; })());

// ── judge：搶位與收件條件 ──
const sent = JSON.parse(P({}).body);
const claim = (id, filter = sent.subscriber_filter) => JSON.stringify({ broadcast: { id, subscriber_filter: filter } });
const J = (o) => run('judge', { day: '2026-12-17', now_iso: NOW, ...o });
const ours = { id: 200, status: 'draft', created_at: '2026-12-17T12:00:00Z', description: sent.description };
r = J({ claim_body: claim(200), list_body: mk([ours]) });
t('judge：我是同日最早的一封、收件條件對 ⇒ go，send_at 約兩分鐘後', r.route === 'go' && r.broadcast_id === '200' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.send_at) && new Date(r.send_at).getTime() > Date.now(), JSON.stringify(r));
r = J({ claim_body: claim(200), list_body: mk([ours, { ...ours, id: 199, created_at: '2026-12-17T11:59:59Z' }]) });
t('judge：同日有更早的一封 ⇒ drop lost_claim（刪我的草稿）', r.route === 'drop' && r.reason === 'lost_claim');
r = J({ claim_body: claim(200), list_body: mk([ours, { ...ours, id: 201, created_at: '2026-12-17T12:00:01Z' }]) });
t('judge：對手比我晚 ⇒ 我贏', r.route === 'go');
r = J({ claim_body: claim(200, [{ all: [{ type: 'tag', ids: [26143392] }] }]), list_body: mk([ours]) });
t('judge：草稿的收件條件是別的標籤 ⇒ drop filter_mismatch，不寄', r.route === 'drop' && r.reason === 'filter_mismatch');
r = J({ claim_body: claim(200, [{ all: [{ type: 'tag', ids: [26143390, 26143392] }] }]), list_body: mk([ours]) });
t('judge：收件條件多帶一個標籤 ⇒ drop', r.route === 'drop');
r = J({ claim_body: JSON.stringify({ broadcast: { id: 200 } }), list_body: mk([ours]) });
t('judge：回應沒有 subscriber_filter（驗不了）⇒ drop，不寄', r.route === 'drop');
r = J({ claim_body: claim(200, null), list_body: mk([ours]) });
t('judge：收件條件是 null（寄給全部人）⇒ drop', r.route === 'drop' && r.reason === 'filter_mismatch');
t('judge：建草稿失敗 ⇒ fail；清單讀不到 ⇒ drop', J({ claim_body: '', claim_err: 'HTTP 422', list_body: mk([]) }).route === 'fail' && J({ claim_body: claim(200), list_body: 'x' }).route === 'drop');

// ── done_* ──
const FL = [{ all: [{ type: 'tag', ids: [26143390] }] }];
const sc = JSON.stringify({ broadcast: { id: 200, status: 'scheduled', send_at: '2026-12-17T12:02:00Z', email_address: 'support@arcrun.dev', subscriber_filter: FL } });
t('judge：排程請求帶 send_at＋寄件人＋收件標籤（Kit 只帶 send_at 會把寄件人重設）', (() => { const q = JSON.parse(J({ claim_body: claim(200), list_body: mk([ours]) }).sched_body); return q.email_address === 'support@arcrun.dev' && JSON.stringify(q.subscriber_filter) === JSON.stringify(FL) && !!q.send_at; })());
t('done_sent：排程後寄件人被改掉 ⇒ ok:false scheduled_but_wrong', (r = run('done_sent', { body: JSON.stringify({ broadcast: { id: 200, status: 'scheduled', send_at: 'x', email_address: 'leo@uncle6.me', subscriber_filter: FL } }) })).ok === false && r.action === 'scheduled_but_wrong');
t('done_sent：排程後收件條件被改掉 ⇒ ok:false', run('done_sent', { body: JSON.stringify({ broadcast: { id: 200, status: 'scheduled', send_at: 'x', email_address: 'support@arcrun.dev', subscriber_filter: [{ all: [{ type: 'tag', ids: [26143392] }] }] } }) }).ok === false);
t('done_sent：回 scheduled ⇒ ok', (r = run('done_sent', { body: sc, versions: '1.4.447', broadcast_id: '200' })).ok === true && r.action === 'scheduled');
t('done_sent：回 draft（沒排成）⇒ ok:false', run('done_sent', { body: JSON.stringify({ broadcast: { id: 200, status: 'draft', send_at: null } }), err: '' }).ok === false);
t('done_skip：skip ⇒ ok:true；fail ⇒ ok:false；lost_claim ⇒ ok:true；filter_mismatch ⇒ ok:false', run('done_skip', { plan_route: 'skip', plan_reason: 'no_new_version' }).ok === true && run('done_skip', { plan_route: 'fail', plan_reason: 'x' }).ok === false && run('done_skip', { plan_route: 'send', judge_route: 'drop', judge_reason: 'lost_claim' }).ok === true && run('done_skip', { plan_route: 'send', judge_route: 'drop', judge_reason: 'filter_mismatch' }).ok === false);
// ── 備援：GitHub 讀不到 ⇒ 改讀 CHANGELOG.md ──
const CL = '# 版本說明\n\n> 前言\n\n## 1.4.447（2026-12-14）\n\n' + body1.split('\n### 版本對應')[0] + '\n## 1.4.446（2026-12-14）\n\n' + body2.split('\n### 版本對應')[0] + '\n## 1.4.100（2026-11-01）\n\n- **這版完成：很舊的一版**\n';
r = P({ gh_body: '{"message":"rate limit"}', gh_err: 'HTTP 403', alt_body: CL, since: '2026-12-13T00:00:00Z' });
t('備援：GitHub 403 ⇒ 改用 CHANGELOG，照樣合併、拿掉票號', r.route === 'send' && r.source === 'changelog' && r.versions === '1.4.446,1.4.447' && !/#\d+/.test(JSON.parse(r.body).content), JSON.stringify(r).slice(0, 200));
t('備援：兩邊都讀不到 ⇒ fail，不寄', P({ gh_body: '', gh_err: 'HTTP 403', alt_body: '', alt_err: 'HTTP 500' }).route === 'fail');
t('備援：已有記號時用版本比較（不看日期）', P({ kit_body: mk([mark(TEST_TAG, '1.4.446', '2026-12-16')]), gh_body: '', alt_body: CL }).versions === '1.4.447');
t('GitHub 正常時 source=github', P({}).source === 'github');
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
