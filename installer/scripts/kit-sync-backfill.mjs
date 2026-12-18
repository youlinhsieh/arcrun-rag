// 補舊名單（inkstone/arcrun-rag#360）：讀 landing 的 SIGNUPS KV、挑出該進 Kit 的人。純函式＋唯讀的 KV 讀取。
// 規則同 landing 即時同步：activated（信箱驗證過）即進名單（leo 2026-12-17：release mail 要有，裝了就在名單上，不再看 subscribe 勾選）；
// 測試網域排除。已在 Kit 退訂的人由工作流擋下（不加回）。不印 email。
const TEST_DOMAINS = /@(example\.(com|org|net)|[^@]+\.(test|invalid|example|localhost))$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** rows: [{email, record}]。回 {eligible:[email], activated, testExcluded}（eligible 去重、小寫）。 */
export function eligibleFromKv(rows) {
  let activated = 0, testExcluded = 0; const seen = new Set(); const eligible = [];
  for (const { email, record } of rows) {
    if (!record || record.activated !== true) continue;
    activated++;
    if (!email || TEST_DOMAINS.test(email) || !EMAIL_RE.test(email)) { testExcluded++; continue; }
    const e = email.trim().toLowerCase();
    if (seen.has(e)) continue;
    seen.add(e); eligible.push(e);
  }
  return { eligible, activated, testExcluded };
}

/** 唯讀：列出 email:* 的 key 再批次讀值。回 {rows, total}。 */
export async function readSignups({ acc, kvId, token, fetchImpl = fetch }) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${acc}/storage/kv/namespaces/${kvId}`;
  const h = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const names = []; let cursor = '';
  do {
    const r = await fetchImpl(`${base}/keys?prefix=email:&limit=1000${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, { headers: h });
    const j = await r.json(); if (!r.ok || !j.success) throw new Error(`列 KV 失敗 HTTP ${r.status}`);
    names.push(...j.result.map((k) => k.name)); cursor = (j.result_info && j.result_info.cursor) || '';
  } while (cursor);
  const rows = [];
  for (let i = 0; i < names.length; i += 100) {
    const chunk = names.slice(i, i + 100);
    const r = await fetchImpl(`${base}/bulk/get`, { method: 'POST', headers: h, body: JSON.stringify({ keys: chunk }) });
    const j = await r.json(); if (!r.ok || !j.success) throw new Error(`讀 KV 失敗 HTTP ${r.status}`);
    const vals = j.result.values || {};
    for (const n of chunk) { let rec = vals[n]; if (typeof rec === 'string') { try { rec = JSON.parse(rec); } catch { rec = null; } } rows.push({ email: n.slice('email:'.length), record: rec }); }
  }
  return { rows, total: names.length };
}
