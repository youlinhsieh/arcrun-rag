import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanText, checkBehavior, runGate, REPO_ROOT } from './no-public-exe-gate.mjs';

const STORE = 'https://apps.microsoft.com/detail/9pd1jj81fq5p';
const good = (env, d) => (env && env.DIST && env.DIST_BASE ? d : { ...d, downloads: { ...d.downloads, win: STORE } });

test('行為：正常實作通過', () => assert.deepEqual(checkBehavior({ publicDaemon: good, MS_STORE_WIN_URL: STORE }), []));
test('行為：prod 還給 exe → 紅', () => {
  const p = checkBehavior({ publicDaemon: (e, d) => d, MS_STORE_WIN_URL: STORE });
  assert.ok(p.some((x) => x.includes('還是檔案')));
});
test('行為：stage 的 exe 被改掉 → 紅', () => {
  const p = checkBehavior({ publicDaemon: (e, d) => ({ ...d, downloads: { ...d.downloads, win: STORE } }), MS_STORE_WIN_URL: STORE });
  assert.ok(p.some((x) => x.includes('stage')));
});
test('文字：髒的檔案被抓、乾淨與 exe-ok 豁免放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exegate-'));
  const dirty = join(dir, 'a.md'); const clean = join(dir, 'b.md'); const ok = join(dir, 'c.md');
  writeFileSync(dirty, '請下載 arcrun-tray.exe\n點「仍要執行」\n');
  writeFileSync(clean, '到 Microsoft Store 安裝\n');
  writeFileSync(ok, '舊版說明 .exe exe-ok\n');
  const hits = scanText([dirty, clean, ok], dir);
  assert.equal(hits.length, 2);
  assert.ok(hits.every((h) => h.file === 'a.md'));
});
test('整合：本 repo 現況全綠，且確實掃到檔案', async () => {
  const r = await runGate(REPO_ROOT);
  assert.ok(r.ok, JSON.stringify(r.sections.filter((s) => !s.ok)));
  assert.ok(/掃 [1-9]\d* 檔/.test(r.sections[1].name));
});
