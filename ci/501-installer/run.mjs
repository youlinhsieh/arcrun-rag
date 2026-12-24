// 小幫手安裝檔本身在真的 Windows（x64 與 ARM）上：靜默安裝 → 確認裝好、裝的是這台原生架構 → 打開 → 用預設設定從零做出知識卡（假雲端＋假模型）。
// 用法：node ci/501-installer/run.mjs <安裝檔> [--expect-fail]
// --expect-fail：反向對照，只用來證明「這個測法抓得到 leo 看到的錯」（amd64 單架構安裝檔在 ARM 版 Windows 應該裝不起來）。
import { accept } from '../daemon-acceptance/run.mjs';
import { startFakeCloud } from '../daemon-acceptance/fake-cloud.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, openSync, readSync, closeSync } from 'node:fs';
const setup = process.argv[2], expectFail = process.argv.includes('--expect-fail');
if (!setup) { console.error('用法：run.mjs <安裝檔> [--expect-fail]'); process.exit(2); }
const ps = (c) => spawnSync('powershell', ['-NoProfile', '-Command', c], { encoding: 'utf8' }).stdout.trim();
const machine = (f) => { const fd = openSync(f, 'r'), b = Buffer.alloc(4096); readSync(fd, b, 0, 4096, 0); closeSync(fd); const m = b.readUInt16LE(b.readUInt32LE(0x3c) + 4); return m === 0x8664 ? 'amd64' : m === 0xaa64 ? 'arm64' : '0x' + m.toString(16); };
const osArch = ps('[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture').toLowerCase();
console.log(`安裝檔：${setup}\n這台 Windows：${osArch}`);
const r = spawnSync(setup, ['/S'], { timeout: 300000 });
const found = ps("Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Arcrun*' } | Select-Object -First 1 -ExpandProperty DisplayIcon").replace(/^"|"$/g, '');
const installed = r.status === 0 && !!found && existsSync(found);
console.log(`靜默安裝：結束碼 ${r.status}，${installed ? `裝在 ${found}（${machine(found)}）` : '沒有裝起來'}`);
if (expectFail) { console.log(installed ? '❌ 反向對照：本來該裝不起來，卻裝起來了（這個測法抓不到問題）' : '✅ 反向對照：裝不起來，與 leo 看到的一致'); process.exit(installed ? 1 : 0); }
let ok = installed;
if (installed) {
  const want = osArch.includes('arm') ? 'arm64' : 'amd64', got = machine(found);
  console.log(`${got === want ? 'PASS' : 'FAIL'}　裝出來的是這台原生架構：要 ${want}，實際 ${got}`); ok = ok && got === want;
  const v = spawnSync(found, ['--collector', '--version'], { encoding: 'utf8' });
  console.log(`--collector --version：${(v.stdout || '').trim() || '(空)'}（結束碼 ${v.status}）`);
  const acc = { namespace: 'win501', kbdb_key: 'win501-key', email: 'win501@example.invalid', instance_name: 'win501' };
  const cloud = await startFakeCloud({ pages: [], anchors: [], tamper: '' });
  try {
    const a = await accept({ exe: found, args: ['--collector'], url: cloud.url, acc, timeoutMs: 180000, onPdf: (m) => { cloud.pages = m.pageTexts; cloud.anchors = m.anchors; } });
    ok = ok && a.ok;
    for (const t of a.attempts) { console.log(`\n第 ${a.attempts.indexOf(t) + 1} 次，${t.seconds ?? '?'} 秒`); for (const c of t.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}　${c.id}：${c.fact}`); }
  } finally { cloud.close(); }
}
console.log(ok ? '\n✅ 全部通過' : '\n❌ 有項目沒過');
process.exit(ok ? 0 : 1);
