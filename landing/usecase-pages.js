// inkstone/arcrun-rag#452：三個使用案例頁（/use/line-auto-reply、/use/ai-knowledge-base、/use/utm-short-link）
// 文字照票上 AR 行銷最新一則（Stitch 稿 16231459055771995415 的三張桌機稿＋票上更正）；
// 知識庫頁按鈕下那行以 leo 12-17 的字為準：「要跟同事一起用？HQ 企業版封測中，開放申請。」（Stitch 稿那行寫錯）。
// 共通規定（票上）：無作者卡、按鈕一律「安裝 Arcrun」不寫免費、用 arcrun.dev 現有頁尾、不嵌 YouTube、
// 以「Arcrun 團隊／我們」發聲、數字格無框無陰影。配色用 Arcrun CIS token（不用 Stitch 的綠）。
// 不進 sitemap、不對外推——上 prod 前要 AHub 簽核（見票）。
import { USECASE_IMAGES } from './usecase-images.js';

export const USECASE_PATHS = ['/use/line-auto-reply', '/use/ai-knowledge-base', '/use/utm-short-link'];

const IMG_SIZE = {
  'line-hero': [831, 190], 'line-s1': [623, 476],
  'kb-hero': [672, 362], 'kb-s1': [647, 266], 'kb-s2': [720, 401], 'kb-feat': [672, 622],
  'sl-hero': [831, 450], 'sl-s1': [647, 98],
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
    <a href="https://money.udn.com/money/story/5737/9926089" target="_blank" rel="noopener">看經濟日報報導 →</a>
    <a href="https://youtu.be/nhypVKbiS94" target="_blank" rel="noopener">看大前的專訪影片 →</a>
  </p>
  <p class="src">資料來源：經濟日報，2026-12-16。</p>
</div></section>`;

export const USECASE_PAGES = {
  '/use/line-auto-reply': {
    title: 'LINE 自動回覆：客人半夜傳 LINE，AI 先回 — Arcrun',
    desc: '用 Arcrun 的 IM 機器人接 LINE 官方帳號：AI 先回客人，你隨時接手，它記得你怎麼說。',
    h1: '客人半夜傳 LINE，AI 先回。',
    sub: '你隨時接手，它記得你怎麼說。',
    hero: ['line-hero', 'IM 機器人的對話頁：LINE 官方帳號的訊息打進來之後，對話會出現在這裡'],
    pains: ['關鍵字要一字不差才觸發', '下班後訊息堆到隔天', '問法太多，關鍵字補不完'],
    steps: [
      ['安裝 Arcrun，加裝「IM 機器人」', ['line-s1', '在 Arcrun 市集加裝 IM 機器人時的確認畫面']],
      ['填 LINE 金鑰（Messaging API）', null],
      ['小六開始回；要接手就在同一頁打字', null],
    ],
    feature: '<p class="feat-line">談價錢、約開會，小六不自己答應，會等你。</p>',
  },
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
  '/use/utm-short-link': {
    title: 'UTM 短網址：一條短網址，分清楚人從哪來 — Arcrun',
    desc: '用 Arcrun 的短網址 App，在你自己的網域上產生帶 UTM 的短網址。',
    h1: '一條短網址，分清楚人從哪來。',
    sub: '用你自己的網域，不用別人的。',
    hero: ['sl-hero', '短網址 App：建立短網址與轉址兩條工作流'],
    pains: ['UTM 參數太長，貼出去很醜', '公用短網址看不出是你的品牌', '不知道哪個貼文帶來客人'],
    steps: [
      ['安裝 Arcrun，加裝「短網址」', ['sl-s1', 'Arcrun 市集裡的短網址']],
      ['在網站前面接一小段轉接（照 App 說明）', null],
      ['填網址、管道、媒介、活動 → 拿到 /go/代號', null],
    ],
    feature: `
<table class="cmp">
  <thead><tr><th></th><th>公用短網址</th><th>Arcrun 短網址</th></tr></thead>
  <tbody>
    <tr><th>網域</th><td>別人的</td><td>你的</td></tr>
    <tr><th>UTM</th><td>要自己組</td><td>填欄位自動帶</td></tr>
    <tr><th>同樣輸入</th><td>可能不同</td><td>永遠同一個代號</td></tr>
  </tbody>
</table>`,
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

// opts: { installBase, docsBase }（不帶結尾斜線）
export function usecasePage(pathname, opts) {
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
