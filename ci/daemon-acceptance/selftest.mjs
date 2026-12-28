#!/usr/bin/env node
// selftest.mjs：證明這道關卡真的會擋（arcrun-rag#499）。用假雲端跑真的小幫手，不是驗收，也換不到放行。
//
//   node ci/daemon-acceptance/selftest.mjs --bad <0.18.146 的 collector> --good <0.18.147 之後的 collector>
//
// --bad 要用 12-13 之後、修好之前的原始碼編（go build ./collector/cmd/collector），它的預設設定不產卡，必須被擋。
// 直接給 App 的執行檔（要加 --collector 才會當引擎）就再帶 --app-binary。
import { accept } from './run.mjs';
import { startFakeCloud } from './fake-cloud.mjs';

const argv = process.argv.slice(2), opt = (k) => argv[argv.indexOf(k) + 1];
if (!argv.includes('--bad') || !argv.includes('--good')) { console.error('用法：selftest.mjs --bad <collector> --good <collector>'); process.exit(2); }
const BAD = opt('--bad'), GOOD = opt('--good'), args = argv.includes('--app-binary') ? ['--collector'] : [];
const acc = { namespace: 'selftest', kbdb_key: 'selftest-key', email: 'selftest@example.invalid', instance_name: 'selftest' };

// [名稱, 執行檔, 雲端怎麼壞, 改設定, 應該停在哪一項（null＝要過）, 應該跑幾次]
const CASES = [
  ['修好的版本、預設設定', GOOD, '', null, null, 1],
  ['12-13 之後的壞版本、預設設定（反例）', BAD, '', null, '本機有 md 卡', 1],
  ['雲端沒收到卡，只剩原文段落', GOOD, 'drop-cards', null, '雲端讀得回每一張', 1],
  ['雲端的卡都已下架', GOOD, 'stale', null, '雲端讀得回每一張', 1],
  ['雲端的卡內容不同', GOOD, 'wrong-content', null, '雲端和本機是同一張', 1],
  ['模型寫的摘要沒有用到原文', GOOD, 'vague-model', null, '摘要和重點用到原文的數字', 2],
  ['壞版本，設定偷加 narrative_route（以前測試的做法）', BAD, '', (c) => { c.narrative_route = 'cards'; }, '設定是用戶的預設值', 1],
];

const lines = await Promise.all(CASES.map(async ([name, exe, tamper, tamperConfig, stopAt, runs]) => {
  const cloud = await startFakeCloud({ pages: [], anchors: [], tamper });
  try {
    const r = await accept({ exe, args, url: cloud.url, acc, timeoutMs: 22000, tamperConfig, onPdf: (m) => { cloud.pages = m.pageTexts; cloud.anchors = m.anchors; } });
    const stopped = r.attempts.at(-1).checks.filter((c) => !c.ok);
    const right = r.attempts.length === runs && (stopAt ? !r.ok && stopped.some((c) => c.id.startsWith(stopAt)) : r.ok);
    return { right, text: `${right ? '✅' : '❌'} ${name} → ${r.ok ? '過' : '擋下'}（跑 ${r.attempts.length} 次）${stopped.map((c) => `\n      ${c.id}：${c.fact}`).join('')}` };
  } finally { cloud.close(); }
}));
for (const l of lines) console.log(l.text);
const wrong = lines.filter((l) => !l.right).length;
console.log(wrong ? `\n❌ ${wrong} 種和預期不同` : `\n✅ ${lines.length} 種都和預期相同`);
process.exit(wrong ? 1 : 0);