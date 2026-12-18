#!/usr/bin/env node
/**
 * kit-sync.mjs — Kit 訂閱者同步（inkstone/arcrun-rag#360）的部署、金鑰名字檢查、補舊名單
 *
 *   deploy     把 workflows/kit-subscriber-sync.yaml 推到 <base> 的 namespace `kit-sync`（重用 feedback-inbox 的 deployInbox）
 *   check      唯讀：工作流在不在、kit_api_key／kit_sync_key 兩個名字在不在（不讀值）
 *   seed       把環境變數 KIT_API_KEY 與（隨機產生的）共用暗號寫進金鑰中心；值不印、不落檔、不進 argv
 *   backfill   讀 landing 的 SIGNUPS KV（用 Cloudflare API 唯讀），挑出「所有 activated」的人（不看 subscribe；排除測試網域）。
 *              預設只數人數（dry-run）；加 --apply 才逐筆觸發工作流（要 --tag-id）。**只印人數與動作統計，不印 email**。
 *              KV 帳號／ID／鑰匙名由環境變數給：KIT_BACKFILL_CF_ACCOUNT、KIT_BACKFILL_KV_ID、KIT_BACKFILL_CF_TOKEN_VAR（放鑰匙的環境變數「名字」）
 *
 * base 由 KIT_SYNC_BASE 指定（沒有預設：這支不准默默打到 prod；stage＝youlin cypher）。
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { deployInbox } from './feedback-inbox.mjs';
import { cypherAuthHeaders } from './cypher-auth.mjs';

export const NS = 'kit-sync';
export const WORKFLOW = 'kit_subscriber_sync';
export const CREDS = ['kit_api_key', 'kit_sync_key'];
export const FILE = new URL('../../workflows/kit-subscriber-sync.yaml', import.meta.url);
const hdr = (ns) => ({ 'Content-Type': 'application/json', 'User-Agent': 'curl/8.5.0', ...cypherAuthHeaders(ns) });

export async function checkSync({ base, ns = NS, fetchImpl = fetch } = {}) {
  const missing = [];
  const wf = await fetchImpl(`${base}/webhooks/named`, { headers: hdr(ns) });
  const wj = wf.ok ? await wf.json() : null;
  if (!wj) missing.push(`無法列出工作流（HTTP ${wf.status}）`);
  else if (!(wj.workflows || []).some((w) => (w.name || w) === WORKFLOW)) missing.push(`工作流 ${WORKFLOW}`);
  const cr = await fetchImpl(`${base}/credentials`, { headers: hdr(ns) });
  const cj = cr.ok ? await cr.json() : null;
  if (!cj) missing.push(`無法列出金鑰（HTTP ${cr.status}）`);
  else for (const n of CREDS) if (!(cj.credentials || []).some((c) => (c.name || c) === n)) missing.push(`金鑰 ${n}`);
  return { ok: missing.length === 0, missing };
}

/**
 * 防再犯（2026-12-17 事故：測試誤退訂了一位真實讀者，Kit API v4 沒有恢復端點）：
 * 任何「會讓人退訂／拿掉標籤」的測試或腳本動作，動手前先過這一關——email 非空，且必須是「測試標籤」的成員，
 * 不符就丟錯中止。查標籤成員用唯讀的 GET /v4/tags/{id}/subscribers；apiKey 由呼叫端給（只用環境變數，不印）。
 */
export async function assertTestTarget({ email, testTagId, apiKey, fetchImpl = fetch }) {
  const mail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!mail) throw new Error('防呆：email 是空的，中止（不對任何人做退訂／拿標籤）');
  if (!/^\d{1,12}$/.test(String(testTagId || ''))) throw new Error('防呆：沒有測試標籤 id，中止');
  if (!apiKey) throw new Error('防呆：缺 Kit 金鑰，無法確認對象屬於測試標籤，中止');
  let after = '';
  for (let page = 0; page < 50; page++) {
    const r = await fetchImpl(`https://api.kit.com/v4/tags/${testTagId}/subscribers?per_page=1000${after ? '&after=' + encodeURIComponent(after) : ''}`, { headers: { Accept: 'application/json', 'X-Kit-Api-Key': apiKey } });
    if (!r.ok) throw new Error(`防呆：查不到測試標籤成員（HTTP ${r.status}），中止`);
    const j = await r.json();
    if ((j.subscribers || []).some((s) => String(s.email_address || '').toLowerCase() === mail)) return true;
    if (!(j.pagination && j.pagination.has_next_page)) break;
    after = j.pagination.end_cursor || '';
    if (!after) break;
  }
  throw new Error('防呆：此 email 不屬於測試標籤成員，中止（不對真實用戶做退訂／拿標籤）');
}

/** 觸發一次同步（landing 與補名單共用同一條路）。回工作流最終輸出 {ok, action, reason}。 */
export async function triggerSync({ base, ns = NS, email, subscribe, tagId, key, fetchImpl = fetch }) {
  const res = await fetchImpl(`${base}/webhooks/named/${ns}/${WORKFLOW}/query`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'curl/8.5.0' },
    body: JSON.stringify({ email, subscribe, tag_id: tagId, key }),
  });
  let body = null; try { body = await res.json(); } catch { /* 非 JSON */ }
  const seek = (o, d = 0) => { if (!o || typeof o !== 'object' || d > 6) return undefined; if (typeof o.ok === 'boolean' && typeof o.action === 'string') return o; for (const k of Object.keys(o)) { const r = seek(o[k], d + 1); if (r) return r; } return undefined; };
  return seek(body) || { ok: false, action: 'no_output', reason: `HTTP ${res.status}` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  const base = (process.env.KIT_SYNC_BASE || '').replace(/\/+$/, '');
  if (!base || !['deploy', 'check', 'seed', 'backfill'].includes(cmd)) { console.error('用法：KIT_SYNC_BASE=<cypher 網址> node installer/scripts/kit-sync.mjs deploy|check|seed|backfill'); process.exit(2); }
  const require = createRequire(fileURLToPath(import.meta.url));
  try {
    if (cmd === 'deploy') {
      const r = await deployInbox({ base, ns: NS, loadYaml: (t) => require('js-yaml').load(t), yamlText: readFileSync(FILE, 'utf8') });
      console.log(`✅ ${WORKFLOW} 已推到 ${base} 的 ${NS}（HTTP ${r.status}）`);
    }
    if (cmd === 'seed') {
      const { randomBytes } = await import('node:crypto');
      const put = async (name, value) => {
        const r = await fetch(`${base}/credentials`, { method: 'POST', headers: hdr(NS), body: JSON.stringify({ name, value, service: 'kit' }) });
        if (!r.ok) throw new Error(`寫 ${name} 失敗 HTTP ${r.status}`);
        console.log(`✅ 已寫 ${name}（值未顯示）`);
      };
      if (!process.env.KIT_API_KEY) throw new Error('缺環境變數 KIT_API_KEY');
      await put('kit_api_key', process.env.KIT_API_KEY);
      // 共用暗號：環境變數 KIT_SYNC_KEY 有給就用它（同一個值也要設進 landing 的 Workers secret KIT_SYNC_KEY）；
      // 沒給：只在「還沒有」時才隨機產生（值寫進去就讀不回來，產生後 landing 那邊要另外給同一個值才會通——所以正式流程一律給 KIT_SYNC_KEY）
      const cr = await (await fetch(`${base}/credentials`, { headers: hdr(NS) })).json();
      if (process.env.KIT_SYNC_KEY) await put('kit_sync_key', process.env.KIT_SYNC_KEY);
      else if (!(cr.credentials || []).some((c) => (c.name || c) === 'kit_sync_key')) await put('kit_sync_key', 'ks_' + randomBytes(24).toString('hex'));
      else console.log('ℹ️ kit_sync_key 已存在，不覆蓋');
    }
    if (cmd === 'deploy' || cmd === 'seed' || cmd === 'check') {
      const c = await checkSync({ base });
      if (c.ok) console.log('✅ 工作流與兩個金鑰名字齊全'); else { console.error('❌ 不完整：' + c.missing.join('、')); process.exit(1); }
    }
    if (cmd === 'backfill') {
      const apply = process.argv.includes('--apply');
      const ti = process.argv.indexOf('--tag-id'); const tagId = ti > 0 ? process.argv[ti + 1] : '';
      if (apply && !/^\d+$/.test(tagId)) throw new Error('--apply 要帶 --tag-id <數字>（stage 用測試標籤；正式標籤要先有簽核）');
      const acc = process.env.KIT_BACKFILL_CF_ACCOUNT, kvId = process.env.KIT_BACKFILL_KV_ID, tokVar = process.env.KIT_BACKFILL_CF_TOKEN_VAR;
      const tok = tokVar && process.env[tokVar];
      if (!acc || !kvId || !tok) throw new Error('缺 KIT_BACKFILL_CF_ACCOUNT／KIT_BACKFILL_KV_ID／KIT_BACKFILL_CF_TOKEN_VAR（指向放鑰匙的環境變數名字）');
      const { eligibleFromKv, readSignups } = await import('./kit-sync-backfill.mjs');
      const { rows, total } = await readSignups({ acc, kvId, token: tok });
      const el = eligibleFromKv(rows);
      console.log(`KV email 筆數 ${total}；activated ${el.activated}；排除測試網域 ${el.testExcluded}；要補的人數 ${el.eligible.length}`);
      if (!apply) { console.log('（dry-run：沒有送任何東西。要真補加 --apply --tag-id <id>）'); process.exit(0); }
      const key = process.env.KIT_SYNC_KEY; if (!key) throw new Error('缺環境變數 KIT_SYNC_KEY（和金鑰中心 kit_sync_key 同一個值）');
      const stat = {};
      for (const email of el.eligible) {
        if (!email) throw new Error('防呆：名單裡有空 email，中止');   // backfill 只會「加」（subscribe:true），從不退訂／拿標籤
        const o = await triggerSync({ base, email, subscribe: true, tagId, key });
        const k = `${o.ok ? 'ok' : 'FAIL'}:${o.action}:${o.reason || ''}`; stat[k] = (stat[k] || 0) + 1;
      }
      console.log('結果統計：' + JSON.stringify(stat));
      process.exit(Object.keys(stat).some((k) => k.startsWith('FAIL')) ? 1 : 0);
    }
  } catch (e) { console.error('❌ ' + e.message); process.exit(2); }
}
