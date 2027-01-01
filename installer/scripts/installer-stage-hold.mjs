/**
 * installer-stage-hold.mjs — 「這版安裝器還不准上測試站」的機械擋（inkstone/arcrun-rag#540 工單 E）。
 *
 * 由來：main 的安裝器（1.0.154+）沒有測試站現役 1.0.152 的「確認投稿」頁（市集投稿，#806），
 * 從 main 出到測試站會把現役功能拿掉（降版）。不靠人記得：repo 放一個
 * `installer/INSTALLER_STAGE_HOLD`，內容寫原因與解除條件；檔案在，出貨線對測試站整班中止
 * （不是 skip 某一站）。解除方式只有一個：刪檔（補回投稿頁、涵蓋測試站現役全部功能時）。
 *
 * 只管「會部署安裝器的測試站目標」（登錄簿同時宣告 `installer` 與 `stageQueue`）。
 * prod／selftest 等目標不受影響（正式站現役沒有投稿頁，從 main 出不會弄丟東西）。
 *
 * 純函式＋檔案系統，無網路。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const HOLD_REL = join('installer', 'INSTALLER_STAGE_HOLD');

/** 這個目標算不算「會把安裝器部署到測試站」。 */
export function isStageInstallerTarget(T) {
  return !!(T && T.installer && T.stageQueue);
}

/**
 * @returns {{ok:boolean, status:'clear'|'not-applicable'|'held', message:string, reason?:string}}
 */
export function checkInstallerStageHold({ repoRoot, targetName, T }) {
  if (!isStageInstallerTarget(T)) {
    return { ok: true, status: 'not-applicable', message: `安裝器測試站暫停檔：${targetName} 不是會部署安裝器的測試站目標，不適用` };
  }
  const p = join(repoRoot, HOLD_REL);
  if (!existsSync(p)) {
    return { ok: true, status: 'clear', message: `安裝器測試站暫停檔：無（${HOLD_REL} 不存在）` };
  }
  let body = '';
  try { body = readFileSync(p, 'utf8').trim(); } catch { /* 讀不到也照擋：fail closed */ }
  const reason = body || '（檔案是空的，沒寫原因）';
  return {
    ok: false, status: 'held', reason,
    message: `這一版安裝器被擋在測試站之外：${HOLD_REL} 存在，整班中止（不是跳過某一站）。\n`
      + reason.split('\n').map((l) => `       ${l}`).join('\n')
      + `\n     → 解除方式只有一個：補完原因裡寫的條件後，刪掉 ${HOLD_REL}（inkstone/arcrun-rag#540）。不要改出貨線繞過。`,
  };
}
