/**
 * ledger-landing.mjs — 出貨前一定先看遠端帳本、版號不得小於線上版；落帳推 main 交主 CC（inkstone/arcrun-rag#396）
 *
 * 病（2026-11-27 兩次，1.4.314／1.4.318）：落帳 commit（release-state／release-ledger／ship-report）
 * 只留在出貨機的本機 main，沒人推上去；遠端 main 的 release-state 停在舊號。
 * 下一條線從舊帳算版號，撞號；預演算出 1.4.315 而線上已是 1.4.318，同版號查核卻照樣放行。
 * 根：出貨線「只本機 commit、不 push」，算版號時讀的又是本機 worktree，沒先取遠端。
 *
 * 這支做兩件事（純函式，測試不碰網路）：
 *   ① 出貨前：比遠端 main 的 release-state／ledger 與本機，本機落後 ⇒ 明確停下、說清楚落後哪幾版。
 *   ② 版號算出來後：比線上 stage 版號，算出的比線上小 ⇒ 擋（帳本落後，不是新版）。
 * 出貨後的落帳 commit **不由出貨線推 main**（總監 12-10 裁決；雲端分類器也會擋程式自己推 main）：
 *   ship.mjs 結束時印出落帳 sha 與 push-main 那一行，主 CC 審過再併。
 */

/** '1.4.318' → [1,4,318]；看不懂回 null。 */
export function parseRelease(v) {
  const m = String(v || '').replace(/^[vV]/, '').match(/^(\d+)\.(\d+)\.(\d+)$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 比兩個版號：<0 a 較舊、0 相同、>0 a 較新；任一看不懂回 null。 */
export function cmpRelease(a, b) {
  const x = parseRelease(a); const y = parseRelease(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** 帳本裡比 `than` 新的版號（由舊到新）。 */
export function releasesNewerThan(ledgerReleases, than) {
  return Object.keys(ledgerReleases || {})
    .filter((r) => { const c = cmpRelease(r, than); return c !== null && c > 0; })
    .sort((a, b) => cmpRelease(a, b));
}

/**
 * 出貨前：本機帳有沒有落後遠端 main（或落後線上 stage）。
 * @returns {{ok:boolean, message:string, behind:string[]}}
 */
export function checkLedgerNotBehind({ local, remote, localLedger, remoteLedger, live }) {
  const localRel = local && local.release;
  const problems = [];
  let behind = [];
  if (remote && remote.release && localRel) {
    const c = cmpRelease(localRel, remote.release);
    if (c !== null && c < 0) {
      const have = new Set(Object.keys((localLedger && localLedger.releases) || {}));
      behind = releasesNewerThan(remoteLedger && remoteLedger.releases, localRel).filter((r) => !have.has(r));
      problems.push(`本機 installer/release-state.json 記的是 ${localRel}，遠端 main 已經是 ${remote.release}` +
        (behind.length ? `（本機帳本少了 ${behind.join('、')}）` : ''));
    }
  }
  if (live && live.known && live.version && localRel) {
    const c = cmpRelease(localRel, live.version);
    if (c !== null && c < 0) problems.push(`線上 stage 現況是 ${live.version}，本機帳只到 ${localRel}`);
  }
  if (problems.length) {
    return { ok: false, behind, message:
      `出貨帳本落後，停下不出貨（不會用舊號算版本）：\n` +
      problems.map((p) => `     • ${p}`).join('\n') + '\n' +
      `     → 先把 main 取到最新（git fetch origin main 後 rebase／pull），帳本對上再重跑；不要手改 release-state。` };
  }
  const how = remote && remote.release ? `遠端 main ${remote.release}` : '遠端帳沒取到';
  return { ok: true, behind: [], message: `帳本查核通過：本機 ${localRel || '(無)'}；${how}${live && live.known ? `；線上 stage ${live.version}` : ''}` };
}

/**
 * 算出的版號不得小於線上版（比線上舊 ＝ 帳本落後，不是新版）。
 * 同號但內容不同由 same-version-gate 既有關卡擋；同號同內容是合法重出，不在這裡擋。
 * @returns {{ok:boolean, message:string}}
 */
export function checkNotOlderThanLive({ release, live, ledger }) {
  if (!live || !live.known || !live.version) return { ok: true, message: '線上版號沒查到，略過「不得小於線上版」' };
  const c = cmpRelease(release, live.version);
  if (c === null || c >= 0) return { ok: true, message: `版號 ${release} ≥ 線上 ${live.version}` };
  const r = parseRelease(release); const l = parseRelease(live.version);
  const unrecorded = [];
  if (r && l && r[0] === l[0] && r[1] === l[1]) {
    for (let n = r[2] + 1; n <= l[2] && unrecorded.length < 50; n++) {
      const v = `${l[0]}.${l[1]}.${n}`;
      if (!(ledger && ledger.releases && ledger.releases[v])) unrecorded.push(v);
    }
  }
  return { ok: false, message:
    `算出的版號 ${release} 比線上 stage 的 ${live.version} 還小——帳本落後，不是新版。\n` +
    `     本機出貨紀錄沒有這幾版：${unrecorded.length ? unrecorded.join('、') : '（逐版查不出，請對照遠端 main）'}\n` +
    `     → 先把 main 取到最新（含最近幾班的落帳 commit）再出；不要用這個號碼出貨。` };
}

