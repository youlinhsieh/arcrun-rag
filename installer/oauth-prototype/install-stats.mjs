/**
 * 安裝統計讀法（inkstone/arcrun-rag#450）：只回「聚合數」，給每週一的 AR 行銷計分板讀。
 *
 * 讀的是 #342 的 install_events（INSTALLS_DB，與 leo 後台 /installs 同一顆 D1）。
 *
 * 紅線：
 *  1. 只回計數與比率——不回 install_id、event_id、時間戳記、版本，任何能追到個別安裝的欄位都不出。
 *  2. 只算 source='live'（排除 backfill-*：回補沒有真實時間，會灌水「本週新增」）。
 *  3. 純讀、不寫、不建表；沒綁 D1 或表還不存在 ⇒ 回 0（不是錯誤）。
 *
 * 口徑（寫死，票上三個數）：
 *  - new_ok_installs   kind='install' 且 outcome='ok' 的「台數」（同一台重複成功只算一台；空 id 的事件各算一台）
 *  - success_rate      成功 ÷（成功＋失敗）的事件比；沒有任何嘗試時為 null（不是 0，免得被讀成「全失敗」）
 *  - failed_steps      失敗事件的 failed_step 計數。失敗發生在判定 install／update 之前時 kind 會是
 *                      'unknown'，所以失敗端算 kind IN ('install','unknown')；'update' 不算（更新不是安裝）。
 *
 * 「本週」＝台北時間（UTC+8）週一 00:00 起算到現在；week=last 是上一個完整週。
 */

const TAIPEI_OFFSET_MS = 8 * 3600 * 1000;
const WEEK_MS = 7 * 86400 * 1000;

/** 回傳 { since, until }（epoch ms，since 含、until 不含）。week: 'this'（預設）| 'last'。 */
export function weekWindow(now = Date.now(), week = 'this') {
  const local = new Date(now + TAIPEI_OFFSET_MS);
  const dow = (local.getUTCDay() + 6) % 7; // 週一＝0
  const thisMonday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - dow * 86400000 - TAIPEI_OFFSET_MS;
  if (week === 'last') return { since: thisMonday - WEEK_MS, until: thisMonday };
  return { since: thisMonday, until: now + 1 };
}

const iso = (ms) => new Date(ms).toISOString();

/**
 * @param {{prepare: Function}|null} db  D1 binding
 * @param {{now?: number, week?: string}} [opts]
 */
export async function installStats(db, opts = {}) {
  const now = opts.now || Date.now();
  const week = opts.week === 'last' ? 'last' : 'this';
  const { since, until } = weekWindow(now, week);
  const out = {
    ok: true,
    week,
    window: { since: iso(since), until: iso(Math.min(until, now)), tz: 'Asia/Taipei，週一 00:00 起算' },
    scope: 'source=live；成功＝kind=install；失敗＝kind in (install, unknown)',
    new_ok_installs: 0,
    attempts: 0,
    failed_installs: 0,
    success_rate: null,
    failed_steps: {},
  };
  if (!db) return out;
  try {
    const okRow = await db.prepare(
      `SELECT COUNT(DISTINCT NULLIF(install_id, '')) + COALESCE(SUM(install_id = ''), 0) AS n,
              COUNT(*) AS events
         FROM install_events
        WHERE source = 'live' AND kind = 'install' AND outcome = 'ok' AND at >= ?1 AND at < ?2`
    ).bind(since, until).all();
    out.new_ok_installs = Number(okRow.results?.[0]?.n || 0);
    const okEvents = Number(okRow.results?.[0]?.events || 0);

    const failRows = await db.prepare(
      `SELECT COALESCE(failed_step, 'unknown') AS step, COUNT(*) AS n
         FROM install_events
        WHERE source = 'live' AND kind IN ('install', 'unknown') AND outcome = 'fail' AND at >= ?1 AND at < ?2
        GROUP BY step ORDER BY n DESC, step ASC`
    ).bind(since, until).all();
    let failed = 0;
    for (const r of failRows.results || []) {
      out.failed_steps[r.step] = Number(r.n);
      failed += Number(r.n);
    }
    out.failed_installs = failed;
    out.attempts = okEvents + failed;
    out.success_rate = out.attempts > 0 ? Math.round((okEvents / out.attempts) * 1000) / 1000 : null;
  } catch (e) {
    // 表還沒建（還沒有任何安裝寫過）⇒ 當 0；其他錯誤照實回報，不假裝是 0
    if (/no such table/i.test(String(e && e.message))) return out;
    return { ok: false, error: 'stats_unavailable' };
  }
  return out;
}
