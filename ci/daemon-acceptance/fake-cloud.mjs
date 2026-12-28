// fake-cloud.mjs：只給 selftest 用的假雲端，證明關卡會擋（arcrun-rag#499）。
// 不是驗收：run.mjs 只認 youlin stage，連到這裡一律拿不到紀錄。
import { createServer } from 'node:http';

const NS = 'selftest';

function chunk(md) { // 與 workflows/rag-ingest-card.local.yaml 的 parse_card 同一種切法
  const out = []; let cur = [];
  for (const line of md.split('\n')) {
    if (/^#{1,6}\s/.test(line) && cur.join('').trim()) { out.push(cur.join('\n').trim()); cur = []; }
    cur.push(line);
  }
  if (cur.join('').trim()) out.push(cur.join('\n').trim());
  return out;
}

// tamper：把雲端弄壞的方式（selftest 每次挑一種）。
export async function startFakeCloud({ pages, anchors, tamper = '' }) {
  const seen = {}, entries = [], state = { pages, anchors, tamper, seen, entries };
  const card = (b) => {
    if (tamper === 'drop-cards') return;
    let md = String(b.card_content);
    if (tamper === 'wrong-content') md = md.replace(/\d{3,}/g, '000');
    const parts = chunk(md), src = `kb://${b.path}`;
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].page_name === b.page_name && entries[i].template === 'block') entries.splice(i, 1);
    parts.forEach((content, i) => entries.push({ template: 'block', page_name: b.page_name, content, metadata_json: JSON.stringify({
      source: `${src}#${i}`, source_path: b.path, library: b.library, card_blocks: String(parts.length), ...(tamper === 'stale' ? { status: 'deprecated' } : {}) }) }));
  };
  const answer = () => {
    const [id, temp, hours, flow] = tamper === 'vague-model' ? ['一個編號', '某個', '若干', '某個'] : state.anchors, s = '冷卻水循環機';
    return JSON.stringify({ gloss: `${s}的保養與停機準則`, tags: ['保養'], summary: `這份準則（${id}）規定${s}水溫超過 ${temp} 度就要停機。`,
      points: [`濾網每運轉 ${hours} 小時要換，流量低於每分鐘 ${flow} 公升先清管路`], no_concept: false, reason: '',
      concepts: [{ name: '停機條件', gloss: '什麼時候該停機', tags: ['保養'], summary: `水溫超過 ${temp} 度就停機，主因多半是濾網堵塞。`, points: ['先看水溫，再看流量'],
        entities: [{ name: s, type: '概念', desc: '被保養的機器' }, { name: '濾網', type: '概念', desc: '要定期更換' }], facts: [[s, '使用', '濾網']], relations: [] }] });
  };
  const srv = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    let b = {}; try { b = JSON.parse(raw); } catch { /* 沒有本文 */ }
    const u = new URL(req.url, 'http://x'), send = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    seen[u.pathname] = (seen[u.pathname] || 0) + 1;
    if (u.pathname === '/health') return send({ success: true, status: 'ok', bundle_version: '1.4.481', version: '1.4.481' });
    if (u.pathname === '/portal/daemon/config') return send({ success: true, config: { cypher_url: state.url, namespace: NS, library: 'kb', email: b.email, instance_name: NS, kbdb_key: 'selftest-key' } });
    if (u.pathname.endsWith('/read-image')) return send({ success: true, output: state.pages[(b.page || 1) - 1] || '' });
    if (u.pathname.endsWith('/daemon/extract')) return b.text || b.page_name ? send({ success: true, output: answer() }) : send({ success: false });
    if (u.pathname.endsWith('/rag_ingest_card/trigger')) { card(b); return send({ success: true }); }
    if (u.pathname.endsWith('/rag_ingest_passages/trigger')) {
      for (const p of b.passages || []) entries.push({ template: 'source_passage', page_name: b.page_name, content: p.content || p.text || '', metadata_json: JSON.stringify({ source: `kb://${b.path}#p${p.idx}`, library: b.library }) });
      state.lastPassage = b;
      return send({ success: true });
    }
    if (u.pathname === '/kbdb/entries') {
      const q = u.searchParams, all = entries.filter((e) => { const m = JSON.parse(e.metadata_json);
        return (!q.get('template') || e.template === q.get('template')) && (!q.get('source') || m.source === q.get('source'))
          && (!q.get('page_name') || e.page_name === q.get('page_name')) && (!q.get('library') || m.library === q.get('library')); });
      const o = +(q.get('offset') || 0), l = +(q.get('limit') || 50);
      return send({ success: true, total: all.length, entries: all.slice(o, o + l) });
    }
    return send({ success: true });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${srv.address().port}`;
  state.close = () => { srv.closeAllConnections(); srv.close(); };
  return state;
}