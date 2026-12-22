/**
 * store-msix-gate.mjs — 每次小幫手換版出貨，exe 與 Store 版 msix 要同一版號（inkstone/arcrun-collector#2、#4）。
 *
 * leo 2026-12-19 22:26：「這次以後兩版同步……每次出貨都有 2 版，所以版本應該是一致的」。
 * 由來：橋接版 exe 0.18.141 把用戶導去 Microsoft Store，Store 上架的卻還是 0.18.126（那幾班沒人打 msix，
 * daemon-sync 把 msix 當選配檔，少了照樣全綠）。
 *
 * 查三件事，任一不符就丟錯（不跳過、不降級成警告）：
 *   ① 本 repo 某個 worktree 的 `collector/cmd/arcrun-app/dist/` 有 `Arcrun-<版>.msix`（正式通道那一份）
 *   ② 它的 AppxManifest Identity Version ＝ `<版>.0`，裡面的 Arcrun.exe 帶同一個版號
 *   ③ 這次要出的 `Arcrun-win-<版>.exe` 帶同一個版號
 * 出正式版另加：installer/store-submissions.json 記著這個版號的送審簽核單（送審本身要 leo 簽，出貨線不送）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDaemonDist } from './daemon-dist.mjs';

export const SUBMISSIONS_REL = 'installer/store-submissions.json';
const MSIX_DIST_REL = join('collector', 'cmd', 'arcrun-app', 'dist');

const unzipEntry = (zip, entry) => execFileSync('unzip', ['-p', zip, entry], { maxBuffer: 512 * 1024 * 1024 });

export function requireStoreMsix({ repoRoot, version, exeDir, requireSubmission, worktrees = null }) {
  const bare = String(version).replace(/^v/, '');
  const name = `Arcrun-${version}.msix`;
  const found = resolveDaemonDist({ repoRoot, distRel: MSIX_DIST_REL, requiredFiles: [name], worktrees });
  if (!found.dir) {
    throw new Error(
      `小幫手 ${version} 沒有同版號的 Store 版安裝檔 ${name}——exe 與 msix 要同一版號才准出貨。\n` +
      found.tried.map((d) => `       • ${d}`).join('\n') + '\n' +
      `     → VERSION=${version} bash collector/cmd/arcrun-app/build-msix.sh`);
  }
  const msix = join(found.dir, name);
  const manifest = unzipEntry(msix, 'AppxManifest.xml').toString('utf8');
  const got = (manifest.match(/<Identity\b[^>]*\bVersion="([^"]+)"/) || [])[1];
  if (got !== `${bare}.0`) {
    throw new Error(`${name} 裡面宣告的版號是 ${got || '(讀不到)'}，這次出的小幫手是 ${version}（應為 ${bare}.0）——版號不一致，擋下。`);
  }
  if (!unzipEntry(msix, 'Arcrun.exe').includes(bare)) {
    throw new Error(`${name} 裡的 Arcrun.exe 找不到版號 ${bare}——像是拿舊的執行檔打包的，擋下。`);
  }
  const exe = join(exeDir, `Arcrun-win-${version}.exe`);
  if (!existsSync(exe) || !readFileSync(exe).includes(bare)) {
    throw new Error(`Arcrun-win-${version}.exe 不存在或不帶版號 ${bare}——exe 與 msix 版號不一致，擋下。`);
  }
  let submission = null;
  if (requireSubmission) {
    const p = join(repoRoot, SUBMISSIONS_REL);
    submission = existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')).versions || {})[bare] : null;
    if (!submission || !String(submission.signoff || '').trim()) {
      throw new Error(
        `小幫手 ${version} 的 Store 版還沒開送審簽核——正式版每一班的 msix 都要送 Store。\n` +
        `     → 照 inkstone/arcrun-collector#2 開簽核單，再把單號寫進 ${SUBMISSIONS_REL}：\n` +
        `       { "versions": { "${bare}": { "signoff": "inkstone/arcrun-collector#<票> 第 <N> 則" } } }`);
    }
  }
  return { msix, signoff: submission ? submission.signoff : null };
}
