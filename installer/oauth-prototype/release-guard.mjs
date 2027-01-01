/**
 * release-guard.mjs — 「這一次要把實例換成哪一版，准不准」的判準，整個系統只准有這一份。
 *
 * ── 為什麼有這支（inkstone/Arcrun#898，2026-12-31 正式站事故）──────────────────
 * 正式站實例是救援版 1.4.502，公開釘點是 1.4.498。使用者（或 AI）在 Portal 按「更新」，
 * 安裝器**永遠裝官方釘點**，全程沒有任何版本比較 ⇒ 正式站被降成舊公開版。
 * 之後回復舊 Worker 版本，又帶回已被輪替刪掉的 CF_SECRETS_API_TOKEN ⇒ 金鑰中心寫入全部 Authentication error。
 * 「不要降版」過去只長在 `acr update`（cli 的 downgradeVerdict）一條路上；
 * 最常被按的那顆按鈕（Portal → 安裝器 /api/instance/update）沒有。
 *
 * ── 誰引用它（判準只在這裡，呼叫端不准自己寫比較）──────────────────────────────
 *   · 安裝器：每一條會換版的路（更新、背景準備、接力、安裝頁重裝）都在 runInstallSteps 取得 manifest 後呼叫 `decideRelease`
 *   · `POST /api/release-guard`：把同一個判準開給 Portal 更新中心、cli、雲端出貨正門（只回判定，不做任何動作）
 *   · Portal 更新中心「要不要顯示更新按鈕」：`offerUpdate`
 *
 * ── 判準 ────────────────────────────────────────────────────────────────────
 *   唯一一種判定（一般更新，含 AI、含 Portal 按鈕、含安裝頁重裝、含出貨正門）
 *     目標 <  現況 → 拒（downgrade_blocked）。沒有任何旗標、參數、環境變數可以放行；要退回舊內容只能用更高的版號重新上架。
 *     目標 == 現況 → 放行，只能是「補完沒換完的」或「收斂同版」（same）。
 *     目標 >  現況 → 放行（upgrade）。
 *     現況是已知舊日期格式（`2026-07-31+8e83589`，一定比 1.4.x 舊）→ 放行往上升（legacy_upgrade）。
     現況是其他讀不懂的版號 → 拒（installed_unreadable）。訊息只說認不得、沒有動任何東西（沒確認存在的管道不寫給使用者，求救頁連結待查到現有寫法再補）。不知道誰新誰舊就不換。
 *     現況問不到 → 放行但標 verified:false（更新常常正是為了救問不到的實例；不假裝比過）。
 *     目標讀不懂 → 拒（不知道要裝什麼，不裝）。
 *   🔴 沒有「回滾」這條路（leo 2026-12-31：「版號只能往上，任何人都不能直接裝比現役舊的版本；
 *      要退回舊內容，就把舊內容用更高的版號重新上架，走同樣的測試與簽核」；MS Store 也是這樣）。
 *      任何帶 action='rollback'、authorized、allowDowngrade 之類的要求，一律照一般更新判：降版就拒。
 *
 * 版號照 semver：`主.次.修` 比大小，`+commit` 建置資訊忽略，`-rc.1`／`-onprem.7` 預發佈標記參與比大小
 * （比同號正式版舊）。舊 cli 用嚴格比對，帶尾巴的版號被當「不是 semver」而放行，正是會漏掉的那種。
 *
 * 零依賴、純函式：會被 worker.js（跑在 CF Worker）與 node 測試共用，**不准 import 任何 node: 模組**。
 */

/**
 * 把版號拆成 { nums:[主,次,修], pre:[預發佈識別字…] }；讀不懂回 null。
 * `1.4.502`、`v1.4.502`、`1.4.295-onprem.7`、`1.4.502+abc` 都讀得懂；`+` 後的建置資訊忽略（semver 規定不參與比大小），
 * `-` 後的預發佈標記**要參與比大小**（`1.4.502-rc.1` 比 `1.4.502` 舊）。
 */
export function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split('.') : [];
  if (pre.some((id) => id === '')) return null; // `1.4.502-` 或 `1.4.502-a..b` 不合規，當讀不懂
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

/**
 * 舊日期格式 `2026-07-31+8e83589`（建置日＋釘點短碼）：2026-08-02 以前 bundle 版號就是這個；
 * 之後 bundle 有了 release 欄位（1.4.x），只有「沒有 release 欄位的舊 bundle」才會退回這個格式
 * （worker.js 版號退路、version-stamp 測試 ③c）。所以它**一定比任何 1.4.x 更舊**，是已知格式、不算讀不懂。
 * 只認這個嚴格形狀（合法日期＋7～40 位小寫十六進位）；其他讀不懂的一律停。
 */
export function isLegacyDateVersion(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})\+[0-9a-f]{7,40}$/.exec(v.trim());
  if (!m) return false;
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= 31;
}

/** `1.4.502`、`v1.4.502`、`1.4.295-onprem.7`、`1.4.502+abc` → [1,4,502]；其他回 null（只回主次修，給「讀不讀得懂」用）。 */
export function parseSemver(v) {
  const p = parseVersion(v);
  return p ? p.nums : null;
}

function comparePre(a, b) {
  // semver §11：沒有預發佈標記的比有的新；逐段比，數字段當數字、數字段比文字段小、較短且前綴相同的較小
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn) {
      const d = Number(a[i]) - Number(b[i]);
      if (d) return d > 0 ? 1 : -1;
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (a[i] !== b[i]) {
      return a[i] > b[i] ? 1 : -1;
    }
  }
  return 0;
}

/** a 比 b 新 → 1；相同 → 0；舊 → -1；任一邊讀不懂 → null。預發佈標記照 semver 比。 */
export function compareRelease(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x.nums[i] > y.nums[i]) return 1;
    if (x.nums[i] < y.nums[i]) return -1;
  }
  return comparePre(x.pre, y.pre);
}

/**
 * @param {object} p
 * @param {string}  p.installed        實例現在的版號（/health bundle_version）；問不到給 ''。
 * @param {boolean} [p.unreachable]    true＝裝過、問過了但連線失敗或逾時（停，不換版）。
 * @param {boolean} [p.fresh]          true＝全新安裝，沒有實例可問（放行）。
 * @param {boolean} [p.noEndpoint]     true＝實例有明確回應但沒有版號欄位／端點（很舊，放行）。
 * @param {string}  p.target           這次要裝的版號。
 *                                       （沒有其他欄位能改變判定：不收 action／authorized／allowDowngrade。）
 * @returns {{allow:boolean, verdict:string, verified:boolean, reason:string}}
 *   reason 是寫給人看的一句話（不含任何憑證）。
 */
export function decideRelease(p) {
  const installed = String((p && p.installed) || '').trim();
  const target = String((p && p.target) || '').trim();
  const out = (allow, verdict, reason, extra = {}) => ({
    allow, verdict, verified: true, reason, ...extra,
  });

  if (!parseSemver(target)) {
    return out(false, 'target_unreadable', `讀不懂要裝的版號（${target || '空'}），不裝。`);
  }

  // 問不到實例現在是哪一版，分三種（協調者 2026-12-31 13:27Z 第 3 點）——不能一律放行，
  // 「問不到就放行」正是降版會漏過去的地方（連線瞬斷時 1.4.502 被 1.4.498 蓋掉）：
  //   ① fresh：從沒裝過（沒有實例可問）⇒ 沒有東西可以被降版，照常裝。
  //   ② noEndpoint：實例有明確回應，但本來就沒有版號端點／欄位（很舊的實例）⇒ 照常升級。
  //   ③ unreachable：裝過，但連線失敗或逾時、也沒有別的版號證據 ⇒ 停，請稍後再試，不換版。
  if (!installed) {
    if (p && p.fresh) {
      return out(true, 'fresh_install', `這是全新安裝，沒有舊版可比，直接裝 ${target}。`);
    }
    if (p && p.noEndpoint) {
      return out(true, 'legacy_upgrade', `實例是很舊的版本、沒有版號可查，往上裝 ${target}。`);
    }
    if (p && p.unreachable) {
      return out(false, 'unverified_retry',
        '現在連不上你的實例，沒辦法確認它是哪一版，所以這次先不更新，什麼都沒有被動到。請過幾分鐘再按一次。');
    }
    // 其他（呼叫端沒說明原因的空版號）：照 unreachable 處理，寧可停也不放行
    return out(false, 'unverified_retry',
      '沒有取得實例現在的版號，沒辦法確認是不是降版，所以這次先不更新。請過幾分鐘再按一次。');
  }
  const c = compareRelease(target, installed);
  if (c === null && isLegacyDateVersion(installed)) {
    // 已知的舊日期格式＝一定比 1.4.x 舊（見 isLegacyDateVersion）⇒ 往上升級，照常放行
    return out(true, 'legacy_upgrade', `實例是舊格式的版本（${installed}），往上裝 ${target}。`);
  }
  if (c === null) {
    // 現況讀不懂：不知道誰新誰舊，「讀不懂就放行」等於保護失效（協調者 2026-12-31 Arcrun#937）⇒ 停，不換版。
    return out(false, 'installed_unreadable',
      '認不得目前的版本，所以沒有更新，也沒有動到任何東西。');
  }
  if (c < 0) {
    return out(false, 'downgrade_blocked',
      `你的實例現在是 ${installed}，這次要裝的是 ${target}——這是降版，所以沒有做，什麼都沒有被動到。`
      + '（要退回舊內容，請用更高的版號重新上架，走同樣的測試與簽核。）');
  }
  if (c === 0) {
    // 版號一樣不代表是同一份碼（版號只是貼上去的標籤）。兩邊都讀得到 commit 而且對不上＝
    // 分不出誰比較新（例：正式站的救援版和官方公開版同號但內容不同）⇒ 停，不覆蓋（協調者 2026-12-31 13:48Z）。
    const a = String((p && p.installedCommit) || '').toLowerCase();
    const b = String((p && p.targetCommit) || '').toLowerCase();
    const HEX = /^[0-9a-f]{7,40}$/; // 非十六進位的值（舊實例亂寫的）不當證據，免得誤擋
    if (HEX.test(a) && HEX.test(b)) {
      const [sh, lg] = a.length <= b.length ? [a, b] : [b, a];
      if (!lg.startsWith(sh)) {
        return out(false, 'same_version_different_content',
          `你的實例和官方公開版都是 ${installed}，但內容不一樣，我分不出哪個比較新，所以沒有更新，也沒有動到任何東西。`);
      }
    }
    return out(true, 'same', `實例已經是 ${installed}，只補沒裝到的。`);
  }
  return out(true, 'upgrade', `${installed} → ${target}（往上）。`);
}

/**
 * Portal 更新中心：這一列要不要出現「更新」按鈕。
 * 唯一會出現的情況：官方版比現況新；或兩邊完全同版而且有元件沒換完（partial）。
 * 現況比官方新（救援版、先行版）→ 'ahead'，不出按鈕、不當成落後。
 * @returns {'update'|'complete'|'current'|'ahead'|'unknown'}
 */
export function offerUpdate({ installed, latest, partial }) {
  if (!parseSemver(latest) || !installed) return 'unknown';
  const c = compareRelease(latest, installed);
  if (c === null) return isLegacyDateVersion(installed) ? 'update' : 'unknown'; // 舊日期格式＝更舊，照常給更新；其他讀不懂：不顯示按鈕（按了也會被擋）
  if (c > 0) return 'update';
  if (c < 0) return 'ahead';
  return partial ? 'complete' : 'current';
}
