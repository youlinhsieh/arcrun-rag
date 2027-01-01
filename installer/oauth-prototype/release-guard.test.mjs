/**
 * release-guard.test.mjs — 防降版判準的反例測試（inkstone/Arcrun#898）。
 *
 * 跑法：node --test installer/oauth-prototype/release-guard.test.mjs
 * 守的事：不管是誰按（leo、AI、cli、出貨正門），實例比目標新就一定擋；沒有任何退版通道，退回舊內容只能用更高版號重新上架。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSemver, compareRelease, decideRelease, offerUpdate, isLegacyDateVersion } from './release-guard.mjs';

test('版號尾巴不影響比較（舊 cli 會因此漏擋）', () => {
  assert.deepEqual(parseSemver('1.4.295-onprem.7'), [1, 4, 295]);
  assert.deepEqual(parseSemver('v1.4.502+abc'), [1, 4, 502]);
  assert.equal(parseSemver('2026-07-31+8e83589'), null);
  assert.equal(compareRelease('1.4.498', '1.4.502-rescue'), -1);
});

test('①正式站事故：實例 1.4.502、官方釘點 1.4.498 → 一般更新必擋', () => {
  const d = decideRelease({ installed: '1.4.502', target: '1.4.498' });
  assert.equal(d.allow, false);
  assert.equal(d.verdict, 'downgrade_blocked');
});

test('②帶旗標、帶 authorized、帶 rollback 字樣的一般更新一樣擋（沒有旁路）', () => {
  assert.equal(decideRelease({ installed: '1.4.502', target: '1.4.498', authorized: true }).allow, false);
  assert.equal(decideRelease({ installed: '1.4.502', target: '1.4.498', allowDowngrade: true }).allow, false);
  assert.equal(decideRelease({ installed: '1.4.502-x', target: '1.4.501+y', action: 'update' }).allow, false);
});

test('③同版補完：放行，標 same', () => {
  const d = decideRelease({ installed: '1.4.502', target: '1.4.502' });
  assert.equal(d.allow, true);
  assert.equal(d.verdict, 'same');
});

test('④高版本更新：放行', () => {
  const d = decideRelease({ installed: '1.4.498', target: '1.4.502' });
  assert.equal(d.allow, true);
  assert.equal(d.verdict, 'upgrade');
});

test('⑤現況讀不懂（舊日期格式、亂字串）＝停，不放行（Arcrun#937：讀不懂就放行等於保護失效）', () => {
  for (const bad of ['garbage', '2026-13-31+8e83589', '2026-07-31', '2026-07-31+xyz', '2026-07-31+8e83589-x', 'latest', '1.4', '1.4.x', '1.4.502-', '1.4.502-a..b']) {
    const d = decideRelease({ installed: bad, target: '1.4.498' });
    assert.equal(d.allow, false, bad);
    assert.equal(d.verdict, 'installed_unreadable', bad);
  }
});

test('⑤-0 已知舊日期格式（建置日＋短碼）＝一定更舊，放行往上升，並給更新按鈕', () => {
  const d = decideRelease({ installed: '2026-07-31+8e83589', target: '1.4.498' });
  assert.equal(d.allow, true);
  assert.equal(d.verdict, 'legacy_upgrade');
  assert.equal(decideRelease({ installed: '2026-10-09+e6544ad', target: '1.4.498' }).allow, true); // 沒有 release 欄位的舊 bundle 也會退回這格式
  assert.equal(offerUpdate({ installed: '2026-07-31+8e83589', latest: '1.4.498', partial: false }), 'update');
  assert.equal(isLegacyDateVersion('2026-07-31+8e83589'), true);
  assert.equal(isLegacyDateVersion('1.4.502'), false);
});

test('⑤-0b 讀不懂被擋時的訊息：只說認不得、沒有動任何東西；不含版號原文、不提沒確認存在的管道', () => {
  const d = decideRelease({ installed: 'garbage', target: '1.4.498' });
  assert.equal(d.reason, '認不得目前的版本，所以沒有更新，也沒有動到任何東西。');
  assert.doesNotMatch(d.reason, /支援|客服/);
});

test('⑤-5 預發佈標記要照 semver 比大小（不再被忽略）', () => {
  // 預發佈比同號正式版舊
  assert.equal(compareRelease('1.4.502-rc.1', '1.4.502'), -1);
  assert.equal(compareRelease('1.4.502', '1.4.502-rc.1'), 1);
  assert.equal(compareRelease('1.4.502-rc.1', '1.4.502-rc.1'), 0);
  assert.equal(compareRelease('1.4.502-rc.2', '1.4.502-rc.10'), -1); // 數字段當數字比
  assert.equal(compareRelease('1.4.502-alpha', '1.4.502-beta'), -1);
  assert.equal(compareRelease('1.4.502-1', '1.4.502-alpha'), -1); // 數字段比文字段小
  assert.equal(compareRelease('1.4.502-rc', '1.4.502-rc.1'), -1); // 前綴相同、較短的較小
  // 建置資訊 + 後面不參與比大小
  assert.equal(compareRelease('1.4.502+abc', '1.4.502+def'), 0);
  // 不合規的預發佈＝讀不懂
  assert.equal(compareRelease('1.4.502-', '1.4.502'), null);
  assert.equal(compareRelease('1.4.502-rescue_1', '1.4.502'), null);
});

test('⑤-6 預發佈版號的降版也要擋；同號正式版裝到預發佈版上算降版', () => {
  // 現役 1.4.502 正式版，目標是同號預發佈 → 降版
  const d1 = decideRelease({ installed: '1.4.502', target: '1.4.502-rc.1' });
  assert.equal(d1.allow, false);
  assert.equal(d1.verdict, 'downgrade_blocked');
  // 現役 1.4.502-rc.1，目標 1.4.502 正式版 → 往上
  const d2 = decideRelease({ installed: '1.4.502-rc.1', target: '1.4.502' });
  assert.equal(d2.allow, true);
  assert.equal(d2.verdict, 'upgrade');
  // 現役 1.4.503-rc.1，目標 1.4.502 → 降版
  assert.equal(decideRelease({ installed: '1.4.503-rc.1', target: '1.4.502' }).allow, false);
});

test('⑤-7 更新中心：現況讀不懂不顯示更新按鈕', () => {
  assert.equal(offerUpdate({ installed: 'garbage', latest: '1.4.498', partial: false }), 'unknown');
});

test('⑤-1 全新安裝（沒有實例可問）：照常放行', () => {
  const d = decideRelease({ installed: '', fresh: true, target: '1.4.498' });
  assert.equal(d.allow, true);
  assert.equal(d.verdict, 'fresh_install');
});

test('⑤-2 已裝過、但連線失敗或逾時：停，請稍後再試，不換版（降版會漏過去的地方）', () => {
  const d = decideRelease({ installed: '', unreachable: true, target: '1.4.498' });
  assert.equal(d.allow, false);
  assert.equal(d.verdict, 'unverified_retry');
  assert.match(d.reason, /稍後|過幾分鐘/);
  // 呼叫端沒說明原因的空版號也一樣停，不當全新安裝
  assert.equal(decideRelease({ installed: '', target: '1.4.498' }).allow, false);
});

test('⑤-3 很舊的實例，明確回應沒有版號端點：照常升級', () => {
  const d = decideRelease({ installed: '', noEndpoint: true, target: '1.4.498' });
  assert.equal(d.allow, true);
  assert.equal(d.verdict, 'legacy_upgrade');
});

test('⑤-4 有版號證據時，旗標不能把降版放行（fresh／noEndpoint 只在沒版號時有效）', () => {
  assert.equal(decideRelease({ installed: '1.4.502', fresh: true, noEndpoint: true, target: '1.4.498' }).allow, false);
});

test('⑥目標讀不懂一律不裝', () => {
  assert.equal(decideRelease({ installed: '1.4.502', target: 'latest' }).allow, false);
  assert.equal(decideRelease({ installed: '1.4.502', target: '' }).allow, false);
});

test('⑦沒有回滾通道：rollback／authorized／allowDowngrade 任何組合都擋（leo 12-31：版號只升不降）', () => {
  for (const extra of [{ action: 'rollback' }, { action: 'rollback', authorized: true }, { authorized: true }, { allowDowngrade: true }, { force: true }]) {
    const d = decideRelease({ installed: '1.4.502', target: '1.4.498', ...extra });
    assert.equal(d.allow, false, JSON.stringify(extra));
    assert.equal(d.verdict, 'downgrade_blocked');
  }
  assert.match(decideRelease({ installed: '1.4.502', target: '1.4.498' }).reason, /更高的版號重新上架/);
});

test('⑧更新中心按鈕：實例比官方新不出按鈕，即使有元件落後也不出（不再把 current>=latest 當補完）', () => {
  assert.equal(offerUpdate({ installed: '1.4.502', latest: '1.4.498', partial: true }), 'ahead');
  assert.equal(offerUpdate({ installed: '1.4.502', latest: '1.4.498', partial: false }), 'ahead');
  assert.equal(offerUpdate({ installed: '1.4.498', latest: '1.4.498', partial: true }), 'complete');
  assert.equal(offerUpdate({ installed: '1.4.498', latest: '1.4.498', partial: false }), 'current');
  assert.equal(offerUpdate({ installed: '1.4.497', latest: '1.4.498', partial: false }), 'update');
  assert.equal(offerUpdate({ installed: '', latest: '1.4.498', partial: false }), 'unknown');
});

test('⑧版號一樣但內容（commit）不同＝分不出誰新，停下不覆蓋；commit 一致或讀不到才照常', () => {
  const d = decideRelease({ installed: '1.4.502', target: '1.4.502', installedCommit: 'dd3bdd667759', targetCommit: 'e7525dc1aaaa' });
  assert.equal(d.allow, false);
  assert.equal(d.verdict, 'same_version_different_content');
  assert.equal(decideRelease({ installed: '1.4.502', target: '1.4.502', installedCommit: 'dd3bdd667759', targetCommit: 'dd3bdd66775912ab' }).allow, true);
  assert.equal(decideRelease({ installed: '1.4.502', target: '1.4.502', installedCommit: '', targetCommit: 'e7525dc1' }).allow, true);
});

test('⑨commit 不是 7–40 位十六進位就不當證據（不誤擋）', () => {
  assert.equal(decideRelease({ installed: '1.4.502', target: '1.4.502', installedCommit: 'unknown', targetCommit: 'e7525dc1' }).allow, true);
  assert.equal(decideRelease({ installed: '1.4.502', target: '1.4.502', installedCommit: 'abc', targetCommit: 'e7525dc1' }).allow, true);
});
