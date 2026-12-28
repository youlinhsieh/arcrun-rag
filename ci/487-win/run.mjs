// 小幫手 0.18.152 在真的 Windows 上：開得起來、用預設設定從零做出知識卡（假雲端＋假模型，不碰任何真服務、不用任何金鑰）。
// 用法：node ci/487-win/run.mjs <小幫手執行檔>
import { accept } from '../daemon-acceptance/run.mjs';
import { startFakeCloud } from '../daemon-acceptance/fake-cloud.mjs';
import { spawnSync } from 'node:child_process';
const exe = process.argv[2];
if (!exe) { console.error('用法：run.mjs <執行檔>'); process.exit(2); }
const v = spawnSync(exe, ['--version'], { encoding: 'utf8' });
console.log(`執行檔：${exe}\n--version：${(v.stdout || '').trim() || '(空)'}（結束碼 ${v.status}）\n系統：${process.platform} ${process.arch}`);
const acc = { namespace: 'win487', kbdb_key: 'win487-key', email: 'win487@example.invalid', instance_name: 'win487' };
const cloud = await startFakeCloud({ pages: [], anchors: [], tamper: '' });
let ok = false;
try {
  const r = await accept({ exe, args: [], url: cloud.url, acc, timeoutMs: 120000, onPdf: (m) => { cloud.pages = m.pageTexts; cloud.anchors = m.anchors; } });
  ok = r.ok;
  for (const a of r.attempts) { console.log(`\n第 ${r.attempts.indexOf(a) + 1} 次，${a.seconds ?? '?'} 秒`); for (const c of a.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}　${c.id}：${c.fact}`); }
} finally { cloud.close(); }
console.log(ok ? '\n✅ 全部通過' : '\n❌ 有項目沒過');
process.exit(ok ? 0 : 1);
