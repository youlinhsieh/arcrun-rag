// inkstone/arcrun-rag#494：線上畫面包已是這一版內嵌畫面的後繼 ⇒ 維持線上（臨時 git repo 演練）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { liveSupersedesEmbedded } from './portal-pack-sync.mjs';

const OLD = 'aaaaaaa1'.repeat(8);
const NEW = 'bbbbbbb2'.repeat(8);
const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

function repoWith() {
  const repo = mkdtempSync(join(tmpdir(), 'pps494-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  const commit = (name) => { writeFileSync(join(repo, name), name); git(repo, 'add', name); git(repo, 'commit', '-q', '-m', name); return git(repo, 'rev-parse', 'HEAD'); };
  const base = commit('base');      // prod 引擎的來源（畫面 OLD）
  const later = commit('later');    // 後來另簽另上架的畫面包來源（畫面 NEW）
  git(repo, 'checkout', '-q', '-b', 'solo', base);
  const solo = commit('solo');      // 單獨班：base 只疊一件，畫面仍是 OLD
  return { repo, base, later, solo };
}

test('線上畫面包的來源是這版畫面那一包來源的後代 ⇒ 判後繼，維持線上', () => {
  const { repo, base, later } = repoWith();
  const ledger = { entries: [
    { kind: 'portal', version: '2026.12.19-aaaaaaa', ui_fingerprint: OLD, source_commit: base },
    { kind: 'portal', version: '2026.12.23-bbbbbbb', ui_fingerprint: NEW, source_commit: later },
  ] };
  const live = { version: '2026.12.23-bbbbbbb', ui_fingerprint: NEW };
  const r = liveSupersedesEmbedded({ repo, live, uiFingerprint: OLD, ledger });
  assert.ok(r);
  assert.equal(r.embeddedPack, '2026.12.19-aaaaaaa');
  assert.equal(r.liveSource, later);
});

test('帳本沒有這版畫面的那一包 ⇒ 不判後繼（照舊擋或上架）', () => {
  const { repo, later } = repoWith();
  const ledger = { entries: [{ kind: 'portal', version: '2026.12.23-bbbbbbb', ui_fingerprint: NEW, source_commit: later }] };
  assert.equal(liveSupersedesEmbedded({ repo, live: { version: '2026.12.23-bbbbbbb' }, uiFingerprint: OLD, ledger }), null);
});

test('這版畫面那一包的來源不是線上來源的祖先（線上反而比較舊）⇒ 不判後繼', () => {
  const { repo, base, solo } = repoWith();
  const ledger = { entries: [
    { kind: 'portal', version: '2026.12.19-aaaaaaa', ui_fingerprint: OLD, source_commit: base },
    { kind: 'portal', version: '2026.12.24-ccccccc', ui_fingerprint: NEW, source_commit: solo },
  ] };
  // 線上是 OLD 那包（base），這版畫面是 NEW（solo）：solo 不是 base 的祖先
  assert.equal(liveSupersedesEmbedded({ repo, live: { version: '2026.12.19-aaaaaaa' }, uiFingerprint: NEW, ledger }), null);
});

test('線上指標查不到來源 ⇒ 不判後繼', () => {
  const { repo, base } = repoWith();
  const ledger = { entries: [{ kind: 'portal', version: '2026.12.19-aaaaaaa', ui_fingerprint: OLD, source_commit: base }] };
  assert.equal(liveSupersedesEmbedded({ repo, live: { version: 'unknown' }, uiFingerprint: OLD, ledger }), null);
  assert.equal(liveSupersedesEmbedded({ repo, live: null, uiFingerprint: OLD, ledger }), null);
});
