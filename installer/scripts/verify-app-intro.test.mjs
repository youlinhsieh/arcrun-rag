import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forbiddenIn, GONE_SENTENCE, NO_SHOTS, APPS } from './verify-app-intro.mjs';

test('禁字：乾淨的介紹不報', () => {
  assert.deepEqual(forbiddenIn('把你想完成的事寫成「意圖」，隨時看得出做到哪'), []);
});
test('禁字：票／里程碑／Gitea／三元組 都抓得到', () => {
  assert.deepEqual(forbiddenIn('每張票掛在里程碑底下，取代 Gitea，全庫三元組'), ['里程碑', 'Gitea', '三元組', '票']);
});
test('官網拿掉的那句有明確的字串', () => {
  assert.ok('沒有 Arcrun 的會連 Arcrun 一起裝好'.includes(GONE_SENTENCE));
});

test('AHub 是唯一不放截圖的 App，其餘四個一定要有圖', () => {
  assert.deepEqual([...NO_SHOTS], ['ahub']);
  assert.equal(APPS.filter(([id]) => !NO_SHOTS.has(id)).length, 4);
});
