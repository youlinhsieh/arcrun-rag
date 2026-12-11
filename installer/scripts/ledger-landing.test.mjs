/** ledger-landing.test.mjs — inkstone/arcrun-rag#396 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { cmpRelease, checkLedgerNotBehind, checkNotOlderThanLive } from './ledger-landing.mjs';

test('cmpRelease 數字比較（1.4.9 < 1.4.10）', () => {
  assert.ok(cmpRelease('1.4.9', '1.4.10') < 0); assert.equal(cmpRelease('1.4.5', 'v1.4.5'), 0); assert.equal(cmpRelease('x', '1.4.5'), null);
});

test('本機帳落後遠端 ⇒ 擋，並列出少的版號', () => {
  const r = checkLedgerNotBehind({ local: { release: '1.4.314' }, remote: { release: '1.4.318' },
    localLedger: { releases: { '1.4.314': {} } }, remoteLedger: { releases: { '1.4.314': {}, '1.4.316': {}, '1.4.318': {} } } });
  assert.equal(r.ok, false); assert.deepEqual(r.behind, ['1.4.316', '1.4.318']); assert.match(r.message, /1\.4\.318/);
});

test('帳本不落後 ⇒ 放行；落後線上 stage ⇒ 擋', () => {
  assert.equal(checkLedgerNotBehind({ local: { release: '1.4.318' }, remote: { release: '1.4.318' } }).ok, true);
  assert.equal(checkLedgerNotBehind({ local: { release: '1.4.314' }, remote: null, live: { known: true, version: '1.4.318' } }).ok, false);
});

test('預演算出 1.4.315、線上 1.4.318 ⇒ 擋並說出缺哪幾版；相等或更大放行；線上沒查到放行', () => {
  const r = checkNotOlderThanLive({ release: '1.4.315', live: { known: true, version: '1.4.318' }, ledger: { releases: { '1.4.314': {}, '1.4.315': {} } } });
  assert.equal(r.ok, false); assert.match(r.message, /1\.4\.316、1\.4\.317、1\.4\.318/); assert.match(r.message, /線上 stage 的 1\.4\.318/);
  assert.equal(checkNotOlderThanLive({ release: '1.4.318', live: { known: true, version: '1.4.318' } }).ok, true);
  assert.equal(checkNotOlderThanLive({ release: '1.4.319', live: { known: true, version: '1.4.318' } }).ok, true);
  assert.equal(checkNotOlderThanLive({ release: '1.4.1', live: { known: false } }).ok, true);
});
