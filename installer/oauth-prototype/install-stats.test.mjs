/**
 * 安裝統計聚合讀法離線測試（inkstone/arcrun-rag#450）。跑法：node --test install-stats.test.mjs
 * 用 node:sqlite 當假 D1，表由 #342 的 SCHEMA_SQL 建，所以 SQL 與真表欄位對得上。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from './install-telemetry.mjs';
import { installStats, weekWindow } from './install-stats.mjs';
import worker from './worker.js';

function fakeD1(withSchema = true) {
  const db = new DatabaseSync(':memory:');
  if (withSchema) for (const s of SCHEMA_SQL) db.exec(s);
  const mk = (sql, args = []) => ({
    bind: (...a) => mk(sql, a),
    all: () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { _db: db, prepare: (sql) => mk(sql) };
}

// 2026-12-16 週三 12:00 台北 ＝ 04:00Z。本週一（台北）＝ 2026-12-14 00:00 ＝ 2026-12-13T16:00Z
const NOW = Date.parse('2026-12-16T04:00:00Z');
const MON = Date.parse('2026-12-13T16:00:00Z');
let n = 0;
function ev(db, o) {
  db._db.prepare(
    `INSERT INTO install_events (event_id, install_id, kind, outcome, version, failed_step, at, source)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run('e' + (++n), o.id ?? '', o.kind ?? 'install', o.outcome ?? 'ok', '1.4.1', o.step ?? null, o.at ?? NOW - 1000, o.source ?? 'live');
}

test('本週視窗：台北週一 00:00 起；週一凌晨前屬上一週；week=last 是上一個完整週', () => {
  assert.equal(weekWindow(NOW).since, MON);
  assert.equal(weekWindow(MON + 1000).since, MON);          // 週一 00:00:01 台北
  assert.equal(weekWindow(MON - 1000).since, MON - 7 * 86400000); // 週日 23:59:59 台北
  const last = weekWindow(NOW, 'last');
  assert.equal(last.until, MON);
  assert.equal(last.since, MON - 7 * 86400000);
});

test('三個數：新增成功台數、成功率、失敗步驟分佈；backfill／update／舊週不計', async () => {
  const db = fakeD1();
  ev(db, { id: 'a' }); ev(db, { id: 'a' });                  // 同一台成功兩次 ⇒ 1 台、2 個成功事件
  ev(db, { id: 'b' });
  ev(db, { id: 'c', outcome: 'fail', step: 'deploy' });
  ev(db, { id: 'd', outcome: 'fail', step: 'deploy' });
  ev(db, { id: 'e', outcome: 'fail', step: 'oauth' });
  ev(db, { id: 'f', kind: 'unknown', outcome: 'fail', step: null }); // 判定模式前就失敗
  // 以下都不該計入
  ev(db, { id: 'g', source: 'backfill-deployed' });
  ev(db, { id: 'h', source: 'backfill-log', outcome: 'fail', step: 'deploy' });
  ev(db, { id: 'i', kind: 'update' });
  ev(db, { id: 'j', kind: 'update', outcome: 'fail', step: 'deploy' });
  ev(db, { id: 'k', at: MON - 1000 });                       // 上週日
  const r = await installStats(db, { now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.new_ok_installs, 2);                         // a、b
  assert.equal(r.failed_installs, 4);
  assert.equal(r.attempts, 7);                                // 3 個成功事件 + 4 失敗
  assert.equal(r.success_rate, Math.round((3 / 7) * 1000) / 1000);
  assert.deepEqual(r.failed_steps, { deploy: 2, oauth: 1, unknown: 1 });
  const last = await installStats(db, { now: NOW, week: 'last' });
  assert.equal(last.new_ok_installs, 1);                      // k
});

test('沒有任何嘗試：成功率是 null 不是 0；表還沒建也是 0 不是錯誤；沒綁 D1 也是 0', async () => {
  const empty = await installStats(fakeD1(), { now: NOW });
  assert.equal(empty.new_ok_installs, 0);
  assert.equal(empty.success_rate, null);
  assert.deepEqual(empty.failed_steps, {});
  const noTable = await installStats(fakeD1(false), { now: NOW });
  assert.equal(noTable.ok, true);
  assert.equal(noTable.new_ok_installs, 0);
  assert.equal((await installStats(null, { now: NOW })).ok, true);
});

test('空 install_id 的成功事件各算一台', async () => {
  const db = fakeD1();
  ev(db, { id: '' }); ev(db, { id: '' }); ev(db, { id: 'x' });
  assert.equal((await installStats(db, { now: NOW })).new_ok_installs, 3);
});

test('只回聚合數：輸出裡不出現任何 install_id、event_id', async () => {
  const db = fakeD1();
  ev(db, { id: 'deadbeefdeadbeefdeadbeefdeadbeef' });
  ev(db, { id: 'cafebabecafebabecafebabecafebabe', outcome: 'fail', step: 'deploy' });
  const s = JSON.stringify(await installStats(db, { now: NOW }));
  assert.ok(!s.includes('deadbeef') && !s.includes('cafebabe'));
  assert.ok(!/"e\d+"/.test(s));
  assert.deepEqual(Object.keys(JSON.parse(s)).sort(),
    ['attempts', 'failed_installs', 'failed_steps', 'new_ok_installs', 'ok', 'scope', 'success_rate', 'week', 'window']);
});

test('worker 路由：GET /api/stats/installs 回聚合 JSON；沒綁 D1 回 404；POST 不開', async () => {
  const db = fakeD1();
  ev(db, { id: 'a', at: Date.now() - 1000 });
  const ok = await worker.fetch(new Request('https://x.test/api/stats/installs'), { INSTALLS_DB: db, INSTALLER_KV: {} }, {});
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.new_ok_installs, 'number');
  const none = await worker.fetch(new Request('https://x.test/api/stats/installs'), { INSTALLER_KV: {} }, {});
  assert.equal(none.status, 404);
  const post = await worker.fetch(new Request('https://x.test/api/stats/installs', { method: 'POST' }), { INSTALLS_DB: db, INSTALLER_KV: {} }, {});
  assert.notEqual(post.status, 200);
});
