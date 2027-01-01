// inkstone/arcrun-rag#452：使用案例頁。LINE 自動回覆、短網址兩頁 12-19 已定下架（#452 comment 1797502534188634），只留 /use/ai-knowledge-base；
// inkstone/InkStoneCo#413：新增 /use/multi-ai（只上 stage，prod 等 #408 結果與 #407 第 3 則 leo 簽）。
// 文字照票上 AR 行銷最新一則（Stitch 稿 16231459055771995415 的三張桌機稿＋票上更正）；
// 知識庫頁按鈕下那行以 leo 12-17 的字為準：「要跟同事一起用？HQ 企業版封測中，開放申請。」（Stitch 稿那行寫錯）。
// 共通規定（票上）：無作者卡、按鈕一律「安裝 Arcrun」不寫免費、用 arcrun.dev 現有頁尾、不嵌 YouTube、
// 以「Arcrun 團隊／我們」發聲、數字格無框無陰影。配色用 Arcrun CIS token（不用 Stitch 的綠）。
// 不進 sitemap、不對外推——上 prod 前要 AHub 簽核（見票）。
import { USECASE_IMAGES } from './usecase-images.js';

export const USECASE_PATHS = ['/use/ai-knowledge-base', '/use/multi-ai'];

const IMG_SIZE = {
  'kb-hero': [672, 362], 'kb-s1': [647, 266], 'kb-s2': [720, 401], 'kb-feat': [672, 622],
};

// /use/img/<name>.webp
export function usecaseImage(pathname) {
  const m = pathname.match(/^\/use\/img\/([a-z0-9-]+)\.webp$/);
  if (!m || !USECASE_IMAGES[m[1]]) return null;
  const bin = atob(USECASE_IMAGES[m[1]]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, {
    headers: { 'content-type': 'image/webp', 'cache-control': 'public, max-age=86400' },
  });
}

function esc(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function img(name, alt) {
  const [w, h] = IMG_SIZE[name];
  return `<figure class="shot"><img src="/use/img/${name}.webp" width="${w}" height="${h}" alt="${esc(alt)}" loading="lazy"></figure>`;
}

// 大前案例區塊：三頁共用同一份（票上原文）
const DAQIAN = `
<section class="case" id="case"><div class="wrap">
  <p class="kicker">案例</p>
  <h2>大前科技：售服知識庫</h2>
  <p class="lead">大前科技整合 Arcrun 知識庫建置與智慧問答平台，把客服情境資料、售服紀錄及產線異常處理經驗整理成可檢索的企業知識庫。</p>
  <div class="nums">
    <div class="num"><b>近 3,000 筆</b><span>異常代碼及維修資料</span></div>
    <div class="num"><b>約 30 分鐘 → 約 3 分鐘</b><span>查一次資料</span></div>
    <div class="num"><b>90%</b><span>查詢效率提升</span></div>
  </div>
  <p class="case-links">
    <a href="https://money.udn.com/money/story/5635/9926089" target="_blank" rel="noopener">看經濟日報報導 →</a>
    <a href="https://youtu.be/nhypVKbiS94" target="_blank" rel="noopener">看大前的專訪影片 →</a>
  </p>
  <p class="src">資料來源：經濟日報，2026-12-16。</p>
</div></section>`;

export const USECASE_PAGES = {
  '/use/ai-knowledge-base': {
    title: 'AI 知識庫：跟你公司的知識對話 — Arcrun',
    desc: '用 Arcrun 的知識庫把筆記與文件整理成知識卡，打幾個字問，拿到答案和出處。',
    h1: '跟你公司的知識對話。',
    sub: '每個答案都附出處。',
    hero: ['kb-hero', '知識庫搜尋：搜尋框、關鍵字與圖譜兩種找法、問 AI'],
    pains: ['同一個問題，新人問了十次', '資料散在 LINE、雲端、個人電腦', 'AI 亂答，不知道從哪來'],
    steps: [
      ['安裝 Arcrun，加裝「知識庫」「知識庫搜尋」', ['kb-s1', 'Arcrun 市集裡的知識庫與知識庫搜尋']],
      ['寫筆記或放文件，自動整理成知識卡', ['kb-s2', '知識庫：左邊是資料夾與規章條文，右邊讀選到的卡']],
      ['打幾個字問，拿到答案和出處', null],
    ],
    feature: `<p class="feat-line">打開總圖，看你的公司知道哪些事。</p>${img('kb-feat', '知識總圖：圓點是人、公司或概念，線是它們之間的關係')}`,
    afterCta: '要跟同事一起用？HQ 企業版封測中，開放申請。',
  },
};

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
:root{--cis-ink:#17181A;--cis-paper:#FDFCFB;--cis-canvas:#F2F1ED;--cis-muted:#9A978F;--cis-relation:#B04A2F;--cis-relation-dark:#D9784F;
--bg:var(--cis-paper);--bg2:var(--cis-canvas);--ink:var(--cis-ink);--muted:#6b6961;--accent:var(--cis-relation);
--btn-grad:linear-gradient(90deg,var(--cis-relation),var(--cis-relation-dark));--btn-ink:var(--cis-paper)}
@media (prefers-color-scheme:dark){:root{--bg:var(--cis-ink);--bg2:#1c1d20;--ink:var(--cis-paper);--muted:var(--cis-muted);--accent:var(--cis-relation-dark);--btn-ink:var(--cis-ink)}}
body{background:var(--bg);color:var(--ink);font-family:-apple-system,"IBM Plex Sans","PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;line-height:1.7;font-size:16px}
.wrap{max-width:1100px;margin:0 auto;padding:0 1.2rem}
section{padding:3.2rem 0}
section.alt{background:var(--bg2)}
h1{font-size:clamp(1.9rem,5vw,3rem);line-height:1.25;font-weight:800;letter-spacing:-.01em}
h2{font-size:clamp(1.4rem,3.2vw,2rem);line-height:1.3;font-weight:800;margin-bottom:1.2rem}
.sub{font-size:1.2rem;color:var(--muted);margin-top:.6rem}
.hero .wrap{display:grid;gap:2rem;align-items:center}
@media (min-width:860px){.hero .wrap{grid-template-columns:1fr 1.1fr}}
.btn{display:inline-block;margin-top:1.4rem;background:var(--btn-grad);color:var(--btn-ink);font-weight:700;text-decoration:none;padding:.8rem 1.6rem;border-radius:.6rem;font-size:1.05rem}
.btn:hover{filter:brightness(1.06)}
.shot{margin:0}
.shot img{display:block;width:100%;height:auto;border-radius:.6rem;border:1px solid rgba(127,127,127,.25);background:#fff}
.grid3{display:grid;gap:1rem}
@media (min-width:860px){.grid3{grid-template-columns:repeat(3,1fr)}}
.pain{background:var(--bg);border-radius:.6rem;padding:1.1rem 1.2rem;font-weight:600;border-left:4px solid var(--accent)}
.step{display:flex;flex-direction:column;gap:.8rem}
.step .no{display:inline-flex;width:2rem;height:2rem;border-radius:50%;align-items:center;justify-content:center;background:var(--accent);color:var(--btn-ink);font-weight:800}
.step p{font-weight:600;font-size:1.05rem}
.feat-line{font-size:1.25rem;font-weight:700;margin-bottom:1.2rem}
.feature .shot{max-width:680px}
.cmp{width:100%;max-width:680px;border-collapse:collapse;font-size:1rem}
.cmp th,.cmp td{padding:.7rem .8rem;text-align:left;border-bottom:1px solid rgba(127,127,127,.3)}
.cmp thead th{color:var(--muted);font-weight:600}
.cmp td:last-child{color:var(--accent);font-weight:700}
.case .kicker{color:var(--accent);font-weight:700;letter-spacing:.08em;margin-bottom:.3rem}
.case .lead{max-width:760px;font-size:1.08rem}
.nums{display:grid;gap:1.4rem;margin:1.8rem 0}
@media (min-width:860px){.nums{grid-template-columns:repeat(3,1fr)}}
.num b{display:block;font-size:clamp(1.4rem,3vw,1.9rem);font-weight:800;color:var(--accent);line-height:1.3}
.num span{color:var(--muted)}
.case-links{display:flex;flex-wrap:wrap;gap:.6rem 1.6rem}
.case-links a{color:var(--accent);font-weight:700;text-decoration:none}
.case-links a:hover{text-decoration:underline}
.src{font-size:.85rem;color:var(--muted);margin-top:.8rem}
.cta{text-align:center;padding-top:1rem}
.cta .after{margin-top:1rem;color:var(--muted)}
footer{padding:2rem 0 2.6rem;text-align:center;font-size:.9rem;color:var(--muted);border-top:1px solid rgba(127,127,127,.2)}
footer a{color:inherit}
footer span{margin:0 .4rem}
`;


// inkstone/InkStoneCo#413：/use/multi-ai。字照 #407 第 3 則已簽待簽文字；大前段沿用上面 DAQIAN 原文（不用 Stitch 補的字）。
const MULTI = {
  title: 'Claude、ChatGPT 都在用？讓它們讀同一份交代 — Arcrun',
  desc: '很多人同時用好幾個 AI，每個都要重講一遍。Arcrun 幫你在雲端開一座塔台，背景和規則寫進去一次，接上的 AI 開工前都讀得到。',
  h1: 'Claude、ChatGPT 都在用？讓它們讀同一份交代。',
  intro: '很多人現在同時用好幾個 AI：一個寫程式、一個寫文案、一個查資料。麻煩的是，每個 AI 都要重新講一次你是誰、在做什麼、有哪些規矩。講漏一句，它就照自己的猜測做。',
  how: 'Arcrun 幫你在雲端開一座塔台。背景、規則、要做的事寫進去一次，接上塔台的 AI 開工前都讀得到。',
  steps: [
    ['⬇', '安裝 Arcrun，拿到你的雲端 MCP 網址。'],
    ['🔗', '把這個網址加進你用的 AI 的 MCP 連接設定。'],
    ['📚', '把背景和規則寫進知識庫，之後換哪個 AI 都不用重講。'],
  ],
  faq: [
    ['我要先會寫程式嗎？', '不用。照官網四步裝好，再把網址貼進 AI 的設定。'],
    ['公司要一起用？', 'HQ 企業版封測中，開放申請。'],
  ],
};

const MULTI_CSS = `
.tower{display:flex;align-items:center;justify-content:center;background:var(--bg2);border:1px solid rgba(127,127,127,.25);border-radius:.8rem;padding:2rem;min-height:300px}
.tower svg{width:100%;max-width:400px;height:auto}
.tower .chip{fill:var(--bg);stroke:rgba(127,127,127,.5);stroke-width:1.5}
.tower .chip-t{fill:var(--ink);font-size:13px;font-weight:600;text-anchor:middle}
.tower .ln{stroke:rgba(127,127,127,.5);stroke-width:1.5;stroke-dasharray:4 4}
.tower .hub{fill:var(--bg);stroke:var(--accent);stroke-width:2}
.tower .hub-in{fill:var(--bg2)}
.intro{font-size:1.1rem;color:var(--muted);margin-top:1.2rem;max-width:34em}
.center{text-align:center;max-width:44rem;margin:0 auto}
.center p{font-size:1.15rem;color:var(--muted)}
.steps3{display:grid;gap:2rem;max-width:62rem;margin:0 auto}
@media (min-width:860px){.steps3{grid-template-columns:repeat(3,1fr)}}
.steps3 .step{align-items:center;text-align:center}
.steps3 .ic{font-size:1.6rem;line-height:1}
.faq{max-width:46rem;margin:0 auto;display:grid;gap:.8rem}
.faq details{background:var(--bg);border:1px solid rgba(127,127,127,.3);border-radius:.7rem;padding:1.1rem 1.3rem}
.faq summary{cursor:pointer;font-weight:700;font-size:1.1rem;list-style:none}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"＋";float:right;color:var(--muted)}
.faq details[open] summary::after{content:"－"}
.faq details p{margin-top:.8rem;color:var(--muted)}
`;

const TOWER_SVG = `<svg role="img" aria-label="Claude、ChatGPT、Cursor、Gemini 四個 AI 都連到同一座雲端塔台" viewBox="0 0 400 280" fill="none" xmlns="http://www.w3.org/2000/svg">
<line class="ln" x1="200" y1="140" x2="80" y2="56"/><line class="ln" x1="200" y1="140" x2="320" y2="56"/>
<line class="ln" x1="200" y1="140" x2="80" y2="224"/><line class="ln" x1="200" y1="140" x2="320" y2="224"/>
<circle class="hub" cx="200" cy="140" r="38"/><circle class="hub-in" cx="200" cy="140" r="30"/>
<text class="chip-t" x="200" y="145" style="font-size:14px">塔台</text>
<rect class="chip" x="34" y="38" width="92" height="36" rx="18"/><text class="chip-t" x="80" y="61">Claude</text>
<rect class="chip" x="274" y="38" width="92" height="36" rx="18"/><text class="chip-t" x="320" y="61">ChatGPT</text>
<rect class="chip" x="34" y="206" width="92" height="36" rx="18"/><text class="chip-t" x="80" y="229">Cursor</text>
<rect class="chip" x="274" y="206" width="92" height="36" rx="18"/><text class="chip-t" x="320" y="229">Gemini</text>
</svg>`;

function multiAiPage(opts) {
  const m = MULTI;
  const install = opts.installBase + '/';
  const steps = m.steps.map(([ic, t], i) => `
    <div class="step"><span class="no">${i + 1}</span><span class="ic" aria-hidden="true">${ic}</span><p>${esc(t)}</p></div>`).join('');
  const faq = m.faq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('');
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(m.title)}</title>
<meta name="description" content="${esc(m.desc)}">
<style>${CSS}${MULTI_CSS}</style>
</head>
<body>
<header class="hero"><section><div class="wrap">
  <div>
    <h1>${esc(m.h1)}</h1>
    <p class="intro">${esc(m.intro)}</p>
    <a class="btn" href="${install}">安裝 Arcrun</a>
  </div>
  <div class="tower">${TOWER_SVG}</div>
</div></section></header>

<section class="alt"><div class="wrap center">
  <h2>Arcrun 怎麼做</h2>
  <p>${esc(m.how)}</p>
</div></section>

<section><div class="wrap">
  <div class="steps3">${steps}
  </div>
</div></section>

<section class="alt"><div class="wrap"><div class="faq">${faq}</div></div></section>
${DAQIAN}
<section class="cta"><div class="wrap">
  <a class="btn" href="${install}">安裝 Arcrun</a>
</div></section>

<footer><div class="wrap">
  <a href="/privacy">隱私政策</a><span aria-hidden="true">·</span><a href="/support">技術支援</a><span aria-hidden="true">·</span><a href="/license">授權條款</a><span aria-hidden="true">·</span><a href="${opts.docsBase}/">使用說明</a>
</div></footer>
</body>
</html>`;
}

// opts: { installBase, docsBase }（不帶結尾斜線）
export function usecasePage(pathname, opts) {
  if (pathname.replace(/\/+$/, '') === '/use/multi-ai') return multiAiPage(opts);
  const p = USECASE_PAGES[pathname.replace(/\/+$/, '')];
  if (!p) return null;
  const install = opts.installBase + '/';
  const steps = p.steps.map(([text, shot], i) => `
    <div class="step"><span class="no">${i + 1}</span><p>${esc(text)}</p>${shot ? img(shot[0], shot[1]) : ''}</div>`).join('');
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.desc)}">
<style>${CSS}</style>
</head>
<body>
<header class="hero"><section><div class="wrap">
  <div>
    <h1>${esc(p.h1)}</h1>
    <p class="sub">${esc(p.sub)}</p>
    <a class="btn" href="${install}">安裝 Arcrun</a>
  </div>
  ${img(p.hero[0], p.hero[1])}
</div></section></header>

<section class="alt"><div class="wrap">
  <h2>你可能也遇過</h2>
  <div class="grid3">${p.pains.map((t) => `<div class="pain">${esc(t)}</div>`).join('')}</div>
</div></section>

<section><div class="wrap">
  <h2>三步驟開始</h2>
  <div class="grid3">${steps}
  </div>
</div></section>

<section class="alt feature"><div class="wrap">
  ${p.feature}
</div></section>
${DAQIAN}
<section class="cta"><div class="wrap">
  <a class="btn" href="${install}">安裝 Arcrun</a>
  ${p.afterCta ? `<p class="after">${esc(p.afterCta)}</p>` : ''}
</div></section>

<footer><div class="wrap">
  <a href="/privacy">隱私政策</a><span aria-hidden="true">·</span><a href="/support">技術支援</a><span aria-hidden="true">·</span><a href="/license">授權條款</a><span aria-hidden="true">·</span><a href="${opts.docsBase}/">使用說明</a>
</div></footer>
</body>
</html>`;
}
