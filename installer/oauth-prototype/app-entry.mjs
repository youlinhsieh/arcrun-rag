/**
 * inkstone/arcrun-rag#379（母票 inkstone/InkStoneCo#334）：安裝站「每個 App 一個入口網址」的純函式。
 *
 * 入口網址：`<安裝站>/<app id>`（`/app/<app id>` 是別名）。
 * 🔴 App 清單**只**來自安裝站自己的市集目錄（`/apps/index.json`，見 worker.js 的 appsHandle）——
 *    這裡沒有任何一行 App 名單；目錄沒有的 id 就是「市集沒有這個 App」。
 *
 * 這份檔案刻意不碰 KV、不碰 worker 的全域狀態：目錄怎麼讀（R2／釘子）、實例怎麼認證，
 * 都由 worker.js 以參數傳進來，所以測試可以直接餵假的。
 */

import { RECOVERY } from './recovery.mjs';

export const APP_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
/** 單一請求內最多接力幾輪（Workers 每請求 subrequest 有上限；剩下的交回前端再打）。 */
export const IMPORT_ROUNDS_PER_REQUEST = 4;

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s-]{1,600}$/;
/** 安裝頁大圖示用：目錄那一行 intro 裡的 tile（底色）與 icon_path（線條圖示）；壞的略過。 */
function introLook(intro) {
  if (!intro || typeof intro !== 'object') return {};
  const out = {};
  if (typeof intro.tile === 'string' && HEX_RE.test(intro.tile)) out.tile = intro.tile;
  if (typeof intro.icon_path === 'string' && SVG_PATH_RE.test(intro.icon_path)) out.icon_path = intro.icon_path;
  return out;
}

/** 把目錄檔收成可顯示的列。壞的一行略過（不整份丟掉）；格式不對回 null。 */
export function parseIndex(text) {
  let j;
  try { j = JSON.parse(text); } catch (_) { return null; }
  if (!j || typeof j !== 'object' || j.schema !== 1 || !Array.isArray(j.apps)) return null;
  const apps = [];
  const seen = new Set();
  for (const a of j.apps) {
    if (!a || typeof a !== 'object') continue;
    if (!APP_ID_RE.test(String(a.id)) || seen.has(a.id)) continue;
    if (typeof a.name !== 'string' || !a.name) continue;
    if (!SEMVER.test(String(a.version))) continue;
    if (!a.package || typeof a.package.url !== 'string' || !/^packages\/[a-z][a-z0-9_-]{0,63}-\d+\.\d+\.\d+\.json$/.test(a.package.url)) continue;
    seen.add(a.id);
    apps.push({
      id: a.id,
      name: a.name,
      icon: typeof a.icon === 'string' && a.icon ? a.icon : '📦',
      summary: typeof a.summary === 'string' ? a.summary : '',
      version: a.version,
      author: typeof a.author === 'string' ? a.author : '',
      retired: a.retired === true,
      ...introLook(a.intro),
      engine_min: typeof a.engine_min === 'string' ? a.engine_min : undefined,
      package: { url: a.package.url, sha256: typeof a.package.sha256 === 'string' ? a.package.sha256.toLowerCase() : undefined },
    });
  }
  return { apps };
}

/** 上架中的 App（已下架的不給入口，也不列出）。 */
export function listedApps(index) {
  return index.apps.filter((a) => !a.retired);
}

export function findApp(index, id) {
  if (!APP_ID_RE.test(String(id))) return null;
  return listedApps(index).find((a) => a.id === id) || null;
}

/**
 * inkstone/arcrun-rag#420：頁籤圖示＝那個 App 的圖示（目錄那一行的 icon，通常是一個 emoji）。
 * 用 data: SVG 把字畫成 favicon，不另存任何圖檔。
 */
export function appFaviconHref(icon) {
  const t = String(icon || '📦').replace(/[<>&"']/g, '').slice(0, 8);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">${t}</text></svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

/**
 * 裝完要落在哪：那個 App 自己（Portal 的 `#/app/<id>`），不是 Portal 首頁。
 * portalUrl 是實例的 Portal 網址（例 https://arcrun-rag-ui.xxx.workers.dev/portal/）；沒有就回 null。
 */
export function appOpenUrl(portalUrl, appId) {
  if (!portalUrl || !APP_ID_RE.test(String(appId))) return null;
  const base = String(portalUrl).split('#')[0];
  return `${base}#/app/${encodeURIComponent(appId)}`;
}

async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 取 App 包並驗證（雜湊、格式、id／版本與目錄一致）。
 * `loadFile(相對路徑)` 由 worker 給：回 Response（讀的就是 `/apps/packages/…`，同一份目錄）。
 * 回 `{ ok:true, pkg }` 或 `{ ok:false, message }`（message 是給人看的話）。
 */
export async function fetchPackage(row, loadFile) {
  let res;
  try { res = await loadFile(row.package.url); } catch (_) { res = null; }
  if (!res || !res.ok) return { ok: false, message: `「${row.name}」的安裝包暫時取不到，稍後再試一次。` };
  const buf = await res.arrayBuffer();
  if (row.package.sha256 && (await sha256Hex(buf)) !== row.package.sha256) {
    return { ok: false, message: `「${row.name}」的安裝包跟目錄對不上，為了安全沒有安裝。請回報給我們。` };
  }
  let pkg;
  try { pkg = JSON.parse(new TextDecoder().decode(buf)); } catch (_) { return { ok: false, message: `「${row.name}」的安裝包壞了，請回報給我們。` }; }
  const d = pkg && pkg.declaration;
  if (!pkg || pkg.format !== 'arcrun-app-package' || !d || d.id !== row.id || d.version !== row.version) {
    return { ok: false, message: `「${row.name}」的安裝包跟目錄說的不是同一版，沒有安裝。請回報給我們。` };
  }
  return { ok: true, pkg };
}

/**
 * 把 App 包交給那台實例的匯入入口（`POST <實例>/apps/import`，與 Portal 的市集安裝走同一支 installApp）。
 * 大 App 一次裝不完時實例回 in_progress＋接續點，這裡最多接 IMPORT_ROUNDS_PER_REQUEST 輪，
 * 還沒好就把接續點交回去，由前端下一個請求接著做。
 *
 * 回傳 state：
 *   done        裝好了（changed=false＝本來就是這一版）
 *   in_progress 還沒好，帶 resume_from／resume_hash 再呼叫一次
 *   retry       實例暫時連不上（剛裝好、網址還在生效），稍等再呼叫
 *   engine_old  這台的平台版本比這個 App 要求的舊
 *   error       其他，message 是給人看的話
 */
export async function importIntoInstance({ apiUrl, authHeaders, pkg, name, from = 0, hash, fetchImpl = fetch, rounds = IMPORT_ROUNDS_PER_REQUEST }) {
  let resumeFrom = Number(from) || 0;
  let resumeHash = hash || undefined;
  const base = String(apiUrl).replace(/\/+$/, '');
  for (let i = 0; i < rounds; i++) {
    const q = new URLSearchParams();
    if (resumeFrom) q.set('from', String(resumeFrom));
    if (resumeHash) q.set('h', String(resumeHash));
    let res;
    try {
      res = await fetchImpl(`${base}/apps/import${q.toString() ? '?' + q : ''}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify(pkg),
        signal: AbortSignal.timeout(45000),
      });
    } catch (_) {
      return { state: 'retry', message: '你的 Arcrun 剛裝好，網址還在生效中，稍等一下會自動再試。', resume_from: resumeFrom, resume_hash: resumeHash };
    }
    const body = await res.json().catch(() => null);
    // 404：舊版實例沒有匯入入口——對使用者來說是「平台太舊」，不是 App 壞了
    if (res.status === 404) return { state: 'engine_old', message: '你的 Arcrun 版本比較舊，還裝不了這個 App。到 Arcrun 設定頁按「立即更新」換上新版，再回來按一次安裝。' };
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      return { state: 'retry', message: '你的 Arcrun 暫時沒回應，稍等一下會自動再試。', resume_from: resumeFrom, resume_hash: resumeHash };
    }
    if (res.status === 409 && body && body.code === 'engine_too_old') {
      return { state: 'engine_old', needs: body.needs, have: body.have, message: `你的 Arcrun 版本比較舊（這個 App 要 ${body.needs || '更新'} 以上），先到 Arcrun 設定頁按「立即更新」，再回來按一次安裝。` };
    }
    if (res.status === 409 && body && body.code === 'older_than_installed') {
      return { state: 'done', changed: false, message: `你已經裝了比這個更新的「${name}」，沒有動它。` };
    }
    if (res.status === 401 || res.status === 403) {
      return { state: 'error', message: '你的 Arcrun 沒有接受這次安裝，請回報給我們。' };
    }
    if (!res.ok || !body) {
      return { state: 'error', message: (body && (body.hint || body.error)) ? String(body.hint || body.error).slice(0, 200) : '這次安裝沒有完成，稍後再試一次；一直失敗請回報給我們。' };
    }
    if (body.in_progress) {
      resumeFrom = Number(body.resume_from) || 0;
      resumeHash = body.resume_hash || undefined;
      continue;
    }
    if (body.installed) {
      return {
        state: 'done',
        changed: body.changed !== false,
        updated: !!body.updated,
        missing_credentials: Array.isArray(body.missing_credentials) ? body.missing_credentials : [],
        message: body.changed === false ? `「${name}」本來就是最新版，已經在你的 Arcrun 裡了。` : `「${name}」裝好了，現在到你的 Arcrun 就看得到它。`,
      };
    }
    return { state: 'error', message: '這次安裝沒有完成，稍後再試一次；一直失敗請回報給我們。' };
  }
  return { state: 'in_progress', resume_from: resumeFrom, resume_hash: resumeHash };
}

// ---------------------------------------------------------------------------
// 頁面主體（外框 pageShell 由 worker.js 套）。esc 由呼叫端傳入，避免兩份實作漂移。
// ---------------------------------------------------------------------------

export function appEntryBody(row, { esc, siteUrl, errorKey, email = '', known = false }) {
  // #383：錯誤提示統一用 recovery.mjs 的目錄（發生什麼／你的東西現在怎樣／按鈕），按鈕回這頁的表單
  const key = errorKey === 'session' ? 'state' : errorKey;
  // #448 第二輪：退回來的錯誤只用一句 toast＋出錯那格標紅（不再出整張錯誤卡與第二顆按鈕）
  const rec = key && RECOVERY[key] ? RECOVERY[key] : null;
  const errField = !key ? '' : key === 'agree' ? 'agree' : ['code', 'code_rate', 'need_code'].includes(key) ? 'code' : '';
  // #448（leo 12-13）：照 Stitch 稿 system-dev/design/20261213-安裝AHub-Stitch——
  // 一張卡：圖示＋「安裝 X」、CF → AR → X 三步進度條、左標籤右值的列、一顆永遠叫「繼續」的按鈕。
  // 沒有說明句、沒有像按鈕的框；字不隨狀態換；寄出／失敗用 toast。
  // 有錯誤退回來時（辨識碼不對…）直接站在第二步（碼欄已開），不用再寄一次。
  const step2 = !!rec;
  return `
<style>${INSTALL_CSS}</style>
<div id="in-toast" class="in-toast" role="status"${rec ? ` data-field="${errField}">${esc(rec.title)}` : ' hidden>'}</div>
<div class="in-card">
${appHeadHtml(row, esc)}
${stepBarHtml(row, known ? 3 : 1, esc)}
<form class="in-form" method="GET" action="/${esc(row.id)}/go" id="in-form">
  <div class="in-row"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" spellcheck="false" required${email ? ` value="${esc(email)}"` : ''}></div>
  <div class="in-row" id="in-code-row"${step2 ? '' : ' hidden'}><label for="code">辨識碼</label><input id="code" name="code" type="text" autocomplete="one-time-code" spellcheck="false" style="letter-spacing:3px;font-weight:700"><button type="button" class="in-link" id="send-code" hidden aria-label="重寄辨識碼" title="重寄辨識碼"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 11-2.6-5.9M20 4v5h-5"></path></svg></button></div>
  <label for="agree" class="in-agree" id="in-agree"${step2 ? '' : ' hidden'}><input id="agree" name="agree" type="checkbox" value="1" style="width:auto;margin:0">我已閱讀並同意<a href="${esc(siteUrl)}/license" target="_blank" rel="noopener">授權條款</a></label>
  <button class="in-btn" type="button" id="in-go" data-step="${step2 ? 2 : 1}">繼續</button>
</form>
</div>
<script>${installFormScript(row.id)}</script>`;
}

const IC = {
  cloud: '<path d="M7 18a4 4 0 010-8 5.5 5.5 0 0110.6 1.5A3.5 3.5 0 0117 18z"></path>',
  cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5"></path>',
  ticket: '<path d="M4 8a2 2 0 002-2h12a2 2 0 002 2v2a2 2 0 000 4v2a2 2 0 00-2 2H6a2 2 0 00-2-2v-2a2 2 0 000-4z"></path>',
};
const svg18 = (inner) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

/**
 * 三步進度條 CF → AR → <App>：只標短名；現在那步實心、做完的換打勾、其餘淡灰。
 * current＝1｜2｜3。前端用 setInstallStep(n) 換狀態（見 installStepScript）。
 */
export function stepBarHtml(row, current, esc) {
  const third = row.icon_path ? svg18(`<path d="${esc(row.icon_path)}"></path>`) : svg18(IC.ticket);
  const defs = [['CF', svg18(IC.cloud)], ['AR', svg18(IC.cube)], [esc(row.name), third]];
  const check = svg18('<path d="M5 12.5l4.5 4.5L19 7.5"></path>');
  const cells = defs.map(([label, icon], i) => {
    const n = i + 1;
    const st = n < current ? 'done' : n === current ? 'now' : 'todo';
    return `<div class="in-s ${st}" data-s="${n}"${n === current ? ' aria-current="step"' : ''}><span class="in-dot"><span class="ic">${icon}</span><span class="ck">${check}</span></span><span class="in-sl">${label}</span></div>`;
  });
  return `<div class="in-steps" id="in-steps" role="group" aria-label="CF、AR、${esc(row.name)}">${cells[0]}<i class="in-ln" aria-hidden="true"></i>${cells[1]}<i class="in-ln" aria-hidden="true"></i>${cells[2]}</div>`;
}

/** 前端換步：把 data-s 小於 n 的標成完成、等於 n 的標成現在、其餘淡灰。 */
export const STEP_SCRIPT = `function setInstallStep(n){var l=document.querySelectorAll('#in-steps [data-s]');for(var i=0;i<l.length;i++){var k=+l[i].getAttribute('data-s');l[i].className='in-s '+(k<n?'done':k===n?'now':'todo');if(k===n)l[i].setAttribute('aria-current','step');else l[i].removeAttribute('aria-current');}}`;

/** 卡頭：小圖示＋「安裝 X」。 */
export function appHeadHtml(row, esc) {
  return `<div class="in-headrow">${appTileHtml(row, esc)}<h2 class="in-title">安裝 ${esc(row.name)}</h2></div>`;
}

/** 卡頭小圖示（#448 Stitch 稿：40px 圓角底色＋線條圖示；目錄沒有 tile／icon_path 就用 emoji）。 */
export function appTileHtml(row, esc) {
  const tile = row.tile || '#B04A2F';
  const mark = row.icon_path
    ? `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${esc(row.icon_path)}"></path></svg>`
    : `<span style="font-size:22px;line-height:1">${esc(row.icon)}</span>`;
  return `<div class="in-tile" aria-hidden="true" style="background:${esc(tile)}">${mark}</div>`;
}

export const INSTALL_CSS = `
.in-card{max-width:560px;margin:0 auto;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:32px;box-shadow:0 1px 2px rgba(23,24,26,.06)}
.in-headrow{display:flex;align-items:center;gap:14px;margin-bottom:28px}
.in-tile{width:40px;height:40px;flex-shrink:0;border-radius:12px;display:flex;align-items:center;justify-content:center}
.in-title{margin:0;font-size:22px;line-height:1.3;font-weight:650}
.in-steps{display:flex;align-items:flex-start;justify-content:space-between;margin:0 4px 28px}
.in-s{display:flex;flex-direction:column;align-items:center;gap:6px;min-width:44px}
.in-dot{width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;border:1px solid var(--line);background:var(--panel-2);color:var(--muted)}
.in-sl{font-size:12px;font-weight:500;line-height:1.3;color:var(--muted)}
.in-s .ck{display:none}
.in-s.now .in-dot{background:#B04A2F;border-color:#B04A2F;color:#fff}
.in-s.now .in-sl{color:#B04A2F;font-weight:650}
.in-s.done .in-dot{background:transparent;border-color:#3A8F5C;color:#3A8F5C}
.in-s.done .in-sl{color:var(--text)}
.in-s.done .ic{display:none}.in-s.done .ck{display:flex}
.in-ln{flex:1;height:2px;background:var(--line);margin:17px 10px 0;border-radius:2px}
.in-form{display:flex;flex-direction:column;gap:12px}
.in-row{display:flex;align-items:center;gap:12px}
.in-row label{width:64px;flex-shrink:0;font-size:15px;font-weight:500;margin:0}
.in-row input{flex:1;min-width:0;height:46px;box-sizing:border-box;margin:0}
.in-row input.bad{border-color:var(--err);box-shadow:0 0 0 2px rgba(200,40,40,.25)}
.in-agree.bad{color:var(--err)}
.in-row[hidden],.in-agree[hidden],.in-link[hidden]{display:none}
.in-agree{display:flex;gap:8px;align-items:center;font-size:14px;font-weight:400;margin:0}
.in-btn{width:100%;min-height:50px;border:0;border-bottom:3px solid #90331A;border-radius:10px;background:#B04A2F;color:#fff;font-weight:700;font-size:17px;font-family:inherit;cursor:pointer;margin-top:8px}
.in-btn:hover{background:#963F27}.in-btn:active{background:#7F3520}
.in-btn:focus-visible,.in-link:focus-visible{outline:3px solid #B04A2F;outline-offset:2px}
.in-btn:disabled{background:#D9D5CD;border-bottom-color:#BDB8AE;color:#4A4D54;cursor:default}
a.in-btn{display:block;text-align:center;text-decoration:none;line-height:48px;box-sizing:border-box}
.in-link{flex-shrink:0;width:40px;height:40px;border:0;border-radius:8px;background:transparent;color:var(--muted);cursor:pointer;display:flex;align-items:center;justify-content:center}
.in-link:hover{background:rgba(127,127,127,.15)}
.in-meter{height:8px;border-radius:8px;background:var(--line);overflow:hidden}
.in-meter i{display:block;height:100%;width:40%;border-radius:8px;background:#B04A2F;animation:in-slide 1.3s ease-in-out infinite}
.in-meter.stop i{animation:none;width:100%}
.in-meter.bad i{background:var(--err)}
@keyframes in-slide{0%{margin-left:-40%}100%{margin-left:100%}}
.in-msg{margin:14px 0 0;font-size:15px}
.in-toast{position:fixed;bottom:28px;left:50%;transform:translateX(-50%);z-index:50;white-space:normal;overflow-wrap:anywhere;word-break:break-word;text-align:center;box-sizing:border-box;width:max-content;background:#2B2D31;color:#fff;font-size:14px;border-radius:10px;padding:10px 16px;box-shadow:0 3px 12px rgba(0,0,0,.25);max-width:calc(100vw - 32px)}
.in-toast[hidden]{display:none}
@media (max-width:520px){.in-card{padding:22px 18px}.in-row label{width:56px}}
`;

/** 安裝表單的前端：一顆主按鈕、字固定叫「繼續」（#448）；寄出／失敗用 toast；重寄＝冷卻後出現的圖示鈕。 */
export function installFormScript(appId = '') {
  const app = JSON.stringify(String(appId)).replace(/</g, '\\u003c');
  return `(function(){var f=document.getElementById('in-form'),b=document.getElementById('in-go'),e=document.getElementById('email'),c=document.getElementById('code'),
cr=document.getElementById('in-code-row'),ag=document.getElementById('in-agree'),rs=document.getElementById('send-code'),t=document.getElementById('in-toast');if(!f||!b)return;
var tm=0;
function toast(m){t.textContent=m;t.hidden=false;clearTimeout(tm);tm=setTimeout(function(){t.hidden=true;},4000);}
function step2(){b.setAttribute('data-step','2');cr.hidden=false;ag.hidden=false;}
function send(){if(!e.value||!e.checkValidity()){toast('Email：格式不對');e.focus();return;}
b.disabled=true;rs.hidden=true;
fetch('/api/app/request-code',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:e.value,app:${app}})})
.then(function(r){return r.json().catch(function(){return null;});})
.then(function(j){var ok=!!(j&&j.sent);toast((j&&j.message)||'寄送：失敗');
b.disabled=false;if(ok){step2();c.focus();setTimeout(function(){rs.hidden=false;},30000);}else if(b.getAttribute('data-step')==='2')rs.hidden=false;})
.catch(function(){toast('寄送：失敗，稍後再試');b.disabled=false;});}
b.addEventListener('click',function(){
if(b.getAttribute('data-step')==='1'){send();return;}
if(!c.value.trim()){toast('辨識碼：還沒填');c.focus();return;}
if(!document.getElementById('agree').checked){toast('授權條款：請先勾選');return;}
b.disabled=true;f.submit();});
rs.addEventListener('click',send);
(function(){var fd=t.getAttribute('data-field');if(fd===null)return;tm=setTimeout(function(){t.hidden=true;},4000);
var el=fd==='agree'?ag:fd==='code'?c:null;if(!el)return;el.classList.add('bad');
var inp=fd==='agree'?document.getElementById('agree'):c;inp.addEventListener(fd==='agree'?'change':'input',function(){el.classList.remove('bad');});
if(fd==='code')c.focus();})();
f.addEventListener('submit',function(ev){ev.preventDefault();b.click();});
})();`;
}

/**
 * 向 landing 要一組辨識碼寄給這個 Email（第一次來的人沒有碼，就在這頁拿）。
 * 回 { status, sent, message }：sent 只在 landing 明說信已寄出（email_sent===true）才為 true——
 * 沒開寄信的環境不假裝成功（回 sent:false＋實話）。
 */
export async function requestCode({ landingBase, email, returnBase, app, fetchImpl = fetch }) {
  const em = String(email || '').trim().toLowerCase().slice(0, 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return { status: 400, sent: false, message: 'Email：格式不對' };
  let res, data = null;
  try {
    res = await fetchImpl(`${landingBase}/api/request-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: em, subscribe: false, ...(returnBase ? { return_base: returnBase } : {}), ...(app ? { app } : {}) }),
    });
    data = await res.json().catch(() => null);
  } catch (_) {
    return { status: 502, sent: false, message: '寄送：暫時連不上，稍後再試' };
  }
  if (res.status === 429) return { status: 429, sent: false, message: '寄送：太頻繁，一分鐘後再試' };
  if (res.ok && data && data.ok === true && data.email_sent === true) return { status: 200, sent: true, message: `已寄到 ${em}` };
  if (res.ok && data && data.ok === true) return { status: 200, sent: false, message: '寄送：這個環境沒開寄信' };
  return { status: 502, sent: false, message: '寄送：失敗，稍後再試' };
}

export function appNotFoundBody(id, rows, { esc }) {
  const list = rows.length
    ? `<div class="card"><h3>目前有這些 App</h3><ul class="plain">${rows.map((r) => `<li><a href="/${esc(r.id)}"><b>${esc(r.icon)} ${esc(r.name)}</b></a>　<span class="hint">${esc(r.summary).slice(0, 60)}</span></li>`).join('')}</ul></div>`
    : '';
  return `<h2>市集裡沒有這個 App</h2>
<p class="lead">找不到「${esc(id)}」。連結可能打錯了，或它已經下架。</p>
${list}
<a class="btn secondary" href="/">回到安裝首頁</a>`;
}

export function appIndexBody(rows, { esc }) {
  return `<h2>選一個 App 來裝</h2>

<div class="card"><ul class="plain">${rows.map((r) => `<li><a href="/${esc(r.id)}"><b>${esc(r.icon)} ${esc(r.name)}</b></a>　<span class="hint">${esc(r.summary).slice(0, 60)}</span></li>`).join('')}</ul></div>`;
}

export function appUnavailableBody() {
  return `<h2>App 目錄暫時讀不到</h2>
<p class="lead">這不是你的問題，稍等一下再重新點一次這個連結就好。</p>
<a class="btn secondary" href="/">回到安裝首頁</a>`;
}

/**
 * 安裝進度區塊（已有 Arcrun：直接開始；新裝：等主程式裝完再開始）。
 * #448：卡頭＋三步條（第 3 步）＋一條進度條；沒有說明句。失敗／完成才出字與按鈕。
 * bar:false＝三步條由外面那頁自己放；bare:true＝只要進度條與按鈕區（新裝頁已有自己的卡頭與三步條）。
 */
export function appProgressBody(row, { esc, bar = true, bare = false }) {
  if (bare) return `<div id="app-install"><div class="in-meter" id="app-meter" role="progressbar" aria-label="安裝 ${esc(row.name)}"><i></i></div><p class="in-msg" id="app-msg" hidden></p></div>
<div id="app-actions"></div>`;
  return `<style>${INSTALL_CSS}</style><div class="in-card">
${appHeadHtml(row, esc)}
${bar ? stepBarHtml(row, 3, esc) : ''}
<div id="app-install"><div class="in-meter" id="app-meter" role="progressbar" aria-label="安裝 ${esc(row.name)}"><i></i></div><p class="in-msg" id="app-msg" hidden></p></div>
<div id="app-actions"></div>
</div>`;
}

/** 前端接力腳本：反覆打 /api/app/install 直到 done／error。cfg＝{ wait, name }。#448：進度只有那一條進度條，結束或失敗才出字。 */
export function appInstallScript() {
  return `
${STEP_SCRIPT}
(function(){
  var cfg = window.ARCRUN_APP || {};
  var msg = document.getElementById('app-msg');
  var meter = document.getElementById('app-meter');
  var acts = document.getElementById('app-actions');
  if (!meter) return;
  function say(t){ if (msg) { msg.textContent = t; msg.hidden = !t; } }
  function esc(x){ return String(x).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  // #383：失敗一定有一顆接著做的按鈕——伺服器給 action（{label,href}）就用它，沒有才是「再試一次」
  function fin(ok, t, extra, action, url){
    // #385：新裝時建帳號彈窗會蓋在這裡、按下去就跳走——把結果交給 install.js，它等這裡裝完才走（走了這段就斷了）
    window.ARCRUN_APP_RESULT = { ok: !!ok, url: url || '' };
    try { window.dispatchEvent(new Event('arcrun:app-done')); } catch (e) { /* 舊瀏覽器：install.js 會再讀一次 ARCRUN_APP_RESULT */ }
    meter.className = 'in-meter stop' + (ok ? '' : ' bad');
    if (ok) setInstallStep(4);
    say(ok && extra ? '' : t);
    var btn = ok ? '' : (action && action.href
      ? '<a class="in-btn" href="' + esc(action.href) + '">' + esc(action.label || '繼續') + '</a>'
      : '<a class="in-btn" href="">再試一次</a>');
    if (acts) acts.innerHTML = (extra || '') + btn;
  }
  var from = 0, hash = '', tries = 0;
  function step(){
    fetch('/api/app/install', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: from, h: hash }) })
      .then(function(r){ return r.json().catch(function(){ return null; }); })
      .then(function(j){
        if (!j) { fin(false, '這次安裝沒有完成，請再試一次。'); return; }
        if (j.state === 'done') {
          // #420：裝完直接打開那個 App（伺服器給的 url 指到 Portal 的 #/app/<id>）。已有 Arcrun 的人自動帶進去；
          // 新裝的人頁面上還有別的事（建帳號等），只給按鈕、不自動跳走。
          var openLabel = j.open_label || ('開啟 ' + (cfg.name || 'App'));
          fin(true, j.message || '裝好了', j.url ? '<a class="in-btn" id="app-open" href="' + esc(j.url) + '">' + esc(openLabel) + '</a>' : '', null, j.url);
          if (j.url && !cfg.wait) { setTimeout(function(){ location.href = j.url; }, 1800); }
          return;
        }
        if (j.state === 'in_progress') { from = j.resume_from || 0; hash = j.resume_hash || ''; setTimeout(step, 300); return; }
        if (j.state === 'retry') { if (++tries > 20) { fin(false, j.message || '暫時連不上，請稍後再試一次。'); return; } from = j.resume_from || from; hash = j.resume_hash || hash; setTimeout(step, 6000); return; }
        fin(false, j.message || '這次安裝沒有完成，請再試一次。', '', j.action);
      })
      .catch(function(){ if (++tries > 20) { fin(false, '網路好像斷了，請再試一次。'); return; } setTimeout(step, 4000); });
  }
  if (!cfg.wait) { step(); return; }
  // 新裝：主程式裝完（install status 回 done）才輪到 App——三步條走到第 3 步、才露出 App 的進度條
  function poll(){
    fetch('/api/install/status', { credentials: 'same-origin' }).then(function(r){ return r.json(); }).then(function(p){
      if (p && p.state === 'done') { setInstallStep(3); var w = document.getElementById('app-wrap'); if (w) w.hidden = false; step(); return; }
      if (p && p.state === 'error') return;
      setTimeout(poll, 3000);
    }).catch(function(){ setTimeout(poll, 4000); });
  }
  poll();
})();
`;
}
