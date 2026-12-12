import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planShipmentVersions, checkShipmentArmed, signoffRequestFields } from './ship-signoff-plan.mjs';

// 2026-12-11 情境：引擎 1.4.423＋一個跟線上不同的畫面包
const engine = '1.4.423', portal = '2026.12.11-cafbf22';

test('planShipmentVersions：引擎＋畫面包＋市集都列，去重、順序固定', () => {
  const p = planShipmentVersions({ engine, portal, market: '2026.12.11-abc1234' });
  assert.deepEqual(p.map((v) => v.kind), ['engine', 'portal', 'market']);
  assert.equal(planShipmentVersions({ engine: 'v1.4.423', portal: '1.4.423' }).length, 1);
  assert.throws(() => planShipmentVersions({}), /缺引擎版號/);
});

test('只簽引擎 ⇒ 一次回報畫面包缺，且列出整班（不是等出貨才發現）', async () => {
  const check = async ({ version }) => { if (version === engine) return { armed: true }; throw new Error(`這一版 \`${version}\` 還沒有簽核人放行。\n多行`); };
  const versions = planShipmentVersions({ engine, portal });
  await assert.rejects(checkShipmentArmed({ versions, repo: 'Arcrun', issue: 649, check }), (e) => {
    assert.match(e.message, /還有 1 個版號沒有簽核人放行/);
    assert.match(e.message, /✗ 畫面包 `2026\.12\.11-cafbf22`/);
    assert.match(e.message, /✓ 引擎 `1\.4\.423` 已放行/);
    return true;
  });
});

test('整班都簽了 ⇒ 過；缺兩個 ⇒ 兩個都列', async () => {
  const ok = await checkShipmentArmed({ versions: planShipmentVersions({ engine, portal }), repo: 'Arcrun', issue: 649, check: async () => ({ armed: true }) });
  assert.equal(ok.armed.length, 2);
  await assert.rejects(checkShipmentArmed({ versions: planShipmentVersions({ engine, portal }), repo: 'Arcrun', issue: 649, check: async () => { throw new Error('沒簽'); } }), /還有 2 個版號/);
});

test('signoffRequestFields：引擎當主版號、其餘進 also_versions（一張單列齊）；缺口訊息指向 also_versions', async () => {
  const f = signoffRequestFields(planShipmentVersions({ engine, portal }));
  assert.equal(f.version, engine);
  assert.deepEqual(f.also_versions, [portal]);
  assert.match(f.title, /引擎 1\.4\.423＋畫面包 2026\.12\.11-cafbf22/);
  assert.deepEqual(signoffRequestFields(planShipmentVersions({ engine })).also_versions, []);
  await assert.rejects(checkShipmentArmed({ versions: planShipmentVersions({ engine, portal }), repo: 'Arcrun', issue: 649, check: async () => { throw new Error('沒簽'); } }), /also_versions/);
});
