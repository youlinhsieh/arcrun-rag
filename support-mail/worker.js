// arcrun-support-mail — support@arcrun.dev 來信：照舊轉 Gmail，同時在 AHub 開一張 user 票。
// inkstone/arcrun-rag#462（父意圖 inkstone/InkStoneCo#414）。
//
// 設計重點（順序就是優先序）：
//   1. 信不能丟：先把信讀進記憶體，再 forward 到 Gmail；開票出任何錯都只記 log、不影響轉寄。
//   2. forward 失敗＝這封信沒投遞出去：先照樣試著開票（至少有人知道有這封信），再把錯誤丟出去，
//      讓 Cloudflare 把這封當投遞失敗處理，不是靜默吞掉。
//   3. 票上不寫任何 Email 地址：只寫網域；寄件人地址遮成 [寄件人]，其餘（Reply-To、Sender、內文夾帶…）遮成 [地址 網域]。回信由 leo 從 Gmail 回。
//   4. 不回信、不輪詢、不排程：有信進來才跑。
//
// 金鑰與目的地只放 Worker Secret（不進 git）：
//   FORWARD_TO  轉寄目的地（Email Routing 已驗證的 Gmail）
//   INTAKE_URL  AHub 收件路由網址（含 namespace，視同機密）
//   INTAKE_KEY  收件金鑰（credential 中心 ahub_intake_arcrun_support 同一個值）
//
// inkstone/arcrun-rag#465（回信端）：開票成功後，把「票號 → 回信要寄給誰、接在哪封信後面」
//   寫進 REPLY_MAP（KV，與 landing 的 SIGNUPS 同一顆，key 前綴 `sm:`，90 天）。
//   寄件人地址只存在這顆 KV，不進票；landing 的 /api/support-reply 用票號讀回去。
import PostalMime from 'postal-mime';

const MAX_RAW = 2 * 1024 * 1024; // 超過就不解析內文，只用標頭開票
const MAX_BODY = 4000;
const INTAKE_TIMEOUT_MS = 12000;

const clip = (s, n) => {
  const t = String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

export const domainOf = (addr) => {
  const m = /@([A-Za-z0-9.-]+)\s*>?\s*$/.exec(String(addr || '').trim());
  return m ? m[1].toLowerCase() : '';
};

// 很粗的 HTML → 純文字（只在信沒有 text 部分時用）
export const htmlToText = (h) =>
  String(h || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n');

// 把寄件人地址（信封與標頭兩份）從文字裡遮掉
export const scrub = (text, addrs) => {
  let t = String(text || '');
  for (const a of addrs.filter(Boolean)) {
    const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(esc, 'gi'), '[寄件人]');
  }
  return t;
};

// 任何長得像 Email 的字串（Reply-To、Sender、內文夾帶的、主旨裡的…）一律只留網域，票上不出現任何 @
const EMAIL_RE = /[A-Za-z0-9._%+'\-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,}|[A-Za-z0-9-]+)/g;
export const scrubAll = (text) => String(text == null ? '' : text).replace(EMAIL_RE, (_m, d) => `[地址 ${String(d).toLowerCase()}]`);

const REPLY_SUBJECT = /^\s*((re|回覆|回复|答复|aw|sv)\s*[:：]\s*)+/i;
const lastMsgIdDomain = (s) => {
  const ids = String(s || '').match(/<[^<>\s]+>/g);
  const last = ids && ids[ids.length - 1];
  return last ? ((/@([^>\s]+)>$/.exec(last) || [])[1] || '').toLowerCase() : '';
};

// 純函式：解析好的信 → 要送給 AHub 收件路由的 body（不含寄件人地址）
export function buildIntakeBody({ subject, text, html, fromAddr, envFrom, inReplyTo, references, attachments, rawSize, truncated, now }) {
  const subj = clip(scrubAll(scrub(subject, [fromAddr, envFrom])), 120);
  const inReply = String(inReplyTo || '').trim();
  const isReply = REPLY_SUBJECT.test(subj) || !!inReply;
  // 被回覆的那封信的 Message-ID 後半（@ 之後）通常是寄出它的系統（例如 Kit）。這是系統網域，不是人的地址。
  const replyDomain = lastMsgIdDomain(inReply) || lastMsgIdDomain(references);
  const bodyText = text && text.trim() ? text : htmlToText(html);
  const msg = scrubAll(scrub(bodyText, [fromAddr, envFrom]));
  const o = {
    purpose: subj || '（無主旨）',
    org: domainOf(fromAddr) || domainOf(envFrom) || '（不明網域）',
    message: clip(msg, MAX_BODY) + (truncated ? '\n\n（只取標頭，內文請看 Gmail）' : ''),
    received_at: now,
    is_reply: isReply ? '是（主旨 Re: 或帶 In-Reply-To）' : '否',
    attachments: String(attachments || 0),
    size_bytes: String(rawSize || 0),
  };
  if (replyDomain) o.in_reply_to_domain = replyDomain;
  // 最後一道：任何欄位若還有 @ 就再遮一次（防止日後新增欄位漏遮）
  for (const k of Object.keys(o)) if (typeof o[k] === 'string' && o[k].includes('@')) o[k] = scrubAll(o[k]).replace(/@/g, ' at ');
  return o;
}

async function postIntake(env, body, fetchImpl) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), INTAKE_TIMEOUT_MS);
  try {
    // 金鑰放 ikey，不放 token：新版引擎把信封的 token 欄當呼叫者憑證驗，會把收件金鑰擋掉
    const res = await fetchImpl(env.INTAKE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ikey: env.INTAKE_KEY, body }),
      signal: ctl.signal,
    });
    const j = await res.json().catch(() => null);
    // 外層 HTTP 一律 200，成功要看 data.status === 201
    const status = j && j.data && j.data.status;
    return { ok: status === 201, http: res.status, status, issue: j && j.data && j.data.body && j.data.body.issue };
  } finally {
    clearTimeout(timer);
  }
}

// 開票：失敗重試一次，再失敗就回 {ok:false}；永不丟例外
export async function openTicket(env, body, fetchImpl = fetch) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await postIntake(env, body, fetchImpl);
      if (r.ok) return r;
      console.error('intake not ok', JSON.stringify({ http: r.http, status: r.status, try: i }));
    } catch (e) {
      console.error('intake error', String((e && e.message) || e), 'try', i);
    }
  }
  return { ok: false };
}

const REPLY_MAP_TTL = 90 * 24 * 3600;

// 純函式：回信對照紀錄。回信地址優先 Reply-To，其次 From，最後信封寄件人。
export function buildReplyRecord({ replyTo, fromAddr, envFrom, messageId, references, subject }) {
  const to = [replyTo, fromAddr, envFrom].map((x) => String(x || '').trim()).find((x) => /^[^\s@<>]+@[^\s@<>]+$/.test(x)) || '';
  if (!to) return null;
  const mid = (String(messageId || '').match(/<[^<>\s]+>/) || [''])[0];
  const refs = (String(references || '').match(/<[^<>\s]+>/g) || []).slice(-9);
  if (mid && !refs.includes(mid)) refs.push(mid);
  return { to, message_id: mid, references: refs.join(' '), subject: clip(subject, 200) };
}

export async function saveReplyRecord(env, issue, record) {
  if (!env.REPLY_MAP || !issue || !record) return false;
  try {
    await env.REPLY_MAP.put(`sm:${issue}`, JSON.stringify(record), { expirationTtl: REPLY_MAP_TTL });
    return true;
  } catch (e) {
    console.error('reply map error', String((e && e.message) || e));
    return false;
  }
}

export async function handle(message, env, fetchImpl = fetch) {
  const rawSize = message.rawSize || 0;
  let parsed = null, truncated = false;
  if (rawSize <= MAX_RAW) {
    try {
      const buf = await new Response(message.raw).arrayBuffer();
      parsed = await PostalMime.parse(buf);
    } catch (e) {
      console.error('parse error', String((e && e.message) || e));
    }
  } else truncated = true;

  // 1) 轉寄先做：這是「不能少收任何一封」
  let forwardError = null;
  try {
    await message.forward(env.FORWARD_TO);
  } catch (e) {
    forwardError = e;
    console.error('forward error', String((e && e.message) || e));
  }

  // 2) 開票（不影響轉寄結果）
  const h = (k) => (message.headers && message.headers.get ? message.headers.get(k) : null);
  const body = buildIntakeBody({
    subject: (parsed && parsed.subject) || h('subject') || '',
    text: parsed && parsed.text,
    html: parsed && parsed.html,
    fromAddr: (parsed && parsed.from && parsed.from.address) || '',
    envFrom: message.from || '',
    inReplyTo: (parsed && parsed.inReplyTo) || h('in-reply-to') || '',
    references: (parsed && parsed.references) || h('references') || '',
    attachments: parsed && parsed.attachments ? parsed.attachments.length : 0,
    rawSize,
    truncated: truncated || !parsed,
    now: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  });
  const t = await openTicket(env, body, fetchImpl);
  let mapped = false;
  if (t.ok && t.issue) {
    mapped = await saveReplyRecord(env, t.issue, buildReplyRecord({
      replyTo: parsed && parsed.replyTo && parsed.replyTo[0] && parsed.replyTo[0].address,
      fromAddr: (parsed && parsed.from && parsed.from.address) || '',
      envFrom: message.from || '',
      messageId: (parsed && parsed.messageId) || h('message-id') || '',
      references: (parsed && parsed.references) || h('references') || '',
      subject: (parsed && parsed.subject) || h('subject') || '',
    }));
  }
  console.log('support-mail', JSON.stringify({ forwarded: !forwardError, ticket: t.ok ? t.issue : 'FAILED', reply_mapped: mapped }));

  if (forwardError) throw forwardError;
}

export default {
  async email(message, env) {
    await handle(message, env);
  },
};
