// judge.mjs：驗收過不過的判準，全部是純函式（arcrun-rag#499）。
// 跑驗收的（run.mjs）和放行的（installer/scripts/daemon-acceptance-gate.mjs）用同一份，標準不會各講各的。

// 用戶的設定檔只有 App 會寫（cmd/arcrun-app/app.go 的 accountCfg、saveCfgAs）。這裡列的就是那些欄位。
// 多出任何一個（narrative_route、critical_folders…）就不是用戶拿到的那條路，直接不算。
const TOP_KEYS = ['accounts', 'extractor', 'extractor_explicit', 'manifest', 'watch_folders'];
const ACCOUNT_KEYS = ['instance_name', 'email', 'cypher_url', 'portal_url', 'namespace', 'api_key', 'watch_folders', 'retiring_folders', 'extractor', 'kbdb_key'];

export function configProblems(cfg) {
  const bad = Object.keys(cfg).filter((k) => !TOP_KEYS.includes(k));
  for (const a of cfg.accounts || []) bad.push(...Object.keys(a).filter((k) => !ACCOUNT_KEYS.includes(k)).map((k) => `accounts.${k}`));
  if (cfg.extractor || cfg.extractor_explicit) bad.push('extractor（新裝的 App 是空的）');
  return bad;
}

export const LIMITS = { lines: 0.95, anchors: 0.8, aiAnchors: 2 };

const plain = (s) => String(s).normalize('NFKC').replace(/(\d),(?=\d{3})/g, '$1');
const squash = (s) => plain(s).replace(/\s+/g, '');
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const anchorsIn = (text, anchors) => anchors.filter((a) => new RegExp(`(?<![\\dA-Za-z.])${escape(a)}(?![\\dA-Za-z]|\\.\\d)`).test(plain(text)));

// 模型自己寫的部分：只取摘要和重點。讀圖原文是照抄，不算。
export const aiPart = (text) => [...String(text).matchAll(/^## (?:摘要|重點)\s*\n([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/gm)].map((m) => m[1].trim()).join('\n');

/**
 * local＝[{page, text}] 本機的卡（第一張是文件卡）；cloud＝{頁名: 雲端現役內容}；passages＝雲端有沒有原文段落。
 * 回 {ok, checks:[{id, ok, fact, retry}]}。retry＝模型的回答造成的，可以換一份新的 PDF 再跑一次。
 */
export function judgeCards({ local, cloud, anchors, passages = false }) {
  const checks = [], add = (id, ok, fact, retry = false) => checks.push({ id, ok, fact, retry });
  const done = () => ({ ok: checks.every((c) => c.ok), checks });
  add('本機有 md 卡', local.length > 0, local.length ? local.map((c) => c.page).join('、') : `沒有這份 PDF 的卡${passages ? '，雲端只有原文段落' : ''}`);
  if (!local.length) return done();
  const missing = local.filter((c) => !cloud[c.page]);
  add('雲端讀得回每一張', missing.length === 0, missing.length ? `雲端沒有：${missing.map((c) => c.page).join('、')}${passages ? '（只有原文段落）' : ''}` : `${local.length} 張都在`);
  if (missing.length) return done();
  for (const c of local) {
    const far = squash(cloud[c.page]), lines = c.text.split('\n').map(squash).filter(Boolean), hit = lines.filter((l) => far.includes(l)).length;
    add(`雲端和本機是同一張：${c.page}`, hit >= lines.length * LIMITS.lines, `${hit}／${lines.length} 行相同`);
  }
  const doc = cloud[local[0].page], got = anchorsIn(doc, anchors), need = Math.ceil(anchors.length * LIMITS.anchors);
  add('圖片裡的編號和數字在卡上', got.length >= need, `${got.length}／${anchors.length} 個，至少要 ${need} 個`, true);
  const ai = anchorsIn(local.map((c) => aiPart(cloud[c.page])).join('\n'), anchors);
  add('摘要和重點用到原文的數字', ai.length >= LIMITS.aiAnchors, `${ai.length} 個，至少要 ${LIMITS.aiAnchors} 個`, true);
  return done();
}

// ── 貼在票上的紀錄 ──────────────────────────────────────────────────────────
const FENCE = '```';
const TAG = 'daemon-acceptance';

export function toComment(r) {
  const last = r.attempts.at(-1), mark = (ok) => (ok ? '✅' : '⛔');
  const doc = last.cloudDoc ? String(last.cloudDoc).replace(/```/g, "'''") : '';
  if (r.ok && !doc) throw new Error('沒有讀回的卡，不能寫「過了」');
  const data = { v: 1, ok: r.ok, file: r.file, sha256: r.sha256, version: r.version, platform: r.platform, arch: r.arch, cloud: r.cloud, at: r.at, open: r.open, attempts: r.attempts.length, anchors: last.anchors };
  return [
    '【身份】總管／inkstone/arcrun-rag／小幫手出貨前驗收（程式自動貼的）', '',
    `## ${r.ok ? '過了' : '沒過'}：${r.file}（${r.platform} ${r.arch}）`, '',
    ...r.attempts.flatMap((a, i) => [`第 ${i + 1} 次，${a.seconds} 秒，${a.pdf}`, ...a.checks.map((c) => `- ${mark(c.ok)} ${c.id}：${c.fact}`), '']),
    ...(r.open ? [`- ${mark(r.open.ok)} 在這台 Windows 上開得起來：${r.open.fact}`, ''] : []),
    ...(doc ? ['### 從雲端讀回來的卡', '', `${FENCE}card`, doc, FENCE, ''] : ['沒有卡可以附。', '']),
    ...(last.log ? ['### app.log 最後幾行', '', `${FENCE}log`, last.log.replace(/```/g, "'''"), FENCE, ''] : []),
    `${FENCE}${TAG}`, JSON.stringify(data), FENCE,
  ].join('\n');
}

export function parseComment(body) {
  const block = (name) => (new RegExp(`^${FENCE}${name}\\n([\\s\\S]*?)\\n${FENCE}`, 'm').exec(String(body).replace(/\r/g, '')) || [])[1];
  const raw = block(TAG);
  if (!raw) return null;
  try { return { ...JSON.parse(raw), card: block('card') || '' }; } catch { return null; }
}

// 放行時不只看紀錄寫 ok，還要從附上的那張卡再驗一次。
export function recordProblem(rec, { sha256, stageUrl }) {
  if (rec.sha256 !== sha256) return '不是這個檔案';
  if (!rec.ok) return '這次驗收沒過';
  if (String(rec.cloud).replace(/\/+$/, '') !== stageUrl) return `不是在 stage 跑的（${rec.cloud}）`;
  if (!rec.card) return '沒有附讀回來的卡';
  const anchors = rec.anchors || [];
  if (anchors.length < 9 || anchorsIn(rec.card, anchors).length < Math.ceil(anchors.length * LIMITS.anchors)) return '附上的卡對不上那份 PDF';
  if (rec.platform === 'win32' && !(rec.open && rec.open.ok)) return '沒有在 Windows 上打開成功';
  return null;
}