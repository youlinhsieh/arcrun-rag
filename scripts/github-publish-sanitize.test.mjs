/**
 * github-publish-sanitize.test.mjs — 回歸測試：README 脫鉤過的歷史，必須被新閘擋下來。
 *
 * ── 為什麼要有這支（2026-08-11，D65／Leo/arcrun-rag#73）──────────────────────
 * D65 的實證是拿「公開鏡像每一次快照」手動 grep 出來的（見 arcrun-rag#73 票內文與
 * 頂層 decisions-summary.md D65）：
 *   68160cd（1.4.33 出貨）的 README 完全沒提 install.arcrun.dev——
 *     教的是唯一路徑「git clone＋貼給 AI」，產品其實已經有一鍵安裝器好幾版了。
 *   現在（main／`.github-public` HEAD）的 README 有。
 * 手動 grep 證明不了「以後這件事會被機器擋下來」——這支就是把那次手動查證換成
 * 一支可重複執行的閘：把歷史上那份已知脫鉤的 README 餵給 sanitize.py，斷言它必須斷；
 * 把現在這份餵給它，斷言它必須過。**不接受「我測過了」，這支自己就是那份實測**。
 *
 * 跑法：node --test scripts/github-publish-sanitize.test.mjs
 * （會 spawn python3 與 git；只讀 `.github-public`（本機公開鏡像的乾淨歷史）與臨時目錄，
 *  不碰網路、不寫回任何 repo、不需要任何 GitHub 憑證）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..');
const SANITIZE = join(HERE, 'github-publish-sanitize.py');
const MIRROR_DIR = join(REPO_ROOT, '.github-public');

/** 從 `.github-public`（公開鏡像的乾淨歷史）取某個 commit 的 README.md 原文。 */
function readmeAt(ref) {
  return execFileSync('git', ['-C', MIRROR_DIR, 'show', `${ref}:README.md`], { encoding: 'utf8' });
}

/** 把一份 README 內容放進一個新的臨時匯出樹，跑 sanitize.py，回傳 {status, stderr}。 */
function runSanitizeOnReadme(readmeText) {
  const dir = mkdtempSync(join(tmpdir(), 'sanitize-test-'));
  try {
    writeFileSync(join(dir, 'README.md'), readmeText);
    execFileSync('python3', [SANITIZE, dir], { encoding: 'utf8' });
    return { status: 0, stderr: '' };
  } catch (e) {
    return { status: e.status, stderr: String(e.stderr || '') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('🔴 68160cd（1.4.33 出貨那份 README，完全沒提 install.arcrun.dev）⇒ 新閘必須斷', () => {
  const text = readmeAt('68160cd');
  assert.ok(!text.includes('install.arcrun.dev'),
    '前提不成立：這份歷史 README 應該沒有這個字串，否則測資選錯了 commit');
  const r = runSanitizeOnReadme(text);
  assert.notEqual(r.status, 0, `期望非零退出（斷），實際 status=${r.status}\nstderr:\n${r.stderr}`);
  assert.ok(r.stderr.includes('install.arcrun.dev'),
    `錯誤訊息要點出缺的是什麼，不能只是 exit code。實際 stderr:\n${r.stderr}`);
});

test('現在的 README（main／`.github-public` HEAD）⇒ 新閘必須過', () => {
  const text = readmeAt('HEAD');
  assert.ok(text.includes('install.arcrun.dev'),
    '前提不成立：現在的 README 應該已經有這個字串（c9ad225／662e26c 補上的那條主線）');
  const r = runSanitizeOnReadme(text);
  assert.equal(r.status, 0, `期望通過，實際 status=${r.status}\nstderr:\n${r.stderr}`);
});

test('規則本身，不是巧合命中舊 commit：任何缺 install.arcrun.dev 的 README 都要斷', () => {
  const r = runSanitizeOnReadme('# 隨便一份 README\n\n這份文字完全沒提怎麼裝。\n');
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('install.arcrun.dev'));
});

test('README.md 本身不存在 ⇒ 也要斷（使用者第一入口不能沒有，不是「找不到就跳過」）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sanitize-test-'));
  try {
    execFileSync('python3', [SANITIZE, dir], { encoding: 'utf8' });
    assert.fail('應該要斷卻沒斷');
  } catch (e) {
    assert.notEqual(e.status, 0);
    assert.ok(String(e.stderr).includes('README.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('既有的「已退場示範站」禁止規則沒被動到（回歸，不是本次新增）', () => {
  const r = runSanitizeOnReadme('# README\n\n試玩站在 https://rag-demo.arcrun.dev 等你來——install.arcrun.dev 也有提到。\n');
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('rag-demo.arcrun.dev'), r.stderr);
});

test('🔴 #234：叫讀者 clone Cloudflare Artifacts（私有）⇒ 擋；指公開鏡像 ⇒ 過', () => {
  const run = (doc) => {
    const dir = mkdtempSync(join(tmpdir(), 'sanitize-artifacts-'));
    try {
      writeFileSync(join(dir, 'README.md'), '一鍵安裝：install.arcrun.dev\n');
      writeFileSync(join(dir, 'guide.txt'), doc);
      execFileSync('python3', [SANITIZE, dir], { encoding: 'utf8' });
      return { status: 0, stderr: '' };
    } catch (e) {
      return { status: e.status, stderr: String(e.stderr || '') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const bad = run('git clone https://abc123.artifacts.cloudflare.net/git/InkStoneCo/arcrun-rag.git\n');
  assert.notEqual(bad.status, 0);
  assert.ok(bad.stderr.includes('Cloudflare Artifacts'), bad.stderr);
  const good = run('git clone https://github.com/youlinhsieh/arcrun-rag.git\n');
  assert.equal(good.status, 0, good.stderr);
});
