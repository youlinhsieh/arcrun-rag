import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInstallPage, pressUpdate, readBack, userPathUpdateStation, listWorkerSecretNames, compareSecretSnapshots } from './user-path-update.mjs';

const cfg = { installerOrigin: 'https://i.test', cypherUrl: 'https://c.test', emailEnv: 'UPU_EMAIL', usernameEnv: 'UPU_USER', passwordEnv: 'UPU_PASS' };
process.env.UPU_EMAIL = 'a@test.example'; process.env.UPU_USER = 'admin@test'; process.env.UPU_PASS = 'pw';
const resp = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] || null }, async json() { return typeof body === 'string' ? JSON.parse(body) : body; }, async text() { return typeof body === 'string' ? body : JSON.stringify(body); } });

test('安裝頁把已授權帳號送去 Cloudflare ⇒ 紅燈（講出「每次更新都要重新授權」）', async () => {
  await assert.rejects(() => checkInstallPage({ cfg, fetchImpl: async () => resp(302, '', { location: 'https://dash.cloudflare.com/oauth2/auth?x' }) }), /Cloudflare 授權頁/);
});
test('安裝頁顯示「你已經裝好了」⇒ 過', async () => {
  const r = await checkInstallPage({ cfg, fetchImpl: async () => resp(200, '<h1>你已經裝好了，不用再裝一次</h1>') });
  assert.match(r.detail[0], /沒有被送去 Cloudflare/);
});
test('按更新：回 fallback_to_installer ⇒ 紅燈、說出是舊實例要重新授權', async () => {
  const f = async (u) => u.endsWith('/portal/login') ? resp(200, { session_token: 't' }) : resp(501, { ok: false, fallback_to_installer: true });
  await assert.rejects(() => pressUpdate({ cfg, fetchImpl: f }), /重新授權一次/);
});
test('按更新：切換了準備好的版本 ⇒ 報出切換數與毫秒', async () => {
  let n = 0; const now = () => (n += 1500);
  const f = async (u) => u.endsWith('/portal/login') ? resp(200, { session_token: 't' }) : resp(200, { ok: true, state: 'done', switched: 3, deployed: 25 });
  const r = await pressUpdate({ cfg, fetchImpl: f, now });
  assert.equal(r.switched, 3); assert.equal(r.ms, 1500); assert.match(r.detail[0], /只切換了 3 個服務/);
});
test('讀回 /health 版號不符 ⇒ 有界重試後紅燈', async () => {
  let calls = 0;
  await assert.rejects(() => readBack({ cfg, expect: { version: '1.4.262', commit: '' }, tries: 3, gapMs: 0, sleep: async () => {}, fetchImpl: async () => { calls++; return resp(200, { bundle_version: '1.4.261', bundle_commit: 'abc1234' }); } }), /還不是這一版/);
  assert.equal(calls, 3);
});
test('整站：三段都過', async () => {
  const f = async (u, init = {}) => {
    if (u.includes('/auth/start')) return resp(200, '你已經裝好了');
    if (u.endsWith('/portal/login')) return resp(200, { session_token: 't' });
    if (u.endsWith('/portal/admin/update')) return resp(200, { ok: true, state: 'done', switched: 2 });
    return resp(200, { bundle_version: '1.4.262', bundle_commit: 'abcdef1234' });
  };
  const r = await userPathUpdateStation({ cfg, expect: { version: '1.4.262', commit: 'abcdef1' }, fetchImpl: f });
  assert.equal(r.status, 'done'); assert.equal(r.switched, 2);
});
test('實例還沒到目標版 ⇒ 按之前等 cron 備好（有界）；已是目標版 ⇒ 不等', async () => {
  const mk = (ver) => async (u) => u.endsWith('/health') ? resp(200, { bundle_version: ver, bundle_commit: 'abcdef1234' })
    : u.endsWith('/portal/login') ? resp(200, { session_token: 't' })
    : u.endsWith('/portal/admin/update') ? resp(200, { ok: true, state: 'done', switched: 2 })
    : resp(200, '<h1>你已經裝好了，不用再裝一次</h1>');
  let slept = 0;
  const c = { ...cfg, prepareWaitMs: 1000 };
  // 第一次 /health 讀到舊版 ⇒ 等；之後讀回要對上目標，所以用會變版本的 fetch
  let health = 0;
  const f = async (u, o) => u.endsWith('/health') ? resp(200, { bundle_version: health++ === 0 ? '1.4.261' : '1.4.262', bundle_commit: 'abcdef1234' }) : mk('1.4.262')(u, o);
  const r = await userPathUpdateStation({ cfg: c, expect: { version: '1.4.262', commit: 'abcdef1' }, fetchImpl: f, sleep: async (ms) => { slept += ms; } });
  assert.equal(slept, 1000); assert.ok(r.detail.some((d) => /等了 1 秒/.test(d)));
  slept = 0;
  await userPathUpdateStation({ cfg: c, expect: { version: '1.4.262', commit: 'abcdef1' }, fetchImpl: mk('1.4.262'), sleep: async (ms) => { slept += ms; } });
  assert.equal(slept, 0);
});

test('Secret 名單：切換後少一把 ⇒ 比對失敗並點名；多一把不算錯', () => {
  assert.equal(compareSecretSnapshots({ w: ['A', 'B'] }, { w: ['A', 'B', 'C'] }).ok, true);
  const bad = compareSecretSnapshots({ w: ['A', 'B'], x: null }, { w: ['A'], x: null });
  assert.equal(bad.ok, false); assert.deepEqual(bad.lost, ['w：B']);
  assert.equal(compareSecretSnapshots({ w: ['A'] }, { w: null }).ok, false);
});
test('Secret 名單：讀 API 只取名字；404＝不存在；其他錯誤丟出', async () => {
  const f = async (u) => u.includes('/gone/') ? resp(404, {}) : u.includes('/bad/') ? resp(500, {}) : resp(200, { success: true, result: [{ name: 'B', type: 'secret_text' }, { name: 'A' }] });
  assert.deepEqual(await listWorkerSecretNames({ accountId: 'x', token: 't', workers: ['ok', 'gone'], fetchImpl: f }), { ok: ['A', 'B'], gone: null });
  await assert.rejects(() => listWorkerSecretNames({ accountId: 'x', token: 't', workers: ['bad'], fetchImpl: f }), /不能確認金鑰還在/);
});
test('整站：切換後 Secret 少一把 ⇒ 站紅燈；沒少 ⇒ 印出名單', async () => {
  const f = async (u) => u.includes('/auth/start') ? resp(200, '你已經裝好了') : u.endsWith('/portal/login') ? resp(200, { session_token: 't' })
    : u.endsWith('/portal/admin/update') ? resp(200, { ok: true, state: 'done', switched: 2 }) : resp(200, { bundle_version: '1.4.262', bundle_commit: 'abcdef1234' });
  const mk = (...snaps) => { let i = 0; return async () => snaps[i++]; };
  const args = { cfg, expect: { version: '1.4.262', commit: 'abcdef1' }, fetchImpl: f, sleep: async () => {} };
  await assert.rejects(() => userPathUpdateStation({ ...args, secretSnapshot: mk({ w: ['A', 'B'] }, { w: ['A'] }) }), /Secret 少了 1 把[\s\S]*w：B/);
  const r = await userPathUpdateStation({ ...args, secretSnapshot: mk({ w: ['A', 'B'] }, { w: ['A', 'B'] }) });
  assert.ok(r.detail.some((d) => /前 2 把／後 2 把｜A、B/.test(d)));
});

test('按更新：第一次回 busy（分批還有下一批）⇒ 隔冷卻期再按，直到完成，並記下按了幾次', async () => {
  let n = 0;
  const f = async (u) => u.endsWith('/portal/login') ? resp(200, { session_token: 't' })
    : resp(200, ++n < 3 ? { ok: true, state: 'busy', message: '分批' } : { ok: true, state: 'updated', deployed: 4 });
  const r = await pressUpdate({ cfg, fetchImpl: f, sleepMs: async () => {} });
  assert.equal(r.presses, 3);
  assert.match(r.detail[0], /按了 3 次/);
});
test('按更新：一直 busy 超過上限 ⇒ 紅燈，不假裝成功', async () => {
  const f = async (u) => u.endsWith('/portal/login') ? resp(200, { session_token: 't' }) : resp(200, { ok: true, state: 'busy', message: '分批' });
  await assert.rejects(() => pressUpdate({ cfg: { ...cfg, maxPresses: 2 }, fetchImpl: f, sleepMs: async () => {} }), /還在分批更新中/);
});
test('#163：更新鈕回 refused 但實例已是目標版 ⇒ 站放行並印出 reason／狀態／步驟；不是 skip', async () => {
  const f = async (u) => u.includes('/auth/start') ? resp(200, '你已經裝好了')
    : u.endsWith('/portal/login') ? resp(200, { session_token: 't' })
    : u.endsWith('/portal/admin/update') ? resp(200, { ok: false, state: 'refused', reason: 'paused_continue', installer_state: 'paused_continue', failed_step: 'deploy', message: '這次更新沒有完成' })
    : resp(200, { bundle_version: '1.4.274', bundle_commit: 'abcdef1234' });
  const r = await userPathUpdateStation({ cfg, expect: { version: '1.4.274', commit: 'abcdef1' }, fetchImpl: f, sleep: async () => {} });
  assert.equal(r.status, 'done');
  const all = r.detail.join('\n');
  assert.match(all, /reason=paused_continue/); assert.match(all, /卡在步驟=deploy/); assert.match(all, /依實際版本放行/);
});
test('#163：更新鈕回 refused 而且實例不是目標版 ⇒ 紅燈，訊息帶 reason', async () => {
  const f = async (u) => u.includes('/auth/start') ? resp(200, '你已經裝好了')
    : u.endsWith('/portal/login') ? resp(200, { session_token: 't' })
    : u.endsWith('/portal/admin/update') ? resp(200, { ok: false, state: 'refused', reason: 'error', failed_step: 'database' })
    : resp(200, { bundle_version: '1.4.273', bundle_commit: 'abcdef1234' });
  await assert.rejects(() => userPathUpdateStation({ cfg, expect: { version: '1.4.274', commit: '' }, fetchImpl: f, sleep: async () => {} }), /reason=error.*卡在步驟=database[\s\S]*還不是這一版/);
});
test('#163：授權類原因（no_grant）即使實例已是目標版也紅燈——授權沒了不能被版號蓋掉', async () => {
  const f = async (u) => u.includes('/auth/start') ? resp(200, '你已經裝好了')
    : u.endsWith('/portal/login') ? resp(200, { session_token: 't' })
    : u.endsWith('/portal/admin/update') ? resp(200, { ok: false, state: 'refused', reason: 'no_grant' })
    : resp(200, { bundle_version: '1.4.274', bundle_commit: 'abcdef1234' });
  await assert.rejects(() => userPathUpdateStation({ cfg, expect: { version: '1.4.274', commit: '' }, fetchImpl: f, sleep: async () => {} }), /reason=no_grant/);
});

test('#384 安裝器回 reason=background ⇒ 只按一次、不再按，標成背景接力', async () => {
  let presses = 0;
  const f = async (u) => { if (u.endsWith('/portal/login')) return resp(200, { session_token: 't' }); presses++; return resp(200, { ok: true, state: 'busy', reason: 'background', message: '更新正在背景進行' }); };
  const r = await pressUpdate({ cfg, fetchImpl: f, sleepMs: async () => { throw new Error('不該再等下一次按'); } });
  assert.equal(presses, 1);
  assert.equal(r.background, true);
  assert.match(r.detail[0], /只按了 1 次/);
});

// ---- #403：背景換版要等到安裝器接力做完，撞上限才紅燈並說出原因 ----
import { DEFAULT_BACKGROUND_WAIT_MS, BACKGROUND_CHAIN_MAX_MS } from './user-path-update.mjs';

test('#403 等待上限比安裝器接力上限（20 分鐘）長', () => {
  assert.ok(DEFAULT_BACKGROUND_WAIT_MS > BACKGROUND_CHAIN_MAX_MS);
});

test('#403 背景接力：/health 過了好幾分鐘才換好 ⇒ 站照樣綠，只按一次，報告寫按幾次與花多久', async () => {
  let clock = 0; let presses = 0; let healthReads = 0;
  const f = async (u) => {
    if (u.endsWith('/portal/login')) return resp(200, { session_token: 't' });
    if (u.includes('/auth/start')) return resp(200, '<h1>你已經裝好了</h1>');
    if (u.endsWith('/portal/admin/update')) { presses++; return resp(200, { ok: true, state: 'busy', reason: 'background', message: '背景' }); }
    healthReads++;
    // 假時鐘：每讀一次 /health 過 10 秒；18 分鐘（108 次）之後才換好——舊的 90 次（15 分鐘）會在這之前就紅燈
    return resp(200, healthReads > 108 ? { bundle_version: '1.4.344', bundle_commit: 'f0ac1d193e82' } : { bundle_version: '1.4.343', bundle_commit: '0ed0807d941d' });
  };
  const r = await userPathUpdateStation({ cfg, expect: { version: '1.4.344', commit: 'f0ac1d193e82' }, fetchImpl: f, now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.equal(presses, 1);
  assert.equal(r.status, 'done');
  const text = r.detail.join('\n');
  assert.match(text, /按 1 次，從按下到 \/health 換成目標版共 1[89] 分/);
});

test('#403 背景接力超過等待上限還沒換好 ⇒ 紅燈，說出等了多久、安裝器接力上限、Portal 更新狀態；仍然只按一次', async () => {
  let clock = 0; let presses = 0;
  const f = async (u) => {
    if (u.endsWith('/portal/login')) return resp(200, { session_token: 't' });
    if (u.includes('/auth/start')) return resp(200, '<h1>你已經裝好了</h1>');
    if (u.endsWith('/portal/admin/update')) { presses++; return resp(200, { ok: true, state: 'busy', reason: 'background' }); }
    if (u.endsWith('/portal/admin/update-status')) return resp(200, { available: true, prepared: true, preparing: false, prepared_workers: 3 });
    return resp(200, { bundle_version: '1.4.343', bundle_commit: '0ed0807d941d' });
  };
  await assert.rejects(
    () => userPathUpdateStation({ cfg: { ...cfg, backgroundWaitMs: 60000 }, expect: { version: '1.4.344', commit: 'f0ac1d193e82' }, fetchImpl: f, now: () => clock, sleep: async (ms) => { clock += ms; } }),
    (e) => /背景接力：按了 1 次後讀回等了 1 分 0 秒/.test(e.message) && /接力上限是 20 分鐘／30 棒/.test(e.message) && /prepared_workers/.test(e.message) && /updatelog/.test(e.message),
  );
  assert.equal(presses, 1);
});
