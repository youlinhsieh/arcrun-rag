#!/usr/bin/env node
// 把 AHub 範本編出來的收件路由，改成「現行引擎收得進來」的版本（inkstone/arcrun-rag#462）。
//
// 為什麼要改（2026-12-17 youlin stage 實測，引擎 1.4.448 起）：
//   · 範本編出的收件路由沒宣告 caller，引擎因為圖用了 credential 而回 anonymous_not_allowed；
//   · 宣告 caller 之後，信封的 `token` 欄會被引擎當「呼叫者憑證」去驗，收件金鑰放在那裡一律被擋
//     （token_not_accepted／unknown_token）。
//   ⇒ 這支把圖改成：宣告 `caller: true`（公開，身分仍由 prep 比對 credential 中心那一條金鑰），
//     並讓金鑰改走信封的 `ikey` 欄（prep 讀 `input.ikey || input.token`，舊引擎仍可用 token）。
// 範本本身在 inkstone/Arcrun 的 workflows/ahub（不在本 repo）；這裡只改編出來的 JSON，不改範本。
//
// 用法：
//   echo '{"sources":[{"source":"arcrun_support","repo":"inkstone/arcrun-rag","label":"user"}]}' > /tmp/s.json
//   AHUB_INTAKE_SOURCES=/tmp/s.json AHUB_OUT_DIR=/tmp/ahub-out node <Arcrun>/workflows/ahub/build.mjs
//   node make-intake-workflow.mjs /tmp/ahub-out/ahub.app.json arcrun_support > intake-arcrun_support.json
// 輸出的 JSON 就是 POST <cypher>/webhooks/named 的 body（{name, description, graph}）。
import { readFileSync } from 'node:fs';

const [, , appJson, source] = process.argv;
if (!appJson || !/^[a-z0-9_]{1,40}$/.test(source || '')) {
  console.error('用法：node make-intake-workflow.mjs <ahub.app.json> <source>');
  process.exit(2);
}
const app = JSON.parse(readFileSync(appJson, 'utf8'));
const w = (app.workflows || []).find((x) => x.name === 'intake_' + source);
if (!w) { console.error(`ahub.app.json 裡沒有 intake_${source}（先用 AHUB_INTAKE_SOURCES 編一份）`); process.exit(1); }

const g = w.graph;
const prep = g.nodes.find((n) => n.id === 'prep');
const NEEDLE = 'safeEq(input.token, input.expected)';
if (!prep || !prep.data.code.includes(NEEDLE)) { console.error('prep 節點的金鑰比對寫法跟預期不同，範本變了，這支要跟著改。'); process.exit(1); }
prep.data.code = prep.data.code.replace(NEEDLE, 'safeEq(input.ikey || input.token, input.expected)');
prep.data.input.ikey = '{{input.ikey}}';
const { id, name, ...rest } = g;
console.log(JSON.stringify({ name, description: w.description, graph: { id, name, caller: true, ...rest } }));
