#!/usr/bin/env node
// run-benchmark.mjs — P8 短板齊平：免金鑰路換便宜模型前的萃取品質實測（2026-08-09）
//
// 為什麼有這支：P8 盤點（agent-memory §3.8.2）算出免金鑰路（Workers AI llama-4-scout）
// 天花板只有約 105 檔/日；候選解「換便宜模型」的品質從沒實測過（規格原文：「品質未實測」）。
// 這支腳本用 leo 的真實筆記、production 同一份 prompt（cypher-executor portal.ts
// /portal/daemon/extract）、production 同參數（max_tokens 2048, temperature 0.2），
// 對多個候選模型各跑一遍，記下：
//   1. 萃出的知識卡原文（results/<model>/<note>.md）——人可以逐張對讀
//   2. 機械評分（格式合規、三元組可解析、繁簡/英文漏出、前言雜訊）——不靠主觀評語
//   3. usage.neurons（Cloudflare 回應原生帶的實際計量）——「一天能處理幾檔」直接除出來
//
// 重跑方式（youlin 帳號，紅線：測試一律 youlin，不碰 uncle6）：
//   set -a; source <InkStoneCo>/.env; set +a
//   node run-benchmark.mjs            # 全部模型 × 全部筆記
//   node run-benchmark.mjs --model @cf/ibm-granite/granite-4.0-h-micro   # 只跑一個模型
//
// 輸入筆記住在 leo 電腦 ~/Documents/KB（他的真實 Logseq 庫，4,243 篇 md），
// 不隨 repo 散佈；metrics.json 記每篇的 sha256 前 12 碼供比對是不是同一份。
//
// 註：本檔是 Node 測試腳本，不是 Arcrun 意圖工作流；「REL」指知識卡「關聯」段的
// 三元組分隔符（與 portal.ts 同一份契約），與工作流的邊無關。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ACCOUNT = '1129efd7df2e8899d537e9c8fbabb6cb'; // youlin（D37 stage；測試唯一指定帳號）
const TOKEN = process.env.CLOUDFLARE_API_TOKEN_YOULIN_CC_USE;
if (!TOKEN) {
  console.error('缺 CLOUDFLARE_API_TOKEN_YOULIN_CC_USE（source InkStoneCo/.env）');
  process.exit(2);
}

const KB = join(process.env.HOME, 'Documents/KB');

// 8 篇真實筆記：長文章／短文／技術教學／故事觀點／中英混寫／Logseq 巢狀 journal
const NOTES = [
  { page: '如果愛因斯坦失憶了：為什麼企業「 AI 知識庫 」要像樂高一樣原子化？', file: 'pages/數位轉型/如果愛因斯坦失憶了：為什麼企業「 AI 知識庫 」要像樂高一樣原子化？.md' },
  { page: '停！後退 10 步', file: 'pages/教學/停！後退 10 步.md' },
  { page: '我學習時間管理的歷程', file: 'pages/學習/我學習時間管理的歷程.md' },
  { page: '用 Google 試算表 QUERY 複雜篩選 FILTER', file: 'pages/數位轉型/用 Google 試算表 QUERY 複雜篩選 FILTER.md' },
  { page: '消磨番茄時間小休息的 3 種方法', file: 'pages/學習/消磨番茄時間小休息的 3 種方法.md' },
  { page: '掌握情報比做事重要', file: 'pages/掌握情報比做事重要.md' },
  { page: 'Build ZK with Logseq', file: 'pages/Build ZK with Logseq.md' },
  { page: '2026_07_14 日誌', file: 'journals/2026_07_14.md' },
];

// 候選模型（est = 官方牌價換算的每檔估計 neurons，抓自 /ai/models/search 2026-08-09）
const MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct', // 現役 baseline，est≈95
  '@cf/ibm-granite/granite-4.0-h-micro',     // 規格點名的最便宜候選，est≈9.2
  '@cf/zai-org/glm-4.7-flash',               // 中文強項候選，est≈33
  '@cf/qwen/qwen3-30b-a3b-fp8',              // 中文強項候選，est≈27
  '@cf/meta/llama-3.2-3b-instruct',          // 小模型對照組，est≈27
];

// —— 與 cypher-executor/src/routes/portal.ts /portal/daemon/extract 完全同一份契約 ——
// REL＝知識卡「關聯」段的三元組分隔符（兩個大於號），與 portal.ts 同寫法。
const REL = '>'.repeat(2);
function buildPrompt(pageName, srcText) {
  return (
    `把以下原稿重寫成定稿知識卡（正體中文）。直接輸出卡片本身：第一行必須是「# ${pageName}」，` +
    `不要任何前言、思考過程、英文草稿或說明。格式：\n# ${pageName}\n## 一句話定義\n（一行）\n` +
    `## 要點\n- （3-12 條，具體、含數字條件）\n## 關鍵實體\n- **實體名** — 一句說明\n` +
    `## 關聯\n- 實體A ${REL} 關係 ${REL} 實體B（3-8 行，用上面實體名）\n\n原稿：\n${srcText}`
  );
}

// production 的淨化邏輯（portal.ts：取最後一個「# <頁名>」起）
function cleanCard(raw, pageName) {
  const marker = `# ${pageName}`;
  const idx = raw.lastIndexOf(marker);
  return { card: (idx >= 0 ? raw.slice(idx) : raw).trim(), preambleChars: idx > 0 ? idx : 0, markerFound: idx >= 0 };
}

async function runModel(model, pageName, text) {
  const t0 = Date.now();
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${model}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: buildPrompt(pageName, text) }],
      max_tokens: 2048,
      temperature: 0.2,
    }),
  });
  const ms = Date.now() - t0;
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.success) {
    return { ok: false, ms, error: JSON.stringify(j?.errors ?? j).slice(0, 400) };
  }
  const r = j.result ?? {};
  const out = typeof r.response === 'string' && r.response.trim()
    ? r.response
    : (r.choices?.[0]?.message?.content ?? '');
  return { ok: true, ms, raw: out, usage: r.usage ?? j.usage ?? null };
}

// —— 機械評分（全部可重算，不含主觀分）——
const SIMPLIFIED = '习为义乐书买乱产亲亿仅从众优会伤体余个丰临举么乡争亏云门开关问间闻风飞马鸟龙齐岁历万与专业丛东丝两严丧仆仓仪们价伟传这进远违连迟邮邓际陆隶隐难页顶顷项顺须顽顾顿颁颂预领颇颈说读谁课谈谊语误谣谢谱谷贝贞负财货质贩贪贫贬购贮贯';
// 三元組行：「- A ‹REL› 關係 ‹REL› B」（REL＝兩個大於號，動態組出正規式）
const relRe = new RegExp(`^-\\s*(.+?)\\s*${REL}\\s*(.+?)\\s*${REL}\\s*(.+?)\\s*$`);
function score(card, pageName, meta) {
  const lines = card.split('\n');
  const sec = (name) => lines.some((l) => l.trim().replace(/\s+/g, ' ').startsWith(`## ${name}`));
  const sectionOf = (name) => {
    const i = lines.findIndex((l) => l.trim().startsWith(`## ${name}`));
    if (i < 0) return [];
    const rest = lines.slice(i + 1);
    const j = rest.findIndex((l) => l.trim().startsWith('## ') || l.trim().startsWith('# '));
    return (j < 0 ? rest : rest.slice(0, j)).filter((l) => l.trim().startsWith('-'));
  };
  const points = sectionOf('要點');
  const entities = sectionOf('關鍵實體');
  const relLines = sectionOf('關聯');
  const validRels = relLines.filter((l) => relRe.test(l.trim()));
  // 關聯裡的實體有沒有出現在關鍵實體清單（規格要求「用上面實體名」）
  const entNames = entities.map((l) => (l.match(/\*\*(.+?)\*\*/) || [])[1]).filter(Boolean);
  let relEntityHits = 0, relEntityTotal = 0;
  for (const l of validRels) {
    const m = l.trim().match(relRe);
    for (const side of [m[1], m[3]]) {
      relEntityTotal++;
      if (entNames.some((n) => side.includes(n) || n.includes(side))) relEntityHits++;
    }
  }
  const simpChars = [...card].filter((ch) => SIMPLIFIED.includes(ch)).length;
  // 英文漏出：整行以英文為主的行數（排除 code/URL 行）
  const engLines = lines.filter((l) => {
    const t = l.trim();
    if (!t || t.startsWith('http') || t.includes('://')) return false;
    const ascii = (t.match(/[A-Za-z]/g) || []).length;
    return ascii > t.length * 0.6 && t.length > 20;
  }).length;
  const thinkLeak = /<think>|<\/think>|思考[:：]|reasoning/i.test(card.slice(0, 200));
  return {
    starts_with_title: card.startsWith(`# ${pageName}`),
    has_all_sections: sec('一句話定義') && sec('要點') && sec('關鍵實體') && sec('關聯'),
    points_count: points.length,
    points_in_range: points.length >= 3 && points.length <= 12,
    entities_count: entities.length,
    rel_lines: relLines.length,
    rel_valid: validRels.length,
    rel_valid_in_range: validRels.length >= 3 && validRels.length <= 8,
    rel_entity_consistency: relEntityTotal ? +(relEntityHits / relEntityTotal).toFixed(2) : 0,
    simplified_chars: simpChars,
    english_lines: engLines,
    think_leak: thinkLeak,
    preamble_chars: meta.preambleChars,
    marker_found: meta.markerFound,
    card_chars: card.length,
  };
}

const onlyModel = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : null;
const metrics = [];
for (const note of NOTES) {
  const abs = join(KB, note.file);
  const text = readFileSync(abs, 'utf8');
  const sha = createHash('sha256').update(text).digest('hex').slice(0, 12);
  for (const model of MODELS) {
    if (onlyModel && model !== onlyModel) continue;
    process.stderr.write(`▶ ${model} × ${note.page} … `);
    const r = await runModel(model, note.page, text);
    const slug = model.split('/').pop();
    const dir = join(HERE, 'results', slug);
    mkdirSync(dir, { recursive: true });
    const safe = note.page.replace(/[/\\:*?"<>|]/g, '_');
    if (!r.ok) {
      console.error(`❌ ${r.error}`);
      metrics.push({ model, note: note.page, input_sha: sha, ok: false, error: r.error, ms: r.ms });
      continue;
    }
    const { card, preambleChars, markerFound } = cleanCard(r.raw, note.page);
    writeFileSync(join(dir, `${safe}.md`), card + '\n');
    if (preambleChars > 0) writeFileSync(join(dir, `${safe}.raw.txt`), r.raw); // 前言雜訊留原始檔供查
    const s = score(card, note.page, { preambleChars, markerFound });
    metrics.push({
      model, note: note.page, input_sha: sha, input_chars: text.length, ok: true, ms: r.ms,
      usage: r.usage, score: s,
    });
    console.error(`✅ ${r.ms}ms  neurons=${r.usage?.neurons ?? '?'}  card=${s.card_chars}字`);
    await new Promise((res2) => setTimeout(res2, 800)); // 節流，跟 daemon pace 同精神
  }
}
const outPath = join(HERE, 'results', 'metrics.json');
const prev = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : [];
const merged = prev.filter((p) => !metrics.some((m) => m.model === p.model && m.note === p.note)).concat(metrics);
writeFileSync(outPath, JSON.stringify(merged, null, 2));
console.error(`\n📊 寫入 ${outPath}（${merged.length} 筆）`);
