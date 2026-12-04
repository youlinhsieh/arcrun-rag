/**
 * ship-market-env.test.mjs — 市集線要和主線一樣先取出貨認證（inkstone/Arcrun#613）。
 * 跑法：node --test installer/scripts/ship-market-env.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(import.meta.dirname, 'ship-market.mjs'), 'utf8');

test('市集線 main() 一開頭就呼叫 prepareShipEnv，且早於任何讀簽核看板的動作', () => {
  const call = src.indexOf('prepareShipEnv({');
  assert.ok(call > 0, 'ship-market.mjs 沒呼叫 prepareShipEnv');
  assert.ok(src.indexOf('async function main() {') < call, '呼叫要在 main() 裡');
  assert.ok(call < src.indexOf('checkTicketArmed({'), '必須早於 checkTicketArmed（讀簽核看板）');
  assert.match(src, /forgeKind:\s*ticketForge\(\)\.kind/, '要用 forge.conf 的 forge 種類，與 ship.mjs 一致');
});
