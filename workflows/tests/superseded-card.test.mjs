// superseded-card.test.mjs — inkstone/arcrun-rag#445：frontmatter 標了被取代的卡，
// 收進來時帶 deprecated 狀態與取代者；沒標的卡寫進去的東西與從前逐字相同。
// 跑的是 YAML 裡真的那幾段 code（prep／parse_card），不抄一份。
import fs from 'node:fs';
import { codeOf } from './_yaml-code.mjs';

const yamlPath = new URL('../rag-ingest-card.local.yaml', import.meta.url).pathname;
const yaml = fs.readFileSync(yamlPath, 'utf8');
const prep = new Function('input', codeOf(yaml, 'prep'));
const parseCard = new Function('input', codeOf(yaml, 'parse_card'));

let pass = 0, fail = 0;
const t = (label, cond, extra = '') => {
  cond ? (console.log('PASS:', label), pass++) : (console.log('FAIL:', label, extra), fail++);
};

const SEP = ' ' + '>'.repeat(2) + ' ';
const body = `# 頁\n## 摘要\n獨有字詞zzqq\n## 關聯\n- ${['A', '依賴', 'B'].join(SEP)}\n`;
const payload = (md) => ({ page_name: '頁', path: 'x/頁.md', library: 'kb', machine: 'm1', machine_label: 'Mac', card_content: md });
function run(md) {
  const p = payload(md);
  const pr = prep(p); const pd = pr.data ?? pr;
  const pc = parseCard({ card: md, page_name: p.page_name, path: p.path, library: p.library, machine: p.machine,
    machine_label: p.machine_label, card_hash: pd.card_hash, meta_extra: pd.meta_extra });
  const r = pc.data ?? pc;
  // 照 post_block 的 metadata_json 樣板拼一次，確認真的是合法 JSON
  const tpl = yaml.match(/metadata_json:\s*"((?:[^"\\]|\\.)*)"/g).find((x) => x.includes('card_rels'));
  const raw = JSON.parse(tpl.replace(/^metadata_json:\s*/, ''));
  const metas = r.blocks.map((b) => JSON.parse(raw.replace(/\{\{block\.(\w+)\}\}/g, (_, k) => String(b[k] ?? ''))));
  return { pd, r, metas };
}

{
  const { pd, metas } = run(body);
  t('一般卡：meta_extra 空、三元組 status active', pd.meta_extra === '' && pd.card_status === 'active');
  t('一般卡：block metadata 沒有 status／superseded_by 鍵', metas.every((m) => !('status' in m) && !('superseded_by' in m)));
}
{
  const { pd, metas } = run(`---\ntitle: 頁\nsuperseded_by: cards/新頁.md\n---\n${body}`);
  t('superseded_by：判定被取代', pd.card_status === 'superseded');
  t('superseded_by：每個 block 帶 deprecated 與取代者', metas.length > 0 && metas.every((m) => m.status === 'deprecated' && m.superseded_by === 'cards/新頁.md'), JSON.stringify(metas));
  t('原有 metadata 欄位照舊', metas.every((m) => m.source_path === 'x/頁.md' && m.library === 'kb' && m.card_hash));
}
{
  const { metas } = run(`---\nstatus: superseded\n---\n${body}`);
  t('status: superseded（沒寫取代者）：deprecated，superseded_by 為空字串', metas.every((m) => m.status === 'deprecated' && m.superseded_by === ''));
}
{
  const { metas } = run(`---\nsuperseded_by: "路徑 \"引號\".md"\n---\n${body}`);
  t('取代者含引號：metadata 仍是合法 JSON', metas.every((m) => m.status === 'deprecated'));
}
{
  const a = run(`---\nstatus: active\n---\n${body}`);
  t('frontmatter status: active：不當成被取代', a.pd.meta_extra === '');
  const b = run(`# 頁\n內文提到 superseded_by: x 與 status: superseded 不算\n`);
  t('內文（非 frontmatter）出現同名字樣：不算', b.pd.meta_extra === '');
  const c = run(`---\nsuperseded_by:\n---\n${body}`);
  t('superseded_by 空值：不算', c.pd.meta_extra === '');
}
{
  const a = run(body).pd.card_hash;
  const b = run(`---\nsuperseded_by: n.md\n---\n${body}`).pd.card_hash;
  t('加上 superseded_by 內容指紋就變（重送會替換舊 block）', a !== b);
}
t('post_const_status 跟著卡的狀態', /post_const_status:[\s\S]*?content:\s*"\{\{prep\.data\.card_status\}\}"/.test(yaml));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
