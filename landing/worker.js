/**
 * arcrun-landing — Arcrun RAG landing page + 辨識碼中央服務
 *
 * 2026-07-27（leo）：「把 rag.arcrun.dev 的有關 demo 的介紹拿掉，直接叫他安裝」
 *   移除＝① hero 的「先動手玩 Demo」按鈕 ②「動手玩：一分鐘看懂它厲害在哪」整區
 *          ③ 該區專用的 .demo-points/.demo-point/.demo-cta CSS（不留孤兒樣式）
 *   保留＝專業人員區（GitHub 自訂安裝），它原本包在 demo section 裡，非 demo 內容。
 *   ⚠️ 2026-08-08 補記：那個共用示範站已退場，repo 內任何文件/腳本都不再導向它
 *      （判準見 repo CLAUDE.md「範例在哪、測試在哪」）。要不要真的把站關掉＝leo 的閘。
 *   ⚠️ 說明寫在這裡而非 HTML/CSS 註解——那兩種都會送到瀏覽器，view-source 仍看得到
 *      demo 字樣（第一次就是這樣被自己的驗證抓到）。要復原＝git revert 該 commit。
 *
 * 端點：
 *   GET  /                        → 單頁 landing（內嵌 HTML，v2：用戶的指南針）
 *   POST /api/request-code        → {email, subscribe} 登記並發辨識碼（冪等）
 *   POST /api/verify-code         → {email, code} 驗證辨識碼
 *   POST /api/send-password-reset → {email, api_origin, ticket} 代寄「修改密碼」連結（D62，
 *                                    arcrun-rag#38/#69）——我們是郵差，回頭打 api_origin 的
 *                                    /portal/password/relay-verify 確認票是真的才寄，見該函式註解
 *   GET  /api/health              → {ok:true}
 *   *    未知路徑（catch-all）      → 瀏覽器導覽（Accept 帶 text/html）給人看的 404 頁；
 *                                    其他呼叫方（API/curl）維持 {ok:false,error:"not found"}（arcrun-rag#74）
 *
 * 綁定：
 *   KV: SIGNUPS
 *   env.EMAIL_ENABLED ("true" 時走寄信路徑，需 send_email binding SEND_EMAIL)
 */

import { LICENSE_TEXT } from "./license-text.js";
import { usecasePage, usecaseImage } from "./usecase-pages.js";
import { LLMS_TXT, BLOG_INDEX_HTML, BLOG_ARTICLE_HTML } from "./blog-pages.js";
import { BLOG_IMAGE_B64_1 } from "./blog-image-1.js";
import { BLOG_IMAGE_B64_2 } from "./blog-image-2.js";
import { BLOG_IMAGE_B64_3 } from "./blog-image-3.js";

// 辨識碼字元集：大寫去混淆字元（去 0/O/1/I）
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const RATE_LIMIT_PER_MINUTE = 10;

/** 同一 email 冪等重寄的冷卻窗：窗內重複請求不再寄信（防連點灌信，§3 Bug B） */
const RESEND_COOLDOWN_MS = 60_000;

// 🔴 arcrun-rag#29 驗收帶出的坑（2026-08-09）：landing-staging 上的「前往安裝」按鈕、
// 辨識碼信、版本查詢 API 全部寫死 install.arcrun.dev／rag.arcrun.dev（prod）。
// 查過 `git log -S"INSTALL_BASE"／-S"installBase"`＋t185（07d97ac，2026-08-04）：
// 那次是「nav bar 從 0 加到有」，從沒人做過環境感知，是新坑不是舊坑重犯。
// 跟 installer/oauth-prototype/worker.js 同一批坑、同一天在那邊修過
// （siteBase／docsBase 同款模式，這裡沿用不重新發明）。
// 最重要的一個：landing-staging 的 /api/latest 查詢以前打的是 prod 的安裝器，
// 導致 stage 頁面顯示 prod 的版本號，不是 stage 自己剛出的那個版本。
const DEFAULT_INSTALL_BASE = 'https://install.arcrun.dev';
function installBase(env) {
  return (env && env.INSTALL_BASE ? String(env.INSTALL_BASE) : DEFAULT_INSTALL_BASE).replace(/\/+$/, '');
}
const DEFAULT_DOCS_BASE = 'https://rag.arcrun.dev/docs';
function docsBase(env) {
  return (env && env.DOCS_BASE ? String(env.DOCS_BASE) : DEFAULT_DOCS_BASE).replace(/\/+$/, '');
}

// inkstone/Arcrun#649（總監裁定「兩站合一」）：arcrun.dev 與 rag.arcrun.dev 是同一個站、同一支 worker。
// 這支 worker 自己出 /、/privacy、/support、/license、/api/*；其餘頁面由 Arcrun landing（Next，Pages）出，
// 這裡只轉接——/apps、/apps/<id>（inkstone/Arcrun#622）、/_next/ 靜態檔、/integrations、/api-docs、/login、/dashboard、/mira。
// 轉接目標（APPS_BASE）是 Pages 自己的 *.pages.dev 網址，**不是 arcrun.dev**——arcrun.dev 改綁到這支 worker 之後，
// 指到它就會自己轉給自己、繞成迴圈。頁面頂端導覽由 Next 那邊的 XNav 畫（與首頁 xnav 同一組，見 xnav-parity 測試）。
const DEFAULT_APPS_BASE = 'https://arcrun-landing.pages.dev';
function appsBase(env) {
  return (env && env.APPS_BASE ? String(env.APPS_BASE) : DEFAULT_APPS_BASE).replace(/\/+$/, '');
}
// 公開頁（不用登入）：轉接時不帶 cookie、也不讓上游種 cookie；需要登入的頁（dashboard、mira）與 login 要帶 cookie 才運作。
const PUBLIC_NEXT_RE = /^\/apps(\/[a-z][a-z0-9_]{0,63})?\/?$/;
const SESSION_NEXT_RE = /^\/(login|dashboard|mira)(\/.*)?$/;
const OTHER_NEXT_RE = /^\/(integrations|api-docs)\/?$/;
export function isAppsPath(pathname) {
  return PUBLIC_NEXT_RE.test(pathname) || SESSION_NEXT_RE.test(pathname) || OTHER_NEXT_RE.test(pathname) || pathname.startsWith('/_next/');
}
async function proxyApps(request, env, url) {
  const base = appsBase(env);
  const up = new URL(url.pathname + url.search, base);
  const withSession = SESSION_NEXT_RE.test(url.pathname);
  const headers = { accept: request.headers.get('accept') || '*/*' };
  if (withSession && request.headers.get('cookie')) headers.cookie = request.headers.get('cookie');
  const r = await fetch(up.toString(), { method: request.method, headers, redirect: 'manual' });
  const h = new Headers(r.headers);
  if (!withSession) h.delete('set-cookie');
  // personal-brand#120：公開的 /apps、/apps/<id> 頁補 canonical、結構化資料、署名（見 seoEnrich）
  if (PUBLIC_NEXT_RE.test(url.pathname) && r.status === 200 && (h.get('content-type') || '').includes('text/html')) {
    const raw = await r.text();
    const html = /<title>[\s\S]*?<\/title>/.test(raw) ? seoEnrich(raw, url.pathname) : raw; // 沒有 title＝不是完整頁面，原樣回
    h.delete('content-length'); h.delete('content-encoding'); h.delete('etag');
    return new Response(request.method === 'HEAD' ? null : html, { status: 200, headers: h });
  }
  // 上游（middleware）的導向會寫成上游自己的網址；換成這個站的網址，不然使用者會被帶去 *.pages.dev。
  const loc = h.get('location');
  if (loc && loc.startsWith(base)) h.set('location', url.origin + loc.slice(base.length));
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

// inkstone/Arcrun#649：worker 自己出的靜態頁（/privacy、/support、/license）頂端也放同一條 xnav——
// 直接取首頁那一份（LANDING_HTML 裡的 style＋nav），不另寫第二份；這些頁不在四項之內，所以拿掉「首頁」的亮起。
function withXnav(html, env) {
  const block = (LANDING_HTML.match(/<style>\n\.xnav\{[\s\S]*?<\/nav>/) || [''])[0]
    .replace(' class="on"', '')
    .split('__INSTALL_BASE__').join(installBase(env))
    .split('__DOCS_BASE__').join(docsBase(env));
  return html.replace(/<body[^>]*>/i, (m) => m + block);
}

// ---------------------------------------------------------------------------
// inkstone/personal-brand#120（實驗 W1）：arcrun.dev 的 App 頁要被 Google 收錄、看得出用途與免費、
// 署名 Leo。Next 站原始碼不在本 repo，所以在這支 worker 轉接時補三樣東西（頁面原有文字不動）：
//   ① <link rel="canonical">（並把寫死成首頁的 og:url 換成本頁）
//   ② SoftwareApplication 結構化資料——名稱與用途取自該頁自己的 <title>／meta description，不另造文字
//   ③ 頁尾一行：免費、由 Leo（謝侑霖）開發、連回 uncle6.me/about
// 另出 /sitemap.xml（App 清單即時取自 /apps 頁，不抄第二份）與 /robots.txt 的 Sitemap 行。
// ---------------------------------------------------------------------------
export const SITE_ORIGIN = 'https://arcrun.dev';
const AUTHOR_URL = 'https://uncle6.me/about';
// Leo 12/13（經 Duet 放行 personal-brand#120）：「HQ 先不標免費」——收費與否未定的 App 不寫免費、不帶 price 0
export const NOT_MARKED_FREE = new Set(['hq']);

function escHtml(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function unescHtml(t) {
  return String(t).replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&');
}

export function seoEnrich(html, pathname) {
  const clean = pathname.replace(/\/+$/, '') || '/apps';
  const canonical = SITE_ORIGIN + clean;
  const isApp = clean !== '/apps';
  const appId = isApp ? clean.split('/').pop() : '';
  const markFree = isApp && !NOT_MARKED_FREE.has(appId);
  const title = unescHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').trim();
  const desc = unescHtml((html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '').trim();
  const name = title.replace(/\s*[—-]\s*arc\s*>>\s*run\s*$/i, '').trim() || clean.split('/').pop();

  let head = `<link rel="canonical" href="${canonical}"/>`;
  html = html.replace(/<meta property="og:url" content="[^"]*"\s*\/?>/, `<meta property="og:url" content="${canonical}"/>`);
  if (isApp) {
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name,
      description: desc,
      url: canonical,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web',
      ...(markFree ? { isAccessibleForFree: true, offers: { '@type': 'Offer', price: '0', priceCurrency: 'TWD' } } : {}),
      author: { '@type': 'Person', name: '謝侑霖', alternateName: 'Leo', url: AUTHOR_URL },
      publisher: { '@type': 'Organization', name: 'Arcrun', url: SITE_ORIGIN },
    };
    head += `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
  }
  html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, head + '</head>') : head + html;

  const credit = `<p class="arcrun-credit" style="margin:32px auto 16px;padding:0 16px;max-width:960px;text-align:center;font-size:13px;color:#6b7280">`
    + (isApp ? (markFree ? `${escHtml(name)}：免費使用。` : '') : '多數 arcrun App 可免費使用。')
    + ` 由 <a href="${AUTHOR_URL}" rel="author">Leo（謝侑霖）</a>開發。</p>`;
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, credit + '</body>') : html + credit;
  return html;
}

// 讀 /apps 頁上的 /apps/<id> 連結＝App 清單的唯一真相（頁面與 sitemap 不會漂移）
export async function listAppIds(env) {
  const r = await fetch(new URL('/apps', appsBase(env)).toString(), { headers: { accept: 'text/html' } });
  if (!r.ok) throw new Error('apps_list_' + r.status);
  const html = await r.text();
  const ids = [];
  for (const m of html.matchAll(/href="\/apps\/([a-z][a-z0-9_]{0,63})"/g)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

export function buildSitemap(ids) {
  const paths = ['/', '/apps', '/blog', '/blog/planes-need-a-tower', ...ids.map((i) => '/apps/' + i)];
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + paths.map((p) => `  <url><loc>${SITE_ORIGIN}${p === '/' ? '/' : p}</loc></url>`).join('\n') + '\n</urlset>\n';
}

async function handleSitemap(env, request) {
  let ids;
  try { ids = await listAppIds(env); } catch (e) { return json({ ok: false, error: 'sitemap_unavailable' }, 503); }
  if (!ids.length) return json({ ok: false, error: 'sitemap_unavailable' }, 503);
  return new Response(request.method === 'HEAD' ? null : buildSitemap(ids), {
    status: 200,
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function htmlPage(body) {
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

// arcrun-rag#74（2026-08-11 leo）：「點了信裡的連結，畫面吐一串機器語言——一般人到這裡就放棄了。」
// 真兇：這台（郵差）的 catch-all 404 一律回 JSON，但**信裡的連結是給人點的**，不是給程式呼叫的。
// 判準：瀏覽器「點連結」導覽一定會帶 `Accept: text/html,...`；API 呼叫（fetch/curl）不會刻意加這個
// ⇒ 用這個信號分流，不改變任何既有 API 呼叫方的行為（它們原本就不會送這個 Accept）。
function wantsHtml(request) {
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html");
}

function generateCode() {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

/** 極簡防灌：同 IP 每分鐘 RATE_LIMIT_PER_MINUTE 次（KV TTL 計數，非嚴格原子，夠用即可） */
async function rateLimited(env, request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const minute = Math.floor(Date.now() / 60000);
  const key = `rl:${ip}:${minute}`;
  const current = parseInt((await env.SIGNUPS.get(key)) || "0", 10);
  if (current >= RATE_LIMIT_PER_MINUTE) return true;
  // KV 最小 TTL 60 秒
  await env.SIGNUPS.put(key, String(current + 1), { expirationTtl: 120 });
  return false;
}

/** UTF-8 字串 → base64（供 email header / body 用；worker 無 Buffer） */
function b64utf8(str) {
  return btoa(unescape(encodeURIComponent(str)));
}

/** base64 body 每 76 字元斷行（RFC 2045） */
function wrap76(b64) {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

/**
 * 組 multipart/alternative 信（純文字＋HTML 兩個版本）。
 * 為什麼：只有 text/html、版面像宣傳頁的信，Gmail 容易歸到「促銷內容」（inkstone/arcrun-rag#375）；
 * 交易信的常見形狀是「有純文字版、版面樸素、少圖少按鈕」。不動寄件身份與 DNS。
 */
function buildAlternativeMime({ fromHeader, to, subject, text, html, domain }) {
  const boundary = `=_arcrun_${crypto.randomUUID().replace(/-/g, "")}`;
  return [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: =?utf-8?B?${b64utf8(subject)}?=`,
    // Message-ID / Date 是 send_email binding 的必要表頭（07-27 真兇，見 sendCodeEmail 註解）
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrap76(b64utf8(text)),
    ``,
    `--${boundary}`,
    `Content-Type: text/html; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrap76(b64utf8(html)),
    ``,
    `--${boundary}--`,
    ``,
  ].join("\r\n");
}

/** 辨識碼信純文字版（與 HTML 同內容） */
function codeEmailText(code, env, installUrl = `${installBase(env)}/`) {
  return [
    "你好！",
    "",
    "這是你的 Arcrun RAG 辨識碼：",
    "",
    `    ${code}`,
    "",
    `接著到安裝頁 ${installUrl}，填入你的 Email 和這組辨識碼，就會開始安裝。`,
    "",
    "這封信用來寄辨識碼給你。驗證通過後，我們會用這個 email 寄 Arcrun RAG 的新版通知，每封通知信都能一鍵退訂；除此之外不會拿去做別的事。",
    "",
    "Arcrun RAG 封測中",
  ].join("\n");
}

/** 辨識碼信的正體中文 HTML（刻意樸素：白底、無品牌標頭、無大色塊按鈕，像一封一對一的交易信） */
function codeEmailHtml(code, env, installUrl = `${installBase(env)}/`) {
  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"></head>
<body style="margin:0;padding:16px;background:#ffffff;font-family:-apple-system,'PingFang TC','Noto Sans TC','Microsoft JhengHei',system-ui,sans-serif;color:#17181A;font-size:15px;line-height:1.7;">
<p style="margin:0 0 12px;">你好！</p>
<p style="margin:0 0 12px;">這是你的 Arcrun RAG 辨識碼：</p>
<p style="margin:0 0 16px;font-family:'Courier New',monospace;font-size:28px;font-weight:700;letter-spacing:.14em;">${code}</p>
<p style="margin:0 0 12px;">接著到安裝頁 <a href="${installUrl}">${installUrl}</a>，填入你的 Email 和這組辨識碼，就會開始安裝。</p>
<p style="margin:0 0 12px;color:#555;">這封信用來寄辨識碼給你。驗證通過後，我們會用這個 email 寄 Arcrun RAG 的新版通知，每封通知信都能一鍵退訂；除此之外不會拿去做別的事。</p>
<p style="margin:0;color:#555;">Arcrun RAG 封測中</p>
</body></html>`;
}

/**
 * 品牌圖示（2026-07-31 換成 leo 的 CIS 正式 mark；此前是琥珀金圓圈的暫代圖）。
 *
 * 幾何抄自 CIS 的 `mark-square-ink.svg`（512 格），這裡改成 256 格：
 * 墨底（Ink #17181A）＋ paper 色雙 chevron，**單色、不加第二個顏色**——
 * CIS 明訂 mark 永遠單色（「彩色 chevron 在產品裡代表『這條關係是活的』，
 * 所以 logo 用彩色 chevron 會是一句謊話」）。
 *
 * 為什麼是 chevron 而不是完整的方形字符：這顆同時當**分頁 favicon**（16px），
 * CIS 規定 26px 以下降級成 chevron，完整字符在那尺寸會糊掉。
 *
 * 一顆 SVG 同時服務三個位置：瀏覽器分頁 favicon、CF OAuth 授權頁品牌圖示（logo_uri）、
 * 以及 apple-touch-icon。要換品牌就改這裡＋`InkStoneCo/arcrun-cis/`。
 */
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-label="Arcrun RAG">
  <rect width="256" height="256" fill="#17181A"/>
  <g fill="none" stroke="#FDFCFB" stroke-width="30" stroke-linecap="butt" stroke-linejoin="miter">
    <path d="M48 53 L123 128 L48 203"/>
    <path d="M123 53 L198 128 L123 203"/>
  </g>
</svg>`;

/**
 * favicon.ico 真身（16/32/48 三尺寸 ICO，base64 內嵌）。
 *
 * 為什麼要有這顆、不能只靠 SVG：舊版把 `/favicon.ico` 也回 `LOGO_SVG`、
 * content-type 標 `image/svg+xml`——**副檔名說 .ico、內容卻是 SVG**，
 * 老瀏覽器與部分抓圖服務（Slack/Teams 預覽、Windows 釘選）會直接畫不出來。
 * 現在 `.ico` 回真 ICO、`.svg` 回 SVG，各自名實相符。
 *
 * 內容與 LOGO_SVG 同一個 mark（墨底＋paper 雙 chevron），由 CIS 產出；
 * 要換品牌就改 `InkStoneCo/arcrun-cis/` 再重產（見 collector/cmd/arcrun-app/assets/store/）。
 */
const FAVICON_ICO_B64 = [
  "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",
].join("");

/**
 * apple-touch-icon（180×180 PNG，base64 內嵌）。
 *
 * 同樣是「名實相符」問題：iOS 加到主畫面時抓的是 `apple-touch-icon.png`，
 * **只吃 PNG，不吃 SVG**——回 SVG 會變成一顆空白圓角方塊。
 * 180 是 iPhone Retina 的建議尺寸，iOS 會自己往下縮。
 */
const APPLE_ICON_B64 = [
  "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",
  "AElFTkSuQmCC",
].join("");

/** base64 → Uint8Array（Workers 沒有 Buffer） */
function b64ToBytes(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}

/**
 * inkstone/arcrun-rag#420：信裡的安裝連結預設指 INSTALL_BASE。從某個 App 的安裝頁要碼時，
 * 呼叫方可帶 `return_base`（它自己的 origin）＋`app`（App id），信裡的連結就回到那一頁。
 * 🔴 return_base 只認 env.RETURN_BASES（逗號分隔的 origin 白名單）裡有的；沒設／不在名單＝忽略，
 * 絕不接受任意網址（寄件網域帶 DKIM，不能變成釣魚中繼，同 D62 的紅線）。
 */
function mailInstallUrl(env, payload) {
  const allow = String((env && env.RETURN_BASES) || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
  const base = String((payload && payload.return_base) || "").trim().replace(/\/+$/, "");
  if (!base || !allow.includes(base)) return `${installBase(env)}/`;
  const app = String((payload && payload.app) || "");
  return /^[a-z][a-z0-9_]{0,63}$/.test(app) ? `${base}/${app}` : `${base}/`;
}

/**
 * inkstone/ISEP#356：測試站只准寄給明列的測試信箱。
 * 來由：staging landing 是公開網址，任何人（或任何測試）送一個 email 就會從 arcrun.dev 寄出真信；
 * 12-17 測試已經誤打正式 Kit 退訂真讀者一次（inkstone/arcrun-rag#360 第 11 則），寄信是同一種洞。
 * MAIL_TO_ALLOW（逗號分隔）有值才生效：只寄給清單上的信箱，`a@b.c` 也涵蓋 `a+任何字@b.c`；
 * `@網域` 整個網域放行。prod 不設＝不限制（正式站本來就要寄給所有報名者）。
 */
export function mailRecipientAllowed(env, email) {
  const raw = String((env && env.MAIL_TO_ALLOW) || "").trim();
  if (!raw) return true;
  const addr = String(email || "").trim().toLowerCase();
  const at = addr.lastIndexOf("@");
  if (at < 1) return false;
  const local = addr.slice(0, at).split("+")[0];
  const domain = addr.slice(at + 1);
  return raw.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).some((rule) =>
    rule.startsWith("@") ? domain === rule.slice(1) : rule === `${local}@${domain}`
  );
}
const STAGE_RECIPIENT_MSG = "這是測試站，只寄給測試信箱。";

/** 寄辨識碼信（僅在 EMAIL_ENABLED=true 且綁好 send_email binding SEND_EMAIL 時實際執行） */
async function sendCodeEmail(env, email, code, installUrl) {
  if (!mailRecipientAllowed(env, email)) throw new Error("stage_recipient_not_allowed");
  // Cloudflare Email Service：需要 wrangler.toml 的 send_email binding（名為 SEND_EMAIL）
  // 以及帳號上已 onboard 的寄件網域（arcrun.dev，DKIM/return-path 自動配）。
  const { EmailMessage } = await import("cloudflare:email");
  const from = env.EMAIL_FROM || "noreply@arcrun.dev";
  const subject = `你的 Arcrun RAG 辨識碼：${code}`;
  const html = codeEmailHtml(code, env, installUrl);
  // 07-27 真兇：原本缺 Message-ID / Date 兩個 RFC 5322 必要表頭。
  // 走 CF REST API 直寄時服務端會自動補（故 test1 實測 Delivered）；
  // 走 send_email binding（EmailMessage）則**必須自己給**，缺了就被判 spam 拒收
  // ——Activity Log 的 Subject/Sender 全空即症狀（CF 解析不出表頭）。
  // 另補 MIME 結尾 CRLF（RFC 5322 §2.1；wrap76 的 trimEnd 會吃掉）。
  const domain = from.split("@")[1] || "arcrun.dev";
  const raw = buildAlternativeMime({
    fromHeader: `Arcrun RAG <${from}>`,
    to: email,
    subject,
    text: codeEmailText(code, env, installUrl),
    html,
    domain,
  });
  const message = new EmailMessage(from, email, raw);
  await env.SEND_EMAIL.send(message);
}

// ═══════════ D62：代寄「修改密碼」連結（我們是郵差，不是認證系統）═══════════
//
// leo 2026-08-10：「其實這應該是 youlin 的實例告訴 arcrun.dev 說『我實例的重設密碼網址
//   是 abc.recover，你幫我寄信給用戶讓他來修改密碼』，由 arcrun.dev 幫它寄出這封信。」
//
// 為什麼非得由我們寄：**用戶自己的實例沒有寄信能力**——安裝器部署 cypher 的 binding 只有
// ai/d1/kv_namespace/plain_text/secret_text/service/vectorize，**沒有 send_email**。
// 能寄的只有這裡（CF Email Service，寄件網域 arcrun.dev 在 uncle6 帳號 onboard）。
// ⚠️ 「由中央代寄」是依 leo「寄給你」推導的**假設**，他尚未正式表態（D62 未裁前置）。
//
// 🔴 **本支絕不接受呼叫方給的完整 URL**（總管 2026-08-10 紅線）：
//   寄件網域帶 DKIM。若肯收「任意 URL ＋ 任意 email」就寄，任何人裝一台實例就能用
//   `arcrun.dev` 的名義、**通過 DKIM 驗證**把任意連結寄給任意人 ⇒ 一台開放的釣魚中繼。
//   最壞情況是**燒掉整個網域的信譽、波及所有用戶、不可逆**——比「某台實例的某個帳號
//   被改掉」（可逆）嚴重得多。
//
// 🔑 **主機屬於呼叫方這件事由郵差自己確認**，不是相信呼叫方的宣稱：
//   呼叫方只給 `{email, api_origin, ticket}`。我們**回頭打 `api_origin`** 問
//   `POST /portal/password/relay-verify {ticket}`：
//     - 真的是那台發的 → 它答得出 `{ok:true, email_sha256, link}` → 我們寄
//     - 有人冒用別人的網域 → 被冒用的那台**根本沒有這張票** → 答不出來 → 拒寄
//   而且我們只寄**它自己回給我們的那條 link**，並再驗一次那條 link 的主機就是 `api_origin`
//   ⇒ 「郵差確認過的主機」與「信裡的主機」永遠是同一個。
//   收件人也核對：`sha256(email)` 要對得上，免得拿 A 的票去寄給 B。
const RELAY_MAX_PER_INSTANCE_PER_HOUR = 20;
const RELAY_MAX_PER_EMAIL_PER_HOUR = 5;

/** 只收「https:// + 純主機名」的 origin：不准帶埠、路徑、query、使用者資訊。 */
function validRelayOrigin(raw) {
  const s = String(raw || "").trim();
  if (!/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
    if (u.pathname !== "/" || u.search || u.hash) return null;
    return u.origin;
  } catch {
    return null;
  }
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 每台實例／每個信箱的時段上限（KV 計數，非嚴格原子，夠用即可）。 */
async function relayQuotaExceeded(env, bucket, limit) {
  const hour = Math.floor(Date.now() / 3_600_000);
  const key = `pwrl:${bucket}:${hour}`;
  const current = parseInt((await env.SIGNUPS.get(key)) || "0", 10);
  if (current >= limit) return true;
  await env.SIGNUPS.put(key, String(current + 1), { expirationTtl: 7200 });
  return false;
}

/** 「修改密碼」信的正體中文 HTML。**刻意把主機寫在信裡**——收信的人要看得出這封是哪台實例請求的。 */
function resetEmailText(link, host) {
  return [
    `有人在 ${host} 這台 Arcrun 實例上按了「忘記密碼」。打開下面的連結就可以直接設定新密碼，不需要輸入現在的密碼：`,
    "",
    link,
    "",
    "這條連結只能用一次，而且 30 分鐘後就會失效。",
    "",
    `如果你沒有在 ${host} 上按過「忘記密碼」，請直接忽略這封信，你的密碼不會有任何變化。`,
  ].join("\n");
}

function resetEmailHtml(link, host) {
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"></head><body style="margin:0;padding:16px;background:#ffffff;font-family:-apple-system,'PingFang TC','Noto Sans TC',system-ui,sans-serif;color:#17181A;font-size:15px;line-height:1.7;">
<p style="margin:0 0 12px;">有人在 <strong>${host}</strong> 這台 Arcrun 實例上按了「忘記密碼」。打開下面的連結就可以直接設定新密碼，<strong>不需要輸入現在的密碼</strong>：</p>
<p style="margin:0 0 12px;"><a href="${link}">${link}</a></p>
<p style="margin:0 0 12px;color:#555;">這條連結<strong>只能用一次</strong>，而且<strong>30 分鐘後就會失效</strong>。</p>
<p style="margin:0;color:#555;">如果你沒有在 ${host} 上按過「忘記密碼」，請直接忽略這封信，你的密碼不會有任何變化。</p>
</body></html>`;
}

async function sendResetEmail(env, email, link, host) {
  if (!mailRecipientAllowed(env, email)) throw new Error("stage_recipient_not_allowed");
  const { EmailMessage } = await import("cloudflare:email");
  const from = env.EMAIL_FROM || "noreply@arcrun.dev";
  const subject = "修改你的 Arcrun 密碼";
  const domain = from.split("@")[1] || "arcrun.dev";
  const raw = buildAlternativeMime({
    fromHeader: `Arcrun <${from}>`,
    to: email,
    subject,
    text: resetEmailText(link, host),
    html: resetEmailHtml(link, host),
    domain,
  });
  await env.SEND_EMAIL.send(new EmailMessage(from, email, raw));
}

async function handleSendPasswordReset(env, request) {
  if (await rateLimited(env, request)) {
    return json({ ok: false, error: "請求太頻繁，請一分鐘後再試。" }, 429);
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "請用 JSON 格式送出。" }, 400);
  }

  const email = normalizeEmail(payload.email);
  const ticket = String(payload.ticket || "").trim();
  const apiOrigin = validRelayOrigin(payload.api_origin);
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: "email 格式不正確。" }, 400);
  if (!/^[0-9a-f]{8,64}$/i.test(ticket)) return json({ ok: false, error: "ticket 格式不正確。" }, 400);
  // 🔴 這裡**不接受 URL**，只接受一個純 origin；連結要由那台實例自己交出來（下面回呼）
  if (!apiOrigin) return json({ ok: false, error: "api_origin 必須是 https:// 開頭的純主機名。" }, 400);

  const host = new URL(apiOrigin).host;
  if (await relayQuotaExceeded(env, `i:${host}`, RELAY_MAX_PER_INSTANCE_PER_HOUR)) {
    return json({ ok: false, error: "這台實例的代寄次數已達上限，請稍後再試。" }, 429);
  }
  if (await relayQuotaExceeded(env, `e:${await sha256Hex(email)}`, RELAY_MAX_PER_EMAIL_PER_HOUR)) {
    return json({ ok: false, error: "這個信箱的代寄次數已達上限，請稍後再試。" }, 429);
  }

  // ── 回呼確認：這張票真的是 apiOrigin 那台發的嗎？──
  let verified;
  try {
    const res = await fetch(`${apiOrigin}/portal/password/relay-verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket }),
    });
    if (!res.ok) return json({ ok: false, error: "來源實例不認得這張票，拒絕代寄。" }, 403);
    verified = await res.json();
  } catch {
    return json({ ok: false, error: "連不上來源實例，無法確認這封信該不該寄。" }, 502);
  }
  if (!verified || verified.ok !== true) {
    return json({ ok: false, error: "來源實例不認得這張票，拒絕代寄。" }, 403);
  }
  // 收件人要對得上（不准拿 A 的票寄給 B）
  if (verified.email_sha256 !== (await sha256Hex(email))) {
    return json({ ok: false, error: "收件人與來源實例記錄的不一致，拒絕代寄。" }, 403);
  }
  // 信裡的連結**必須**落在剛剛確認過的那台主機上（紅線的最後一道）
  const link = String(verified.link || "");
  let linkOrigin = "";
  try {
    linkOrigin = new URL(link).origin;
  } catch {
    return json({ ok: false, error: "來源實例給的連結不是合法網址。" }, 403);
  }
  if (linkOrigin !== apiOrigin) {
    return json({ ok: false, error: "連結的主機與確認過的實例不一致，拒絕代寄。" }, 403);
  }

  if (env.EMAIL_ENABLED !== "true") {
    // 不假綠：沒開寄信就明講，不要回 ok:true 讓對方以為信在路上
    return json({ ok: false, error: "這台 landing 沒有啟用寄信（EMAIL_ENABLED != true）。", code: "email_disabled" }, 503);
  }
  if (!mailRecipientAllowed(env, email)) {
    return json({ ok: false, code: "stage_recipient_not_allowed", error: STAGE_RECIPIENT_MSG }, 403);
  }
  try {
    await sendResetEmail(env, email, link, host);
  } catch (e) {
    return json({ ok: false, error: `寄信失敗：${e && e.message ? e.message : String(e)}` }, 502);
  }
  return json({ ok: true });
}

/**
 * inkstone/arcrun-rag#360：把「裝了 Arcrun 的人」同步到 Kit（電子報平台），才能寄新版通知（release mail）。
 * leo 2026-12-17：「release mail 也要有，不然裝了 AR 以後就斷鏈了，要跟用戶持續保持聯繫。」
 * ⇒ 名單＝所有驗過信箱（activated）的人，不再有「訂閱產品更新」勾選；退訂靠每封信的一鍵退訂（Kit 管）。
 * 邏輯全在 Arcrun 工作流 kit_subscriber_sync（要不要加、Kit 已退訂的人怎麼辦）；這裡只在
 * 「email 已驗證」之後把 {email, subscribe:true, tag_id, key} 交給它。
 * 🔴 只有 activated（辨識碼驗證過＝信箱是本人的）才同步——沒驗證的 email 不進電子報名單。
 * 🔴 測試網域（example.com 等）不送，避免測試資料進正式名單。
 * 🔴 設定三個都在才動作（KIT_SYNC_URL、KIT_SYNC_TAG_ID 是 vars；KIT_SYNC_KEY 是 Workers secret，只寫名字）；
 *    少任何一個＝整件事關閉，不影響報名。失敗只記 log，不影響報名回應（waitUntil，用戶看不到也不等它）。
 */
export function kitSyncConfigured(env) {
  return !!(env && env.KIT_SYNC_URL && env.KIT_SYNC_TAG_ID && env.KIT_SYNC_KEY);
}
const KIT_TEST_DOMAINS = /@(example\.(com|org|net)|[^@]+\.(test|invalid|example|localhost))$/i;
export async function syncKit(env, email, subscribe) {
  if (!kitSyncConfigured(env)) return { skipped: true };
  if (!email || KIT_TEST_DOMAINS.test(email)) return { skipped: true };
  try {
    const res = await fetch(String(env.KIT_SYNC_URL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, subscribe: subscribe === true, tag_id: String(env.KIT_SYNC_TAG_ID), key: String(env.KIT_SYNC_KEY) }),
    });
    let body = null;
    try { body = await res.json(); } catch { /* 非 JSON */ }
    const out = body && body.data && body.data.data ? body.data.data : body && body.data ? body.data : body;
    const ok = res.ok && out && out.ok === true;
    if (!ok) console.error("kit sync failed:", res.status, out && (out.reason || out.error) ? String(out.reason || out.error).slice(0, 120) : "");
    return { ok, status: res.status };
  } catch (err) {
    console.error("kit sync error:", err && err.message ? err.message : err);
    return { ok: false };
  }
}
/** 排進 waitUntil（沒有 ctx 的呼叫端，例如單元測試，就直接等它）。 */
function queueKitSync(env, ctx, email, subscribe) {
  if (!kitSyncConfigured(env)) return;
  const p = syncKit(env, email, subscribe);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  return p;
}


// ═══════════ inkstone/arcrun-rag#465：客服回信（support@arcrun.dev 寄出，接在原信後面）═══════════
//
// 流程：來信 → support-mail 開票（#462）→ 主聊天擬回信、驗收 → leo21c 工作流 support_reply_mail
//   → 打這裡 → 從 support@arcrun.dev 寄出。
// 🔴 這是**要驗身份**的入口：沒帶 `Authorization: Bearer <金鑰>` 或金鑰不對 → 401，不寄。
//   金鑰只放 Worker Secret `SUPPORT_REPLY_KEY`（與 leo21c credential `support_reply_key` 同一個值），不進 git。
//   沒設金鑰＝入口關閉（503），不會退化成誰都能打。
// 收件人兩種給法（二擇一）：
//   - `ticket`（建議）：票號，例如 `inkstone/arcrun-rag#12`。地址由 support-mail 收信時寫進 KV（`sm:<票號>`），
//     所以收件地址不必進票、也不必進工作流輸入。同時帶回原信 Message-ID，信接在同一串。
//   - `to`：直接給一個信箱（票號對不到、或手動補寄時用）；這時要接串就自己帶 `in_reply_to`。
// 與 D62 代寄不同：那條要回頭問呼叫方的實例；這條呼叫方就是我們自己的工作流，靠金鑰驗身份。
const SUPPORT_REPLY_MAX_PER_HOUR = 60;
const SUPPORT_REPLY_BODY_MAX = 20000;
const MSGID_RE = /^<[^<>\s]{1,200}>$/;

async function timingSafeEqualStr(a, b) {
  const [ha, hb] = await Promise.all([sha256Hex(String(a)), sha256Hex(String(b))]);
  let d = 0;
  for (let i = 0; i < ha.length; i++) d |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return d === 0;
}

/** 純文字回信 MIME：From support、帶 In-Reply-To／References（接在原信後面）。 */
function buildSupportReplyMime({ from, to, subject, text, inReplyTo, references, domain }) {
  const lines = [
    `From: Arcrun Support <${from}>`,
    `To: ${to}`,
    `Reply-To: ${from}`,
    `Subject: =?utf-8?B?${b64utf8(subject)}?=`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    `Date: ${new Date().toUTCString()}`,
  ];
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references) lines.push(`References: ${references}`);
  lines.push(
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrap76(b64utf8(text)),
    ``,
  );
  return lines.join("\r\n");
}

/** 主旨：沒給就接原信的；原信有 Re: 就不重複加。 */
function replySubject(given, original) {
  const g = String(given || "").trim();
  if (g) return g;
  const o = String(original || "").trim();
  if (!o) return "Re: 你的來信";
  return /^\s*(re|回覆)\s*[:：]/i.test(o) ? o : `Re: ${o}`;
}

async function handleSupportReply(env, request) {
  // 1) 先驗身份（任何其他事之前）。沒設金鑰＝關閉。
  if (!env.SUPPORT_REPLY_KEY) return json({ ok: false, error: "客服回信入口沒有啟用。", code: "not_configured" }, 503);
  const auth = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m || !(await timingSafeEqualStr(m[1], env.SUPPORT_REPLY_KEY))) {
    return json({ ok: false, error: "沒有權限。" }, 401);
  }
  // 2) 身份對了才計次（擋住金鑰外洩後的灌信）
  if (await relayQuotaExceeded(env, "support-reply", SUPPORT_REPLY_MAX_PER_HOUR)) {
    return json({ ok: false, error: "客服回信每小時次數已達上限。" }, 429);
  }
  let p;
  try {
    p = await request.json();
  } catch {
    return json({ ok: false, error: "請用 JSON 格式送出。" }, 400);
  }
  // 工作流沒給的選填欄位可能以字面 `{{input.x}}` 送來：當作沒給
  for (const k of Object.keys(p || {})) {
    if (typeof p[k] === "string" && /^\s*\{\{[^{}]*\}\}\s*$/.test(p[k])) p[k] = "";
  }
  const text = String(p.body == null ? "" : p.body).replace(/\r\n?/g, "\n").trim();
  if (!text) return json({ ok: false, error: "body 不可空白。" }, 400);
  if (text.length > SUPPORT_REPLY_BODY_MAX) return json({ ok: false, error: "body 太長。" }, 400);
  const noCtl = (v) => !/[\r\n\0]/.test(String(v || ""));

  // 3) 決定收件人與要接的信
  let to = "";
  let inReplyTo = String(p.in_reply_to || "").trim();
  let references = "";
  let origSubject = "";
  const ticketRef = String(p.ticket || "").trim();
  if (ticketRef) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,9}$/.test(ticketRef)) {
      return json({ ok: false, error: "ticket 格式要像 inkstone/arcrun-rag#12。" }, 400);
    }
    const rec = await env.SIGNUPS.get(`sm:${ticketRef}`, "json");
    if (!rec || !rec.to) return json({ ok: false, error: "這張票沒有回信對照紀錄（過期或不是來信開的票）。", code: "ticket_unmapped" }, 404);
    to = rec.to;
    if (!inReplyTo) inReplyTo = rec.message_id || "";
    references = rec.references || "";
    origSubject = rec.subject || "";
  } else {
    to = normalizeEmail(p.to);
  }
  if (!EMAIL_RE.test(to) || !noCtl(to)) return json({ ok: false, error: "收件人格式不正確。" }, 400);
  if (inReplyTo && (!MSGID_RE.test(inReplyTo) || !noCtl(inReplyTo))) return json({ ok: false, error: "in_reply_to 要是 <…> 的 Message-ID。" }, 400);
  if (inReplyTo && !references) references = inReplyTo;
  if (inReplyTo && references && !references.includes(inReplyTo)) references = `${references} ${inReplyTo}`;
  const subject = replySubject(p.subject, origSubject);
  if (!noCtl(subject) || subject.length > 300) return json({ ok: false, error: "主旨不可含換行、長度上限 300。" }, 400);

  if (env.EMAIL_ENABLED !== "true") {
    return json({ ok: false, error: "這台 landing 沒有啟用寄信（EMAIL_ENABLED != true）。", code: "email_disabled" }, 503);
  }
  const from = env.SUPPORT_REPLY_FROM || "support@arcrun.dev";
  const domain = from.split("@")[1] || "arcrun.dev";
  let messageId = "";
  try {
    const { EmailMessage } = await import("cloudflare:email");
    const raw = buildSupportReplyMime({ from, to, subject, text, inReplyTo, references, domain });
    // 🔴 Message-ID 以 send() 回的為準：CF Email Service 把 Message-ID 當平台表頭、寄出時一律換成它自己產生的
    //   （developers.cloudflare.com/email-service/reference/headers/）。12-17 stage 實撞：我們回報自己寫的 UUID，
    //   第 2 封的 In-Reply-To 指向一個收件匣裡不存在的 ID，Gmail 因此沒把它串在第 1 封後面（inkstone/arcrun-rag#465 第 8 則）。
    const res = await env.SEND_EMAIL.send(new EmailMessage(from, to, raw));
    messageId = sentMessageId(res, domain);
  } catch (e) {
    return json({ ok: false, error: `寄信失敗：${e && e.message ? e.message : String(e)}` }, 502);
  }
  // 回應不回吐收件地址（執行紀錄與票都不需要它）
  // message_id 是我們寄出那封的 ID：寫在票上，使用者再回信時才對得回這一串
  // message_id 為 null＝CF 沒回 ID（舊版 binding）；這時不拿自己寫的頂替，免得下一封接到不存在的信上
  return json({ ok: true, from, message_id: messageId || null, threaded: !!inReplyTo, in_reply_to: inReplyTo || null, to_domain: to.split("@")[1] });
}


// ═══════════ inkstone/Arcrun#800：一般通知信（郵差 relay，取代 Kit 過渡）═══════════
// 呼叫方是 AHub 內部工作流（muse_ahub_bell），用專用金鑰 NOTIFY_RELAY_KEY 驗身份（未設時退回客服回信金鑰），
// 但能力更窄：收件人由伺服器照工作站名寫死（呼叫方給不了地址）、主旨與內文由
// 伺服器照六格指標組（票鍵／第幾則／種類／時間／事件編號），不收自由文字，
// 所以這把金鑰在這條路上寄不出任意內容、寄不到任意信箱。
// 同 event_id 只寄一次（KV 記 7 天）；沒設金鑰＝503 關閉，不退化成開放。
const NOTIFY_MAX_PER_HOUR = 60;
const NOTIFY_RECIPIENTS = { Muse: "6h-muse@muse.ai" };
async function handleSendNotification(env, request) {
  const notifyKey = env.NOTIFY_RELAY_KEY || env.SUPPORT_REPLY_KEY;
  if (!notifyKey) return json({ ok: false, error: "通知信入口沒有啟用。", code: "not_configured" }, 503);
  const auth = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m || !(await timingSafeEqualStr(m[1], notifyKey))) {
    return json({ ok: false, error: "沒有權限。" }, 401);
  }
  let p;
  try { p = await request.json(); } catch { return json({ ok: false, error: "請用 JSON 格式送出。" }, 400); }
  const to = String(p.to || "").trim();
  const ticket = String(p.ticket || "").trim();
  const kind = String(p.kind || "").trim();
  const at = String(p.at || "").trim();
  const eventId = String(p.event_id || "").trim();
  const commentNo = Number(p.comment_no);
  const recipient = NOTIFY_RECIPIENTS[to] || (to === "Muse" ? String(env.NOTIFY_TO_CLAUDE || "").trim() : "");
  if (!recipient) return json({ ok: false, error: "to 不是已登記的工作站。" }, 400);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,9}$/.test(ticket)) return json({ ok: false, error: "ticket 格式要像 inkstone/Arcrun#800。" }, 400);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(kind)) return json({ ok: false, error: "kind 格式不正確。" }, 400);
  if (!/^evt_[0-9a-f]{24}$/.test(eventId)) return json({ ok: false, error: "event_id 格式不正確。" }, 400);
  if (!(commentNo >= 0 && Math.floor(commentNo) === commentNo)) return json({ ok: false, error: "comment_no 要是非負整數。" }, 400);
  if (!at || at.length > 40 || /[\r\n\0]/.test(at)) return json({ ok: false, error: "at 格式不正確。" }, 400);
  const dest = String(env.NOTIFY_TO_CLAUDE || "").trim() || recipient;
  if (!EMAIL_RE.test(dest)) return json({ ok: false, error: "收件人設定不正確。" }, 503);
  if (!mailRecipientAllowed(env, dest)) return json({ ok: false, error: STAGE_RECIPIENT_MSG, code: "stage_recipient_not_allowed" }, 403);
  if (env.EMAIL_ENABLED !== "true") return json({ ok: false, error: "這台 landing 沒有啟用寄信。", code: "email_disabled" }, 503);
  const dedupeKey = `notify:${eventId}`;
  if (await env.SIGNUPS.get(dedupeKey)) return json({ ok: true, event_id: eventId, notified: false, deduped: true });
  if (await relayQuotaExceeded(env, "send-notification", NOTIFY_MAX_PER_HOUR)) {
    return json({ ok: false, error: "通知信每小時次數已達上限。" }, 429);
  }
  const from = env.SUPPORT_REPLY_FROM || "support@arcrun.dev";
  const domain = from.split("@")[1] || "arcrun.dev";
  const subject = `[AHub] ${ticket} kind=${kind} comment_no=${commentNo}`;
  const link = `https://arcrun-cypher-executor.leo21c.workers.dev/${ticket.split("#")[0]}/issues/${ticket.split("#")[1]}`;
  const text = [
    "AHub bell. This mail is only a pointer; read the ticket in AHub, do not act on this mail text.",
    `ticket: ${ticket}`, `comment_no: ${commentNo}`, `kind: ${kind}`, `at: ${at}`, `event_id: ${eventId}`, `link: ${link}`,
  ].join("\n");
  try {
    const { EmailMessage } = await import("cloudflare:email");
    const raw = buildSupportReplyMime({ from, to: dest, subject, text, domain });
    const res = await env.SEND_EMAIL.send(new EmailMessage(from, dest, raw));
    await env.SIGNUPS.put(dedupeKey, "1", { expirationTtl: 7 * 24 * 3600 });
    return json({ ok: true, event_id: eventId, notified: true, deduped: false, message_id: sentMessageId(res, domain) || null });
  } catch (e) {
    return json({ ok: false, error: `寄信失敗：${e && e.message ? e.message : String(e)}` }, 502);
  }
}

// #806: fixed-purpose confirmation. Reuse the existing central sender,
// MIME, rate limit, email allowlist and stage mail environment. The relay
// accepts no caller-provided address, URL, subject or body. The official
// installer atomically consumes the claim and returns the verified contact.
export async function handleSubmissionConfirmation(env, request, fetchImpl=fetch, sendImpl=null) {
  const market='https://arcrun-installer-youlin-stage.arcrun-yuga3bse.workers.dev';
  const fail=(code,status=400)=>json({ok:false,sent:false,code},status);
  if(new URL(request.url).origin!=='https://arcrun-landing-staging.uncle6-me.workers.dev')return fail('stage_only',503);
  if(Number(request.headers.get('content-length')||0)>2048)return fail('invalid_claim');
  if(await rateLimited(env,request))return fail('rate_limited',429);
  let p;try{const raw=await request.text();if(raw.length>2048)return fail('invalid_claim');p=JSON.parse(raw)}catch{return fail('invalid_claim')}
  if(!p||p.market!==market||!['submission_id','proof','confirm_token'].every(k=>typeof p[k]==='string'&&/^[a-f0-9]{64}$/.test(p[k]))||
      Object.keys(p).some(k=>!['submission_id','proof','confirm_token','market'].includes(k)))return fail('invalid_claim');
  if(env.EMAIL_ENABLED!=='true')return fail('email_disabled',503);
  let verified;
  try{
    const res=await fetchImpl(market+'/api/market/submissions/mail-verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({submission_id:p.submission_id,proof:p.proof,confirm_token:p.confirm_token}),redirect:'manual'});
    if(!res.ok)return fail('unverified_submission',403);
    verified=await res.json();
  }catch{return fail('official_unreachable',502)}
  const email=normalizeEmail(verified?.email);
  if(verified?.success!==true||verified.submission_id!==p.submission_id||!EMAIL_RE.test(email))return fail('unverified_submission',403);
  if(!mailRecipientAllowed(env,email))return fail('stage_recipient_not_allowed',403);
  if(await relayQuotaExceeded(env,'submission:'+await sha256Hex(email),5))return fail('rate_limited',429);
  const link=market+'/api/market/submissions/confirm?id='+p.submission_id+'&token='+p.confirm_token;
  const short='AR-'+p.submission_id.slice(0,12).toUpperCase();
  const from=env.EMAIL_FROM||'noreply@arcrun.dev';
  const subject='Arcrun 投稿已收到';
  const text=['我們已收到你的投稿。','投稿編號：'+short,'請確認是你本人投稿：',link,'確認後仍需審核，不會立即公開。','若不是你本人投稿，請忽略這封信。'].join('\n');
  const html='<p>我們已收到你的投稿。</p><p>投稿編號：'+short+'</p><p><a href="'+link+'">確認投稿</a></p><p>確認後仍需審核，不會立即公開。</p><p>若不是你本人投稿，請忽略這封信。</p>';
  try{
    const raw=buildAlternativeMime({fromHeader:'Arcrun <'+from+'>',to:email,subject,text,html,domain:from.split('@')[1]||'arcrun.dev'});
    if(sendImpl)await sendImpl({from,email,raw});else{
      const {EmailMessage}=await import('cloudflare:email');
      await env.SEND_EMAIL.send(new EmailMessage(from,email,raw));
    }
    return json({ok:true,sent:true,submission_id:p.submission_id});
  }catch{return json({ok:false,code:'mail_result_unknown'},502)}
}

/** send() 回的 { messageId } → `<…>` 形式（CF 有時不帶角括號、有時不帶網域）。拿不到就回 ""。 */
export function sentMessageId(res, domain) {
  const v = String((res && (res.messageId || res.message_id)) || "").trim();
  if (!v || /[\s<>]/.test(v.replace(/^<|>$/g, ""))) return "";
  const bare = v.replace(/^<|>$/g, "");
  return `<${bare.includes("@") ? bare : `${bare}@${domain}`}>`;
}

async function handleRequestCode(env, request, ctx) {
  if (await rateLimited(env, request)) {
    return json({ ok: false, error: "請求太頻繁，請一分鐘後再試。" }, 429);
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "請用 JSON 格式送出。" }, 400);
  }
  const email = normalizeEmail(payload.email);
  // #360：不再有「訂閱產品更新」勾選（裝了就會收到新版通知，每封信可一鍵退訂）。payload.subscribe 舊頁面可能還會帶，一律忽略。
  if (!EMAIL_RE.test(email)) {
    return json({ ok: false, error: "email 格式看起來不太對，請再檢查一下。" }, 400);
  }

  const emailKey = `email:${email}`;
  const existing = await env.SIGNUPS.get(emailKey, "json");
  const isNew = !(existing && existing.code);
  // inkstone/arcrun-rag#511：只有「新報名」才記邀請來源；碼打錯、沒帶、自己邀請自己都不算（報名照常成功）
  const invitedBy = isNew ? await resolveInviter(env, payload.ref, email) : "";
  // 以現有記錄為底維持冪等（同 email → 同碼）
  const record = isNew
    ? {
        code: generateCode(),
        subscribe: true,
        created_at: new Date().toISOString(),
        activated: false,
        last_sent_at: null,
        ...(invitedBy ? { invited_by_code: invitedBy } : {}),
      }
    : existing;
  if (isNew) {
    // 反向索引（碼→email）只在首次建碼時寫
    await env.SIGNUPS.put(`code:${record.code}`, email);
  }
  // 記錄若為新建，先落庫（後續分支只覆寫 last_sent_at）
  const stateChanged = isNew;

  // 絕不在回應中直接吐 code（防略過 email 驗證）
  if (env.EMAIL_ENABLED !== "true") {
    if (stateChanged) await env.SIGNUPS.put(emailKey, JSON.stringify(record));
    return json({
      ok: true,
      message: "已登記！封測期間辨識碼由邀請你的人提供（寄信功能開通中）",
    });
  }

  // §3 Bug B：冷卻窗內（同 email 剛寄過）不重寄，避免連點灌信
  const lastSent = record.last_sent_at ? Date.parse(record.last_sent_at) : 0;
  if (lastSent && Date.now() - lastSent < RESEND_COOLDOWN_MS) {
    if (stateChanged) await env.SIGNUPS.put(emailKey, JSON.stringify(record));
    return json({ ok: true, message: "辨識碼剛剛已寄出，請查收信箱。如果沒收到，看一下促銷內容或垃圾信匣。" });
  }

  if (!mailRecipientAllowed(env, email)) {
    if (stateChanged) await env.SIGNUPS.put(emailKey, JSON.stringify(record));
    return json({ ok: false, email_sent: false, code: "stage_recipient_not_allowed", error: STAGE_RECIPIENT_MSG }, 403);
  }
  // §3 Bug A：寄信失敗時誠實回報，不再假裝 ok:true（避免用戶空等）
  try {
    await sendCodeEmail(env, email, record.code, mailInstallUrl(env, payload));
  } catch (err) {
    console.error("send email failed:", err);
    // 記錄已建立（碼有效）但明確告知未寄達
    if (stateChanged) await env.SIGNUPS.put(emailKey, JSON.stringify(record));
    return json(
      {
        ok: false,
        email_sent: false,
        error: "辨識碼寄送失敗了，請稍後再試一次；封測期間也可向邀請你的人索取辨識碼。",
      },
      502
    );
  }

  // 寄出成功 → 記錄本次寄送時間（供冷卻窗判斷），落庫
  record.last_sent_at = new Date().toISOString();
  await env.SIGNUPS.put(emailKey, JSON.stringify(record));
  return json({
    ok: true,
    email_sent: true,
    message: "辨識碼已寄到你的信箱，請查收。如果沒收到，看一下促銷內容或垃圾信匣。",
  });
}

async function handleVerifyCode(env, request, ctx) {
  if (await rateLimited(env, request)) {
    return json({ ok: false, error: "請求太頻繁，請一分鐘後再試。" }, 429);
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "請用 JSON 格式送出。" }, 400);
  }
  const email = normalizeEmail(payload.email);
  const code = String(payload.code || "").trim().toUpperCase();
  if (!email || !code) return json({ ok: false }, 400);

  const record = await env.SIGNUPS.get(`email:${email}`, "json");
  if (!record || record.code !== code) {
    return json({ ok: false });
  }
  if (!record.activated) {
    await env.SIGNUPS.put(
      `email:${email}`,
      JSON.stringify({
        ...record,
        activated: true,
        activated_at: new Date().toISOString(),
      })
    );
    // #360：信箱剛驗證通過 ⇒ 進 Kit（新版通知名單；Kit 端已退訂的人工作流不會加回）
    queueKitSync(env, ctx, email, true);
    // inkstone/arcrun-rag#511：驗證通過的新用戶自動發邀請碼
    await ensureInviteCode(env, email);
  }
  return json({ ok: true });
}

// ═══════════ inkstone/arcrun-rag#511：邀請碼（發碼、記來源、後台統計）═══════════
//
// KV 兩條索引（與辨識碼的 `code:` 完全分開，邀請碼不能拿去驗證辨識碼）：
//   inv:<email>      → 這位用戶的邀請碼（已驗證才有；發了就不換）
//   invref:<碼>      → 邀請人 email（只在後台入口與歸因時讀，不會出現在任何網址或頁面）
// 報名紀錄 email:<email> 新增 invited_by_code（邀請人的碼，不是 email）。
// 「裝好了」＝ activated（辨識碼在安裝器驗證通過）。
// 連結用 INVITE_BASE（env）＋ `/?ref=<碼>`；沒設就用請求自己的 origin，原始碼不寫死網址。
// 獎勵先不做：統計回傳的每位邀請人物件預留 `reward: null` 位置。
// 後台三支入口都要 Bearer SUPPORT_REPLY_KEY（同客服回信的驗身份法；沒設金鑰＝503 關閉）。
const INVITE_CODE_RE = /^[A-Z0-9]{4,32}$/;

async function ensureInviteCode(env, email) {
  const existing = await env.SIGNUPS.get(`inv:${email}`);
  if (existing) return { code: existing, created: false };
  for (let i = 0; i < 5; i++) {
    const code = generateCode();
    if (await env.SIGNUPS.get(`invref:${code}`)) continue; // 撞碼重抽
    await env.SIGNUPS.put(`invref:${code}`, email);
    await env.SIGNUPS.put(`inv:${email}`, code);
    return { code, created: true };
  }
  throw new Error("invite code collision");
}

/** 回邀請人的碼；沒帶／格式錯／查無此碼／邀請自己 → ""（報名不受影響） */
async function resolveInviter(env, rawRef, selfEmail) {
  const ref = String(rawRef || "").trim().toUpperCase();
  if (!INVITE_CODE_RE.test(ref)) return "";
  const inviter = await env.SIGNUPS.get(`invref:${ref}`);
  if (!inviter || inviter === selfEmail) return "";
  return ref;
}

function inviteLink(env, request, code) {
  const base = String(env.INVITE_BASE || new URL(request.url).origin).replace(/\/+$/, "");
  return `${base}/?ref=${encodeURIComponent(code)}`;
}

async function inviteAdminAuth(env, request) {
  if (!env.SUPPORT_REPLY_KEY) return json({ ok: false, error: "邀請後台沒有啟用。", code: "not_configured" }, 503);
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (!m || !(await timingSafeEqualStr(m[1], env.SUPPORT_REPLY_KEY))) return json({ ok: false, error: "沒有權限。" }, 401);
  return null;
}

async function listEmailRecords(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.SIGNUPS.list({ prefix: "email:", cursor });
    for (const k of page.keys) {
      const rec = await env.SIGNUPS.get(k.name, "json");
      if (rec) out.push({ email: k.name.slice(6), rec });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

/** POST：既有已驗證用戶一次補碼，可重跑（已有碼不換）。只回人數。 */
async function handleInviteBackfill(env, request) {
  const denied = await inviteAdminAuth(env, request);
  if (denied) return denied;
  const all = await listEmailRecords(env);
  let eligible = 0, had = 0, issued = 0;
  for (const { email, rec } of all) {
    if (!rec.activated) continue;
    eligible++;
    const r = await ensureInviteCode(env, email);
    if (r.created) issued++; else had++;
  }
  return json({ ok: true, total: all.length, eligible, had_code: had, newly_issued: issued, with_code: had + issued });
}

/** GET：誰邀請了誰、各帶來幾位、其中幾位裝好了（邀請人用 email 顯示，只給後台）。 */
async function handleInviteStats(env, request) {
  const denied = await inviteAdminAuth(env, request);
  if (denied) return denied;
  const all = await listEmailRecords(env);
  const byCode = new Map(); // code → { invited, installed, invitees: [] }
  for (const { email, rec } of all) {
    const c = rec.invited_by_code;
    if (!c) continue;
    const g = byCode.get(c) || { invited: 0, installed: 0, invitees: [] };
    g.invited++;
    if (rec.activated) g.installed++;
    g.invitees.push({ email, installed: !!rec.activated, created_at: rec.created_at || null });
    byCode.set(c, g);
  }
  const inviters = [];
  for (const [code, g] of byCode) {
    const inviter = await env.SIGNUPS.get(`invref:${code}`);
    inviters.push({ inviter, code, invited: g.invited, installed: g.installed, invitees: g.invitees, reward: null });
  }
  inviters.sort((a, b) => b.installed - a.installed || b.invited - a.invited);
  const invitedTotal = inviters.reduce((n, x) => n + x.invited, 0);
  const installedTotal = inviters.reduce((n, x) => n + x.installed, 0);
  return json({ ok: true, inviters, totals: { inviters: inviters.length, invited: invitedTotal, installed: installedTotal } });
}

/** GET ?email=：取回這位用戶的邀請連結（給更新信、Portal 用）。沒有碼 → 404，不代發。 */
async function handleInviteLink(env, request) {
  const denied = await inviteAdminAuth(env, request);
  if (denied) return denied;
  const email = normalizeEmail(new URL(request.url).searchParams.get("email"));
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: "email 格式不對。" }, 400);
  const code = await env.SIGNUPS.get(`inv:${email}`);
  if (!code) return json({ ok: false, error: "這位用戶還沒有邀請碼。", code: "no_invite_code" }, 404);
  return json({ ok: true, code, link: inviteLink(env, request, code) });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/api/health") return json({ ok: true });

    if (pathname === "/sitemap.xml" && (request.method === "GET" || request.method === "HEAD")) return handleSitemap(env, request);
    // inkstone/Arcrun#833：Blog／llms.txt 進原始碼，避免部署再蓋掉（2026-12-23 直接改 prod 的回歸）。
    if ((pathname === "/blog" || pathname === "/blog/") && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(request.method === "HEAD" ? null : BLOG_INDEX_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
    }
    if ((pathname === "/blog/planes-need-a-tower" || pathname === "/blog/planes-need-a-tower/") && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(request.method === "HEAD" ? null : BLOG_ARTICLE_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
    }
    if (pathname === "/blog/planes-need-a-tower/infographic.webp" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(request.method === "HEAD" ? null : b64ToBytes(BLOG_IMAGE_B64_1 + BLOG_IMAGE_B64_2 + BLOG_IMAGE_B64_3), { status: 200, headers: { "content-type": "image/webp", "cache-control": "public, max-age=86400" } });
    }
    if (pathname === "/llms.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(request.method === "HEAD" ? null : LLMS_TXT, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
    }
    if (pathname === "/robots.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(request.method === 'HEAD' ? null : `Sitemap: ${SITE_ORIGIN}/sitemap.xml\n`, {
        status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
    }

    if ((request.method === "GET" || request.method === "HEAD") && isAppsPath(pathname)) return proxyApps(request, env, url);

    // 07-27：OAuth client 升 public 需要 logo_uri（CF 錯誤 70739），且原本連 favicon 都 404。
    // 這顆 logo 同時當授權頁品牌圖示與瀏覽器分頁圖示——小白在 CF 授權頁看到的就是它。
    // 07-31：換成 CIS 正式 mark，且 `.ico` 改回**真的 ICO**（先前 .ico 回的是 SVG 位元組，
    // 副檔名與內容不符，老瀏覽器/抓圖服務畫不出來）。
    if (pathname === "/logo.svg" || pathname === "/favicon.svg") {
      return new Response(LOGO_SVG, {
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "public, max-age=86400",
        },
      });
    }
    if (pathname === "/favicon.ico") {
      return new Response(b64ToBytes(FAVICON_ICO_B64), {
        headers: {
          "content-type": "image/x-icon",
          "cache-control": "public, max-age=86400",
        },
      });
    }
    if (pathname === "/apple-touch-icon.png" ||
        pathname === "/apple-touch-icon-precomposed.png") {
      return new Response(b64ToBytes(APPLE_ICON_B64), {
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=86400",
        },
      });
    }

    if (pathname === "/api/request-code") {
      if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
      return handleRequestCode(env, request, ctx);
    }

    if (pathname === "/api/verify-code") {
      if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
      return handleVerifyCode(env, request, ctx);
    }

    if(pathname==='/api/submission-confirmation') {
      if(request.method!=='POST')return json({ok:false,error:'method not allowed'},405);
      return handleSubmissionConfirmation(env,request);
    }

    // D62：幫用戶自己的實例代寄「修改密碼」連結（我們只是郵差，見 handleSendPasswordReset）
    if (pathname === "/api/send-password-reset") {
      if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
      return handleSendPasswordReset(env, request);
    }

    // inkstone/arcrun-rag#452：三個使用案例頁＋它們的真畫面圖（不進 sitemap，上 prod 前要 AHub 簽核）
    if (pathname.startsWith("/use/") && (request.method === "GET" || request.method === "HEAD")) {
      const pic = usecaseImage(pathname);
      if (pic) return pic;
      const page = usecasePage(pathname, { installBase: installBase(env), docsBase: docsBase(env) });
      if (page) return htmlPage(withXnav(page, env));
    }
    // inkstone/arcrun-rag#511：邀請碼後台三支（要驗身份）
    if (pathname === "/api/invite/backfill") {
      if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
      return handleInviteBackfill(env, request);
    }
    if (pathname === "/api/invite/stats") {
      if (request.method !== "GET") return json({ ok: false, error: "method not allowed" }, 405);
      return handleInviteStats(env, request);
    }
    if (pathname === "/api/invite/link") {
      if (request.method !== "GET") return json({ ok: false, error: "method not allowed" }, 405);
      return handleInviteLink(env, request);
    }
    // inkstone/arcrun-rag#465：客服回信（要驗身份，見 handleSupportReply）
    if (pathname === "/api/support-reply") {
      if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
      return handleSupportReply(env, request);
    }

    // inkstone/Arcrun#800：一般通知信（要驗身份，見 handleSendNotification）
    if (pathname === "/api/send-notification") {
      if (request.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);
      return handleSendNotification(env, request);
    }

    // Microsoft Store 上架必備兩頁（政策 10.5.1：Win32 產品「一律」要有隱私政策網址，
    // 不是「有蒐集個資才要」）。送審時貼的就是這兩個網址。詳 docs/store-submission.md。
    if (pathname === "/privacy" && (request.method === "GET" || request.method === "HEAD")) {
      return htmlPage(withXnav(PRIVACY_HTML, env));
    }
    // Google OAuth 應用程式「arcrun」的服務條款（Google 同意畫面連到這裡；inkstone/Arcrun#649）
    if (pathname === "/terms" && (request.method === "GET" || request.method === "HEAD")) {
      return htmlPage(withXnav(TERMS_HTML, env));
    }
    if (pathname === "/support" && (request.method === "GET" || request.method === "HEAD")) {
      return htmlPage(withXnav(SUPPORT_HTML, env));
    }
    // 授權全文（Sustainable Use License）：安裝器與下載頁的「全文連結」都指這裡。
    if (pathname === "/license" && (request.method === "GET" || request.method === "HEAD")) {
      return htmlPage(withXnav(licenseHtml(), env));
    }

    if (pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      // t133：請求時把版本佔位符換成實值（LANDING_HTML 是模組層常數拿不到 env）
      // 🔴 2026-08-05：原本讀 wrangler.toml 的 SITE_BUNDLE_VERSION＝**手抄本**
      //    ⇒ 出貨換了兩代它都沒跟著改，landing 顯示「2026-07-29+919ed39」而
      //    install 頁顯示 1.4.12 ⇒ **同一個產品兩個版本號**，用戶不知道信哪個。
      //    這正是 D39 明令禁止的「一個事實抄成 N 份必然漂移」。
      //    ⇒ 改成向**真相源** /api/latest 取號（installer 讀 manifest.release）。
      //    取不到就顯示「（查詢中）」，**不退回手抄值**——寧可誠實說查不到，
      //    也不要顯示一個過期兩代的數字讓人以為那是現況。
      let ver = '（查詢中）';
      // 🔴 2026-08-06：同步器（daemon）是**另一條版本線**，以前這頁一個字都沒提
      //    ⇒ leo：「連我都沒辦法確認，所以用戶到底是否最新版他自己也不知道」。
      //    同上原則：只讀真相源、取不到就誠實說查不到，**不留手抄本、不編一個數字**。
      let dver = '（查詢中）';
      // 下載連結取不到時退回安裝說明頁——寧可多一步，也不要給一個會 404 的按鈕。
      let dlWin = `${docsBase(env)}/start/install-windows/`;
      let dlMac = `${docsBase(env)}/start/install-mac/`;
      try {
        // 🔴 arcrun-rag#29：以前這裡打死 prod 的安裝器，landing-staging 顯示的
        // 版本號因此永遠是 prod 的，不是 stage 自己剛出的版本——改讀 installBase(env)。
        const r = await fetch(`${installBase(env)}/api/latest`, {
          cf: { cacheTtl: 300, cacheEverything: true },
          signal: AbortSignal.timeout(3000),
        });
        if (r.ok) {
          const j = await r.json();
          if (j && j.release) ver = String(j.release);
          if (j && j.daemon && j.daemon.version) {
            dver = String(j.daemon.version);
            const d = j.daemon.downloads || {};
            if (d.win) dlWin = String(d.win);
            if (d.mac) dlMac = String(d.mac);
          }
        }
      } catch { /* 取不到就維持「（查詢中）」與說明頁連結 */ }
      const page = LANDING_HTML
        .split('__BUNDLE_VERSION__').join(ver)
        .split('__DAEMON_VERSION__').join(dver)
        .split('__DAEMON_DL_WIN__').join(dlWin)
        .split('__DAEMON_DL_MAC__').join(dlMac)
        .split('__INSTALL_BASE__').join(installBase(env))
        .split('__DOCS_BASE__').join(docsBase(env));
      return new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // arcrun-rag#74：這裡是「打錯地方」的最後一站——JSON 是給程式看的，
    // 但會走到這裡的多半是人（點了一條指錯主機的連結，例如密碼重設信寄丟了主機）。
    // 瀏覽器導覽會帶 Accept: text/html；API 呼叫不會，行為不變。
    if (wantsHtml(request)) {
      return new Response(NOT_FOUND_HTML, {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return json({ ok: false, error: "not found" }, 404);
  },
};

// ---------------------------------------------------------------------------
// Landing page v2（內嵌單頁，全 inline）
// 原則：landing＝用戶的指南針。非技術用戶照著走就裝得起來，
// 全程儘量不離開這個畫面（頂多跳 Gmail 收碼再跳回）。
// 視覺：對齊 demo portal 的紙感設計語言（宣紙紙紋＋墨字＋琥珀金＋Songti 襯線）。
// ---------------------------------------------------------------------------

const LANDING_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Arcrun RAG — 你的 AI 知識庫總編輯</title>
<meta name="description" content="Arcrun RAG：AI 當你知識庫的總編輯，把你的檔案編成定稿知識卡，存進你自己的 Cloudflare 私雲。找得到、信得過、完全屬於你，啟動完全免費。">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html { scroll-behavior: smooth; }
  :root {
    /* Arcrun CIS token（arcrun-cis/README.md 唯一真相源，不自調色） */
    --cis-ink: #17181A; --cis-paper: #FDFCFB; --cis-canvas: #F2F1ED;
    --cis-muted: #9A978F; --cis-relation: #B04A2F; --cis-relation-dark: #D9784F;
    --paper-a: var(--cis-paper); --paper-b: var(--cis-canvas);
    --ink: var(--cis-ink); --ink-rgb: 23,24,26;
    --amber: var(--cis-relation); --amber-rgb: 176,74,47;
    --ok: #1d7a48; --ok-rgb: 29,122,72;
    --err: #b03a26;
    --btn-grad: linear-gradient(90deg,var(--cis-relation),var(--cis-relation-dark));
    --btn-ink: var(--cis-paper);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper-a: var(--cis-ink); --paper-b: #1c1d20;
      --ink: var(--cis-paper); --ink-rgb: 253,252,251;
      --amber: var(--cis-relation-dark); --amber-rgb: 217,120,79;
      --ok: #7fe0a8; --ok-rgb: 63,190,120;
      --err: #e58575;
      --btn-grad: linear-gradient(90deg,var(--cis-relation),var(--cis-relation-dark));
      --btn-ink: var(--cis-ink);
    }
  }
  body {
    background: repeating-linear-gradient(0deg,var(--paper-a) 0px,var(--paper-a) 3px,var(--paper-b) 3px,var(--paper-b) 4px);
    color: var(--ink);
    font-family: -apple-system, "IBM Plex Sans", "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", system-ui, sans-serif;
    font-size: 16px; line-height: 1.75; -webkit-font-smoothing: antialiased;
  }
  .serif { font-family: -apple-system, "IBM Plex Sans", "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", system-ui, sans-serif; font-weight: 600; }
  a { color: var(--amber); }
  .wrap { max-width: 880px; margin: 0 auto; padding: 0 20px; }

  /* ── hero ── */
  header.hero { padding: 56px 0 20px; text-align: center; }
  /* CIS 橫式 lockup（arcrun-cis/README.md 之 Construction 段）：
     inner gap=0（雙 chevron 相接讀成一格記號）、side gap=.11em、tracking=-.04em、
     chevron 高＝x-height、單色（color: var(--ink)，NEVER 兩色）。
     寬版面（≥40px）用它當預設；favicon／app icon 才用左重的方形 icon 變體（見 LOGO_SVG）。 */
  .lockup { display: inline-flex; align-items: center; font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-weight: 600; font-size: 40px; letter-spacing: -.04em; color: var(--ink); }
  .lockup .chev { display: inline-flex; margin: 0 .11em; }
  .lockup .chev svg { width: .58em; height: .58em; }
  .beta { display: inline-block; margin-top: 10px; padding: 3px 14px; border-radius: 999px; border: 1px solid rgba(var(--amber-rgb),.5); background: rgba(var(--amber-rgb),.08); color: var(--amber); font-size: 13px; letter-spacing: .1em; }
  .hero h1 { margin-top: 26px; font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-weight: 600; font-size: clamp(1.55rem, 4.6vw, 2.35rem); line-height: 1.45; letter-spacing: .02em; color: var(--ink); }
  .hero .sub { margin: 16px auto 0; max-width: 620px; font-size: 1.03rem; color: rgba(var(--ink-rgb),.68); }
  .cta-row { margin-top: 28px; display: flex; gap: 12px; justify-content: center; flex-wrap: wrap; }
  .btn {
    display: inline-block; padding: 13px 26px; font-size: 16px; font-weight: 600;
    border-radius: 10px; border: none; background: var(--btn-grad); color: var(--btn-ink);
    cursor: pointer; text-decoration: none; text-align: center;
  }
  /* t133 三修（leo 07-29：「現在的按鈕很小，這個按鈕居中放寬」）：
     首頁主 CTA 加大置中——它是整頁唯一要人按下去的東西。 */
  .btn-hero {
    display: block; margin: 0 auto; max-width: 420px; width: 90%;
    padding: 18px 32px; font-size: 18px; border-radius: 12px;
  }
  .btn:disabled { opacity: .45; cursor: wait; }
  .btn-ghost {
    display: inline-block; padding: 12px 22px; font-size: 15px;
    border-radius: 10px; border: 1px solid rgba(var(--ink-rgb),.25); background: none;
    color: rgba(var(--ink-rgb),.7); text-decoration: none; cursor: pointer;
  }

  /* ── 被瀏覽器擋下時的自救說明（關 8 止血）── */
  .blocked-help {
    margin-top: 14px; padding: 15px 17px; border-radius: 11px;
    background: rgba(var(--amber-rgb),.09); border: 1px solid rgba(var(--amber-rgb),.28);
    font-size: 14.5px; line-height: 1.75;
  }
  .blocked-help strong { color: var(--amber); font-size: 15px; }
  .blocked-help p { margin-top: 6px; }
  .blocked-help ol { margin: 8px 0 0 20px; }
  .blocked-help li { margin-top: 5px; }
  .blocked-help .soft { color: rgba(var(--ink-rgb),.55); font-size: 13.5px; }

  /* ── 賣點五條 ── */
  .sells { margin: 44px auto 0; max-width: 820px; display: grid; grid-template-columns: 1fr 1fr; gap: 14px; text-align: left; list-style: none; }
  @media (max-width: 700px) { .sells { grid-template-columns: 1fr; } }
  .sells li { padding: 20px 20px 18px; border-radius: 13px; background: rgba(var(--ink-rgb),.045); border: 1px solid rgba(var(--ink-rgb),.1); }
  .sells li:first-child { grid-column: 1 / -1; }
  .sells h3 { font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-weight: 600; font-size: 18.5px; color: var(--ink); letter-spacing: .02em; line-height: 1.5; }
  .sells .sell-body { margin-top: 7px; font-size: 15.5px; line-height: 1.75; }
  .sells .pain { margin-top: 7px; font-size: 13.5px; color: rgba(var(--ink-rgb),.55); }
  .fn { font-size: 12px; text-decoration: none; vertical-align: super; margin-left: 3px; }

  /* ── 區塊通用 ── */
  section { padding: 52px 0 8px; }
  .sechead { text-align: center; font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-weight: 600; font-size: 24px; letter-spacing: .06em; color: var(--ink); }
  .sechead-sub { text-align: center; margin-top: 8px; font-size: 15px; color: rgba(var(--ink-rgb),.55); }
  .sec-underline { width: 64px; height: 2px; margin: 14px auto 0; background: rgba(var(--amber-rgb),.4); }

  /* ── 安裝四步 ── */
  .steps { margin-top: 30px; display: flex; flex-direction: column; gap: 16px; }
  .step { display: flex; gap: 18px; padding: 24px 22px; border-radius: 13px; background: rgba(var(--ink-rgb),.045); border: 1px solid rgba(var(--ink-rgb),.1); }
  .step .num { flex: none; font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-size: 44px; line-height: 1; font-weight: 600; color: rgba(var(--amber-rgb),.55); min-width: 44px; text-align: center; }
  .step .body { flex: 1; min-width: 0; }
  .step h3 { font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-weight: 600; font-size: 19px; letter-spacing: .02em; line-height: 1.5; color: var(--ink); }
  .step p { margin-top: 8px; font-size: 15.5px; color: rgba(var(--ink-rgb),.75); }
  @media (max-width: 560px) { .step { flex-direction: column; gap: 8px; } .step .num { text-align: left; } }

  /* ── 表單（step 1 內嵌）── */
  .code-form { margin-top: 16px; max-width: 460px; }
  .code-form input[type=email] {
    width: 100%; padding: 13px 15px; font-size: 16px; border-radius: 10px;
    border: 1px solid rgba(var(--ink-rgb),.2); background: rgba(var(--ink-rgb),.05); color: var(--ink);
  }
  .code-form input:focus { outline: 2px solid rgba(var(--amber-rgb),.5); outline-offset: 1px; }
  ::placeholder { color: rgba(var(--ink-rgb),.35); }
  .check-row { display: flex; align-items: flex-start; gap: 8px; margin: 12px 0 14px; font-size: 14.5px; color: rgba(var(--ink-rgb),.6); }
  .check-row input { margin-top: 5px; accent-color: var(--amber); }
  .code-form .btn { width: 100%; }
  #form-result { margin-top: 12px; font-size: 15px; display: none; }
  #form-result.ok { color: var(--ok); display: block; }
  #form-result.err { color: var(--err); display: block; }

  /* ── deploy 按鈕（step 2）── */
  .deploy-row { margin-top: 14px; }
  .deploy-row img { max-width: 100%; height: auto; display: inline-block; }

  /* ── 專業人員區 ── */
  .pro { margin-top: 26px; padding: 20px 22px; border-radius: 13px; border: 1px dashed rgba(var(--amber-rgb),.4); background: rgba(var(--amber-rgb),.06); text-align: center; font-size: 14.5px; color: rgba(var(--ink-rgb),.65); }
  .pro a { word-break: break-all; }

  /* ── 頁尾註解 ── */
  footer { margin-top: 56px; border-top: 2px solid rgba(var(--amber-rgb),.35); padding: 36px 0 56px; }
  .note { max-width: 760px; margin: 0 auto 26px; }
  .note h4 { font-family: -apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif; font-weight: 600; font-size: 17px; color: var(--ink); letter-spacing: .02em; }
  .note p { margin-top: 8px; font-size: 14.5px; color: rgba(var(--ink-rgb),.65); }
  .foot-line { text-align: center; margin-top: 8px; font-size: 13.5px; color: rgba(var(--ink-rgb),.45); }
    .foot-links { margin-top: 10px; }
    .foot-links a { color: inherit; text-decoration: underline; text-underline-offset: 3px; }
    .foot-links a:hover { color: var(--amber, #b04a2f); }
    .foot-links span { margin: 0 8px; opacity: .45; }
</style>
</head>
<body>

<style>
.xnav{position:sticky;top:0;z-index:99999;background:#17181A;border-bottom:1px solid rgba(253,252,251,.14)}
.xnav .xwrap{max-width:1100px;margin:0 auto;padding:.55rem 1.2rem;display:flex;gap:.4rem;align-items:center}
.xnav a{color:#FDFCFB;text-decoration:none;font-size:.95rem;font-weight:500;padding:.35rem .85rem;border-radius:.4rem;line-height:1.2;opacity:.78}
.xnav a:hover{opacity:1;background:rgba(253,252,251,.10)}
.xnav a.on{opacity:1;color:#FDFCFB;background:#B04A2F;font-weight:700}
body{margin-top:0 !important}
</style>
<nav class="xnav">
  <div class="xwrap">
    <a href="/" class="on">首頁</a>
    <a href="/apps">App</a>
    <a href="/blog">Blog</a>
    <a href="__INSTALL_BASE__/">安裝</a>
    <a href="__DOCS_BASE__/">📖 說明文件</a>
  </div>
</nav>

<!-- ═══ 1. Hero：跟一般 RAG 的差異（痛點語言） ═══ -->
<header class="hero">
  <div class="wrap">
    <div class="lockup" role="img" aria-label="Arcrun RAG"><span>arc</span><span class="chev"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="butt" stroke-linejoin="miter"><path d="M5 5 L12 12 L5 19"></path><path d="M12 5 L19 12 L12 19"></path></svg></span><span>run</span></div>
    <div><span class="beta">封測中 Beta</span></div>
    <h1>別再讓 AI 從碎紙堆裡掰答案</h1>
    <p class="sub">Arcrun RAG 請 AI 當你知識庫的總編輯：讀完你的檔案、編成定稿知識卡、存進你自己的雲端。找得到、信得過、完全屬於你。</p>
    <div class="cta-row">
      <!-- t133 二修（leo 07-29：「把版本顯示直接寫在按鈕裡面『版本：xxxxxx』，
           我看不懂『這次會裝到』是什麼意思」）：版本號寫進按鈕，不另起一行講內部邏輯。
           值由 wrangler.toml [vars] SITE_BUNDLE_VERSION 帶入（推 bundle 時要跟著改）。 -->
      <a class="btn btn-hero" href="#install">馬上開始安裝<span style="opacity:.7;font-size:12px;font-weight:400;margin-left:8px">版本：__BUNDLE_VERSION__</span></a>
    </div>
    <ul class="sells">
      <li>
        <h3>你的資料，永遠是你的</h3>
        <p class="sell-body">簡單同步你勾選的資料夾，存進你自己 Cloudflare 私雲的總庫，完全掌握。</p>
        <p class="pain">怕資料外洩？它從頭到尾都放在你家，不經過別人的手。</p>
      </li>
      <li>
        <h3>大神 Karpathy 的 LLM Wiki 概念<a class="fn" href="#note-1">①</a></h3>
        <p class="sell-body">AI 就是你知識庫的總編輯，每個問題都拿到總編級的回答。</p>
        <p class="pain">傳統向量 RAG 像從碎紙機裡拉資料掰答案——沒有編修能力，資料越堆越大（見頁尾註①）。</p>
      </li>
      <li>
        <h3>操作簡易如 Google Drive<a class="fn" href="#note-2">②</a></h3>
        <p class="sell-body">打開網頁就能用 3 種方式跨庫查，再也不怕找不到。</p>
        <p class="pain">存了一堆卻找不回來？這裡的重點就是「找得到」（見頁尾註②）。</p>
      </li>
      <li>
        <h3>自用免費</h3>
        <p class="sell-body">自用免費（Sustainable Use License），Cloudflare 免費額度高，速度甚至比本機還快。</p>
        <p class="pain">怕花錢？免費額度就跑得動，跑起來再說。</p>
      </li>
      <li>
        <h3>你的 AI 會謝謝你</h3>
        <p class="sell-body">自動幫你裝好 AI 友善的雲端 MCP Server，你的 AI 直接接上你的知識庫。</p>
        <p class="pain">全自動、零手工——便利的不只是你，還有你的 AI。</p>
      </li>
    </ul>
  </div>
</header>

<!-- ═══ 2. 安裝步驟（主推區） ═══ -->
<section id="install">
  <div class="wrap">
    <h2 class="sechead">四步裝好，照著走就行</h2>
    <p class="sechead-sub">不用懂技術，全程留在這個畫面（頂多跳去信箱收個碼再回來）。</p>
    <div class="sec-underline"></div>
    <div class="steps">

      <div class="step">
        <div class="num">1</div>
        <div class="body">
          <h3>填 Email，領取「辨識碼」</h3>
          <p>留 email 不是要你的個資，是為了把辨識碼發給你：從安裝完成到你輸入帳密之間，這組辨識碼幫你保護你的帳號。驗證信箱後，我們也會用它寄 Arcrun RAG 的新版通知，每封信都能一鍵退訂。</p>
          <form class="code-form" id="code-form">
            <input type="email" id="email" name="email" required placeholder="you@example.com" autocomplete="email" aria-label="Email">
            <div class="check-row">
              <input type="checkbox" id="agree-license" name="agree" required>
              <label for="agree-license">我已閱讀並同意<a href="/license" target="_blank" rel="noopener">授權條款</a></label>
            </div>
            <p class="soft" id="license-summary" style="margin:6px 0 0">授權：Sustainable Use License。自用免費、可做內部業務；不可轉售或包成服務賣給別人。<a href="/license" target="_blank" rel="noopener">看全文</a></p>
            <button type="submit" class="btn" id="submit-btn">送出，領取辨識碼</button>
            <p id="form-result"></p>
          </form>
        </div>
      </div>

      <div class="step">
        <div class="num">2</div>
        <div class="body">
          <h3>連結你的 Cloudflare 帳號，一鍵安裝</h3>
          <p>按下方按鈕前往安裝器，用剛才收到的辨識碼連結你自己的 Cloudflare 帳號，按一次「授權」就自動裝好——全程不碰 GitHub、不用終端機。Cloudflare（NYSE：NET）——本服務建立在這家美國上市公司的網路基礎上，你的總庫從第一天就開在自己名下。</p>
          <div class="deploy-row">
            <a class="btn" href="__INSTALL_BASE__/">前往安裝，連結我的 Cloudflare 帳號</a>
          </div>
        </div>
      </div>

      <div class="step">
        <div class="num">3</div>
        <div class="body">
          <h3>輸入辨識碼，開始使用</h3>
          <p>看到安裝完成畫面後，輸入信箱收到的辨識碼，即可開始使用。</p>
        </div>
      </div>

      <div class="step">
        <div class="num">4</div>
        <div class="body">
          <h3>下載『同步器』，資料夾自動變知識庫</h3>
          <p>依照畫面指示下載『同步器』——免設定，把你電腦裡的資料夾變成知識庫，自動同步到總庫，給你的 AI 查。</p>
          <p style="margin:10px 0 0">
            <a class="btn" href="__DAEMON_DL_WIN__" style="margin-right:8px">🪟 下載 Windows 版同步器</a>
            <a class="btn" href="__DAEMON_DL_MAC__">🍎 下載 Mac 版同步器</a>
          </p>
          <p class="soft" style="margin:6px 0 0">下載即表示同意<a href="/license" style="color:#241804;font-weight:600">授權條款</a>（Sustainable Use License：自用免費，不可轉售）。</p>
          <p class="soft" style="margin:6px 0 0">
            同步器版本：<b>__DAEMON_VERSION__</b>　·
            <a href="https://github.com/youlinhsieh/arcrun-rag/releases" target="_blank" rel="noopener" style="color:#241804;font-weight:600">這一版改了什麼</a>
          </p>
          <p style="margin:8px 0 0">
            <a href="__DOCS_BASE__/start/install-mac/" style="color:#241804;font-weight:600">🍎 Mac 安裝步驟</a>
            <span style="color:rgba(23,24,26,.35);margin:0 .5rem">·</span>
            <a href="__DOCS_BASE__/start/install-windows/" style="color:#241804;font-weight:600">🪟 Windows 安裝步驟</a>
            <span style="color:rgba(23,24,26,.35);margin:0 .5rem">·</span>
            <a href="__DOCS_BASE__/" style="color:#241804;font-weight:600">完整說明文件</a>
          </p>
          <!-- arcrun-rag#475：正式版 Windows 一律走 Microsoft Store（商店版由微軟簽章），不再教人繞過瀏覽器警告。 -->
          <div class="blocked-help">
            <strong>Windows 用戶：從 Microsoft Store 安裝</strong>
            <p>在 Microsoft Store 搜尋 <b>Arcrun</b>（發行者 Uncle6），按「安裝」；完成後按「開啟」。</p>
          </div>
        </div>
      </div>

    </div>
  </div>
</section>

<!-- ═══ 3. 專業人員區 ═══ -->
<section id="pro-install">
  <div class="wrap">
    <div class="pro">
      如果你對 Cloudflare 與各種 IT 技術很熟，歡迎從 GitHub 自訂安裝：<a href="https://github.com/youlinhsieh/arcrun-rag" target="_blank" rel="noopener">github.com/youlinhsieh/arcrun-rag</a>
    </div>
  </div>
</section>

<!-- ═══ 5. 頁尾註解 ═══ -->
<footer>
  <div class="wrap">
    <div class="note" id="note-1">
      <h4>註① 傳統向量 RAG 與 LLM Wiki，比一比</h4>
      <p>傳統向量 RAG 把文件切碎存起來，回答時像從碎紙機裡撈碎片、現場掰一個答案——沒有編修能力，資料只會越堆越大。LLM Wiki（Karpathy 提出的概念）反過來：先讓 AI 總編輯把資料讀完、寫成定稿知識卡，之後才拿卡回答；卡片有編修、有下架，知識庫不會無限膨脹。</p>
    </div>
    <div class="note" id="note-2">
      <h4>註② 兩種方式查詢</h4>
      <p>關鍵字查詢——像搜尋引擎，照字面找。知識圖譜查詢——順著知識之間的關聯找；Graph DB 會跨庫產生連結，你的 AI 因此知道知識與知識之間的關係。</p>
    </div>
    <p class="foot-line">Arcrun RAG 目前封測中，歡迎試用、更歡迎吐槽。</p>
    <!-- 🔴 2026-08-06 leo：「為什麼沒有顯示在網站上？」
         /privacy 與 /support 早就做好且回 200，但**網站上沒有任何連結指向它們**
         ⇒ 只有直接打網址才進得去，等於藏起來。
         這不只是使用者找不到——Microsoft Store 的審查員也會找隱私政策連結（政策 10.5.1）。
         「頁面存在」不等於「找得到」。 -->
    <p class="foot-line foot-links">
      <a href="/privacy">隱私政策</a>
      <span aria-hidden="true">·</span>
      <a href="/support">技術支援</a>
      <span aria-hidden="true">·</span>
      <a href="/license">授權條款</a>
      <span aria-hidden="true">·</span>
      <a href="__DOCS_BASE__/">使用說明</a>
    </p>
  </div>
</footer>

<script>
  var form = document.getElementById("code-form");
  var btn = document.getElementById("submit-btn");
  var result = document.getElementById("form-result");
  // #511：朋友從邀請連結進來（/?ref=碼）；記在這個分頁，送出報名時一併帶上（網址上不出現任何 email）
  var inviteRef = "";
  try {
    inviteRef = new URLSearchParams(location.search).get("ref") || sessionStorage.getItem("inviteRef") || "";
    if (inviteRef) sessionStorage.setItem("inviteRef", inviteRef);
  } catch (e) {}
  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    result.className = "";
    result.textContent = "";
    btn.disabled = true;
    try {
      var res = await fetch("/api/request-code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: document.getElementById("email").value,
          ref: inviteRef,
        }),
      });
      var data = await res.json();
      if (data.ok) {
        result.className = "ok";
        result.textContent = data.message || "已登記！";
      } else {
        result.className = "err";
        result.textContent = data.error || "出了點狀況，請稍後再試。";
      }
    } catch (err) {
      result.className = "err";
      result.textContent = "連線失敗，請稍後再試。";
    } finally {
      btn.disabled = false;
    }
  });
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Microsoft Store 上架必備兩頁（隱私政策 / 支援）
//
// 為什麼一定要有：Store 政策 10.5.1 明訂 Win32 桌面產品「一律」要有隱私政策網址
// （原文：Product types that inherently have access to Personal Information must
//  always have privacy policies. These include ... Desktop Bridge and Win32 products.）
// ⇒ 沒有這頁就送不出審。詳 docs/store-submission.md §4。
//
// 👤 leo 只要改下面這一個常數（決定支援信箱要用哪個地址）：
//    noreply@arcrun.dev 不行——那是單向寄件用的，收不到信。
// ---------------------------------------------------------------------------
// ⚠️ 狀態（07-31）：arcrun.dev **有** Cloudflare Email Routing 的 MX 記錄（收得到信），
//    但 support@ 這個位址**是否已設路由規則尚未驗證**。leo 確認後把下面這行改掉即可（改一行、重部署）。
//    若確認沒設，去 Cloudflare → Email → Email Routing 加一條 support@arcrun.dev → leo 的信箱。
const SUPPORT_EMAIL = "support@arcrun.dev"; // ← leo 確認/更換這行

const DOC_CSS = `
  :root { --ink-rgb: 23,24,26; --amber: #B04A2F; --amber-rgb: 176,74,47; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #F2F1ED; color: rgb(var(--ink-rgb));
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif;
    line-height: 1.85; padding: 40px 20px 80px;
  }
  .wrap { max-width: 720px; margin: 0 auto; }
  h1 { font-family: -apple-system, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif; font-weight: 600; font-size: 27px; color: var(--amber); letter-spacing: .04em; }
  h2 { font-size: 18px; margin-top: 32px; color: var(--amber); }
  p, li { margin-top: 11px; font-size: 15.5px; }
  ul { margin-left: 20px; }
  .lead { margin-top: 16px; padding: 15px 18px; border-radius: 11px;
    background: rgba(var(--amber-rgb),.1); border: 1px solid rgba(var(--amber-rgb),.28); font-size: 16.5px; }
  .updated { margin-top: 8px; font-size: 13.5px; color: rgba(var(--ink-rgb),.55); }
  a { color: var(--amber); }
  .back { display: inline-block; margin-top: 40px; font-size: 14.5px; }
  h3 { font-size: 16px; margin-top: 22px; color: var(--amber); }
  hr { border: 0; border-top: 1px solid rgba(var(--ink-rgb),.18); margin: 48px 0; }
  .meta { margin-top: 8px; font-size: 13.5px; color: rgba(var(--ink-rgb),.55); }
  code { font-size: .9em; }
  .toc a { margin-right: 18px; }
`;

function escapeLicense(t) {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function licenseHtml() {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授權條款 — Arcrun RAG</title>
<style>${DOC_CSS} pre { white-space: pre-wrap; word-break: break-word; font-size: 14px; margin-top: 16px; }</style>
</head>
<body><div class="wrap">
  <h1>Arcrun RAG 授權條款</h1>
  <div class="lead"><b>簡單講：自用免費，不能轉售。</b><br>
  可用在自己的內部業務或非商業、個人用途；不可轉售，也不可包成服務賣給別人。以下英文全文為準。</div>
  <pre>${escapeLicense(LICENSE_TEXT)}</pre>
  <a class="back" href="/">← 回首頁</a>
</div></body>
</html>`;
}

const PRIVACY_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>隱私政策 Privacy Policy — Arcrun</title>
<style>${DOC_CSS}</style>
</head>
<body><div class="wrap">
  <p class="toc"><a href="#desktop">Arcrun RAG 桌面程式</a><a href="#google-oauth">Google／YouTube 授權（Google OAuth「arcrun」）</a><a href="/terms">服務條款 Terms</a></p>
  <div id="desktop"></div>
  <h1>Arcrun RAG 隱私政策</h1>
  <p class="updated">最後更新：2026-12-17</p>

  <div class="lead"><b>簡單講：你的檔案不會傳給我們。</b><br>
  Arcrun RAG 把資料存進<b>你自己的</b> Cloudflare 帳號，中間沒有經過我們的伺服器。</div>

  <h2>我們不會蒐集你的檔案內容</h2>
  <p>Arcrun RAG 讀取的是<b>你自己指定</b>的資料夾。讀完後整理成知識卡，直接存進你自己的 Cloudflare 帳號。整條路徑上沒有我們的伺服器，我們看不到你的檔案。</p>

  <h2>我們不會蒐集你的個人資料</h2>
  <p>這個程式不需要註冊我們的帳號，不會回傳使用紀錄，不做行為分析，沒有廣告，也沒有任何第三方追蹤工具。</p>

  <h2>你留的 Email 用在哪裡</h2>
  <p>你在 rag.arcrun.dev 領辨識碼時留的 Email，用來做兩件事：寄辨識碼給你，以及（驗證信箱後）寄 Arcrun RAG 的新版通知，讓你知道有新功能。每封通知信都有一鍵退訂連結，退訂後就不會再寄。除此之外，我們不會把你的 Email 用在別的用途，也不會提供給第三方行銷。通知信透過電子報服務 Kit 寄送。</p>

  <h2>網路連線用在哪裡</h2>
  <ul>
    <li>把整理好的知識卡同步到<b>你自己的</b> Cloudflare 帳號</li>
    <li>檢查有沒有新版本可以更新</li>
  </ul>
  <p>只有這兩件事。</p>

  <h2>你的金鑰存在哪裡</h2>
  <p>你的 Cloudflare 金鑰只存在<b>你自己電腦</b>的設定檔裡，不會傳送給我們，我們也沒有地方存放它。</p>

  <h2>本程式存取哪些權限、為什麼</h2>
  <ul>
    <li><b>檔案存取</b>——讀取你自己挑選的那個資料夾，這是本程式的核心功能。</li>
    <li><b>網路連線</b>——上面說的那兩件事。</li>
  </ul>
  <p>本程式<b>不會</b>開機自動啟動，是否常駐在工作列由你自己決定。</p>

  <h2>想刪除資料怎麼辦</h2>
  <p>資料都在你自己手上：移除本程式，並刪掉你 Cloudflare 帳號裡的資料即可。我們這邊沒有你的資料可以刪。</p>

  <h2>聯絡我們</h2>
  <p>對隱私有任何疑問，來信：<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>

  <hr>
<div id="google-oauth"></div>
<h1>Arcrun 隱私權政策</h1>
<p class="meta">最後更新：2026-12-10</p>

<p>Arcrun 是由 Uncle6（uncle6.me）經營的工作流程自動化工具。本政策說明 Google OAuth 應用程式「arcrun」在你授權後，會存取哪些 Google 資料、用來做什麼、存在哪裡，以及你如何撤銷授權。</p>

<h2>1. 我們存取哪些 Google／YouTube 資料</h2>
<p>只有在你按下「連線」並在 Google 同意畫面上核准後，Arcrun 才會取得存取權，而且只取得同意畫面上列出的範圍。依你使用的功能，可能包括：</p>
<ul>
<li><b>YouTube 頻道與影片資訊（唯讀）</b>：頻道名稱、頻道 ID、訂閱數、影片清單、標題、說明、播放清單、留言等你自己頻道的資訊（<code>youtube.readonly</code>）。</li>
<li><b>YouTube 數據分析（唯讀）</b>：你頻道的觀看次數、觀看時間、平均觀看比例、訂閱增減、流量來源等統計（<code>yt-analytics.readonly</code>）。</li>
<li><b>管理你的 YouTube 影片</b>（僅在你使用上架功能並另外核准時）：代你上傳影片，更新標題、說明、縮圖、字幕與頻道橫幅，以及在你明確指示時刪除你自己頻道上的影片（<code>youtube.upload</code>、<code>youtube</code>）。</li>
</ul>
<p>Arcrun 不會讀取你的 Gmail、雲端硬碟、聯絡人或其他未在同意畫面列出的資料。</p>

<h2>2. 資料用來做什麼</h2>
<ul>
<li>執行你自己在 Arcrun 建立或啟用的工作流程，例如：把頻道數據整理成每日報表、上架影片、更新影片資訊。</li>
<li>只在你設定的工作流程被觸發時存取 YouTube，不會在背景另外蒐集。</li>
<li>不販售、不出租、不分享給第三方，也不用於廣告投放、建立使用者輪廓，或訓練任何 AI 模型。</li>
</ul>
<p>Arcrun 使用與傳輸從 Google API 取得的資訊，遵守 <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>，包括其中的 Limited Use（有限使用）規定。</p>

<h2>3. 資料存在哪裡、存多久</h2>
<ul>
<li><b>授權憑證</b>（access token、refresh token）加密存放在你自己的 Arcrun 實例的金鑰庫中；該實例部署在你自己的 Cloudflare 帳號上。金鑰值寫入後無法被讀回，工作流程只在執行當下由系統代為帶入。</li>
<li><b>從 YouTube 取得的內容</b>只在工作流程執行期間處理；工作流程若把結果存下（例如報表數字），存放位置是你自己的實例或你指定的目的地。</li>
<li><b>執行紀錄</b>保存在你的實例中，依實例的保存設定自動清除；你可以隨時刪除。</li>
<li>Uncle6 不會在自己的伺服器上另外保存你的 Google 憑證或 YouTube 資料。</li>
</ul>

<h2>4. 如何撤銷授權與刪除資料</h2>
<ul>
<li>到 Google 帳戶的第三方連線管理頁 <a href="https://myaccount.google.com/permissions">https://myaccount.google.com/permissions</a> 移除「arcrun」，授權立即失效。</li>
<li>在 Arcrun 的金鑰管理中刪除 YouTube 連線，存放的憑證會一併刪除。</li>
<li>需要我們協助刪除任何資料，請寫信到 <a href="mailto:uncle6.me@gmail.com">uncle6.me@gmail.com</a>，我們會在 30 天內處理並回覆。</li>
</ul>

<h2>5. YouTube API 服務</h2>
<p>Arcrun 使用 YouTube API 服務。使用相關功能即表示你同意 <a href="https://www.youtube.com/t/terms">YouTube 服務條款</a>；Google 如何處理你的資料，請見 <a href="https://policies.google.com/privacy">Google 隱私權政策</a>。</p>

<h2>6. 安全</h2>
<p>所有連線皆使用 HTTPS 加密傳輸；憑證以加密方式儲存，且只有執行中的工作流程能使用。</p>

<h2>7. 兒童</h2>
<p>Arcrun 不以 13 歲以下兒童為對象，也不會刻意蒐集兒童的資料。</p>

<h2>8. 政策變更與聯絡方式</h2>
<p>本政策若有變更，會更新本頁並修改上方日期。任何問題請寫信到 <a href="mailto:uncle6.me@gmail.com">uncle6.me@gmail.com</a>。</p>

<hr>

<h1>Arcrun Privacy Policy</h1>
<p class="meta">Last updated: 2026-12-10</p>
<p>Arcrun is a workflow automation tool operated by Uncle6 (uncle6.me). This policy explains what Google data the OAuth application "arcrun" accesses after you authorize it, how it is used and stored, and how to revoke access.</p>

<h3>1. Data we access</h3>
<p>Arcrun gets access only after you click "Connect" and approve the Google consent screen, and only to the scopes shown there. Depending on the features you use, this may include:</p>
<ul>
<li><b>YouTube channel and video information (read-only)</b>: channel name and ID, subscriber count, video lists, titles, descriptions, playlists and comments of your own channel (<code>youtube.readonly</code>).</li>
<li><b>YouTube Analytics (read-only)</b>: views, watch time, average view percentage, subscriber changes and traffic sources for your channel (<code>yt-analytics.readonly</code>).</li>
<li><b>Managing your YouTube videos</b> (only if you use publishing features and approve them): uploading videos on your behalf, updating titles, descriptions, thumbnails, captions and channel banner, and deleting videos on your own channel when you explicitly instruct it (<code>youtube.upload</code>, <code>youtube</code>).</li>
</ul>
<p>Arcrun does not access your Gmail, Drive, contacts or any data not listed on the consent screen.</p>

<h3>2. How we use it</h3>
<p>Only to run workflows you create or enable in Arcrun (for example turning channel statistics into a daily report, publishing videos, or updating video details), and only when those workflows run. We do not sell, rent or share the data with third parties, and do not use it for advertising, profiling, or training AI models.</p>
<p>Arcrun's use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

<h3>3. Storage and retention</h3>
<p>OAuth tokens are stored encrypted in the credential store of your own Arcrun instance, which runs in your own Cloudflare account; stored values cannot be read back and are injected only while a workflow runs. YouTube content is processed during workflow runs; any results a workflow saves stay in your instance or the destination you choose. Execution logs stay in your instance, are removed according to its retention setting, and can be deleted at any time. Uncle6 does not keep your Google tokens or YouTube data on its own servers.</p>

<h3>4. Revoking access and deleting data</h3>
<p>Remove "arcrun" at <a href="https://myaccount.google.com/permissions">https://myaccount.google.com/permissions</a> to revoke access immediately, or delete the YouTube connection in Arcrun's credential manager to delete the stored tokens. For any deletion request, email <a href="mailto:uncle6.me@gmail.com">uncle6.me@gmail.com</a>; we respond within 30 days.</p>

<h3>5. YouTube API Services</h3>
<p>Arcrun uses YouTube API Services. By using these features you agree to the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. See the <a href="https://policies.google.com/privacy">Google Privacy Policy</a> for how Google handles your data.</p>

<h3>6. Security, children, changes, contact</h3>
<p>All connections use HTTPS; tokens are stored encrypted. Arcrun is not directed to children under 13. Changes to this policy will be posted on this page with a new date. Contact: <a href="mailto:uncle6.me@gmail.com">uncle6.me@gmail.com</a>.</p>

  <a class="back" href="/">← 回首頁</a>
</div></body>
</html>`;

const TERMS_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>服務條款 Terms of Service — Arcrun</title>
<style>${DOC_CSS}</style>
</head>
<body><div class="wrap">
<h1>Arcrun 服務條款</h1>
<p class="meta">最後更新：2026-12-10</p>

<p>本條款適用於 Uncle6（uncle6.me）經營的 Arcrun 工作流程自動化工具，以及 Google OAuth 應用程式「arcrun」。使用 Arcrun 即表示你同意本條款。</p>

<h2>1. 服務內容</h2>
<p>Arcrun 讓你把外部服務（例如 YouTube）串成自動執行的工作流程。連線第三方服務時，Arcrun 只會在你授權的範圍內、依你設定的工作流程代你操作。</p>

<h2>2. 你的帳號與授權</h2>
<ul>
<li>你要對自己連線的帳號、建立的工作流程，以及工作流程代你做的動作（例如上傳、修改或刪除影片）負責。</li>
<li>你可以隨時撤銷授權，方式見 <a href="/privacy">隱私權政策</a>。</li>
</ul>

<h2>3. 第三方服務</h2>
<p>使用 YouTube 相關功能時，你同時受 <a href="https://www.youtube.com/t/terms">YouTube 服務條款</a> 與 <a href="https://policies.google.com/privacy">Google 隱私權政策</a> 約束。第三方服務若變更、限制或停止其 API，相關功能可能隨之受影響。</p>

<h2>4. 使用規範</h2>
<p>不得用 Arcrun 從事違法行為、侵害他人權利、散布惡意程式、濫發內容，或違反所連線服務的規範。</p>

<h2>5. 免責與責任限制</h2>
<p>Arcrun 依「現況」提供，我們會盡力維持穩定，但不保證服務不中斷或完全沒有錯誤。在法律允許的範圍內，Uncle6 不對因使用或無法使用本服務所生的間接或衍生損失負責。</p>

<h2>6. 條款變更與終止</h2>
<p>條款若有變更，會更新本頁並修改上方日期。你可以隨時停止使用並撤銷授權；若有違反本條款的情況，我們可以停止提供服務。</p>

<h2>7. 準據法與聯絡方式</h2>
<p>本條款以中華民國（台灣）法律為準據法。任何問題請寫信到 <a href="mailto:uncle6.me@gmail.com">uncle6.me@gmail.com</a>。</p>

<hr>

<h1>Arcrun Terms of Service</h1>
<p class="meta">Last updated: 2026-12-10</p>
<p>These terms apply to Arcrun, a workflow automation tool operated by Uncle6 (uncle6.me), and to the Google OAuth application "arcrun". By using Arcrun you agree to these terms.</p>
<ol>
<li><b>Service.</b> Arcrun connects external services such as YouTube into automated workflows and acts on your behalf only within the scopes you authorize and the workflows you set up.</li>
<li><b>Your account.</b> You are responsible for the accounts you connect, the workflows you create, and the actions they take for you (such as uploading, editing or deleting videos). You can revoke access at any time; see the <a href="/privacy">Privacy Policy</a>.</li>
<li><b>Third-party services.</b> When using YouTube features you are also bound by the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a> and the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>. Changes to third-party APIs may affect features.</li>
<li><b>Acceptable use.</b> Do not use Arcrun for unlawful activity, infringing others' rights, malware, spam, or violating the policies of connected services.</li>
<li><b>Disclaimer.</b> Arcrun is provided "as is" without warranty of uninterrupted or error-free operation. To the extent permitted by law, Uncle6 is not liable for indirect or consequential damages.</li>
<li><b>Changes and termination.</b> Updates will be posted on this page with a new date. You may stop using Arcrun at any time; we may suspend service for violations of these terms.</li>
<li><b>Governing law and contact.</b> These terms are governed by the laws of Taiwan (R.O.C.). Contact: <a href="mailto:uncle6.me@gmail.com">uncle6.me@gmail.com</a>.</li>
</ol>
  <a class="back" href="/">← 回首頁</a>
</div></body>
</html>`;

const SUPPORT_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>技術支援 — Arcrun RAG</title>
<style>${DOC_CSS}</style>
</head>
<body><div class="wrap">
  <h1>Arcrun RAG 技術支援</h1>

  <div class="lead">遇到問題、有建議、想吐槽，來信：
  <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a><br>
  <span style="font-size:13.5px;color:rgba(34,28,20,.6)">封測期間如果來信沒收到回覆，請直接用你原本聯絡我們的管道（當初拿到封測邀請的那條線）。</span></div>

  <h2>Windows 要從哪裡安裝？</h2>
  <p>在 Microsoft Store 搜尋 <b>Arcrun</b>（發行者 Uncle6），按「安裝」；完成後按「開啟」。</p>

  <h2>需要準備什麼</h2>
  <ul>
    <li>Windows 10（1809 版）以上，或 macOS</li>
    <li>一個 Cloudflare 帳號（免費方案就夠用）</li>
  </ul>

  <h2>常見問題</h2>
  <p><b>我的檔案會被傳到你們那裡嗎？</b><br>不會。檔案留在你自己電腦，整理出的知識卡存進你自己的 Cloudflare 帳號。詳見<a href="/privacy">隱私政策</a>。</p>
  <p><b>要付費嗎？</b><br>目前封測中，免費使用。</p>
  <p><b>怎麼移除？</b><br>從 Windows「設定 → 應用程式」解除安裝即可；從 Microsoft Store 安裝的版本會一併清除乾淨。</p>

  <a class="back" href="/">← 回首頁</a>
</div></body>
</html>`;

// arcrun-rag#74：給「點連結進來卻打不開」的人看的頁面（不是給程式看的 JSON）。
// 刻意提到「設定新密碼」情境——這正是本票撞到的那個真實案例：連結指到了不對的主機。
const NOT_FOUND_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>找不到這個頁面 — Arcrun RAG</title>
<style>${DOC_CSS}</style>
</head>
<body><div class="wrap">
  <h1>找不到這個頁面</h1>

  <div class="lead">你點的這個網址在這裡打不開。<br>
  如果你是從信裡「設定新密碼」的連結點進來的——<b>這封信寄錯了地方，不是你的問題</b>。</div>

  <h2>下一步該怎麼做</h2>
  <p>請回到你原本要登入的網站，重新登入頁面後再按一次<b>「忘記密碼」</b>，系統會重新寄一封連結給你。</p>
  <p>如果重試後還是打不開，來信：<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>

  <a class="back" href="/">← 回首頁</a>
</div></body>
</html>`;