// 慢模型代理（stage 測試用，inkstone/arcrun-rag#458 客戶檔回放第二半）
// 把小幫手連到這個網址（而不是 stage 本身）：行為跟 stage 一模一樣，唯獨「萃取」那一發故意拖到 N 秒才回，
// 從小幫手的角度看，就是「客戶的模型每份要 N 秒」。
//   https://<本 worker>/            ⇒ 萃取每份拖 300 秒（預設）
//   https://<本 worker>/s/120       ⇒ 萃取每份拖 120 秒（路徑前綴會被拿掉再轉給 stage）
//   GET /__hits                     ⇒ 最近的萃取請求（何時進來、拖了幾秒、小幫手有沒有提早掛斷）
// 實作：請求一進來就同時打 stage（快），等滿 N 秒才把結果交回；等待期間每 15 秒送一個空白（合法 JSON 的前導空白），
// 避免中間的連線被當成閒置而切掉。小幫手自己的等待上限（90 秒起）照常生效，所以慢的時候小幫手會放手、之後重試。
const UPSTREAM = 'https://arcrun-cypher-executor.arcrun-yuga3bse.workers.dev';
const DEFAULT_SEC = 300;
const hits = [];
const CHAT_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
// 聊天：用 env.AI 真的答（答案是對的），但拖到滿 N 秒才回；等待期間每 15 秒送一個空白（合法 JSON 前導空白）
async function slowChat(req, env, ctx, sec) {
  const t0 = Date.now();
  const rec = { at: new Date(t0).toISOString(), kind: 'llm', hold_sec: sec, state: 'held' };
  hits.push(rec); if (hits.length > 200) hits.shift();
  let body = {}; try { body = await req.json(); } catch {}
  const input = { messages: body.messages || [], max_tokens: body.max_tokens || 1024, temperature: body.temperature ?? 0.2 };
  if (body.response_format) input.response_format = body.response_format;
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(); const enc = new TextEncoder();
  ctx.waitUntil((async () => {
    try {
      let out;
      try { out = await env.AI.run(CHAT_MODEL, input); } catch (e) { out = { response: '' , _err: String(e && e.message || e) }; }
      let text = '';
      if (out && out.choices && out.choices[0] && out.choices[0].message) text = out.choices[0].message.content || '';
      else if (out && typeof out.response === 'string') text = out.response;
      else if (out && out.response && typeof out.response === 'object') text = JSON.stringify(out.response);
      while (Date.now() - t0 < sec * 1000) {
        await new Promise((res) => setTimeout(res, Math.min(15000, Math.max(0, sec * 1000 - (Date.now() - t0)))));
        if (Date.now() - t0 < sec * 1000) await w.write(enc.encode(' '));
      }
      await w.write(enc.encode(JSON.stringify({ id: 'slow-' + t0, object: 'chat.completion', model: 'slow-llm-test', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })));
      await w.close(); rec.state = 'answered'; rec.took_sec = Math.round((Date.now() - t0) / 1000);
    } catch (e) { rec.state = 'client_gone'; rec.took_sec = Math.round((Date.now() - t0) / 1000); try { await w.abort(e); } catch {} }
  })());
  return new Response(readable, { status: 200, headers: { 'content-type': 'application/json' } });
}
export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    let sec = DEFAULT_SEC, path = u.pathname;
    const m = path.match(/^\/s\/(\d{1,5})(\/.*)?$/);
    if (m) { sec = Number(m[1]); path = m[2] || '/'; }
    if (path === '/__hits') return Response.json(hits.slice(-50));
    if (path === '/__health') return Response.json({ ok: true, default_sec: DEFAULT_SEC });
    // OpenAI 相容端點（給 Portal「AI 設定」的萃取 AI 接，像 Lemonade 那樣）：模型列表馬上回，聊天拖 N 秒才回
    if (path === '/v1/models') return Response.json({ object: 'list', data: [{ id: 'slow-llm-test', object: 'model', owned_by: 'stage-slow-proxy' }] });
    if (path === '/v1/chat/completions' && req.method === 'POST') return slowChat(req, env, ctx, sec);
    const target = UPSTREAM + path + u.search;
    const isExtract = path.endsWith('/portal/daemon/extract');
    const init = { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.arrayBuffer(), redirect: 'manual' };
    const go = () => (env.UP ? env.UP.fetch(new Request(target, init)) : fetch(target, init));
    if (!isExtract) return go();
    const t0 = Date.now();
    const rec = { at: new Date(t0).toISOString(), hold_sec: sec, state: 'held' };
    hits.push(rec); if (hits.length > 200) hits.shift();
    const up = go();
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter(); const enc = new TextEncoder();
    ctx.waitUntil((async () => {
      try {
        const r = await up;
        const body = await r.text();
        while (Date.now() - t0 < sec * 1000) {
          await new Promise((res) => setTimeout(res, Math.min(15000, Math.max(0, sec * 1000 - (Date.now() - t0)))));
          if (Date.now() - t0 < sec * 1000) await w.write(enc.encode(' '));
        }
        await w.write(enc.encode(body)); await w.close(); rec.state = 'answered'; rec.took_sec = Math.round((Date.now() - t0) / 1000);
      } catch (e) { rec.state = 'client_gone'; rec.took_sec = Math.round((Date.now() - t0) / 1000); try { await w.abort(e); } catch {} }
    })());
    return new Response(readable, { status: 200, headers: { 'content-type': 'application/json' } });
  },
};
