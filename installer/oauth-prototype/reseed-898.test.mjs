// inkstone/Arcrun#898：降版被擋時，只有實例「明確回報」金鑰被拒才重種；其餘一律什麼都不動。
import test from 'node:test';
import assert from 'node:assert/strict';
import { reseedSecretsTokenIfNeeded, blockedUpdateMessage } from './worker.js';

const kv = () => { const m = new Map(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, _m: m }; };
function run(health) {
  const calls = { grant: 0, ensure: 0 };
  const env = { INSTALLER_KV: kv() };
  const deps = {
    fetchImpl: async () => ({ json: async () => health }),
    grant: async () => { calls.grant++; return { access_token: 't' }; },
    ensure: async () => { calls.ensure++; return { tokenId: 'x', retired: 0 }; },
  };
  return reseedSecretsTokenIfNeeded(env, 'acc', 'sub', deps).then((r) => ({ r, calls, env }));
}

test('舊引擎沒有 write_token 欄位（正式站 1.4.502 現況）：什麼都不動，也不寫冷卻標記', async () => {
  const { r, calls, env } = await run({ status: 'ok', auth_store: { console: { writable: true } } });
  assert.equal(r.state, 'skipped'); assert.equal(r.reason, 'token_state_unreported');
  assert.equal(calls.grant, 0); assert.equal(calls.ensure, 0); assert.equal(env.INSTALLER_KV._m.size, 0);
});
test('/health 整個讀不到（null）：什麼都不動', async () => {
  const { r, calls } = await run(null);
  assert.equal(r.state, 'skipped'); assert.equal(calls.ensure, 0);
});
test('valid／unknown：不動', async () => {
  for (const wt of ['valid', 'unknown']) {
    const { r, calls } = await run({ auth_store: { write_token: wt } });
    assert.equal(r.state, 'skipped', wt); assert.equal(calls.grant, 0); assert.equal(calls.ensure, 0);
  }
});
test('rejected／absent：才重種（保留上一代一把）', async () => {
  for (const wt of ['rejected', 'absent']) {
    const { r, calls } = await run({ auth_store: { write_token: wt } });
    assert.equal(r.state, 'reseeded', wt); assert.equal(calls.ensure, 1);
  }
});

test('畫面的話：只有真的補了金鑰才說補好了；沒動就說沒動到任何東西', () => {
  assert.equal(blockedUpdateMessage('reseeded'), '寫入金鑰已補好，版本沒有更新。');
  for (const st of ['skipped', 'failed', undefined]) {
    assert.equal(blockedUpdateMessage(st), '你的 Arcrun 已經比官方公開版新，所以沒有更新，也沒有動到任何東西。', String(st));
  }
  assert.ok(!blockedUpdateMessage('reseeded').includes('沒有動到任何東西'));
});
