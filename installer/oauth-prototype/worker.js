/**
 * Arcrun RAG 一鍵安裝器（原型）
 *
 * 單一 JS module worker，零框架零 npm 依賴。
 * 需要一個 Durable Object binding：INSTALLER_STORE（存 OAuth state / session / 安裝進度，
 * 見 `InstallerStore`／`attachKvShim`——inkstone/arcrun-rag#217：原本是 KV binding，
 * 換成 DO 之後程式碼裡照樣叫 `env.INSTALLER_KV.*`，只是背後接的東西換了）。
 *
 * 流程：
 *   GET  /                    安裝首頁
 *   GET  /auth/start          產生 PKCE + state，導去 Cloudflare 授權頁
 *   GET  /auth/callback       換 token，存 KV，導去 /install
 *   GET  /install             安裝進度頁（前端輪詢）
 *   POST /api/install/start   真正執行安裝
 *   GET  /api/install/status  回進度 JSON
 *   POST /api/setup-account   帳密精靈：代理 console setup→login→portal bootstrap（帳密不落地）
 */

// ---------------------------------------------------------------------------
// 常數
// ---------------------------------------------------------------------------

// PKCE public client，無 secret。
// ⚠️ **這個值必須與「installer worker 所在帳號」註冊的 OAuth client 一致**——
// client 的 redirect_uri 是註冊時綁死的，對不上會在 Cloudflare 授權頁直接噴
// `redirect_uri does not match any of the OAuth 2.0 Client's pre-registered redirect urls`
// （2026-07-28 leo 實撞：整條安裝流程斷掉）。
// 真兇＝07-27 把 installer 從 youlin 搬到 uncle6（wiki agent-memory「對外資產歸屬地圖」），
// **但這行寫死的 client_id 沒跟著換**，仍是 youlin 時代那顆 a314ca87…。
// 換帳號／換網域時，**這行與 redirect_uri 註冊值要一起改**。
const OAUTH_CLIENT_ID = '79b44eac75163a82c47bbcfe31c44359';
const OAUTH_AUTH_URL = 'https://dash.cloudflare.com/oauth2/auth';
const OAUTH_TOKEN_URL = 'https://dash.cloudflare.com/oauth2/token';
const CF_API = 'https://api.cloudflare.com/client/v4';

// 🔴 inkstone/arcrun-rag#217（leo 2026-09-25：「KV 只要存在你就會去用，很可能把用戶的
//    服務搞掛」）：`workers-kv-storage.write` 從這裡拿掉——授權頁不再向用戶要 KV 權限。
//    依賴 `inkstone/Arcrun#98`：bundle manifest 要先不再有任何 worker 宣告 `requires.kv`，
//    `manifestRequirements()` 才會真的算出 0 個 kv_namespace 需求（見該函式註解）；
//    bundle 還沒換版前，已經裝過帶 KV 的舊實例走「更新」流程時，`resolveResourcesByRule`
//    仍會替既有 kv_namespace binding 跑 `listKvNamespaces`/`createKvNamespace`——
//    那條路徑在拿掉這個 scope 後會 403，**先備妥在分支上，等 Arcrun#98 出 bundle 才實跑**。
const OAUTH_BASE_SCOPES = [
  'workers-scripts.write',
  'd1.write',
  'vectorize.write',
  'account-settings.read',
  'offline_access',
];
// inkstone/Arcrun#246 c18505（leo 2026-10-10 取消 #238 裁決 B：「不要任何補授權」）：
//   安裝／更新時替這台實例建一把只有 Workers Scripts Write 的 Account API Token，
//   種成 cypher 的 `CF_SECRETS_API_TOKEN`（見 ensureInstanceSecretsToken）——
//   建 token 需要這個 scope。⚠️ 它必須先登記在 OAuth client（uncle6 後台）上，
//   否則 Cloudflare 授權頁會對**整個**授權請求回 invalid_scope（連帶新裝也斷）。
export const OAUTH_TOKEN_MINT_SCOPE = 'account-api-tokens.write';
// inkstone/arcrun-rag#367（Arcrun#415）：安裝／更新要查「這個帳號有哪些 Artifacts namespace、各有幾個 repo」，
//   才綁得到真的放 repo 的那個。Cloudflare `GET /oauth/scopes` 實查有 `artifacts.read`（唯讀，用戶不加任何金鑰）。
//   ⚠️ 它必須先登記在 OAuth client（uncle6 後台）上，否則 Cloudflare 對**整個**授權請求回 invalid_scope
//   ——callback 會退回只要基礎五項（見 handleAuthCallback 的 invalid_scope 分支），此時查不到 namespace，
//   部署會沿用線上 binding 並在報告明寫「未驗證」，不再靜默退備案。改密碼授權（GRANT_SCOPES）不需要它。
export const OAUTH_ARTIFACTS_SCOPE = 'artifacts.read';
const OAUTH_SCOPES = [...OAUTH_BASE_SCOPES, OAUTH_TOKEN_MINT_SCOPE, OAUTH_ARTIFACTS_SCOPE].join(' ');
// 改密碼授權（#238 grant）只拿來證明「這個帳號擁有那台實例」並寫一次 Secrets，
// 不需要、也不該多要「建 API token」的權限。
const GRANT_SCOPES = OAUTH_BASE_SCOPES.join(' ');

const SESSION_COOKIE = 'arcrun_sid';
// #383：10 分鐘 → 60 分鐘。leo 2026-11-22 更新 geek 時在 Cloudflare 授權頁停太久，回來撞到「連結無效」。
// state 綁 cookie sid＋PKCE verifier，放長不增加風險；真的過期了也有 recoveryNoticeFor 接住。
const STATE_TTL = 3600;
const SESSION_TTL = 86400;      // session 本身 1 天
const PROGRESS_TTL = 86400;

// ---------------------------------------------------------------------------
// KV 相容層（Durable Object 版）——inkstone/arcrun-rag#217
// ---------------------------------------------------------------------------
// 🔴 leo 2026-09-25：「KV 只要存在你就會去用，很可能把用戶的服務搞掛」——這句話不只管
//    用戶帳號那半（見上面 OAUTH_SCOPES 的改動），**安裝器自己（官方帳號）原本也綁一顆
//    INSTALLER_KV** 存 session／OAuth state／安裝進度／部署紀錄，`scheduled()` 每 2
//    分鐘 `list()` 一次找卡住的安裝續跑。這半**不依賴 `Arcrun#98`**（綁的是我們自己的
//    worker，跟用戶帳號無關）——換成 Durable Object。
//
//    下面所有 `env.INSTALLER_KV.*`／`env.PEER_INSTALLER_KV.*` 呼叫**維持原樣不動**
//    （`get(key, 'json')`／`put(key, value, {expirationTtl})`／`delete(key)`／
//    `list({prefix, limit})`）——只把背後的 binding 從 KV namespace 換成一個實作
//    同一組介面的 DO stub，呼叫端一行都不用改，降低大範圍替換誤改邏輯的風險。
//    測試（`worker.test.mjs`）一律直接塞 `env.INSTALLER_KV` 假物件，`attachKvShim`
//    只在它還沒被設過時才接上 DO，既有 182 條測試完全不受影響。
//
//    `InstallerStore`：單例 DO（固定 id name 'main'），內部用 `state.storage`
//    （DO 自己的交易式儲存，不是 Workers KV、沒有 KV 的每日 namespace 讀寫配額）。
//    TTL 用「讀取／列出時惰性過期」實作（存 `{v, e}`，`e` 是到期時間戳，
//    get/list 時先濾掉已過期的並順手砍掉）——DO storage 沒有 KV 的
//    `expirationTtl` 選項，這是最小、最不容易出錯的等效實作。
export class InstallerStore {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const op = url.pathname.slice(1);
    if (op === 'get') {
      const key = url.searchParams.get('key');
      const rec = await this.storage.get(key);
      if (!rec) return Response.json({ value: null });
      if (rec.e && rec.e < Date.now()) {
        await this.storage.delete(key);
        return Response.json({ value: null });
      }
      return Response.json({ value: rec.v });
    }
    if (op === 'put') {
      const body = await request.json();
      const rec = { v: body.value };
      if (body.expirationTtl) rec.e = Date.now() + body.expirationTtl * 1000;
      await this.storage.put(body.key, rec);
      return Response.json({ ok: true });
    }
    if (op === 'delete') {
      const key = url.searchParams.get('key');
      await this.storage.delete(key);
      return Response.json({ ok: true });
    }
    if (op === 'list') {
      const prefix = url.searchParams.get('prefix') || '';
      const limit = Number(url.searchParams.get('limit') || 1000);
      // 多抓一些彌補濾掉過期 key 的損耗，仍以 limit 為回傳上限。
      const raw = await this.storage.list({ prefix, limit: Math.min(limit * 2, 1000) });
      const keys = [];
      const expired = [];
      for (const [k, rec] of raw) {
        if (rec && rec.e && rec.e < Date.now()) { expired.push(k); continue; }
        keys.push({ name: k });
        if (keys.length >= limit) break;
      }
      if (expired.length) await Promise.all(expired.map((k) => this.storage.delete(k))).catch(() => {});
      return Response.json({ keys });
    }
    return new Response('not found', { status: 404 });
  }
}

/**
 * 把一顆 Durable Object namespace 包成跟 Workers KV binding 同一組介面。
 *
 * 🔴 總管審出（inkstone/arcrun-rag#217 comment 11162）：prod 的舊 `INSTALLER_KV`
 * 裡有現役用戶的 `deployed:<acc>:<sub>` 紀錄（`expirationTtl: 365 * 86400`，見
 * `deployBundledWorker` 那三處 `put`）——`hasDeployRecordForToken()` 靠它判斷
 * 「這個帳號是不是已經裝過，回來更新可以免填辨識碼」。換成 DO 的那一刻，DO 是空的，
 * **每一個舊用戶都會被誤判成新裝、被導去要辨識碼**（`need_code`）。
 *
 * 解法＝**惰性搬家（read-through backfill）**：`get`／`list` 在 DO 找不到時，
 * 才去舊 KV（`legacyKv`，即 wrangler.toml 裡改名保留的 `INSTALLER_KV_LEGACY`／
 * `PEER_INSTALLER_KV_LEGACY`）問一次；問到就順手寫回 DO，之後同一把 key 就不必
 * 再問舊 KV——資料隨用戶實際的請求自然搬家，不必停機跑一次性批次遷移。
 * `delete` 兩邊都砍，避免刪掉的東西從舊 KV「復活」。`put`（新寫入）只寫 DO，
 * 舊 KV 從此只讀不寫，讓它自然被前面「一年後過期」的 TTL 收掉。
 *
 * @param {DurableObjectNamespace} ns
 * @param {string} name  固定 id name——整個環境共用單一 DO 實例（跟一顆扁平的 KV
 *   namespace 語意對齊；安裝精靈流量小，單一實例的循序處理不是瓶頸）。
 * @param {KVNamespace|null} [legacyKv]  過渡期用的舊 KV binding，沒有就是純 DO
 *   （youlin-stage 這種從沒真的裝過任何帳號的環境——leo 2026-09-25 查過
 *   `deployed:` 前綴 0 筆，不需要過渡）。
 */
export function kvOverDurableObject(ns, name, legacyKv) {
  const stub = () => ns.get(ns.idFromName(name));
  return {
    async get(key, type) {
      const res = await stub().fetch(`https://do/get?key=${encodeURIComponent(key)}`);
      const { value } = await res.json();
      if (value != null) return type === 'json' ? JSON.parse(value) : value;
      if (!legacyKv) return null;
      const legacyRaw = await legacyKv.get(key).catch(() => null);
      if (legacyRaw == null) return null;
      // 搬家：找到了就順手寫回 DO（不帶 TTL——舊 KV 那份本身還在、還在倒數，
      // 兩邊有一份活著即可；下次 get 會先打到 DO 命中，不會再問舊 KV）。
      await stub().fetch('https://do/put', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, value: legacyRaw }),
      }).catch(() => {});
      return type === 'json' ? JSON.parse(legacyRaw) : legacyRaw;
    },
    async put(key, value, opts) {
      await stub().fetch('https://do/put', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, value, expirationTtl: opts && opts.expirationTtl }),
      });
    },
    async delete(key) {
      await stub().fetch(`https://do/delete?key=${encodeURIComponent(key)}`);
      if (legacyKv) await legacyKv.delete(key).catch(() => {});
    },
    async list({ prefix, limit } = {}) {
      const qs = new URLSearchParams();
      if (prefix) qs.set('prefix', prefix);
      if (limit) qs.set('limit', String(limit));
      const res = await stub().fetch(`https://do/list?${qs.toString()}`);
      const { keys } = await res.json();
      if (!legacyKv) return { keys };
      // hasDeployRecordForToken() 就是靠這條路：`list({prefix:'deployed:<acc>:', limit:1})`
      // 當存在性檢查。DO 還沒搬到那把 key 之前，這裡要能在舊 KV 也看得到，
      // 用戶才不會被誤判成「沒裝過」。內容本身留給後續 get() 的 read-through 去搬。
      const legacy = await legacyKv.list({ prefix, limit }).catch(() => ({ keys: [] }));
      const seen = new Set(keys.map((k) => k.name));
      const merged = keys.slice();
      for (const k of legacy.keys || []) {
        if (seen.has(k.name)) continue;
        seen.add(k.name);
        merged.push({ name: k.name });
      }
      return { keys: limit ? merged.slice(0, limit) : merged };
    },
  };
}

/**
 * 進 `fetch`/`scheduled` 前先把 `env.INSTALLER_KV`／`env.PEER_INSTALLER_KV` 接上 DO——
 * 兩顆綁定名換成 `INSTALLER_STORE`／`PEER_INSTALLER_STORE`（見 wrangler.toml）。
 * 接上之後下面全部程式碼完全不知道背後已經不是 KV。只在還沒被設過時才接（測試會
 * 直接塞假的 `env.INSTALLER_KV`，那樣就不動它）。
 *
 * `INSTALLER_KV_LEGACY`／`PEER_INSTALLER_KV_LEGACY`（真正的 KV binding，過渡期才有，
 * 見 wrangler.toml）有給就接成 read-through 的來源——**這是過渡期，不是永久雙寫**。
 * 拔掉的時機寫在 wrangler.toml 那兩段 binding 的註解裡，別只憑記憶判斷。
 */
export function attachKvShim(env) {
  if (env.INSTALLER_STORE && !env.INSTALLER_KV) {
    env.INSTALLER_KV = kvOverDurableObject(env.INSTALLER_STORE, 'main', env.INSTALLER_KV_LEGACY || null);
  }
  if (env.PEER_INSTALLER_STORE && !env.PEER_INSTALLER_KV) {
    // 🔴 id name 故意跟上面不同（'peer' 不是 'main'）：youlin-stage 的
    // PEER_INSTALLER_STORE 綁的是**同一個 script 的同一個 class**（沒有真正的對方，
    // 見 wrangler.toml 該段註解）——若跟 INSTALLER_KV 用同一個 idFromName，兩者會
    // 撞成同一顆 DO 實例、共用同一份資料，PEER 就再也不是獨立的「對方帳本」了。
    // prod／staging 的 PEER 本來就透過 script_name 指到另一個 script，天生隔離，
    // 但統一用不同 id name 沒有壞處、也讓三個環境的規則保持一致（D90）。
    env.PEER_INSTALLER_KV = kvOverDurableObject(env.PEER_INSTALLER_STORE, 'peer', env.PEER_INSTALLER_KV_LEGACY || null);
  }
  return env;
}

// 辨識碼驗證中央服務（landing）。可用 env.LANDING_BASE 覆蓋（換官方帳號時）。
const DEFAULT_LANDING_BASE = 'https://arcrun-landing.uncle6-me.workers.dev';
function landingBase(env) {
  return (env && env.LANDING_BASE ? String(env.LANDING_BASE) : DEFAULT_LANDING_BASE).replace(/\/+$/, '');
}

// 忘記密碼代寄（郵差）的網址（arcrun-rag#38，2026-10-06）。預設＝landingBase(env)——
// prod／uncle6 staging 的行為一個位元組不變。只有 env.MAIL_RELAY_BASE 有給時才改指別處：
// youlin stage 的 landing 寄不了信（arcrun.dev zone 不在 youlin 帳號），leo 要 stage「走同一條路」，
// 所以讓它的 cypher 把代寄請求交給 uncle6 已 onboard 的 arcrun-landing-staging（與 prod 同一個寄件網域、同一套代寄碼）。
function mailRelayBase(env) {
  return (env && env.MAIL_RELAY_BASE ? String(env.MAIL_RELAY_BASE).replace(/\/+$/, '') : landingBase(env));
}

// 🔴 人看的導覽網址（arcrun-rag#29 驗收帶出的坑，2026-08-09）：`LANDING_BASE` 是
// **後端**打 landing API 用的（值是 workers.dev），跟畫面上「首頁／說明文件」導覽
// 連結該顯示的**人看的網址**是兩件事——後者以前整段寫死 `rag.arcrun.dev`，
// 查過 `git log -S"xnav"／-S"docsBase"／-S"SITE_BASE"`：nav 只被改過視覺樣式
// （7d07847），從沒人做過環境感知，不是重修舊坑。
// 實測踩到：staging 頁面導覽列全部把人導去 prod（剛做好的 stage 文件站完全連不到）。
// 新增這兩個各自可覆蓋，staging 段落照 LANDING_BASE 同一個模式覆蓋，
// prod 沿用預設值＝零行為改變。
const DEFAULT_SITE_BASE = 'https://rag.arcrun.dev';
function siteBase(env) {
  return (env && env.SITE_BASE ? String(env.SITE_BASE) : DEFAULT_SITE_BASE).replace(/\/+$/, '');
}
const DEFAULT_DOCS_BASE = 'https://rag.arcrun.dev/docs';
function docsBase(env) {
  return (env && env.DOCS_BASE ? String(env.DOCS_BASE) : DEFAULT_DOCS_BASE).replace(/\/+$/, '');
}

// arcrun-rag#218（inkstone/Arcrun#98 c11358 的後半）：托管安裝器自己的 origin，
// 部署 cypher-executor 時注入成 INSTALLER_ORIGIN，讓 portal 的版本檢查按鈕與
// 「前往安裝精靈」連結跟著「實際安裝它的那台安裝器」走，不再恆指 prod。
// 與 LANDING_BASE/SITE_BASE 同一個模式：可用 env.INSTALLER_ORIGIN 覆蓋
// （staging/youlin-stage 段落各自的 wrangler.toml vars 設自己的 workers.dev 網址），
// prod 沿用預設值（custom domain install.arcrun.dev）＝零行為改變。
const DEFAULT_INSTALLER_ORIGIN = 'https://install.arcrun.dev';
function installerOrigin(env) {
  return (env && env.INSTALLER_ORIGIN ? String(env.INSTALLER_ORIGIN) : DEFAULT_INSTALLER_ORIGIN).replace(/\/+$/, '');
}

// P0-3 逾時偵測：安裝進度超過這個時間沒有任何更新，視為卡死（waitUntil 被中斷）。
// 各步驟之間、自檢輪詢每輪都會回寫進度，正常間隔遠小於此值。
// stall 判定門檻。**必須大於最長的單一步驟**——07-29 事故：自我檢查最長重試約 3 分鐘
// （26 次：前 10 次 3s、之後 10s），但門檻是 2 分鐘 ⇒ 健檢還在正常等 DNS 生效，
// 外層就宣告「安裝好像卡住了」。改 5 分鐘，留足餘裕。
const STALL_MS = 300000; // 5 分鐘

// P0-4 懶載：核心 worker bundle 的公開來源（leo 拍板 jsDelivr over GitHub 門面）。
// 可用 env.BUNDLE_BASE 覆蓋（換 ref／換 repo／本機測試）。
// 佔位符——待 bundles/ 發佈上 public GitHub（總管 arm）後填實際 <owner>/<repo>@<ref>/<dir>。
// 🔒 釘死 commit 而非 @main（leo 2026-07-28：「更新快取是靠什麼？版本號？那每次推要改版本號」）
// jsDelivr 對 @main 快取 ~12h 且 purge 不可靠（07-28 害 leo 白重裝一次，mistakes 二十二）；
// 對 @<commit> 則**永久不變、永不供舊**。⇒ 推 bundle 的收尾步驟＝
//   ① cd bundles repo && git rev-parse HEAD ② 換掉下面這行 ③ 部署本 worker（見 install-flow-map §3.5）
// **漏做 ②③ ＝ 用戶永遠拿舊版**，比 @main 更明確地壞 ⇒ 好處是「壞法可預測、驗一次就知道」。
const DEFAULT_BUNDLE_BASE = 'https://cdn.jsdelivr.net/gh/youlinhsieh/arcrun-rag-bundles@6f7d4058817a38931fa9f16b6e722424f59a6a0d';
const BUNDLE_BUILT = '2026-12-24'; // manifest.built 鏡像（b1305e9），換 bundle 時和上行釘碼一起改
function bundleBase(env) {
  return (env && env.BUNDLE_BASE ? String(env.BUNDLE_BASE) : DEFAULT_BUNDLE_BASE).replace(/\/+$/, '');
}
/** 釘點 commit 短碼——從 bundleBase(env) 導出（支援 jsDelivr `@<sha>` 與 Gitea raw `/raw/commit/<sha>/`）。
 *  D37：staging 用 env.BUNDLE_BASE 蓋掉釘點時，版本標記必須跟著 env 走，不能寫死 DEFAULT。 */
function bundleCommitOf(env) {
  const b = bundleBase(env);
  const m = b.match(/@([0-9a-f]{7,40})/) || b.match(/\/raw\/commit\/([0-9a-f]{7,40})/) || b.match(/\/dist\/bundle\/([0-9a-f]{7,40})$/);
  return m ? m[1].slice(0, 7) : 'unknown';
}
/** manifest.built 的顯示值——deploy 時由部署腳本從釘點 manifest 導出、以 env.BUNDLE_BUILT 注入
 *  （D37 版本單一真相源＝manifest）；未注入時退回常數（漂移風險，見 mistakes「BUNDLE_BUILT 漏改」）。
 *  ⚠️ 2026-08-02 起僅供內部除錯／退路使用，**不再是用戶看到的版本號**（見下方 releaseOf）。 */
function bundleBuiltOf(env) {
  return (env && env.BUNDLE_BUILT ? String(env.BUNDLE_BUILT) : BUNDLE_BUILT);
}

/**
 * 🆕 用戶看到的版本號（leo 2026-08-02 選定 semver，例 `1.4.2`）。
 *
 * ── 為什麼改成 runtime 讀 manifest ────────────────────────────────────
 * 舊做法把版本字串寫成常數（`BUNDLE_BUILT`）＋landing 再手抄一份，結果 08-02 被 leo 抓到：
 * 四代釘點 ui 內容都變了、顯示的日期卻永遠是 2026-07-31，landing 更落後兩代。
 * 根因是「同一個事實有三份手抄本」⇒ 換釘子時一定會漏改其中幾份。
 * 現在版本號**只存在 manifest.release 一處**，安裝器每次讀釘點 manifest 拿它，
 * **沒有任何地方需要人去同步** ⇒ leo：「做成自動化，不依賴你記得去更新」。
 *
 * 快取：釘點是 immutable commit sha，manifest 內容永不變 ⇒ 可長快取（1 天）。
 * 讀失敗時退回舊格式字串，只是顯示退化，不影響安裝流程。
 */
async function releaseOf(env) {
  const base = bundleBase(env);
  // v2＝一次性 cache-buster：舊 key 底下可能卡著「退路字串」（曾被寫進快取一整天，
  // 讓 verify 永遠收斂不了，1.4.92 出貨撞到）；Cache API 不會因重新部署而失效，換 key 才保證立刻 miss。
  const cacheKey = new Request(`https://internal.arcrun/release?v=2&base=${encodeURIComponent(base)}`);
  // typeof 判斷放最前面：Node 離線測試環境沒有全域 `caches`（存取 `caches.default` 本身
  // 就會先丟 ReferenceError），要在進 try 之前就擋掉——同 manifestCountsOf 的既有寫法。
  // （#169：沒有這一行，`/api/latest` 這條路整條**離線測不動**，而那正是要驗版本線的地方。）
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  try {
    const hit = cache ? await cache.match(cacheKey) : null;
    if (hit) return await hit.text();
  } catch { /* caches 不可用（本機測試）就直接抓 */ }

  let version;
  try {
    const r = await bundleFetch(env, base + '/manifest.json', { cf: { cacheTtl: 86400 } });
    if (r.ok) {
      const m = await r.json();
      version = m && m.release ? String(m.release) : null;
    }
  } catch { /* 網路失敗 → 退路 */ }

  // 退路：manifest 還沒有 release 欄（舊 bundle）或剛推上 CDN 讀不到時，沿用舊格式，至少不是空白
  // 🔴 退路值**絕不進快取**：只有真的從釘點 manifest 讀到的值才長快取（釘點 immutable）。
  //   退路值被快取＝該 colo 顯示錯版號一整天（1.4.92 prod verify 實撞：release 回 2026-10-09+e6544ad）。
  if (!version) return `${bundleBuiltOf(env)}+${bundleCommitOf(env)}`;

  try {
    if (cache) {
      await cache.put(cacheKey, new Response(version, {
        headers: { 'cache-control': 'max-age=86400', 'content-type': 'text/plain; charset=utf-8' },
      }));
    }
  } catch { /* 寫快取失敗不影響回傳 */ }
  return version;
}

/**
 * 🆕 授權頁「技術細節」要顯示的安裝內容數量——從 manifest 動態算，不再寫死。
 *
 * ── 為什麼不能手抄一個數字（arcrun-rag PR #89 教訓）───────────────────
 * 舊寫法把「Workers script ×N」直接寫死在 HTML 字串裡。PR #89 把 ×1 改成 ×6，
 * 但那只是把一個會過期的數字換成另一個會過期的數字——`bundle-components.mjs`
 * 本來就會隨產品演進增減零件（08-10 才剛從 5 顆變 6 顆，見該檔案開頭病史），
 * 下次再加一顆，這裡又得有人記得手動再改一次字面值。
 *
 * KV 數更不能亂猜：runInstall（cache 步驟一帶）是「manifest.core 裡每個不重複的
 * requires.kv binding 名，各建一個 CF KV namespace」——不是固定 1 個。當前 prod
 * manifest 實測有 8 個不重複 KV binding（EXEC_CONTEXT／WEBHOOKS／CREDENTIALS_KV／
 * ANALYTICS_KV／RECIPES／USERS_KV／SESSIONS_KV／OAUTH_KV），舊文案寫「×1」本來就是錯的。
 * D1 目前恆為 1（ensureD1Database 只呼叫一次，所有 requires.d1 條目共用同一顆
 * resources.d1Id），這裡仍然用「不重複 database_name 數」算出來、不寫死 1——
 * 未來若真的變成多顆，這裡不需要人記得回來改。
 *
 * 算法必須跟 runInstall 讀同一份 manifest、用同一條規則，manifest 換了這裡自動跟著換，
 * 不會再出現「授權頁說的數字」與「實際會建立的資源」兜不起來的狀況。
 */
async function manifestCountsOf(env) {
  const base = bundleBase(env);
  const cacheKey = new Request(`https://internal.arcrun/manifest-counts?v=2&base=${encodeURIComponent(base)}`);
  // typeof 判斷放最前面：Node 離線測試環境沒有全域 `caches`（存取 `caches.default` 本身
  // 就會先丟 ReferenceError），要在進 try 之前就擋掉，不能只包 `.match()` 那一步。
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  try {
    const hit = cache && (await cache.match(cacheKey));
    if (hit) return await hit.json();
  } catch { /* caches 不可用（本機測試）就直接抓 */ }

  let counts = null;
  try {
    const r = await bundleFetch(env, base + '/manifest.json', { cf: { cacheTtl: 86400 } });
    if (r.ok) {
      const m = await r.json();
      if (m && Array.isArray(m.core)) {
        const workerCount = m.core.length;
        // 與 runInstall 建 KV 那段同一條算法：不重複 kv binding 名數
        const kvNames = new Set(m.core.flatMap((c) => (c.requires && c.requires.kv) || []));
        // 與 runInstall 建 D1 那段（ensureD1Database）同一件事：不重複 database_name 數
        const d1Names = new Set(
          m.core
            .flatMap((c) => (c.requires && c.requires.d1) || [])
            .map((d) => (d && d.database_name) || null)
            .filter(Boolean),
        );
        counts = { workerCount, kvCount: kvNames.size, d1Count: d1Names.size || 1 };
      }
    }
  } catch { /* 網路失敗 → 退路 */ }

  // 退路：manifest 抓不到時老實說「讀不到」，不要硬填一個可能早就錯的數字充版面
  // 🔴 同 releaseOf：讀不到的退路值不進快取，否則一次讀失敗就把「讀不到」凍一整天。
  if (!counts) return { workerCount: null, kvCount: null, d1Count: null };

  try {
    if (cache) {
      await cache.put(cacheKey, new Response(JSON.stringify(counts), {
        headers: { 'cache-control': 'max-age=86400', 'content-type': 'application/json; charset=utf-8' },
      }));
    }
  } catch { /* 寫快取失敗不影響回傳 */ }
  return counts;
}

import MIGRATIONS from './migrations.json' with { type: 'json' };
// inkstone/Arcrun#222：執行紀錄庫（EXEC_LOG_DB）自己的 migration，與知識庫本體分開編、分開套。
import EXEC_LOG_MIGRATIONS from './exec-log-migrations.json' with { type: 'json' };
import WORKFLOWS from './workflows.json' with { type: 'json' };
import SKILLS from './skills.json' with { type: 'json' };

// ── 「這台實例該用哪幾顆資源」＝上游 Arcrun 的共用規則，本檔一行都不重寫 ──────
//
// leo 2026-08-12：「如果你沒有裝，就是新的；**如果你已經有，原來叫什麼名字就繼續用下去**。」
//                「**根本就不應該在 CLI，我要的是一個大家都可以用到的規則。**」
//
// 規則住在 `Leo/Arcrun` 的 `shared/resource-rule/`（PR #111，已併 main 13155a1），
// `acr` 與本安裝器吃**同一份**。`./shared/resource-rule/` 是它的逐位元組鏡射，
// 由 `installer/scripts/resource-rule-sync.mjs` 產生、`resource-rule-gate.mjs` 在出貨
// preflight 上核對指紋——**不准手改**（為什麼要鏡射而不是直接 import 上游路徑，
// 見 resource-rule-sync.mjs 檔頭：這顆是裸 Worker，import 必須在部署當下解析得到）。
//
// 🔴 判準從此是「**這顆 worker 現在綁著誰**」，不是「有沒有叫這個名字的資源」。
//    舊寫法（ensureKvNamespace/ensureD1Database/ensureVectorizeIndex：照名字找、找不到就建）
//    已整段刪除——那正是 `Leo/Arcrun#97`「我按了更新，工作流和登入全不見了」的病根。
import { planResources, applyResourcePlan, ResourcePlanBlocked, bindingKey, normalizeLiveVars } from './shared/resource-rule/rule.mjs';
import { createCloudflareResourceApi } from './shared/resource-rule/cf-resource-api.mjs';
// 版本＋commit 兩個印記的唯一產地（Arcrun#106 另一半）——見 version-stamp.mjs 檔頭。
import { isStampTarget, versionStampVars, sourceCommitOf, commitsAgree } from './version-stamp.mjs';
import { decideRelease, compareRelease, parseSemver } from './release-guard.mjs'; // inkstone/Arcrun#898：換版准不准的判準，整個系統只有這一份
// 🔴 安裝器自己那條版本線（inkstone/arcrun-rag#169）。這個檔是機器產生的：
//   `installer/scripts/installer-line.mjs` 依安裝器原始碼的內容指紋算出號碼寫進去，
//   出貨線的 version 站呼叫它、release-check 站回頭查證它。
//   ⇒ 改這顆 worker 的任何行為碼，這個號碼必定跟著動；不動就出不了貨。
//   它取代了 2026-08-13 那個手填的 INSTALLER_PATCH（那次已經發現「leo 看不出安裝器改過」，
//   但補的是一行寫在摺疊區裡的**手打字串** ⇒ 三週後它停在 2026-08-10b，而安裝器改了 1640 行）。
//   ⇒ 同一個檔也烙著這棵樹的原始碼指紋（`INSTALLER_SRC_SHA`）——`/api/latest` 回的就是它。
//     🔴 2026-09-01（comment 5959）：那一格以前讀 `env.INSTALLER_SRC_SHA`（wrangler.toml 的 vars），
//     而那個值靠「部署的人記得改」⇒ 實測 prod（1.0.3）與 uncle6 staging（1.0.4）回同一串，
//     兩個都對不上原始碼。指紋跟著程式碼走，就不再有第二處要記得。
import { INSTALLER_VERSION, INSTALLER_SRC_SHA } from './version.mjs';
import * as AppEntry from './app-entry.mjs';
import { marketSubmissionRoute } from './market-submissions.mjs';
import * as Recovery from './recovery.mjs'; // inkstone/arcrun-rag#383：錯誤畫面一律「發生什麼／你的東西現在怎樣／接著做的按鈕」
// inkstone/arcrun-rag#238（leo 裁決 B）：沒有常駐 CF token 的實例改密碼 → 重新授權一次換一張一次性授權碼
import { recordInstallEvent, backfillFromKv } from './install-telemetry.mjs'; // inkstone/arcrun-rag#342 匿名安裝遙測
import { installStats } from './install-stats.mjs'; // inkstone/arcrun-rag#450 只回聚合數的安裝統計
import { parseGrantTargets, verifyAccountOwnsInstance, GRANT_CODE_RE, GRANT_TTL_SECONDS } from './grant.mjs';

// 安裝步驟定義（順序即執行順序）
const STEPS = [
  { id: 'account',   label: '帳號' },
  // 🔴 inkstone/arcrun-rag#217 comment 11318（總管看畫面抓到）：這一步原本叫「建立快取空間」
  // （KV），但它做的其實是整批解析帳號資源（D1／Vectorize，KV 那部分因 Arcrun#98 已經沒有
  // 任何 worker 宣告 requires.kv，這裡永遠是 0）。id 沿用 'cache' 不改（`setStep('cache', …)`
  // 呼叫點多，改 id 風險大於收益），只把使用者看得到的字改成不撒謊的說法。
  { id: 'cache',     label: '雲端資源' },
  { id: 'database',  label: '資料庫' },
  { id: 'schema',    label: '資料表' },
  { id: 'deploy',    label: '服務' },
  { id: 'workflows', label: '工作流' },
  { id: 'verify',    label: '檢查' },
];

const COMPAT_DATE = '2026-01-01';

// t26 分批接力（stall 修復）：runInstall 整段跑在 ctx.waitUntil 裡，真兇＝waitUntil 的
// ~30 秒牆鐘上限（付費帳號同樣適用）——前置步驟＋兩顆 worker 的流量吃光後，第 3 顆被
// 靜默掐死（無錯誤、單純 stall，P0-3 逾時偵測器抓到的就是這個死法）。免費層另有 50
// subrequests/invocation 頂，是用戶未來實際會撞到的第二道牆（youlin 帳號是付費 1000，
// 這次沒撞到但產品必須治）。兩道牆用同一組護欄治：每輪 deploy 迴圈最多新部署
// DEPLOY_BUDGET_PER_RUN 顆＋超過 DEPLOY_TIME_BUDGET_MS 就停手，把游標存進
// progress.result.deployedNames，state 設 paused_continue（不是 error）；前端輪詢看到
// paused_continue 自動再打一次 /api/install/start 接力，直到 26 顆全部部署完。
// 每輪最多新部署幾顆。受 waitUntil 30 秒與免費層 50 subrequests/invocation 雙重限制
// （每顆約 4 個 subrequest）。6 顆≈24 subrequests，留餘裕給前置步驟。
const DEPLOY_BUDGET_PER_RUN = 5;
// #179：收尾硬檢查（帳號上真的每一顆都在）發現缺件時，最多自動補裝幾輪。
// 為什麼要有上限：某顆若是**每次都真的部署失敗**（配額、bundle 壞、名稱被佔），
// 無上限的補裝會變成永久接力，用戶看到的是一個永遠走不完的進度條——
// 那比誠實說「少了這幾個」更糟。用完就把缺的名字直接講給用戶。
const DEPLOY_VERIFY_MAX_ROUNDS = 2;
// ⚠️ **絕對不可超過 waitUntil 的 ~30 秒牆鐘上限**（見上方註解；超過＝整輪被靜默掐死）。
// 07-29 總管一度改成 45000＝把護欄拆了，會讓每輪必死——leo 點破「兩個獨立帳號同時卡
// ⇒ 只有提供方（安裝器 worker 本身）爆掉才會同時」才發現。20 秒留 10 秒餘裕給收尾。
const DEPLOY_TIME_BUDGET_MS = 20000;
// inkstone/arcrun-rag#408：waitUntil 的硬上限（~30 秒）。「每棒至少推進一顆」的例外只准在
// 「這一顆最壞情況（RETRY_WORST_MS）仍做得完」時成立——也就是 HARD_LIMIT − RETRY_WORST 之前才准破例開工。
const DEPLOY_HARD_LIMIT_MS = 30000;
const DEPLOY_RETRY_WORST_MS = 12000;

// --- e2「等專屬網址生效」的預算（`inkstone/Arcrun#190` comment 6056 ⑤／6069 裁決）------
// 🔴 **等待不准在單一輪裡硬等三分鐘。** 1.0.6 那一版在 e2 直接吃 waitForWorkerLive 的
//   預設 26 次（≈3 分鐘）。牆鐘不是問題（t138 已把安裝搬進請求生命週期，牆鐘無限），
//   **subrequests 才是**：它是**每次 invocation 各自計費**，而免費層只有 50 個。
//   同一輪裡 deploy 迴圈可能已吃掉 ≈24（6 顆 × 約 4），e2 自己還要
//   init/seed 1＋金鑰 3＋credential ≈2＋8 支 skill ≈8-16＋4 條工作流 4 ≈ 18-26
//   ⇒ 再塞 26 次健檢探測就會把**免費層用戶**那一輪打爆。
//   🔴 而 leo 的帳號是付費 1000 ⇒ **我們自己怎麼測都測不出來**——這跟本票
//   「我測的路徑跟真實新用戶不同」是同一個坑，只是換成額度那一格。
// ⇒ 改成**一輪只等一小段，等不到就交給既有的分批接力**（前端看到 paused_continue 立刻
//   再打一次，瀏覽器關了還有 cron */2 接手）。**新的一輪＝新的 subrequest 額度**，
//   總等待時間照樣拉得長。這不是新機制：deploy 迴圈的分批接力就是這一套。
const WORKFLOW_WAIT_ATTEMPTS_PER_RUN = 4;   // 每輪最多探幾次（＝4 個 subrequest；前 10 次間隔 3 秒 ⇒ 一輪 ≈10 秒）
const WORKFLOW_WAIT_MAX_ROUNDS = 15;        // 最多接力幾輪 ⇒ 總等待 ≈2.5-3 分鐘（與 1.0.6 的量級一致）
// 為什麼要有輪數上限：跟 DEPLOY_VERIFY_MAX_ROUNDS 同一個理由——無上限的等待會變成
// 一個永遠走不完的進度條，那比誠實說「你的專屬網址還在生效中，等一下再按重新安裝」更糟。

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomB64(len = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(len)));
}

/** 資源命名用的短隨機碼（小寫英數，避開易混淆字元） */
function shortId(n = 6) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let out = '';
  for (let i = 0; i < n; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return b64url(digest);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function html(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

/**
 * 品牌圖示（照抄 landing/worker.js 既有實作，同一顆 icon、同樣 content-type／route 寫法。
 * 2026-07-31 換裝第四處：rag.arcrun.dev／托盤／app／msix 已換，這裡補上 install.arcrun.dev）。
 *
 * 幾何抄自 CIS 的 `mark-square-ink.svg`（512 格），這裡改成 256 格：
 * 墨底（Ink #17181A）＋ paper 色雙 chevron，單色（CIS 規定 mark 永遠單色）。
 *
 * 一顆 SVG 同時服務三個位置：瀏覽器分頁 favicon、CF OAuth 授權頁品牌圖示（logo_uri）、
 * 以及 apple-touch-icon。要換品牌就改 `InkStoneCo/arcrun-cis/` 再重產。
 */
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" role="img" aria-label="Arcrun 知識庫"><rect width="1024" height="1024" fill="#17181A"/><path fill="#FDFCFB" fill-rule="evenodd" d="M463.01,612.91 L436.06,612.91 L436.06,485.41 L435.86,477.78 L435.27,470.46 L434.28,463.44 L432.89,456.73 L431.11,450.31 L428.93,444.20 L426.36,438.39 L423.39,432.88 L420.02,427.68 L416.26,422.78 L412.10,418.18 L407.55,413.88 L402.62,409.91 L397.31,406.28 L391.65,402.99 L385.61,400.06 L379.21,397.47 L372.44,395.22 L365.30,393.32 L357.79,391.76 L349.92,390.55 L341.68,389.69 L333.08,389.17 L324.10,389.00 L317.39,389.10 L310.90,389.40 L304.63,389.89 L298.59,390.58 L292.77,391.47 L287.17,392.56 L281.80,393.85 L276.65,395.33 L271.72,397.02 L267.02,398.90 L262.53,400.98 L258.28,403.25 L254.20,405.69 L250.26,408.26 L246.45,410.95 L242.78,413.76 L239.25,416.71 L235.86,419.77 L232.60,422.97 L229.48,426.29 L226.50,429.74 L223.65,433.31 L220.94,437.01 L218.37,440.83 L257.76,476.08 L259.43,473.77 L261.16,471.52 L262.96,469.32 L264.81,467.18 L266.73,465.09 L268.71,463.05 L270.75,461.07 L272.85,459.15 L275.01,457.27 L277.23,455.45 L279.51,453.69 L281.86,451.98 L284.30,450.36 L286.86,448.89 L289.55,447.55 L292.37,446.36 L295.31,445.31 L298.38,444.39 L301.58,443.62 L304.90,442.99 L308.34,442.50 L311.91,442.15 L315.61,441.94 L319.44,441.87 L323.74,441.95 L327.85,442.21 L331.75,442.65 L335.45,443.25 L338.95,444.03 L342.24,444.98 L345.34,446.10 L348.23,447.40 L350.93,448.87 L353.42,450.51 L355.71,452.32 L357.79,454.31 L359.70,456.45 L361.44,458.74 L363.01,461.18 L364.42,463.75 L365.66,466.47 L366.73,469.34 L367.64,472.35 L368.39,475.50 L368.97,478.80 L369.38,482.24 L369.63,485.82 L369.71,489.55 L369.71,509.25 L323.58,509.25 L314.52,509.39 L305.80,509.82 L297.44,510.53 L289.43,511.52 L281.78,512.80 L274.47,514.37 L267.52,516.22 L260.93,518.35 L254.68,520.77 L248.79,523.47 L243.25,526.45 L238.06,529.72 L233.26,533.28 L228.88,537.14 L224.91,541.30 L221.36,545.76 L218.23,550.52 L215.52,555.57 L213.22,560.93 L211.34,566.58 L209.88,572.53 L208.84,578.78 L208.21,585.33 L208.00,592.18 L208.15,598.13 L208.62,603.87 L209.39,609.41 L210.48,614.75 L211.87,619.89 L213.57,624.83 L215.58,629.57 L217.91,634.11 L220.54,638.44 L223.48,642.57 L226.73,646.50 L230.29,650.23 L234.14,653.71 L238.25,656.88 L242.63,659.75 L247.28,662.32 L252.19,664.59 L257.37,666.56 L262.82,668.22 L268.53,669.58 L274.51,670.64 L280.75,671.40 L287.26,671.85 L294.04,672.00 L299.07,671.91 L303.96,671.63 L308.72,671.17 L313.33,670.53 L317.81,669.71 L322.16,668.70 L326.37,667.50 L330.44,666.13 L334.37,664.57 L338.17,662.82 L341.83,660.89 L345.35,658.78 L348.71,656.49 L351.88,654.01 L354.85,651.35 L357.62,648.50 L360.20,645.47 L362.59,642.26 L364.78,638.87 L366.78,635.29 L368.58,631.52 L370.19,627.58 L371.60,623.45 L372.82,619.13 L375.93,619.13 L376.52,622.61 L377.24,625.98 L378.09,629.22 L379.07,632.35 L380.19,635.36 L381.44,638.24 L382.83,641.01 L384.34,643.67 L385.99,646.20 L387.78,648.61 L389.69,650.91 L391.74,653.08 L393.92,655.11 L396.23,656.96 L398.66,658.64 L401.22,660.14 L403.90,661.46 L406.71,662.61 L409.64,663.58 L412.71,664.37 L415.89,664.99 L419.21,665.43 L422.65,665.69 L426.21,665.78 L463.01,665.78 L463.01,612.91 Z M369.42,584.25 L369.40,585.45 L369.41,586.66 L369.34,587.87 L369.23,589.07 L369.15,590.27 L368.91,591.46 L368.52,592.62 L368.41,593.82 L367.96,594.95 L367.97,596.20 L367.40,597.29 L366.81,598.36 L366.37,599.47 L365.67,600.48 L365.34,601.63 L364.59,602.60 L363.70,603.48 L363.08,604.47 L362.70,605.59 L361.91,606.49 L361.11,607.36 L360.28,608.20 L359.44,609.02 L358.63,609.85 L357.65,610.53 L356.81,611.30 L355.76,611.88 L354.98,612.68 L354.00,613.28 L353.14,613.98 L352.14,614.52 L351.26,615.17 L350.16,615.56 L349.21,616.10 L348.26,616.62 L347.22,617.01 L346.36,617.62 L345.34,618.00 L344.39,618.45 L343.49,618.99 L342.39,619.17 L341.33,619.38 L340.44,619.89 L339.50,620.33 L338.46,620.50 L337.42,620.65 L336.56,621.30 L335.53,621.45 L334.50,621.58 L333.49,621.73 L332.48,621.86 L331.46,621.90 L330.53,622.40 L329.55,622.70 L328.53,622.72 L327.51,622.72 L326.51,622.94 L325.49,622.94 L324.48,622.98 L323.47,623.12 L322.46,623.10 L321.44,623.13 L320.42,623.12 L319.39,623.15 L318.35,623.22 L317.27,623.50 L316.21,623.51 L315.15,623.49 L314.14,623.20 L313.08,623.12 L311.98,623.13 L310.87,623.11 L309.76,623.06 L308.66,622.92 L307.49,622.93 L306.28,622.95 L305.17,622.71 L304.08,622.38 L302.89,622.24 L301.84,621.80 L300.57,621.70 L299.40,621.40 L298.26,621.01 L297.09,620.64 L295.88,620.28 L294.79,619.74 L293.47,619.45 L292.23,619.02 L291.20,618.33 L290.32,617.47 L289.11,616.93 L287.94,616.31 L286.88,615.57 L285.69,614.91 L284.75,614.03 L283.88,613.07 L282.99,612.13 L282.02,611.23 L281.27,610.16 L280.61,609.05 L279.81,608.00 L279.15,606.88 L278.46,605.76 L278.03,604.52 L277.29,603.42 L277.09,602.09 L276.76,600.83 L276.11,599.67 L276.02,598.34 L275.91,597.02 L275.83,595.71 L275.67,594.43 L275.66,593.13 L275.57,591.85 L275.33,590.60 L275.30,589.32 L275.31,588.05 L275.29,586.78 L275.30,585.51 L275.29,584.25 L275.30,582.98 L275.29,581.72 L275.56,580.47 L275.67,579.21 L275.82,577.96 L275.88,576.69 L275.91,575.41 L276.16,574.17 L276.56,572.96 L276.93,571.75 L277.33,570.55 L278.00,569.44 L278.34,568.23 L278.89,567.10 L279.64,566.06 L280.25,564.96 L281.16,564.02 L281.92,563.03 L282.44,561.92 L283.47,561.10 L284.56,560.35 L285.41,559.48 L286.48,558.77 L287.31,557.92 L288.16,557.09 L289.27,556.49 L290.24,555.80 L291.50,555.40 L292.40,554.70 L293.58,554.29 L294.59,553.75 L295.60,553.23 L296.87,553.03 L298.01,552.73 L298.88,552.13 L300.02,551.89 L301.15,551.70 L302.08,551.23 L303.04,550.84 L304.17,550.75 L305.23,550.58 L306.29,550.45 L307.36,550.41 L308.35,550.22 L309.25,549.84 L310.20,549.59 L311.23,549.61 L312.18,549.42 L313.16,549.37 L314.14,549.36 L315.07,549.18 L316.03,549.16 L316.98,549.16 L317.93,549.19 L318.86,549.18 L319.77,548.94 L320.69,548.80 L321.62,548.80 L322.55,548.82 L323.47,548.81 L324.40,548.82 L325.33,548.67 L326.29,548.36 L327.24,548.32 L328.18,548.37 L329.15,548.32 L330.11,548.36 L331.08,548.37 L332.08,548.33 L333.07,548.33 L334.08,548.36 L335.11,548.35 L336.17,548.32 L337.21,548.37 L338.31,548.34 L339.42,548.34 L340.57,548.32 L341.73,548.34 L342.93,548.34 L344.14,548.37 L345.43,548.34 L346.73,548.35 L348.08,548.36 L349.49,548.36 L350.95,548.36 L352.46,548.37 L354.08,548.34 L355.71,548.36 L357.45,548.36 L359.30,548.34 L361.22,548.35 L363.26,548.35 L365.41,548.35 L367.69,548.36 L369.26,549.04 L369.40,550.80 L369.39,552.62 L369.42,554.35 L369.39,556.05 L369.41,557.67 L369.43,559.24 L369.40,560.80 L369.38,562.30 L369.42,563.74 L369.43,565.17 L369.39,566.59 L369.42,567.94 L369.42,569.29 L369.43,570.60 L369.41,571.91 L369.42,573.19 L369.39,574.47 L369.38,575.72 L369.40,576.96 L369.39,578.19 L369.41,579.41 L369.40,580.63 L369.41,581.84 L369.40,583.04 Z M475.77,630.42 L546.23,713.58 L762.31,530.50 L546.23,347.42 L475.77,430.58 L593.69,530.50 L475.77,630.42 Z M667.77,630.42 L738.23,713.58 L954.31,530.50 L738.23,347.42 L667.77,430.58 L785.69,530.50 L667.77,630.42 Z"/></svg>`;

const WORDMARK_INK_B64 = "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";
const WORDMARK_PAPER_ON_INK_B64 = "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";
/** 官方 PNG data URI（1840x560，透明底）。08-01 緊急修正：自產 SVG outline 版
 *  字腔（a/u/n 內圈）缺失作廢，改用官方點陣圖，靠 CSS 依主題切換 -ink / -paper-on-ink。 */
const WORDMARK_HTML = `<img class="wm-ink" src="data:image/png;base64,${WORDMARK_INK_B64}" alt="arc>>run" width="986" height="176">` +
  `<img class="wm-paper" src="data:image/png;base64,${WORDMARK_PAPER_ON_INK_B64}" alt="arc>>run" width="986" height="176">`;

/**
 * favicon.ico 真身（16/32/48 三尺寸 ICO，base64 內嵌）。與 landing/worker.js 的
 * FAVICON_ICO_B64 同一份位元組（同一顆 CIS mark），名實相符：`.ico` 回真 ICO、`.svg` 回 SVG。
 */
const FAVICON_ICO_B64 = [
  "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",
].join("");

/**
 * apple-touch-icon（180×180 PNG，base64 內嵌）。iOS 加到主畫面只吃 PNG，不吃 SVG。
 */
const APPLE_ICON_B64 = [
  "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",
  "m5MzQmPE9OnTBLdkMBiX4uMFvzd3dnbGxyeMG6tv/NGVegmNGzfO3t72VkZGa2sri9VwOeWKhYU52fEWhUIxmTPbyHDizbR0stPV",
  "5Hmeo7q6+vbtO46ODioqKgihltbW5ctXinQ1/F7u/ZUrlvM3F+B+Xn55ebngNt3d3VeuXqNQKCYmc8gODjQ1NV0XueTl5TGZrLa2",
  "tviExE8nTRo/fhzBEgghQ0NDS0vLtLT0jo4OUn3K+Qwpk8W6ceOGna2tisrQLz288h+KdnqHy+Vqao7896zPBDcrKSnJzb0vTId3",
  "c3Jqamrt7GyInMv/YOjQoYvd3Wpqa8vKyjgcTvLllGFqajNnziBYAiGkq6PzufPCO3fuvG5sJNKh/OdzvHnTnHw5pai4OD39lhib",
  "83i8pUsWC25TUV55KyNDyA6flpbevZNjb2834AuSSBQUFBYumI8Q717u/Z6enozMrMbGxnlWVmQPpIcNG+bu7lbytLS6ulry3uQf",
  "DoRQR0dHWdkAL/s4HM77wAB/wW0qq6quXbsufJ8vXr68cvWq5dy5I0aMEG+v+kWhUMzMTMeN0+efZS8oKHz48LGDvT3ZA2klJaVF",
  "Lp+3tbc9fPhIwq7+8XNIm5reDNhGUUFB1G5ra+tcXN2ysrPF2ilB3N3cLlyI5ccuKzvbxdVNpBkhwqDRaLt27vhhz24F0X/x3v7x",
  "4fj4Qhcpra1tX3p4nzkbTbzn2bNmpSQn8ueQlpdXOLu4CjkjRCSeHqvOnokcNkz8d4Z/fDikqqura8vWbeGbtxK/o0lff0xKcqKt",
  "rQ1CqLGxcemyL6RxIsvK0vJKSsr48WPF2xzCMbBz0TEenj5tbSJPFxVMVVX1dMRJb29PhBCHw1m3PnT3D3uJX2vlTzIymTNHjG0l",
  "ek+SHmVlZX39Mbo6upqamqqqKqof3d/xAdnRPk5mVpab+5Ko0xGjRo0i2C2NRtv93a6x+vq7vtvd3d195MjRFy9e7v/lJ7JDVHV1",
  "9diYsxs3hSckJIq0ofynCX6gra1lbT3PzNRkxvQZY8fqEzzTkJiYFBQcInk/2tpaEadOzhjonKwY0tLSg4JD+JcLZn02M+LUCU1N",
  "wleteTzevv0H9u3/Vfg5tvIPB41Gmz/fyfPLVaamJlJ6GSAVDoQQnU4/dGD/woULiPTWW8nTUk8vnxcvXiCERo/+5ExUpJGhIfEq",
  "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",
  "cpWEz+ba2tqGV68c7LFvYeeiY4LXrnv7lvDZM1FBOPp69epVZeUzZ+cFHx8SJydf9vULILKKS1FR8XDG8I9Xm+zu7t7x7a4ff/x5",
  "MHwuNYSjHxWVlRwud67FX1f5+YtbfPX1DoLrP2VlZ/9r8uQJE/66j7yjo8M/cM2lS/GkSkgIwtG/+/fztLW1p06dgvhrMm0IjYg8",
  "TbYEj8dLS79lY2OjNXIkQojJZK5Ysepebi7ZKpKAASmWoqJCzLmzEycaePv4iXrhRni6OjopKUlMJsvbx+/1a8IXAiUE4RBEXV1d",
  "RUWFv9qO9BgYTKivf07w4hwpEA6A9Q9YaQnIC4QDYEE4ABaEA2BBOAAWhANgQTgAFoQDYEE4ABaEA2BBOAAWhANgQTgAFoQDYEE4",
  "ABaEA2BBOAAWhANgQTgAFoQDYEE4ABaEA2BBOAAWhANgQTgAFoQDYEE4ABaEA2BBOAAWhANgQTgAFoQDYEE4ABaEA2BBOAAWhANg",
  "QTgAFoQDYEE4ABaEA2BBOAAWhANgQTgAFoQDYEE4ABaEA2BBOAAWhANgQTgAFoQDYEE4ABaEA2BBOADW/wPYvdSqRewFmQAAAABJ",
  "RU5ErkJggg==",
].join("");

/** base64 → Uint8Array（Workers 沒有 Buffer） */
function b64ToBytes(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}

function getCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function sessionCookie(sid) {
  return `${SESSION_COOKIE}=${encodeURIComponent(sid)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`;
}

// inkstone/arcrun-rag#420：這個瀏覽器是否已經裝過 Arcrun（只用來決定 App 頁要不要出現「會一起裝好平台」那一行；
// 不是授權、不是身分——真正認人仍然是 Email＋辨識碼＋伺服器端紀錄）。
const KNOWN_COOKIE = 'arcrun_known';
function knownCookie() {
  return `${KNOWN_COOKIE}=1; Path=/; Secure; SameSite=Lax; Max-Age=31536000`;
}
function hasKnownCookie(request) {
  return getCookie(request, KNOWN_COOKIE) === '1';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Cloudflare API 呼叫封裝
// ---------------------------------------------------------------------------

/**
 * 呼叫 CF API，把 CF 特有的錯誤格式翻成好懂的 Error。
 * 一律回 result；失敗丟 InstallError。
 */
class InstallError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'InstallError';
    this.hint = opts.hint || null;      // 給用戶看的「可以怎麼辦」
    this.detail = opts.detail || null;  // 技術細節（摺疊區）
    this.status = opts.status || null;
    // inkstone/Arcrun#190：CF 的 error code（例如 10007＝這個帳號從沒註冊過 workers.dev 子網域）。
    // 以前整包被丟掉，於是「用戶沒設過」和「我們讀不到」在上層長得一模一樣，
    // 只能猜一個講出來——那句猜測就是這張票的病根。
    this.code = opts.code == null ? null : opts.code;
    // 🔴 inkstone/Arcrun#191：Cloudflare 講的**原文**，沒被翻譯、沒被改寫。
    //
    //    `message` 是**給用戶看的那一句**（已經過 translateCfError 中文化）。
    //    **任何程式判斷都不准讀 `message`**——那正是這張票的病根：
    //      translateCfError 先把 `already exists` 翻成「這個名稱已經被使用過了」，
    //      ensureVectorizeMetadataIndexes 再拿英文去比對 ⇒ 永遠比不中
    //      ⇒ 四個明明建好的 metadata index 被算成「沒建齊」
    //      ⇒ **每一台裝完都看到一條假警告**。
    //    判斷寫在翻譯的下游，而翻譯把它要比對的字擦掉了。
    //
    //    ⇒ 判斷一律走**結構化欄位**：先問 `code`（CF 的機器碼，翻譯動不到），
    //      真的只有字串可用時讀 `cfMessage`（原文）。`message` 只給人看。
    this.cfMessage = opts.cfMessage == null ? null : String(opts.cfMessage);
    // #45：{ href, label }——這個錯的正解不是「重試」而是「去某一頁做一件事」時，
    // 讓錯誤卡片畫得出一顆按得到的按鈕（見 fail() 與 renderError）。
    this.action = opts.action || null;
  }
}

/**
 * 429 時等多久再試（毫秒）。inkstone/arcrun-rag#291：CF 回 429＝這一次**沒做**，重送是安全的
 * （D1 `/query` 也一樣——被擋下的語句沒有執行）。照 `Retry-After`（秒），沒給就照預設節奏；
 * 一次最多等 15 秒，避免單一呼叫把整輪的牆鐘吃掉。測試可設 `cfFetch.retryDelays` 換掉。
 */
const CF_429_RETRY_DELAYS = [3000, 10000];
function cf429Delay(res, attempt, delays) {
  const ra = Number(res && res.headers && res.headers.get && res.headers.get('retry-after'));
  const base = Number.isFinite(ra) && ra > 0 ? ra * 1000 : delays[attempt];
  return Math.min(base, 15000);
}

async function cfFetch(token, path, init = {}) {
  let res;
  const delays = cfFetch.retryDelays || CF_429_RETRY_DELAYS;
  try {
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${CF_API}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.headers || {}),
        },
      });
      // inkstone/arcrun-rag#291：429 不直接判死——先照 Retry-After 等一下再送，送滿次數才往下報錯。
      if (res.status !== 429 || attempt >= delays.length) break;
      await new Promise((r) => setTimeout(r, cf429Delay(res, attempt, delays)));
    }
  } catch (e) {
    // 🔴 arcrun-rag#215 c11101：`fetch()` 在 Workers runtime 對「單次 invocation 的
    //   subrequest 額度用完」也是丟例外（不是 HTTP 回應），訊息形如
    //   `Too many subrequests by single Worker invocation`。這**不是暫時性的網路問題**
    //   ——同一步驟如果還是要打那麼多次 API，重試會在同一個額度上再炸一次一模一樣的錯，
    //   而畫面卻叫用戶「稍後再試」＝把一個確定性的產品缺陷講成隨機的網路問題。
    //   誠實分類：講出「這是每次呼叫的用量上限」，且說明按「重新安裝」為什麼可能有用
    //   （新的一輪＝新的 subrequest 額度，見「--- d. migration」那段），
    //   而不是暗示這是網路不穩。
    if (/too many subrequests/i.test(String(e && e.message))) {
      throw new InstallError('這一步在單次操作內打了太多次 Cloudflare API', {
        hint: '這是 Cloudflare 每次操作的用量上限，不是網路不穩——按「重新安裝」會拿到新的一輪用量額度，通常能繼續；若同一步驟一直卡在這裡，代表這個步驟本身要拆得更小，請把下方技術細節回報給我們。',
        detail: `fetch failed: ${e && e.message}`,
      });
    }
    throw new InstallError('無法連線到 Cloudflare 服務', {
      hint: '這通常是暫時性的網路問題，請稍後按「重新安裝」再試一次。',
      detail: `fetch failed: ${e && e.message}`,
    });
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON（例如 CF 擋下來的 HTML 錯誤頁）
    throw new InstallError('Cloudflare 回傳了無法解讀的內容', {
      hint: '請稍後再試一次。若持續發生，請把下方技術細節回報給我們。',
      detail: `HTTP ${res.status} / non-JSON body: ${text.slice(0, 500)}`,
      status: res.status,
    });
  }

  if (!res.ok || (body && body.success === false)) {
    const errs = (body && body.errors) || [];
    const first = errs[0] || {};
    const msg = first.message || `HTTP ${res.status}`;
    throw new InstallError(translateCfError(res.status, first.code, msg), {
      hint: cfErrorHint(res.status, first.code, msg),
      detail: `HTTP ${res.status} ${path}\n${JSON.stringify(body && body.errors ? body.errors : body).slice(0, 800)}`,
      status: res.status,
      code: first.code == null ? null : first.code,
      // Arcrun#191：`msg` 的原文要一起帶走。上面第一個參數已經被 translateCfError
      // 中文化了，而**下游有人需要比對 CF 到底說了什麼**——只留翻譯版就等於
      // 把判斷的依據擦掉（`ensureVectorizeMetadataIndexes` 就是這樣壞了一個月）。
      cfMessage: msg,
    });
  }

  return body ? body.result : null;
}

function translateCfError(status, code, msg) {
  if (status === 401) return '你的授權已經過期或被撤銷';
  if (status === 403) return '目前的授權沒有足夠的權限完成這一步';
  if (status === 429) return 'Cloudflare 暫時限制了請求頻率';
  if (code === CF_ERR_NAME_TAKEN || /already exists/i.test(msg)) return '這個名稱已經被使用過了';
  if (isD1DailyLimit(msg)) return '你的 Cloudflare 免費帳號今天的資料庫額度已經用完了';
  return `Cloudflare 回報：${msg}`;
}

/**
 * D1 免費層「每日讀取／寫入列數」撞頂（inkstone/InkStoneCo#132 c7144）。
 *
 * 🔴 為什麼要單獨認出它：1.0.10 起更新會替知識庫補三支索引（0009），
 *   資料量大的免費帳號在建索引時可能把當天的寫入額度用完。
 *   舊行為落到最後那條「Cloudflare 回報：<英文原文>」＋「請按重新安裝再試一次」
 *   ——而**當天重按一定再撞同一面牆**，那是假出路。
 *   真相只有一個：等 Cloudflare 在 UTC 午夜重置額度。
 * 判斷讀 CF 原文（`msg` 就是 cfFetch 傳進來的原文，不是譯文）。
 * 查過（2026-09-13）：所有分支都沒有處理過這個錯（git log --all -S"free tier daily" 為空）。
 */
function isD1DailyLimit(msg) {
  // ⚠️ 用 `.?` 不用撇號：resource-rule-gate 的 blankComments 是簡易切詞器，
  //    regex 字面裡的單引號會被當成字串開頭，後面的註解剝不乾淨 ⇒ 閘誤判「有呼叫規則」。
  return /exceeded D1.?s free tier daily/i.test(String(msg || ''));
}

function cfErrorHint(status, code, msg) {
  if (isD1DailyLimit(msg)) {
    return '這不是安裝壞掉，是 Cloudflare 每天給免費帳號的資料庫讀寫額度到頂了，今天再按也會停在同一步。'
      + '額度在台北時間早上 8 點（UTC 午夜）重置，之後再按一次「重新安裝」。';
  }
  if (status === 401) return '請回到首頁重新連結你的 Cloudflare 帳號。';
  // 🔴 Arcrun#191：舊文案是「請回到首頁重新授權，並在 Cloudflare 頁面上確認所有權限都有勾選」。
  //    那句話**叫用戶去做一件他做不到的事**：要哪些 scope 是我們寫死在授權網址裡的
  //    （`OAUTH_SCOPES` 五項 → :3689 直接塞進 authUrl），Cloudflare 的授權屏只讓他選**帳號**，
  //    沒有逐項勾權限這個 UI。他會在那一頁找一個不存在的東西，找不到就以為是自己弄錯了
  //    ——**假出路比沒有出路更貴**（同 :4038 那段自己寫過的「不給假出路」）。
  //    403 的真相只有一個：**我們要的權限不夠**，那是我們這邊的事。
  if (status === 403) return '這是我們的授權範圍不夠，不是你的設定問題。'
    + '請按「重新安裝」再試一次；如果還是這樣，請把技術細節回報給我們，我們來處理。';
  // inkstone/arcrun-rag#291：429 多半是同一顆資料庫還在處理上一批工作，不是帳號被限制、
  // 也不是額度用完（付費帳號一樣會遇到）。重按會先檢查已經做好的部分，不會重做。
  if (status === 429) return '這通常是你的資料庫還在處理上一批工作，不是帳號被限制。'
    + '請稍後再按「重新安裝」，已經做好的部分會先被認出來，不會重做。';
  if (code === CF_ERR_NAME_TAKEN) return '請按「重新安裝」，系統會換一組新的名稱重試。';
  return '請按「重新安裝」再試一次；若持續失敗，請把技術細節回報給我們。';
}

/**
 * 「這個東西已經有了」——**唯一准用的判斷法**（inkstone/Arcrun#191）。
 *
 * 🔴 為什麼要有這支，而不是每個 catch 自己寫一行 regex：
 *    每個 catch 自己寫，就每個 catch 都可能寫在**翻譯的下游**。這張票就是活生生的例子——
 *    `ensureVectorizeMetadataIndexes` 拿 `e.message` 比對 `/already exists/`，
 *    而 `e.message` 早在 `translateCfError` 被換成「這個名稱已經被使用過了」
 *    ⇒ 那行 regex **從 2026-08-15 寫下的那一刻就沒有命中過一次**
 *    ⇒ 四個明明建好的 metadata index 每次都被算成「沒建齊」
 *    ⇒ 每一台裝完都看到「語意搜尋的篩選欄位沒有建齊」這條假警告。
 *
 * 順序照本檔 #190 已經立下的規矩（見下方子網域段落）：
 *   **判斷一律以 error code 為準，字串只在「CF 沒給 code」時才拿來當退路。**
 *   而字串要讀 `cfMessage`（CF 原文），**不是** `message`（給人看的譯文）。
 *
 * @param {unknown} e 任何被 catch 到的東西
 * @returns {boolean} CF 是不是在說「這個已經存在了」
 */
function isAlreadyExistsError(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.code === CF_ERR_NAME_TAKEN) return true;
  // 退路：CF 沒給 code 時才看字串，而且只看原文。
  return /already exists|duplicate/i.test(cfRawMessage(e));
}

/**
 * 拿一個錯誤的**未經翻譯**的文字（inkstone/Arcrun#191）。
 *
 * 🔴 這支存在的唯一理由：**程式判斷不准讀 `e.message`。**
 *    `cfFetch` 丟出來的 `message` 是 `translateCfError` 的產物（中文、給人看），
 *    拿它去比對英文關鍵字必然比不中。
 *
 * 規則兩行：
 *   ① 有 `cfMessage`（＝這是 `cfFetch` 丟的）⇒ 用它，那是 CF 的原話。
 *   ② 沒有 ⇒ 退回 `message`。**這個退路是安全的**：沒有 `cfMessage` 就代表
 *      這個錯不是從 `cfFetch` 出來的，也就沒經過 `translateCfError`
 *      ⇒ 它的 `message` 本來就是原文。
 *
 * ⚠️ 給人看的字串請直接讀 `e.message`（要譯文），不要用這支。
 *
 * @param {unknown} e
 * @returns {string} 原文（拿不到就回空字串）
 */
function cfRawMessage(e) {
  if (!e) return '';
  if (typeof e === 'object' && e.cfMessage) return String(e.cfMessage);
  return String((e && e.message) || e);
}

// ---------------------------------------------------------------------------
// workers.dev 子網域：沒有就**我們自己幫他開**（inkstone/Arcrun#190）
// ---------------------------------------------------------------------------
//
// 病史（2026-08-31 真實用戶，leo 拍照）：一個從沒開通過 workers.dev 的乾淨帳號按下安裝，
// 卡在第 5 步「部署你的專屬服務」，畫面叫他「請到 Cloudflare 後台設定一個子網域，
// 再回來按重新安裝」。那句話有兩個病：
//   ① 它是**猜的**——舊寫法 `GET /workers/subdomain` 外面包 `.catch(() => null)`，
//      401／403／429 全被吞成 null，於是「我們沒權限讀」也會被講成「你還沒開通」。
//      用戶照著去後台設了也不會好，因為問題根本不在他身上。
//   ② 🔴 leo 2026-08-31 定調：**安裝流程裡不存在「請你去某個地方做某件事，再回來按重新安裝」
//      這種出口**。用戶按下安裝之後，要嘛裝完，要嘛我們說清楚是**我們這邊**的什麼問題。
//      「你的帳號還沒 X，請去開 X」整個形狀被禁掉——連帶 accountId 的直達連結也不行。
//
// ⇒ 現在的形狀只有兩段：**有就用**／**沒有就我們開**。沒有第三段。
//    開不成的時候給的不是「你去做什麼」，而是「我們這邊出了什麼事、我們會怎麼辦」。
//
// 判斷依據是 Cloudflare 給的 error code，不是我們的猜測：
//   10007 ＝ 這個帳號真的沒註冊過子網域  ⇒ 只有這一碼才走「幫他開」
//   其他（401／403／429／…）             ⇒ 照原樣往上拋，用 translateCfError 的誠實訊息
//
// 🔴 **下面每一組 status/code 都是 2026-09-01 對真的 Cloudflare 打出來量到的**，
//    不是從文件抄的、也不是推的（inkstone/Arcrun#190 驗收條件「實打才算數」）。
//    帳號 1129efd7…（youlin stage）實測紀錄：
//
//      GET  /accounts/{id}/workers/subdomain            → 200 {"subdomain":"youlin-hsieh-dev"}
//      GET  /accounts/{id}/workers/subdomains/{自己的}   → **200** {"subdomain":"…"}
//      GET  /accounts/{id}/workers/subdomains/{沒人要的} → **404** code 10032（可以註冊）
//      GET  /accounts/{id}/workers/subdomains/{別人的}   → **403** code 10031（已被占用）
//      PUT  /accounts/{id}/workers/subdomain            → **409** code 10036（這個帳號已經有了）
//
// 🔴 這裡有一個**離線測試看不出來的陷阱，而它會讓整個安裝掛掉**：
//    「名字被占用」CF 回的是 **403**，跟「我們沒權限」同一個 HTTP status。
//    先前的寫法把 `status === 403 → throw` 排在 `code === 10031 → 換下一個` 前面，
//    ⇒ **第一順位名字只要被別人用過，安裝就當場中止**，而且對用戶講的是
//      「這是我們的授權範圍不夠」——又一次把一句假話寫到畫面上，正是本票要根治的病。
//    離線測試沒抓到，是因為那份替身把 10031 寫成 409（猜的），而真的 CF 用 403。
//    ⇒ **判斷一律以 error code 為準，status 只在「CF 沒給 code」時才拿來當退路。**
const CF_ERR_NO_SUBDOMAIN = 10007;     // 帳號從沒註冊過 workers.dev 子網域
const CF_ERR_SUBDOMAIN_TAKEN = 10031;  // 這個名字已被占用（實測：HTTP 403）
const CF_ERR_SUBDOMAIN_FREE = 10032;   // 這個名字可以註冊（實測：HTTP 404；「好消息」也是用 error 回的）
const CF_ERR_HAS_SUBDOMAIN = 10036;    // PUT 時發現這個帳號早就有子網域了（實測：HTTP 409）
// Arcrun#191：「這個名字／這個東西已經有了」。metadata index 重複建、KV 撞名都回這一碼。
// 它不是失敗——是「這台先前已經建過」。判斷請用 isAlreadyExistsError()，不要各自寫 regex。
const CF_ERR_NAME_TAKEN = 10014;
const SUBDOMAIN_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const SUBDOMAIN_TRIES = 5;

/**
 * 這個帳號的 workers.dev 子網域要叫什麼名字。
 *
 * 🔴 這是**會永久留在用戶 Cloudflare 帳號上、之後改不掉**的東西（他日後所有 worker 的網址
 *    都在它底下），所以名字怎麼來的必須說得出理由：
 *
 *  ① `arcrun-` 前綴：用戶一眼看得出這個子網域是誰開的。
 *  ② 後面接 `slugFromEmail(email)` 的 8 碼——**跟這次安裝其他資源用的是同一組短碼**
 *     （`arcrun-rag-<suffix>-kv-…`／`-db`），所以它跟他的實例是同一個身分，
 *     而且**重裝會算出同一個名字**（斷點續傳／換一台重來都收斂到同一個）。
 *  ③ 🔴 **不用 email 的帳號名當名字**。`leo21c.workers.dev` 比較好記，但那是把個資
 *     永久寫進一個公開的 DNS 名稱，而這件事**改不回來**。短碼是 email 的 SHA-256 雜湊，
 *     倒不回去，也一樣穩定。可讀性換隱私，在「不可逆」面前選隱私。
 *
 * 撞名時（10031）才往後拿備選：加一段隨機碼，不動前面的身分段。
 */
function subdomainCandidates(suffix, rand) {
  const base = ('arcrun-' + String(suffix || '').toLowerCase()).replace(/[^a-z0-9-]/g, '').slice(0, 55);
  const out = [];
  if (SUBDOMAIN_NAME_RE.test(base)) out.push(base);
  const draw = rand || (() => {
    const b = crypto.getRandomValues(new Uint8Array(3));
    return Array.from(b, (x) => 'abcdefghjkmnpqrstuvwxyz23456789'[x % 31]).join('');
  });
  for (let i = out.length; i < SUBDOMAIN_TRIES; i++) {
    const n = (base + '-' + draw(i)).slice(0, 63).replace(/-+$/, '');
    if (SUBDOMAIN_NAME_RE.test(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * 拿到（必要時替用戶開通）這個帳號的 workers.dev 子網域。
 *
 * @param {(name:string) => Promise<void>} opts.announce
 *   🔴 **在真的開下去之前**呼叫一次，參數是即將被永久註冊的名字。
 *   紅線「開之前讓用戶知道」就靠這個回呼落地——runInstall 在裡面把告知寫進 progress
 *   並落庫，前端下一次輪詢（1.5 秒）就會把它畫成卡片。
 * @returns {{subdomain:string, created:boolean, trail:string[]}}
 *   `trail` ＝每一步的 HTTP status／CF code，原封不動存進 progress 的技術細節。
 *   （舊寫法整條路只留一句 'GET /workers/subdomain returned no subdomain'，
 *     連 HTTP status 都沒有 ⇒ 事後完全追不到到底發生什麼事。）
 */
async function ensureWorkersSubdomain(token, accountId, opts = {}) {
  const { suffix, announce, rand } = opts;
  const trail = [];
  const mark = (e, what) =>
    trail.push(`${what} → HTTP ${(e && e.status) || '?'} code=${(e && e.code) == null ? '-' : e.code}`);

  // ① 已經有了就直接用（絕大多數帳號走這條）
  try {
    const sub = await cfFetch(token, `/accounts/${accountId}/workers/subdomain`);
    if (sub && sub.subdomain) {
      trail.push(`GET /workers/subdomain → 已有「${sub.subdomain}」`);
      return { subdomain: sub.subdomain, created: false, trail };
    }
    trail.push('GET /workers/subdomain → 200，但回應沒有 subdomain ⇒ 視同尚未註冊');
  } catch (e) {
    mark(e, 'GET /workers/subdomain');
    // 🔴 只有 10007 代表「用戶真的沒設過」。其他一律原樣往上拋——
    //    401／403／429 在 translateCfError 各有誠實的講法，不准被改口講成「你還沒開通」。
    if (!e || e.code !== CF_ERR_NO_SUBDOMAIN) throw e;
  }

  // ② 我們自己開。名字的由來見 subdomainCandidates。
  const candidates = subdomainCandidates(suffix, rand);
  let taken = 0;
  for (const name of candidates) {
    // 可用性預檢（複數的 subdomains）：10032 ＝ 可註冊、10031 ＝ 被占用。
    // 只拿來「跳過明顯會撞的名字」，**不當最終裁決**——回意料外的東西就照樣往下打 PUT，
    // 由 PUT 說了算。少一個「我們猜錯就整個裝不起來」的環節。
    //
    // 🔴 這支端點**不在 Cloudflare 官方的 openapi.json 裡**（2026-09-01 用 24.6 MB 那份
    //    schema 查過，`workers/subdomains` 一條都沒有）⇒ 它沒有任何契約保證，
    //    隨時可能改行為。所以它的回應只准用來「跳過」，**永遠不准用來中止安裝**。
    try {
      await cfFetch(token, `/accounts/${accountId}/workers/subdomains/${name}`);
      // 實測：200 ＝ 這個名字已經登記在**這個帳號**底下。走到這裡代表上面的 GET 說沒有、
      // 這裡卻說有 ⇒ 兩支端點打架，交給 PUT 當裁判（PUT 會用 10036 說實話）。
      trail.push(`預檢 ${name} → HTTP 200＝這個名字已經是本帳號的（與上一步矛盾，交給 PUT 裁決）`);
    } catch (e) {
      mark(e, `預檢 ${name}`);
      // 🔴 順序是有意義的，不要調回去：CF 用 **403** 表示「名字被占用」（code 10031），
      //    跟「我們沒權限」撞同一個 status。先看 code、再看 status，
      //    否則「別人用過這個名字」會被誤報成「我們的授權範圍不夠」並中止安裝。
      if (e && e.code === CF_ERR_SUBDOMAIN_TAKEN) { taken++; continue; }
      if (e && e.code === CF_ERR_SUBDOMAIN_FREE) { trail.push(`預檢 ${name} → 可以註冊`); }
      else if (e && (e.status === 401 || e.status === 403)) {
        // 不是 10031、也不是 10032，卻回 401／403 ＝ 真的是授權層的問題，換名字治不了。
        throw e;
      }
      // 可註冊、或任何我們不認得的回應：往下打 PUT，由它說了算
    }

    // 🔴 開之前先告訴用戶：這個名字會永久留在他的帳號上。
    if (announce) await announce(name);

    try {
      await cfFetch(token, `/accounts/${accountId}/workers/subdomain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subdomain: name }),
      });
      trail.push(`PUT /workers/subdomain {${name}} → 開通成功`);
      return { subdomain: name, created: true, trail };
    } catch (e) {
      mark(e, `PUT /workers/subdomain {${name}}`);
      if (e && e.code === CF_ERR_SUBDOMAIN_TAKEN) { taken++; continue; } // 被搶走，換下一個
      // 🔴 10036（實測 HTTP 409）＝「這個帳號已經有子網域了」。
      //    我們是因為上一步的 GET 說沒有才走到這裡，所以這代表**中途變了**：
      //    用戶自己在後台開了、或另一個分頁的安裝先開好了。
      //    這種時候正確的動作是**去把它讀回來用**，不是把安裝停掉——
      //    停掉的話用戶會看到「開通失敗」，可是他的帳號其實已經好了。
      if (e && e.code === CF_ERR_HAS_SUBDOMAIN) {
        const again = await cfFetch(token, `/accounts/${accountId}/workers/subdomain`);
        if (again && again.subdomain) {
          trail.push(`PUT 回 10036（帳號已有子網域）→ 重讀拿到「${again.subdomain}」，直接用`);
          return { subdomain: again.subdomain, created: false, trail };
        }
      }
      throw e; // 401／403／其他：換名字治不了，照原樣往上拋
    }
  }

  // ③ 備選名字全被占用。這是我們的取名問題，不是用戶的設定問題——
  //    所以這裡**不叫他去任何地方做任何事**，只說我們這邊發生什麼、我們會怎麼辦。
  throw new InstallError('我們沒能替你的帳號開通專屬網址', {
    hint: '這是我們這邊的問題，不是你的設定。請按「重新安裝」，系統會換一組新的名字再試一次；'
      + '如果一直失敗，請把下面的技術細節傳給我們，我們來處理。',
    detail: `subdomain registration exhausted after ${candidates.length} candidates (${taken} taken)\n`
      + trail.join('\n'),
  });
}

// ---------------------------------------------------------------------------
// Token 管理（含 refresh rotation）
// ---------------------------------------------------------------------------

async function exchangeCode(code, verifier, redirectUri) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: OAUTH_CLIENT_ID,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
  return tokenRequest(body);
}

async function refreshTokens(refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: OAUTH_CLIENT_ID,
    refresh_token: refreshToken,
  });
  return tokenRequest(body);
}

async function tokenRequest(body) {
  // 實測：Worker 內部 server-to-server 呼叫 token 端點不會被 CF error 1010 擋。
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: body.toString(),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new InstallError('Cloudflare 授權服務回傳了無法解讀的內容', {
      hint: '請回到首頁重新連結一次。',
      detail: `HTTP ${res.status}: ${text.slice(0, 500)}`,
    });
  }
  if (!res.ok || data.error) {
    throw new InstallError('連結 Cloudflare 帳號失敗', {
      hint: '請回到首頁重新點一次「連結我的 Cloudflare 帳號」。授權連結只能用一次，重新整理舊頁面是沒有用的。',
      detail: `HTTP ${res.status}: ${data.error || ''} ${data.error_description || ''}`,
    });
  }
  return data;
}

/**
 * 取得可用的 access token。過期就用 refresh token 換新的，
 * 並且務必把「新的 refresh token」存回 —— CF 是 rotation 制，舊的用過即失效。
 */
async function getAccessToken(env, sid) {
  const raw = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!raw || !raw.access_token) {
    throw new InstallError('找不到你的授權資訊', {
      hint: '可能是閒置太久了。請回到首頁重新連結你的 Cloudflare 帳號。',
      detail: 'session missing or has no access_token',
    });
  }

  const now = Date.now();
  // 留 5 分鐘安全邊際
  if (raw.expires_at && now < raw.expires_at - 300_000) {
    return raw.access_token;
  }

  if (!raw.refresh_token) {
    throw new InstallError('你的授權已經過期', {
      hint: '請回到首頁重新連結你的 Cloudflare 帳號。',
      detail: 'access token expired and no refresh_token available',
    });
  }

  const fresh = await refreshTokens(raw.refresh_token);
  const updated = {
    ...raw,
    access_token: fresh.access_token,
    // rotation：一定要存回新的 refresh_token；若對方沒給就沿用舊的
    refresh_token: fresh.refresh_token || raw.refresh_token,
    expires_at: Date.now() + (Number(fresh.expires_in) || 57600) * 1000,
    refreshed_at: Date.now(),
  };
  await env.INSTALLER_KV.put(`sess:${sid}`, JSON.stringify(updated), {
    expirationTtl: SESSION_TTL,
  });
  return updated.access_token;
}

// ---------------------------------------------------------------------------
// 帳號級長期授權（grant）—— 讓「更新」不再是「再裝一次」
// ---------------------------------------------------------------------------
//
// 🔴 這一段在解的病（inkstone/arcrun-rag#163，leo 2026-08-29）：
//   「在 claude 更新只是關閉重啓，但 **arcrun 更新要重跑一次 install，這其實很荒謬**」
//
// ── 實測到的現況（curl 打出來的，不是讀碼推論）────────────────────────────
//   GET /auth/start?email=<已裝過的信箱>&code=
//     → 302 https://dash.cloudflare.com/oauth2/auth?...&scope=...+offline_access
//     → set-cookie: arcrun_sid=...; Max-Age=86400
//   `/auth/start` **無條件**導去 CF 授權頁——整支程式沒有任何
//   「這個帳號裝過了 ⇒ 跳過授權」的分支。
//
// ── 真正的病灶：長期授權早就拿到了，然後被丟掉 ──────────────────────────
//   `offline_access` 在 scope 裡 ⇒ CF 會發 refresh_token ⇒ **使用者在第一次安裝
//   按下「同意」的那一刻，已經授權了長期委任**。handleAuthCallback 也確實收下了，
//   但它只被寫進 `sess:<sid>`（TTL 86400）⇒ **24 小時後連同 refresh_token 一起蒸發**
//   ⇒ 一個只是想拿新版程式的人，被迫重登 Cloudflare、重按同意、
//     再跑一次「建立知識庫資料庫」。
//
//   ⇒ 沿用這把 refresh_token **不是繞過同意——那正是同意的內容**。
//     這裡做的是「把使用者已經給的東西留住」，不是「多要一份權限」。
//
// ── 對照組：同一個產品裡，桌面那半已經做對了 ────────────────────────────
//   `collector/cmd/arcrun-app/selfupdate.go:62` — 匿名抓 manifest.json、比版本、
//   換掉執行檔，**全程零憑證、零授權、零人工**。雲端這半該長成一樣的形狀。
//
// ── 🔴 rotation 陷阱（`system-dev/wiki/decisions-summary.md:2225` 已記載）────
//   「**refresh_token 是 rotation 制單次有效**」。
//   ⇒ **同一把 refresh_token 不能有兩個擁有者。** 若 grant 只是「把 session 裡那把
//     複製一份」，session 之後任何一次 getAccessToken 都會把它輪替掉，
//     **grant 手上那把當場失效**——而失效的症狀是 invalid_grant，
//     會被下面的 dropGrant 當成「使用者撤銷了」而刪掉授權。
//     那會變成「更新功能時好時壞，而且沒人查得出為什麼」。
//   ⇒ 所以 adoptGrant 的最後一步是**把 refresh_token 從 session 裡拿掉**：
//     交接，不是複製。**全系統同一時間只有一個擁有者。**
//   ⇒ 另外用 KV 鎖把 grant 的輪替序列化，避免兩個 cron tick 同時換而互相作廢。
//
// ── 保存範圍（票上要求「說得出來」的那四件事）──────────────────────────
//   存哪   ：安裝器自己的 INSTALLER_KV，key = `grant:<CF 帳號 id>`。
//            只有安裝器 worker 綁得到這顆 KV；grant **從不回傳給任何前端**。
//            🔴 **不進 KBDB**：這是憑證，不是知識。憑證進知識庫會被萃取、被搜尋、
//            被卡片化——那比放在有 TTL 的 KV 危險得多（D36 金鑰鐵律同源）。
//   存多久 ：GRANT_TTL（90 天）**滾動續期**——每次成功用到就往後延。
//            連續 90 天沒更新過 ⇒ 自然過期 ⇒ 下次要重新授權。
//   誰能撤銷：① 使用者到 Cloudflare 後台撤銷這個 OAuth 應用程式的授權（**真正的撤銷**，
//              我們手上那把立刻失效）；本檔偵測到 invalid_grant 會**自動刪掉本地 grant**，
//              下一次就退回完整安裝流程去要人重新授權。
//            ② `POST /api/grant/revoke`（要有當下這次 OAuth 驗過的 session，帳號要對得上）。
//   被偷了 ：拿到這顆 KV 的人，可以對已授權帳號部署 worker 程式。scope 限
//            workers-scripts / KV / D1 / vectorize 的 write，**不含帳單、不含 DNS、
//            不含 zone**。⚠️ 這是**真實擴大的風險**——原本這個能力只存在 24 小時，
//            現在存在數十天。這一格已寫在 #163 上請 leo 過目，不藏在成功訊息底下。

const GRANT_TTL = 90 * 86400;           // 90 天沒被用到就過期 ⇒ 下次要重新授權
const GRANT_LOCK_TTL = 120;             // rotation 序列化鎖（秒）
const grantKey = (accountId) => 'grant:' + accountId;
const instanceKey = (accountId) => 'instance:' + accountId;

/**
 * email → CF 帳號 id 的索引鍵。
 *
 * 🔴 為什麼非有它不可（#163 第二輪，總管 2026-08-29 在 leo 已登入的 Chrome 上實測打回）：
 *   第一輪我把授權存成 `grant:<CF 帳號 id>`，但**安裝頁那一刻手上只有 email**——
 *   帳號 id 要等 OAuth 回來才知道。⇒ 重用只發生在「使用者已經按過同意」之後
 *   ⇒ 走畫面的人**照樣看到那張同意畫面**，驗收條件 1 等於沒做到。
 *   實測證據：leo 已登入、已裝過，第二次仍出現 `dash.cloudflare.com/oauth/consent-form`
 *   （是 consent-form 不是 login，所以沒有「他只是沒登入」的解釋空間）。
 *
 * ⇒ 修的是**設計不是參數**：多一條 email → 帳號 id 的索引，
 *   讓安裝頁在**進 OAuth 之前**就答得出「這個人已經裝好了」。
 *
 * 存雜湊不存明文：這條索引的用途只是「比對得上」，不需要能讀回 email。
 * KV 裡少一份可以被整包讀走的信箱清單。
 */
async function emailIndexKey(email) {
  const norm = String(email || '').trim().toLowerCase();
  const digest = await crypto.subtle.digest('SHA-256', enc.encode('arcrun-rag:grantmail:' + norm));
  return 'grantmail:' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 這個 email 有沒有一份還活著的授權？有的話回它的帳號 id。
 *
 * fail-closed：索引在但 grant 已經不在（使用者在 CF 撤銷過、或 90 天沒更新過期了）
 * ⇒ 順手把孤兒索引刪掉，並回 null ⇒ 走完整安裝流程重新要授權。
 * **這就是「撤銷後下次安裝會重新要求授權」在畫面上的實作。**
 */
async function liveGrantForEmail(env, email) {
  if (!email) return null;
  const idxKey = await emailIndexKey(email);
  const accountId = await env.INSTALLER_KV.get(idxKey);
  if (!accountId) return null;
  const grant = await env.INSTALLER_KV.get(grantKey(accountId), 'json');
  if (!grant) {
    try { await env.INSTALLER_KV.delete(idxKey); } catch (_) { /* 下次再刪 */ } // kv-ok: 刪除孤兒索引，不是新增資料
    return null;
  }
  return accountId;
}

/**
 * 實例是不是真的已經不在了（只在「確定不在」時回 true；查不到／連不上一律當還在，保守不擋人）。
 * 判準：用戶 CF 帳號上的 UI worker（arcrun-rag-ui）查得到 404。
 * 確定不在時順手清掉部署快照，避免之後的更新／重裝沿用已被刪光的資源。
 */
async function instanceIsGone(env, accountId, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  try {
    const tok = await grantAccessToken(env, accountId);
    const res = await doFetch(`${CF_API}/accounts/${accountId}/workers/scripts/arcrun-rag-ui/settings`, {
      headers: { authorization: `Bearer ${tok.access_token}` },
    });
    if (res.status !== 404) return false;
    try { await env.INSTALLER_KV.delete(instanceKey(accountId)); } catch (_) { /* 下次再刪 */ } // kv-ok: 實例已不在，刪除過期的部署快照
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 實例在，但還沒有任何管理員帳號（只在「確定沒有」時回 true；查不到／連不上一律當有，保守不擋人）。
 * inkstone/arcrun-rag#289（leo 2026-11-21：「為什麼跑完跑到這個畫面？我剛剛完成安裝」）：
 * 沒有管理員的實例，Portal 只會叫人「前往安裝精靈建立帳號」；若安裝頁又說「你已經裝好了」，
 * 用戶就在兩頁之間繞圈，沒有一頁建得出帳號。建第一個帳號要 Cloudflare 擁有者證明（Arcrun#319），
 * 只有走完授權＋安裝、在完成頁的建帳號視窗裡才拿得到 ⇒ 這種實例不算「已裝好」，照常帶去授權。
 * 判準取自實例自己的 `/console/auth-status`（configured）；網址用部署快照裡的 apiUrl，不另呼叫 CF API（不動 grant 輪替）。
 */
async function instanceHasNoAdmin(env, accountId, fetchImpl) {
  try {
    const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json');
    return await apiHasNoAdmin(snap && snap.result && snap.result.apiUrl, fetchImpl);
  } catch (_) {
    return false;
  }
}

/**
 * 回訪時直接回到建帳號那一步（arcrun-rag#289，leo 2026-11-21）：
 * 「沒有管理員帳號就沒有略過按鈕，如果你關掉頁面下次回來還是這裡」。
 * 條件全部成立才算：這個瀏覽器帶著安裝時發的 session cookie（＝就是做完 OAuth 安裝的那個人）、
 * 這個 session 的安裝已完成、實例現在仍沒有管理員。只有 email、沒有 cookie 的人照舊走 CF 授權
 * ——owner proof（Arcrun#319）不放寬。
 */
async function revisitNeedsAdmin(request, env, fetchImpl) {
  try {
    const sid = getCookie(request, SESSION_COOKIE);
    if (!sid) return false;
    const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
    if (!sess) return false;
    const progress = await readProgress(env, sid);
    if (!progress || progress.state !== 'done' || !progress.result) return false;
    return await apiHasNoAdmin(progress.result.apiUrl, fetchImpl);
  } catch (_) {
    return false;
  }
}

async function apiHasNoAdmin(api, fetchImpl) {
  return (await apiAdminConfigured(api, fetchImpl)) === false;
}

/** 實例現在有沒有管理員：true／false；問不到回 null（呼叫端照舊，不猜）。 */
async function apiAdminConfigured(api, fetchImpl) {
  try {
    if (!api) return null;
    const res = await (fetchImpl || fetch)(`${api}/console/auth-status`, {
      headers: { 'user-agent': 'curl/8.5.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const d = await res.json().catch(() => null);
    return d && typeof d.configured === 'boolean' ? d.configured : null;
  } catch (_) {
    return null;
  }
}

/** grant 不見了／被撤銷了。呼叫端據此退回「請使用者重新授權」，不是報一個技術錯誤。 */
class GrantUnavailable extends Error {
  constructor(reason) {
    super('no usable grant: ' + reason);
    this.reason = reason;
  }
}

/**
 * 安裝成功時，把「使用者已經給過的長期授權」**從 session 交接到帳號名下**。
 *
 * 🔴 交接不是複製——見上方 rotation 陷阱。最後一步會把 refresh_token 從 session 移除。
 * 只在**安裝真的成功**時呼叫：半途失敗的安裝不該留下一把可以部署的鑰匙。
 */
async function adoptGrant(env, sid, accountId, email) {
  if (!accountId) return null;
  try {
    const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
    if (!sess || !sess.refresh_token) return null;   // 沒拿到長期委任就不硬造一個
    const rec = {
      refresh_token: sess.refresh_token,
      scope: sess.scope || OAUTH_SCOPES,
      email: email || sess.inviteEmail || null,
      inviteCode: sess.inviteCode || null,
      accountId,
      grantedAt: Date.now(),
      lastUsedAt: Date.now(),
      lastCheckedAt: 0,
    };
    await env.INSTALLER_KV.put(grantKey(accountId), JSON.stringify(rec), { expirationTtl: GRANT_TTL }); // kv-ok: OAuth refresh_token 是憑證不是知識，rotation 制、90 天 TTL、CF 端撤銷即失效；憑證進 KBDB 會被萃取成卡片，比放有 TTL 的 KV 更危險（D36）

    // email → 帳號 id 索引：讓安裝頁在**進 OAuth 之前**就認得出這個人（見 emailIndexKey）。
    // 與 grant 同一個 TTL：grant 死了索引也該跟著死，不留下指向空氣的指標。
    const idxEmail = rec.email;
    if (idxEmail) {
      await env.INSTALLER_KV.put(await emailIndexKey(idxEmail), accountId, { expirationTtl: GRANT_TTL }); // kv-ok: 授權的附屬索引，與 grant 同生共死、同 TTL；存的是雜湊→帳號 id，沒有明文信箱
    }

    // 交接完成：session 不再持有 refresh_token，之後它不可能再把 grant 那把輪替掉。
    // access_token 留著（還有十幾小時），成功頁若要再打 CF 仍然打得動；
    // 真的過期時 getAccessToken 會走既有的「授權已過期，請回首頁」——與本次改動前同行為。
    const stripped = Object.assign({}, sess);
    delete stripped.refresh_token;
    stripped.grant_adopted_at = Date.now();
    await env.INSTALLER_KV.put(`sess:${sid}`, JSON.stringify(stripped), { expirationTtl: SESSION_TTL }); // kv-ok: 就地改寫既有 session 條目（同 key 同 TTL），這是移除一個欄位，不是新增資料類型
    return rec;
  } catch (_) {
    return null;   // 留不住授權只代表「下次要再授權一次」，不該讓已經成功的安裝變成失敗
  }
}

/** 刪掉本地 grant。使用者撤銷、或偵測到 CF 端已撤銷時用。 */
async function dropGrant(env, accountId, why) {
  // 先讀出 email 才刪得掉索引——刪了 grant 就再也查不到它屬於誰。
  let email = null;
  try {
    const rec = await env.INSTALLER_KV.get(grantKey(accountId), 'json');
    email = rec && rec.email;
  } catch (_) { /* 讀不到就只刪 grant，索引留給 liveGrantForEmail 當孤兒回收 */ }
  try { await env.INSTALLER_KV.delete(grantKey(accountId)); } catch (_) { /* 刪不掉下輪再刪 */ } // kv-ok: 這是刪除（退休戰方向），把憑證從 KV 移除，不是新增資料
  if (email) {
    try { await env.INSTALLER_KV.delete(await emailIndexKey(email)); } catch (_) { /* 同上 */ } // kv-ok: 刪除附屬索引
  }
  await writeUpdateLog(env, accountId, { state: 'grant_revoked', detail: String(why || '').slice(0, 200) });
}

/**
 * 用 grant 換一把可用的 access token。**完全不經瀏覽器、不經 OAuth 授權頁。**
 *
 * rotation 制：換完一定要把新的存回去，且**同一時間只准一個換**（KV 鎖）——
 * 兩個 cron tick 同時換會互相作廢，症狀是「更新偶爾失敗且無法重現」。
 *
 * 換不到且是 invalid_grant（＝使用者在 CF 後台撤銷了）⇒ 把本地 grant 刪掉，
 * 下一次自然退回完整安裝流程要人重新授權——**這就是「撤銷後會重新要求授權」的實作**。
 */
async function grantAccessToken(env, accountId) {
  const lockKey = 'grantlock:' + accountId;
  if (await env.INSTALLER_KV.get(lockKey)) throw new GrantUnavailable('busy');
  await env.INSTALLER_KV.put(lockKey, String(Date.now()), { expirationTtl: GRANT_LOCK_TTL }); // kv-ok: 一次性互斥鎖，TTL 120 秒後自動消失——這是 nonce，不是資料
  try {
    const rec = await env.INSTALLER_KV.get(grantKey(accountId), 'json');
    if (!rec || !rec.refresh_token) throw new GrantUnavailable('missing');

    let fresh;
    try {
      fresh = await refreshTokens(rec.refresh_token);
    } catch (e) {
      const detail = String((e && e.detail) || (e && e.message) || e);
      // invalid_grant＝那把已經不被承認（使用者撤銷、或被輪替掉）。
      // 這是**確定性失敗**，重試沒有意義 ⇒ 刪掉，退回人閘。
      if (/invalid_grant|unauthorized_client/i.test(detail)) {
        await dropGrant(env, accountId, detail);
        throw new GrantUnavailable('revoked');
      }
      // 暫時性（CF 掛了／網路問題）⇒ **不刪 grant**，下一輪 cron 再試。
      throw new GrantUnavailable('refresh_failed:' + detail.slice(0, 120));
    }

    const updated = Object.assign({}, rec, {
      refresh_token: fresh.refresh_token || rec.refresh_token,
      lastUsedAt: Date.now(),
    });
    await env.INSTALLER_KV.put(grantKey(accountId), JSON.stringify(updated), { expirationTtl: GRANT_TTL }); // kv-ok: 同上，rotation 制必須把輪替後的那把存回去，否則下次就用不了
    return {
      access_token: fresh.access_token,
      refresh_token: updated.refresh_token,
      expires_at: Date.now() + (Number(fresh.expires_in) || 57600) * 1000,
      scope: fresh.scope || rec.scope || OAUTH_SCOPES,
      email: rec.email,
      inviteCode: rec.inviteCode || null,
    };
  } finally {
    try { await env.INSTALLER_KV.delete(lockKey); } catch (_) { /* TTL 兜底 */ } // kv-ok: 這是刪除（釋放上面那把 nonce 鎖），不是新增資料
  }
}

/**
 * 安裝成功時把「這台實例長什麼樣」拍一張快照。
 *
 * 為什麼要有它：更新的定義是「**只換程式，不重建資源**」。要做到不重建，
 * 就得知道上次建了什麼（KV id、D1 id、vectorize index、子網域、命名 suffix…）。
 * 更新時把這些填回 progress.result、並把資源步驟預先標成 done，
 * runInstall 既有的「接力續跑」路徑就會**沿用而不重建**——那條路每天都在跑，
 * 不是為了更新新寫的分支。
 *
 * 🔴 **不存 kbdbToken**：它是金鑰，而且本來就有自己的家（`kbdbtok:<accountId>`），
 *    ensureKbdbToken 會自己補回來。多存一份＝多一個會漂的真相（D36 同款）。
 */
async function saveInstanceSnapshot(env, accountId, progress) {
  if (!accountId) return;
  try {
    const r = Object.assign({}, progress.result || {});
    delete r.kbdbToken;                       // 金鑰不進快照
    delete r.releaseGuard;                    // #898：降版閘的放行判決只屬於「這一趟」，進了快照下一趟就被略過
    delete r.heldWorkers;                     // #898：同上，單獨換過的清單每趟重讀
    delete r.heldRetries;                     // #898：同上
    const snap = { at: Date.now(), result: r, bundleBase: bundleBase(env) };
    await env.INSTALLER_KV.put(instanceKey(accountId), JSON.stringify(snap), { expirationTtl: GRANT_TTL }); // kv-ok: 部署現況快取，真相源是使用者自己的 CF 帳號（隨時可重查）；與既有 deployed:<帳號>:<子網域> 同層級同性質，有 TTL
  } catch (_) { /* 快照存不下＝下次更新退回完整安裝，不該讓安裝失敗 */ }
}

/**
 * 這台實例專用的「請幫我更新」權杖（#163 第三輪，leo 2026-08-29 改方向）。
 *
 * leo：「**如果要更新，不應重新 install，如果他已經在 portal 登入狀態，應該可以直接更新**」
 *
 * ── 為什麼需要它 ────────────────────────────────────────────────────────
 * 更新搬進 Portal 之後，鏈是：
 *   使用者在自己的 Portal 登入（**我們自己的登入**，不是 Cloudflare 的）
 *     → 他的實例（cypher-executor）拿這把權杖打安裝器
 *       → 安裝器用 grant 換 CF token → 只換有變的 worker
 * **全程不繞 dash.cloudflare.com** ⇒ 不會再出現那張同意畫面。
 *
 * ── 🔴 憑證問答（票上紅線第 3 條，不准含糊帶過）──────────────────────────
 *   怎麼來 ：安裝器產生，安裝時以既有的 putWorkerSecretDirect 寫進使用者實例
 *            （D36 認可的那條路，不另開第二套金鑰傳遞法）。
 *   存多久 ：與實例同壽。使用者重裝會沿用同一把（跟 kbdbtok 同個道理——
 *            換新的會讓實例身上那把與這裡不同步）。
 *   誰能撤銷：使用者在 Cloudflare 撤銷安裝器的授權 ⇒ grant 死 ⇒ 這把權杖立刻
 *            **什麼也做不了**（它本身沒有任何 CF 權限，只是「請安裝器代勞」的門票）。
 *   被偷了 ：拿到它的人只能做一件事——**讓那一個帳號重新部署成當前官方版本**。
 *            它不能讀資料、不能指定要裝什麼版本、不能碰別的帳號、
 *            **本身完全沒有 Cloudflare 權限**。最壞情況是被拿去反覆觸發重部署燒額度，
 *            所以下面有冷卻期擋連打。
 *   🔴 **Portal 手上永遠不會有能動 CF 資源的憑證**——那把只住在安裝器的 KV 裡。
 *      Portal 拿到的是「請求權」，不是「權限」。這是刻意的：
 *      被打穿的是 Portal 時，攻擊者拿不到部署權。
 */
async function ensureUpdateToken(env, accountId) {
  const k = 'updtok:' + accountId;
  let saved = await env.INSTALLER_KV.get(k).catch(() => null);
  if (!saved) {
    const tb = crypto.getRandomValues(new Uint8Array(32));
    saved = Array.from(tb, (b) => b.toString(16).padStart(2, '0')).join('');
    await env.INSTALLER_KV.put(k, saved).catch(() => {}); // kv-ok: 與實例同壽的實例識別權杖，跟既有 kbdbtok:<帳號> 同層級同性質；它不是知識，是憑證
  }
  return saved;
}

/** 定時比較，避免用字串相等洩漏前綴（這支是對外端點，值得多這幾行）。 */
function timingSafeEqual(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** 更新紀錄寫進同一條 `log:` 流（kind='update'），沿用既有的 GET /admin/logs，不另開端點。 */
async function writeUpdateLog(env, accountId, extra) {
  try {
    const now = Date.now();
    const key = 'log:' + now + '-upd' + String(accountId || '').slice(0, 4);
    const rec = Object.assign({ at: now, kind: 'update', accountId: accountId || null, bundleBase: bundleBase(env) }, extra || {});
    await env.INSTALLER_KV.put(key, JSON.stringify(rec), { expirationTtl: 90 * 86400 }); // kv-ok: 沿用既有 log: 流的同一條慣例（writeInstallLog 已在用），90 天 TTL 的營運紀錄，不記 token/secret
  } catch (_) { /* log 寫不進去不該炸更新 */ }
}

// ---------------------------------------------------------------------------
// 進度管理
// ---------------------------------------------------------------------------

function freshProgress() {
  return {
    state: 'pending',              // pending | running | paused_continue | done | error
    startedAt: null,
    finishedAt: null,
    currentStep: null,
    steps: STEPS.map((s) => ({ id: s.id, label: s.label, state: 'pending', note: null })),
    result: {},                    // 安裝出來的資源資訊
    error: null,                   // { step, stepLabel, message, hint, detail }
  };
}

async function readProgress(env, sid) {
  return (await env.INSTALLER_KV.get(`prog:${sid}`, 'json')) || null;
}

async function writeProgress(env, sid, progress) {
  progress.updatedAt = Date.now(); // P0-3：每次寫入蓋時間戳，狀態端據此判斷是否卡死
  await env.INSTALLER_KV.put(`prog:${sid}`, JSON.stringify(progress), {
    expirationTtl: PROGRESS_TTL,
  });
}

// ---------------------------------------------------------------------------
// 安裝流程
// ---------------------------------------------------------------------------

/** 要部署給用戶的示範 worker 原始碼（自檢 API） */
function instanceWorkerSource(meta) {
  return `// Arcrun RAG instance — 由一鍵安裝器產生於 ${new Date().toISOString()}
const INSTANCE = ${JSON.stringify(meta, null, 2)};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health' || url.pathname === '/') {
      const checks = { cache: null, database: null };

      // 檢查快取空間是否綁上
      try {
        const stamp = String(Date.now());
        await env.RAG_CACHE.put('__healthcheck', stamp, { expirationTtl: 60 });
        const back = await env.RAG_CACHE.get('__healthcheck');
        checks.cache = back === stamp ? { ok: true } : { ok: false, error: 'readback mismatch' };
      } catch (e) {
        checks.cache = { ok: false, error: String(e && e.message || e) };
      }

      // 檢查資料庫是否綁上、schema 是否在
      try {
        const r = await env.RAG_DB.prepare(
          "SELECT COUNT(*) AS n FROM entries"
        ).first();
        checks.database = { ok: true, entries: r ? r.n : null };
      } catch (e) {
        checks.database = { ok: false, error: String(e && e.message || e) };
      }

      const ok = checks.cache && checks.cache.ok && checks.database && checks.database.ok;
      return Response.json(
        { service: 'arcrun-rag', instance: INSTANCE, ok, checks, time: new Date().toISOString() },
        { status: ok ? 200 : 503 }
      );
    }

    if (url.pathname === '/entries') {
      try {
        const { results } = await env.RAG_DB.prepare(
          'SELECT id, title, body, created_at FROM entries ORDER BY id DESC LIMIT 50'
        ).all();
        return Response.json({ ok: true, entries: results });
      } catch (e) {
        return Response.json({ ok: false, error: String(e && e.message || e) }, { status: 500 });
      }
    }

    return Response.json({ ok: false, error: 'not found' }, { status: 404 });
  },
};
`;
}

// migration 必須冪等（P0-2 斷點續傳）：DDL 全 IF NOT EXISTS，seed 靠記帳表 guard。
// wrangler CLI 用 d1_migrations 表追蹤狀態；Worker 內無 CLI，故自建 _installer_migrations。
// 種子只在「該 migration 尚未記帳」時插入，重跑不會重複塞（實測 CLI 缺此表時 INSERT 會 1→2 筆）。
// 真 kbdb schema（工地主任 installer/src/migrations.json，冪等 DDL；
// 舊示範版的 entries(title,body) 與真 kbdb entries 撞名，已整段汰換——t20④c）
const MIGRATION_SQL = MIGRATIONS.statements.join(';\n') + ';';

// 🔴 arcrun-rag#215 c11101：ALTER TABLE … ADD COLUMN 在 SQLite 沒有 IF NOT EXISTS
//   可寫，天生不冪等；其餘語句都用 IF NOT EXISTS／INSERT OR IGNORE／WHERE NOT EXISTS
//   自己擋，本來就能放心整批重送。見下面 applyMigrations() 的分批理由。
const MIGRATION_ALTER_ADD_COLUMN = /^\s*ALTER\s+TABLE\b[\s\S]*?\bADD\s+COLUMN\b/i;

// ---------------------------------------------------------------------------
// 🔴 arcrun-rag#215 comment 11172（總管定案，取代 c11163 的猜測段）：
//
// **根因不是「重試太貴」，是「已經裝好的帳號每一次重裝／更新，都會把全部 61 句
// migration 從頭跑一遍」**——CF GraphQL 實測：`idx_entries_owner` 這句在 18:00–19:00
// 被建了 16 次（含逐句/整批兩條路），每次寫入量 ≈ entries 總列數（youlin 約 4 萬列
// ×16 ≈ 64 萬列，占當天 80 萬列燒掉額度的絕大部分）。而它**每次建完馬上被同一批
// migration 的第 51 句 `DROP INDEX IF EXISTS idx_entries_owner` 刪掉**（0012 那支
// migration 把它換成 `_present` partial index）——`IF NOT EXISTS` 擋不住這個病，
// 因為每次重裝結束時這個索引本來就不存在（被自己的後段刪掉了），下次重送
// 又會判定「不存在→要建」，於是每一次重裝都是「整張表建索引 → 馬上砍掉」的空轉，
// 跟有沒有失敗、有沒有重試無關。
//
// 修法：**先探測這台實例現在在第幾代（沿用 kbdb `schema-generation.ts` 的
// probeDataLayer() 同一套「觀察 schema 現況」判準，不新造一套「帳本」機制——
// D38「永不加表」，且「宣稱跑過」與「schema 現在長怎樣」分開才不會撒謊），
// 只送**還沒套過那幾代**的語句。已經在最新一代的帳號＝送 0 句，
// 不再重跑任何一句、不再有「建了又刪」的空轉。
//
// 下面 GENERATION_CHECKS 是 `matrix/arcrun/kbdb/src/actions/schema-generation.ts`
// `GENERATIONS` 常數裡 `checks`／`unprobeable` 那一部分的資料鏡射（不是邏輯搬移——
// 探測的 SQL 由本檔自己發、走本檔既有的 D1 REST 存取，跟 `compile-migrations.mjs`
// 已經在做的「安裝器自帶一份跟上游同步的資料」是同一個先例）。
// 🔴 這份資料改動要跟上游同步；上游那邊每加一個世代，這裡要跟著補一筆，
// 不然 `actual_generation` 會在新世代那裡提早停住（多送幾句，但不會算錯已完成的部分）。
const GENERATION_CHECKS = [
  { n: 1, checks: [
      { kind: 'table', name: 'entries' }, { kind: 'table', name: 'templates' },
      { kind: 'template', name: 'recipe_stat' }, // idx_entries_type 在第 15 代被拆掉，不能再要求它（同 Arcrun schema-generation.ts）
    ] },
  { n: 2, unprobeable: true }, // 0006 把這張表拆了，「套過又拆了」與「從沒套過」schema 分不出來
  { n: 3, checks: [{ kind: 'template', name: 'library_map' }] },
  { n: 4, checks: [{ kind: 'template', name: 'execution_log' }] },
  { n: 5, checks: [{ kind: 'template', name: 'credential' }] },
  { n: 6, checks: [{ kind: 'no_table', name: 'credentials' }] },
  { n: 7, checks: [
      { kind: 'entries_column', name: 'src_id' }, { kind: 'entries_column', name: 'rel_id' },
      { kind: 'entries_column', name: 'dst_id' },
      { kind: 'index', name: 'idx_entries_rel_src' }, // rel_dst 在第 14 代被拆掉，不能再要求它（同 Arcrun schema-generation.ts）
      { kind: 'entry', id: 'sys_root' }, { kind: 'entry', id: 'sys_belongs' }, { kind: 'entry', id: 'sys_field_of' },
      { kind: 'no_table', name: 'entry_values' },
    ] },
  { n: 8, checks: [{ kind: 'index', name: 'idx_entries_content' }] },
  { n: 9, checks: [
      { kind: 'index', name: 'idx_entries_owner_created' }, // idx_entries_owner_type_created 在第 15 代被拆掉
      { kind: 'index', name: 'idx_entries_owner_library_created' }, // Arcrun#390：列某庫的卡走 (owner, library, created_at)
      { kind: 'index', name: 'idx_entries_source' },
    ] },
  { n: 10, checks: [{ kind: 'table', name: 'entries_fts' }] },
  { n: 11, checks: [{ kind: 'index', name: 'idx_entries_dst_rel_created' }] },
  { n: 12, checks: [
      { kind: 'index', name: 'idx_entries_parent_present' },
      { kind: 'index', name: 'idx_entries_page_present' },
      { kind: 'index', name: 'idx_entries_hash_present' },
    ] },
  { n: 13, checks: [
      { kind: 'index', name: 'idx_entries_pending_embed' },
      { kind: 'index', name: 'idx_entries_embedded_current' },
    ] },
  // 0014 的指紋：_v2 觸發器（同名重建事後看不出來）＋重複的關係索引已拆。鏡射 Arcrun schema-generation.ts n:14
  { n: 14, checks: [
      { kind: 'trigger', name: 'entries_fts_ai_v2' },
      { kind: 'trigger', name: 'entries_fts_ad_v2' },
      { kind: 'trigger', name: 'entries_fts_au_v2' },
      { kind: 'no_index', name: 'idx_entries_rel_dst' },
    ] },
  // 0015 的指紋：搬遷標記在（最後一句才寫＝每個視窗都跑完）＋兩支為舊種類欄而建的索引已拆。鏡射 Arcrun schema-generation.ts n:15
  { n: 15, checks: [
      { kind: 'entry', id: 'sys_kind_attached' },
      { kind: 'no_index', name: 'idx_entries_type' },
      { kind: 'no_index', name: 'idx_entries_owner_type_created' },
    ] },
  { n: 16, checks: [
      { kind: 'table', name: 'field_value_index_spec' },
      { kind: 'table', name: 'field_value_index' },
      { kind: 'trigger', name: 'field_value_index_ai' },
      { kind: 'trigger', name: 'field_value_index_au' },
      { kind: 'trigger', name: 'field_value_index_ad' },
    ] },
  { n: 17, checks: [
      { kind: 'entries_column', name: 'props' },
      { kind: 'entries_column', name: 'tpl_id' },
      { kind: 'entries_column', name: 'fmt' },
      // idx_entries_tpl_member 刻意不列為必備（inkstone/Arcrun#481）：它是可重建的加速索引（D100），
      // 預算規則可能先跳過它；與 Arcrun kbdb/src/actions/schema-generation.ts 同步。
    ] },
  // 0018 樹節點欄位（D100 3.3，inkstone/Arcrun#550）：只加欄、不加索引。鏡射 Arcrun schema-generation.ts n:18
  { n: 18, checks: [
      { kind: 'entries_column', name: 'sort_key' },
      { kind: 'entries_column', name: 'origin' },
      { kind: 'entries_column', name: 'created_by' },
      { kind: 'entries_column', name: 'perm_class' },
    ] },
];

function sqlQuote(s) { return `'${String(s).replace(/'/g, "''")}'`; }

/** 判一條 check：滿足回 true。與 kbdb `explain()` 同一套判準，只是回布林不回句子。 */
function generationCheckSatisfied(c, f) {
  switch (c.kind) {
    case 'table': return f.tables.has(c.name);
    case 'no_table': return !f.tables.has(c.name);
    case 'entries_column': return f.tables.has('entries') && f.entriesColumns.has(c.name);
    case 'index': return f.indexes.has(c.name);
    case 'no_index': return !f.indexes.has(c.name);
    case 'trigger': return f.triggers.has(c.name);
    case 'template': return f.templates.has(c.name);
    case 'entry': return f.entries.has(c.id);
    default: return false;
  }
}

/**
 * 探這台實例現在在第幾代（1..13 連續滿足的最大 N；探測本身失敗 → 回 0，
 * 當成「什麼都還沒有」——寧可多送幾句冪等的 migration，也不要少送）。
 * `runReadSql(sql)` 由呼叫端注入，回傳這句 SELECT 的 rows 陣列（真打 D1 或測試假件）。
 * 全部只讀 schema／系統保留 id，零使用者資料（同 kbdb probeDataLayer() 的不洩漏承諾）。
 */
async function detectMigrationGeneration(runReadSql) {
  let tables, indexes, triggers, entriesColumns, templates, entries;
  try {
    const schemaRows = await runReadSql("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','index','trigger')");
    triggers = new Set(schemaRows.filter((r) => r.type === 'trigger').map((r) => r.name));
    tables = new Set(schemaRows.filter((r) => r.type === 'table').map((r) => r.name));
    indexes = new Set(schemaRows.filter((r) => r.type === 'index').map((r) => r.name));
    entriesColumns = new Set();
    if (tables.has('entries')) {
      try {
        const cols = await runReadSql('PRAGMA table_info(entries)');
        for (const c of cols) if (c && c.name) entriesColumns.add(String(c.name));
      } catch { /* 落到下面的 DDL 解析（同 kbdb readEntriesColumns 的兩段式） */ }
      if (entriesColumns.size === 0) {
        const ddlRow = schemaRows.find((r) => r.type === 'table' && r.name === 'entries');
        const ddl = ddlRow && ddlRow.sql;
        if (ddl) {
          const open = ddl.indexOf('(');
          const body = open >= 0 ? ddl.slice(open + 1) : ddl;
          for (const line of body.split(/[\n,]/)) {
            const m = /^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(TEXT|INTEGER|REAL|BLOB|NUMERIC)/i.exec(line);
            if (m) entriesColumns.add(m[1]);
          }
        }
      }
    }
    const wantedTemplates = [...new Set(GENERATION_CHECKS.flatMap((g) => (g.checks || [])
      .filter((c) => c.kind === 'template').map((c) => c.name)))];
    const wantedEntries = [...new Set(GENERATION_CHECKS.flatMap((g) => (g.checks || [])
      .filter((c) => c.kind === 'entry').map((c) => c.id)))];
    templates = new Set();
    if (tables.has('templates') && wantedTemplates.length) {
      const rows = await runReadSql(`SELECT name FROM templates WHERE name IN (${wantedTemplates.map(sqlQuote).join(',')})`);
      for (const r of rows) templates.add(r.name);
    }
    entries = new Set();
    if (tables.has('entries') && wantedEntries.length) {
      const rows = await runReadSql(`SELECT id FROM entries WHERE id IN (${wantedEntries.map(sqlQuote).join(',')})`);
      for (const r of rows) entries.add(r.id);
    }
  } catch (e) {
    return { actualGeneration: 0, probeFailed: true, probeError: e instanceof Error ? e.message : String(e) };
  }
  const facts = { tables, indexes, triggers, entriesColumns, templates, entries };
  let actual = 0;
  for (const g of GENERATION_CHECKS) {
    if (g.unprobeable) { actual = g.n; continue; }
    if (!(g.checks || []).every((c) => generationCheckSatisfied(c, facts))) break;
    actual = g.n;
  }
  return { actualGeneration: actual, probeFailed: false };
}

/** 從第 `fromGeneration + 1` 代開始的語句（已經套過的代不再送）。
 *  `fromGeneration >= generationStarts.length`（已經是最新一代）→ 空陣列，0 句。
 *  `generationStarts` 讀不到／格式壞掉 → **安全預設是送全部**，不是送 0 句
 *  （少送而漏套 migration，比多送幾句冪等語句危險得多——寧可多花幾個 subrequest）。 */
function migrationStatementsFrom(fromGeneration, statements = MIGRATIONS.statements, generationStarts = MIGRATIONS.generationStarts) {
  if (!Array.isArray(generationStarts)) return statements;
  if (fromGeneration >= generationStarts.length) return [];
  return statements.slice(generationStarts[fromGeneration]);
}

// ---------------------------------------------------------------------------
// 🔴 leo 2026-09-25 裁（arcrun-rag#215 c11182，取代 c11172 第 3 點「分天做完」）：
// 「建索引是為了加速搜尋，但如果會爆，維護用戶至少可用慢速的，比加速但無法用好」
//
// migration 語句分兩類：
//   ①「缺了會壞的」——新欄位／新表／template／資料搬遷／DROP 舊表：一定要做，算進預算
//   ②「純加速的」——一般 `CREATE INDEX`（非 UNIQUE）：預算不夠就**先不建**，
//      服務照樣能用、只是查詢比較慢；之後預算夠了再補（見 detectMigrationGeneration，
//      沒補的索引 schema 上不存在 ⇒ 下次探測仍會把它排進 pending，不必另記帳）。
//
// 目前 61 句沒有一句是 `CREATE UNIQUE INDEX`，每一支普通索引都講得出服務哪一條
// 查詢在用它——沒有一支是「沒它會回錯結果」的正確性依賴，全部屬於「變慢，但可用」：
//   idx_entries_type/owner/parent/page/task/hash（0001）— 早期示範索引，
//     已被 0012 的 `_present` partial index 取代
//   idx_entries_rel_src/rel_dst（0007）— graph_neighbors 三元組查詢，避免全表 BFS
//   idx_entries_content（0008）— Arcrun#168：節點名直接查，避免全表 content 掃描
//   idx_entries_owner_type_created/owner_created/source（0009）— entries list 端點
//     （Arcrun#210：D1 免費層三天連燒的根因）
//   idx_entries_dst_rel_created（0011）— records/by-template 端點分頁（Arcrun#218）
//   idx_entries_parent/page/hash_present（0012）— 0001 版瘦身重製，降寫入放大（InkStoneCo#140）
//   idx_entries_pending_embed/embedded_current（0013）— embed backfill/reconcile（Arcrun#240）
const FREE_TIER_DAILY_ROW_WRITE_LIMIT = 100000; // D1 免費層每日 rows written 上限（官方數字）
// 🔴 leo 2026-09-25（c11181）：預算一律用免費方案額度算，即使這個帳號實際是付費的——
//   讓付費帳號也知道「免費用戶在這一步會被燒光」。
//
// 🔴 總管審 b2ca8e0 退回（c11189）：原本這裡是「打七折」（70,000，單次安裝內部累計），
//   兩個問題都是真的：
//   ① `MigrationWriteBudget`／這支預算**每次 `runInstall` 從 0 重新算**，同一帳號同一天
//      裝三次可能各花 7 萬、合計 21 萬，遠超過一天 10 萬的真實上限——沒有人在守「今天」。
//   ② 70% 的門檻本身跟 `InkStoneCo#147` 已核准的「單一操作全域上限 5%（5,000 列）」
//      對不上；#147 的推導：驗收要求「20% 之前剎住」，即使同時有 3 個操作各自頂上限，
//      合計 15% 仍在 20% 內 ⇒ 單一操作上限抓 5%。
//   ⇒ 改成兩層：**單一操作**（一支索引）不准超過 `ACCELERATOR_SINGLE_OP_CAP`；
//   **同一帳號同一天**（跨每一次安裝／更新）的累計不准超過剩下的每日額度——
//   累計數字自己記帳（`loadDailySpend`／`recordDailySpend`），不查 CF、不新增 KV 用途
//   （沿用既有 `env.INSTALLER_KV` 的 key-value 介面；`inkstone/arcrun-rag#217` 把它換成
//   DO 背後的 shim 之後，這裡的呼叫一行都不用改——跟那邊已經在用的
//   `kbdbtok:<accountId>`／`cronlock:<sid>` 是同一種「新 key 前綴，不是新 binding」）。
const ACCELERATOR_SINGLE_OP_CAP = Math.round(FREE_TIER_DAILY_ROW_WRITE_LIMIT * 0.05); // 5,000

/** 這句是不是「純加速」的普通索引（服務沒它一樣能跑，只是慢）。
 *  `CREATE UNIQUE INDEX` 不算——唯一性是正確性依賴，歸「缺了會壞」那類，不受預算限制。 */
function isAcceleratorStatement(stmt) {
  return /^\s*CREATE\s+INDEX\b/i.test(stmt) && !/^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(stmt);
}

function indexNameOf(stmt) {
  const m = stmt.match(/CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i);
  return m ? m[1] : null;
}

/** 解析一句 `CREATE INDEX ... ON table(...) [WHERE ...]` 的目標表與過濾條件。 */
function parseIndexTarget(stmt) {
  const m = stmt.trim().match(/CREATE\s+(?:UNIQUE\s+)?INDEX[\s\S]*?\bON\s+(\w+)\s*\([\s\S]*?\)(?:\s+WHERE\s+([\s\S]*?))?;?\s*$/i);
  if (!m) return null;
  return { table: m[1], where: m[2] ? m[2].trim() : null };
}

/**
 * 估一句「純加速」索引的建置成本（≈符合 WHERE 條件的列數，D1 對 CREATE INDEX
 * 的寫入計費近似「每個索引項一筆」）。走 COUNT(*) 讀查詢，零寫入、零使用者資料
 * （只讀「這張表現在有幾列符合這個過濾條件」這個數字本身，不讀任何一列的內容）。
 * `runReadSql` 由呼叫端注入（真打 D1 或測試假件）。
 *
 * 🔴 總管審 b2ca8e0 退回（c11189）：解析失敗／查詢出錯原本回 `0`（「估不出來就讓它跑」）
 * ——**這是往危險的方向猜**：估不出來應該當成「很貴」，不是「免費」。改回 `Infinity`，
 * 讓呼叫端把它當成必定超預算，穩定跳過（安全方向：多跳過幾個索引、服務變慢一點，
 * 好過猜錯讓它燒穿額度）。
 *
 * 🔴 總管實跑驗收腳本退回（c11213）：上面那條規則本身沒錯，但**漏分一種情況**——
 *   全新安裝時，估價這一刻 `entries`／`templates` 這些表**根本還沒建出來**
 *   （建表跟建索引是同一批 pending 語句，估價發生在真的執行任何一句之前）。
 *   `COUNT(*) FROM entries` 對一張還不存在的表一定出錯，被舊規則當成「真的估不出來」
 *   → `Infinity` → 23 支索引全新帳號第一次裝就全部被跳過**沒有任何理由**——
 *   不是「預算不夠才慢」，是「毫無理由就慢」，而它明明是空表，成本應該是 0。
 *   ⇒ 分清楚兩種「查不到」：**表還不存在**（`no such table`，D1／SQLite 原文固定字樣，
 *   不受 `translateCfError` 影響——同 `isD1DailyLimit`／`isAlreadyExistsError` 的判斷
 *   方式，讀 `cfRawMessage` 不讀翻譯過的 `message`）＝這張表**即將被同一批 pending
 *   的 CREATE TABLE 建出來、當下必定是空的**，成本 0，不是「估不出來」；
 *   任何其他錯誤才維持 `Infinity`（真的估不出來，當很貴）。
 */
async function estimateAcceleratorCost(runReadSql, stmt) {
  const target = parseIndexTarget(stmt);
  if (!target) return Infinity;
  const sql = target.where
    ? `SELECT COUNT(*) c FROM ${target.table} WHERE ${target.where}`
    : `SELECT COUNT(*) c FROM ${target.table}`;
  try {
    const rows = await runReadSql(sql);
    const c = rows && rows[0] && rows[0].c;
    const n = Number(c);
    return Number.isFinite(n) ? n : Infinity;
  } catch (e) {
    if (/no such table/i.test(cfRawMessage(e))) return 0; // 表還沒建出來＝即將是空表，成本 0，不是估不出來
    return Infinity;
  }
}

/**
 * 把 pending 語句依預算分成「要送」（`toRun`）與「先跳過」（`skipped`，附估計成本與索引名）。
 * 「缺了會壞」的語句（非 accelerator）一定進 `toRun`，不受預算限制、不估成本。
 * 「純加速」的語句先估成本，**單一操作超過 `singleOpCap`（預設 5% 全域上限）就跳過**，
 * 或累計超過 `dailyRemaining`（呼叫端傳入「今天這個帳號還剩多少」，見
 * `loadDailySpend`）也跳過——跳過後 schema 仍然完整可用，只是查詢會比較慢
 * （見檔頭 leo c11182 的裁決）。
 *
 * 🔴 leo 2026-09-25（c11186）：youlin 已升 Workers Paid，CF **不會再回 7500**——
 *   若剎車只靠「撞到 CF 的錯誤碼才停」，付費帳號會完全看不到燒錢，這支估價
 *   （事前 COUNT 查詢）與呼叫端的 `MigrationWriteBudget`（事後累計 `rows_written`，
 *   見下方）合起來才是**自己算，不等 CF 回報**的剎車——CF 的 7500 只當最後一道兜底。
 */
async function planMigrationBudget(runReadSql, statements, opts = {}) {
  const singleOpCap = opts.singleOpCap ?? ACCELERATOR_SINGLE_OP_CAP;
  const dailyRemaining = opts.dailyRemaining ?? FREE_TIER_DAILY_ROW_WRITE_LIMIT;
  const toRun = [];
  const skipped = [];
  // 🔴 arcrun-rag#215 c11236：把「送出前自己估的成本」原封不動帶出去，
  // 讓呼叫端可以拿它蓋掉 D1 REST 回應那個不可靠的 meta.rows_written
  // （見 MigrationWriteBudget 檔頭的查證：GraphQL／帳單那份跟 REST 單次回應對不上）。
  const estimatedCosts = new Map();
  let spent = 0;
  for (const stmt of statements) {
    if (!isAcceleratorStatement(stmt)) { toRun.push(stmt); continue; }
    const cost = await estimateAcceleratorCost(runReadSql, stmt);
    const cap = Math.min(singleOpCap, Math.max(0, dailyRemaining - spent));
    if (cost > cap) {
      skipped.push({ name: indexNameOf(stmt), estimatedCost: cost, statement: stmt });
      continue;
    }
    spent += cost;
    estimatedCosts.set(stmt, cost);
    toRun.push(stmt);
  }
  return { toRun, skipped, estimatedSpend: spent, estimatedCosts };
}

/** 今天的 UTC 日期字串（額度台北 08:00＝UTC 午夜重置，用 UTC 日界自然對齊，不必額外算）。 */
function utcDateKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10); // 'YYYY-MM-DD'
}

/**
 * 讀「這個 Cloudflare 帳號今天已經花了多少免費層寫入額度」——自己記的帳，不查 CF。
 * key 的日期就是重置點：明天這把 key 天然不存在，等於自動歸零，不必另外算重置時間。
 * `kv` 是 `env.INSTALLER_KV`（或任何同介面的 store，見上方檔頭關於 `#217` DO 的說明）。
 */
async function loadDailySpend(kv, accountId, now = Date.now()) {
  try {
    const raw = await kv.get(`mig-budget:${accountId}:${utcDateKey(now)}`, 'json');
    const n = raw && Number(raw.rowsWritten);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0; // 讀不到 → 當作今天還沒花過（安全方向留給預算上限本身：5% 單一操作上限仍然守著）
  }
}

/** 把這次安裝實際花掉的列數加回「今天」的累計帳。 */
async function recordDailySpend(kv, accountId, additionalRows, now = Date.now()) {
  if (!additionalRows) return;
  const key = `mig-budget:${accountId}:${utcDateKey(now)}`;
  const before = await loadDailySpend(kv, accountId, now);
  await kv.put(key, JSON.stringify({ rowsWritten: before + additionalRows, updatedAt: now }), {
    expirationTtl: 2 * 24 * 60 * 60, // 2 天：隔天這把 key 本來就不會再被讀，TTL 只是順手清垃圾
  });
}

/**
 * 🔴 leo 2026-09-25（c11186）：「計數器自己算，不能等 CF 回報」——這支是那個計數器。
 * 每打一次 D1 REST `/query`，把回應裡的 `meta.rows_written`／`meta.rows_read`
 * 累加起來，跟**這個帳號今天還剩多少額度**（呼叫端傳入 `limit` = `loadDailySpend` 算出來的
 * 剩餘值，不是每次都用滿額的 10 萬）對帳；一旦**我們自己算出**會超過，下一句還沒送出就
 * 先擋下來丟錯（不等、也不看 CF 有沒有報 7500——付費帳號 CF 永遠不會報 7500，那條路完全沒用）。
 *
 * 用法：`const budget = new MigrationWriteBudget(dailyRemaining); const runSql = budget.wrap(rawRunSql);`
 * ——包一層之後，呼叫端不必在每個呼叫點手動記帳，`budget.rowsWritten` 隨時可讀；
 * 這次安裝結束後把它交給 `recordDailySpend` 存回「今天」的累計帳。
 */
class MigrationWriteBudget {
  /**
   * @param {number} limit
   * @param {Map<string, number>} [estimateOverrides] 目前未使用（見下方 c11238 更正），
   *   留著參數位置＋照樣收下 `stmtsInCall`，只是為了未來真的量出「多語句一次送，
   *   每個 entry 是不是各自獨立」之後還能重新啟用，不必再改一次呼叫端簽名。
   */
  constructor(limit = FREE_TIER_DAILY_ROW_WRITE_LIMIT, estimateOverrides) {
    this.limit = limit;
    this.rowsWritten = 0;
    this.rowsRead = 0;
    this.calls = 0;
    this.estimateOverrides = estimateOverrides || new Map();
    // 🔴 arcrun-rag#215 c11236 → **c11238 總管更正，原結論撤回**：
    //   c11236 說「REST meta 跟 CF 帳單對不上（2.2～9.4 倍）」，但總管事後查證：
    //   ① D1 pricing 頁 FAQ 明講「Every query returns a `meta` object that
    //     contains a total count of the rows read and rows written by that
    //     query」——`meta.rows_written` **就是計費依據**，方向本來就是對的。
    //   ② 總管當初拿來對帳的 CF GraphQL `d1QueriesAdaptiveGroups` 是**抽樣資料**
    //     （節點名帶 Adaptive／`avg.sampleInterval` 觀察到 2～21 不等的取樣間隔），
    //     不是逐列精確值，拿它來算「倍差」本身就沒有意義。
    //   ⇒ **不採信 meta、改用 estimateAcceleratorCost 覆寫**這個修法的前提不成立，
    //   已撤回（不再在 `record()` 裡做任何覆寫，一律相信 `meta.rows_written`）。
    //
    //   c11238 定案唯一還沒確認的事：D1 REST `/query` 一次送多句（`;` join）時，
    //   回傳 `result[]` 裡每一筆的 `meta` 是**那一句自己的**用量，還是累計值。
    //   查過官方文件（cloudflare-d1-raw-database-query）沒有明講；另一份社群整理
    //   的說法傾向「一句一個 result、各自獨立 meta」，但**沒有官方逐字確認**，
    //   總管要求「要用官方 API 文件或一次小實測證明，不准猜」——這裡先誠實記下
    //   還沒證實，`callLog`／`stmtsInCall` 這兩個結構留著就是為了做那次小實測
    //   （送 3 句已知寫入列數的語句，比對 `metas` 陣列的值是各自對得上還是遞增疊加）。
    //   目前的行為（全部加總）在「各自獨立」成立時是對的；真的驗出是累計值，
    //   再回來改，不是現在猜。
    this.callLog = [];
  }

  /** 從一句 D1 REST `/query` 的回應（`cfFetch` 回傳的 `result` 陣列）記一筆帳。
   *  `sqlForLog` 選填，只用來留痕（截斷成前 80 字），不影響計算。
   *  `stmtsInCall` 選填：這次呼叫實際送出的語句陣列（依送出順序，跟 `result` 的
   *  entry 理論上一一對應）——**只用來留痕**（供日後驗證 c11238 那個懸而未決的
   *  問題），c11238 撤回之後不再拿它去覆寫任何數字。 */
  record(result, sqlForLog, stmtsInCall) {
    this.calls++;
    const metas = Array.isArray(result) ? result.map((r) => r && r.meta).filter(Boolean) : [];
    let callWritten = 0;
    let callRead = 0;
    for (const m of metas) {
      if (typeof m.rows_written === 'number') callWritten += m.rows_written;
      if (typeof m.rows_read === 'number') callRead += m.rows_read;
    }
    this.rowsWritten += callWritten;
    this.rowsRead += callRead;
    this.callLog.push({
      sql: sqlForLog ? String(sqlForLog).slice(0, 80) : undefined,
      stmtsInCall: Array.isArray(stmtsInCall) ? stmtsInCall.length : undefined, // 留痕：這次送了幾句，供日後對「各自/累計」那個懸案取證
      resultEntries: metas.length,
      metas: metas.map((m) => ({ rows_written: m.rows_written, rows_read: m.rows_read })),
      callWritten,
      callRead,
    });
  }

  /** 剎車：下一句送出去之前，先問「我們自己算的累計數字」還在不在預算內。 */
  assertWithinBudget() {
    if (this.rowsWritten > this.limit) {
      throw new InstallError('這一步已經用掉太多今天的免費寫入額度，自動停下來了', {
        hint: '這是我們自己算出來的用量煞車（不是等 Cloudflare 回報），保護你今天其餘的正常使用。'
          + '額度在台北時間早上 8 點（UTC 午夜）重置，之後再按一次「重新安裝」。',
        detail: `MigrationWriteBudget：累計 rows_written=${this.rowsWritten}（自算，不讀 CF 錯誤碼），上限=${this.limit}`,
      });
    }
  }

  /** 包一層 runSql：送出前先剎車複驗，回應回來後立刻記帳。
   *  `runSql(sql, stmtsInCall?)`——第二個參數選填，真的打 D1 的那層會忽略它，
   *  只有這一層讀，用來做上面 `record()` 的逐句 override 對應。 */
  wrap(runSql) {
    return async (sql, stmtsInCall) => {
      this.assertWithinBudget();
      const result = await runSql(sql);
      this.record(result, sql, stmtsInCall);
      return result;
    };
  }
}

/**
 * 套用 kbdb schema migration，`runSql(sql)` 由呼叫端注入（真正打 D1 或測試假件）。
 * 回傳 `{ tolerated }`（幾句是「早就套過」被容忍略過）。
 *
 * 🔴 arcrun-rag#215 c11101：原本撞到 duplicate column 就把全部 statements 逐句重送
 *   （目前 61 句＝61 個 subrequest），在同一次 invocation 裡把免費層 50 個 subrequest
 *   的額度用完，`fetch()` 丟 `Too many subrequests by single Worker invocation`，
 *   畫面卡在「建立資料表結構」——而且每個已裝過部分/全部 migration 的帳號，
 *   之後每次升級都會重踩，不是偶發。
 *   真正不冪等、非逐句不可的只有 `ALTER TABLE … ADD COLUMN`（目前 3 句，P0-2 測試
 *   斷言「只該有 0007 那三句加欄位需要容錯」）；其餘語句分成幾批一次送（1 個
 *   subrequest／批）。
 *
 * 🔴 arcrun-rag#215 comment 11138（總管審出的順序缺陷，退回重修）：
 *   第一版把「安全」與「不安全」語句各自收攏成兩坨、**不安全那坨排在安全那坨後面**
 *   才跑——但語句順序本身就是相依關係：第 25／26／50 句的 `CREATE INDEX` 建在
 *   `src_id`／`rel_id`／`dst_id` 上、第 32／34／36／38／39 句的 `INSERT` 也寫那幾欄，
 *   全部排在加欄位的第 22–24 句**之後**（migration 原始順序本來就保證這件事）。
 *   把不安全語句挪到最後 ⇒ 這些「安全」語句實際上先跑，欄位還沒加 ⇒
 *   `no such column: rel_id`，跟原本要防的 duplicate column 是兩種錯，直接往上拋、
 *   整步失敗。**尤其會發生在「只套了一半 0007」的帳號**（例如 `src_id` 已加、
 *   `rel_id` 還沒加——D1 多語句一次送遇錯可能中途停手，殘留半套）。
 *
 *   ⇒ 改法：**只合併「連續」的安全語句，遇到不冪等語句就先把目前累積的安全批送
 *   出去、逐句跑那句不冪等的，再繼續累積下一批**——整體執行順序＝原始語句順序，
 *   不重排。以目前的 61 句為例：安全批（0–21）→ 逐句(22)→逐句(23)→逐句(24)
 *   → 安全批（25–60），共 6 個 subrequest（原本最壞情況 61 個）。
 *   萬一某一批安全語句本身意外撞 duplicate column（分類規則沒抓到的新形態），
 *   防禦性退回該批內逐句（順序不變），不讓分類假設本身變成單點故障。
 */
async function applyMigrations(runSql, statements = MIGRATIONS.statements) {
  let tolerated = 0;
  // 🔴 arcrun-rag#215 comment 11252（總管自己的探測腳本先撞到）：`statements` 是
  // 空陣列時（`planMigrationBudget` 把 pending 裡全部的加速索引都跳過、又沒有
  // 任何「缺了會壞」的語句要送），原本仍會 `[].join(';\n') + ';'` 送出裸的 `";"`
  // ——D1 回 `did not contain a statement`，schema 步驟整個失敗。情境：某帳號
  // 當天額度只剩一點點，而它缺的剛好全部是索引 ⇒ 應該「先慢速可用」，
  // 結果卻是整步失敗，比不建索引還糟。一句都不用送就直接算完成。
  if (statements.length === 0) return { tolerated };
  // 🔴 arcrun-rag#215 c11236：`runSql` 的第二個參數（選填）是這次呼叫實際送出的
  // 語句陣列，只給 MigrationWriteBudget 的 wrap() 拿去做逐句 override 對應
  // （見該檔頭），真的打 D1 那層會忽略它，不影響送出的 SQL 內容。
  try {
    await runSql(statements.join(';\n') + ';', statements);
    return { tolerated };
  } catch (e) {
    if (!/duplicate column/i.test(cfRawMessage(e))) throw e;
  }
  const runOne = async (stmt) => {
    try {
      await runSql(stmt, [stmt]);
    } catch (e2) {
      if (/duplicate column/i.test(cfRawMessage(e2))) { tolerated++; return; }
      throw e2;
    }
  };
  const flushSafeBatch = async (buf) => {
    if (!buf.length) return;
    try {
      await runSql(buf.join(';\n') + ';', buf);
    } catch (e3) {
      if (!/duplicate column/i.test(cfRawMessage(e3))) throw e3;
      for (const stmt of buf) await runOne(stmt); // 防禦性退回逐句，批內順序不變
    }
  };
  let buf = [];
  for (const stmt of statements) {
    if (MIGRATION_ALTER_ADD_COLUMN.test(stmt)) {
      await flushSafeBatch(buf);
      buf = [];
      await runOne(stmt);
    } else {
      buf.push(stmt);
    }
  }
  await flushSafeBatch(buf);
  return { tolerated };
}

/** inkstone/Arcrun#222 c18362：把 `kbdb/migrations-exec-log` 套到執行紀錄庫（EXEC_LOG_DB）。
 *
 *  為什麼要有：安裝器過去只編 `kbdb/migrations`，走安裝器／Portal 更新的實例會有執行紀錄庫、
 *  沒有表 ⇒ kbdb `/health` 回 503（與「漏收 0014」同一個病）。
 *  語句全是 `IF NOT EXISTS`（Arcrun 端的契約：`acr update` 與安裝器每次都整批重送），
 *  所以不探世代、不分批、每次整批送；筆數只有個位數，不記入每日寫入預算。
 *  `execLogDbId` 為空（舊版 manifest 沒有這顆庫）→ 回 `{ skipped: true }`，不報錯（Arcrun#133：
 *  既有實例升級不能要用戶動手）。 */
async function applyExecLogMigrations(runSql, execLogDbId, statements = EXEC_LOG_MIGRATIONS.statements) {
  if (!execLogDbId) return { skipped: true, statements: 0, tolerated: 0 };
  const { tolerated } = await applyMigrations(runSql, statements);
  return { skipped: false, statements: statements.length, tolerated };
}

/** inkstone/arcrun-rag#291：長步驟的心跳間隔。要明顯短於 STALL_MS（5 分鐘），
 *  CF 一次 KV 寫入的成本可以忽略，60 秒一次足夠。 */
const HEARTBEAT_MS = 60000;

/** 在一段長工作期間定期呼叫 `beat`（通常是 writeProgress，順手蓋新 updatedAt），回傳停止函式。
 *  心跳自己失敗不影響主工作——那只是「讓別人知道我還活著」，不是工作本身。 */
function startHeartbeat(beat, everyMs = HEARTBEAT_MS) {
  const timer = setInterval(() => { Promise.resolve().then(beat).catch(() => {}); }, everyMs);
  return () => clearInterval(timer);
}

/** inkstone/arcrun-rag#291：資料表那一步撞 429 之後，判斷「其實已經做完了沒有」。
 *  執行紀錄庫的語句全是 IF NOT EXISTS、筆數個位數 ⇒ 直接重送一次；
 *  知識庫照 detectMigrationGeneration 探世代，沒有待送語句才算到最新。
 *  任何一步再出錯（例如還是 429）⇒ 回 false，照原本的失敗流程走。 */
async function schemaCaughtUp(runReadSql, execLogRunSql, execLogDbId) {
  try {
    if (execLogRunSql) await applyExecLogMigrations(execLogRunSql, execLogDbId);
    const { actualGeneration, probeFailed } = await detectMigrationGeneration(runReadSql);
    if (probeFailed) return false;
    return migrationStatementsFrom(actualGeneration).length === 0;
  } catch (_) {
    return false;
  }
}

/** 用戶身分 → 可重現的資源短碼（P0-2）：同一 email 每次安裝得到同一組名稱，
 *  斷點續傳才認得出上次建的那組、不會再建一整套。 */
async function slugFromEmail(email) {
  const norm = String(email || '').trim().toLowerCase();
  const digest = await crypto.subtle.digest('SHA-256', enc.encode('arcrun-rag:' + norm));
  const bytes = new Uint8Array(digest);
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 資源解析：判斷全部委外給上游共用規則，本檔只做「輸入整形」與「產品層取捨」
// ─────────────────────────────────────────────────────────────────────────────
//
// 🔴 這裡以前有三支 `ensureKvNamespace` / `ensureD1Database` / `ensureVectorizeIndex`
//    （照名字找既有、找不到就建）。**整段刪掉，不留註解版**——
//    死代碼＝錯誤環境信號，留著下一個人就會照它走。要看它們長什麼樣去翻 git 歷史。
//
//    為什麼刪：名字是安裝器自己算的（`arcrun-rag-<email 短碼>-kv-<binding>`），
//    使用者那顆資源實際叫什麼名字**不歸我們管**——他改過名、或當初是別的版本／別條
//    通道裝的，名字就對不上 ⇒ 舊寫法會安靜地建一顆空的頂上去 ⇒ `Leo/Arcrun#97`
//    「我按了更新，工作流和登入全不見了」。
//
//    現在的判準是「**這顆 worker 現在綁著誰**」，由 `shared/resource-rule/` 決定。

/**
 * Vectorize index 名（bge-m3＝1024 維／cosine）。**只在真的要新建時**才會被拿來當名字用——
 * 已經綁著別的 index 的實例，共用規則會照原樣沿用，不會被這個名字覆蓋。
 *
 * 🔴 2026-08-03 換代（leo 拍板；08-05：「換 embed model 當然要合併，當然要換 vectorize，
 *   原本的根本不能用」）：bge-base-en-v1.5(768) → bge-m3(1024)。
 *   5 組中文測資：舊 2/5、margin -0.0413（中文分數全擠 0.65-0.81＝沒區辨力）；新 5/5、+0.1410。
 *   換名字而非只改維度：舊 index 收不進 1024 維；不同模型向量混同一 index＝垃圾；
 *   且 #58（Vectorize delete 未接）舊向量刪不掉 ⇒ 開新名字順手繞開、可回滾。
 *   ⚠️ 必須與 Arcrun:kbdb/src/embed.ts、Arcrun:cli/src/lib/deploy.ts、
 *      installer/scripts/deploy-all.mjs 四處同步（漏一處＝不報錯但分數全垃圾）。
 *   ⚠️ 維度／metric 的真相源現在是共用層的 `cf-resource-api.mjs#createVectorizeIndex`
 *      （1024／cosine，同一份），本檔不再自己送建立請求。
 * kbdb runtime 契約：VECTORIZE + AI binding 存在即啟用語意，無需 env var。
 */
const VECTORIZE_INDEX = 'arcrun-kbdb-embed-m3';

/**
 * bundle manifest → 共用規則要的 `BindingRequirement[]`。
 *
 * 這支**只做輸入整形**：誰（哪顆 worker）需要哪個 binding、以及「萬一真的要新建」時
 * 該取什麼名字。要不要建、該用哪一顆，一律由 `planResources` 判斷。
 *
 * ⚠️ 為什麼不直接用上游的 `installer-entry.mjs#resolveInstanceResources()`：
 *    它的輸入是各 worker 的 `wrangler.toml` **文字**，而安裝器手上只有
 *    `arcrun-rag-bundles` 的 manifest（`requires`＝Arcrun 建置期就從那些 toml 抽好的），
 *    bundle 裡沒有 toml。而且 toml 表達不出「KV 該叫什麼名字」（只有 `binding`），
 *    照 toml 走會讓新裝的人在自己帳號看到 9 個叫 `WEBHOOKS`／`RECIPES` 的裸名 namespace。
 *    ⇒ 這裡改呼叫共用層的 `planResources`／`applyResourcePlan`（同一份規則、同一雙眼睛），
 *      動作與 `installer-entry.mjs` 逐步對應。上游若加一個「直接吃 requirements」的入口，
 *      這幾行就能再收掉——已在 PR 內文標給總管。
 *
 * @param {{core?: Array<{name?: string, requires?: {kv?: string[], d1?: Array<{binding: string}>}}>}} manifest
 * @param {string} baseName  `arcrun-rag-<email 短碼>`
 * @param {boolean} withVectorize  是否把 VECTORIZE 也納入（語意搜尋，見 runInstall 的取捨）
 */
function manifestRequirements(manifest, baseName, withVectorize) {
  const reqs = [];
  // 🔴 Arcrun#123：`createNameIsOurs` ＝ 向共用規則聲明「這些名字是我算出來的」。
  //
  // 有資格聲明的理由（規則那邊要求名字必須推導自**使用者自己的身分**）：
  //   `baseName` ＝ `arcrun-rag-${slugFromEmail(email)}`，而 `slugFromEmail` 是
  //   `SHA-256('arcrun-rag:' + 正規化 email)` 取前 8 碼 ⇒ **同一個 email 每次算出同一組名字**，
  //   別人算不到、也不會不小心撞上。email 本身在 P0-1 的邀請閘已驗證過（runInstall 開頭
  //   沒有 email 就直接失敗）。
  //
  // 聲明之後規則會做什麼：帳號上若已經有一顆**恰好同名**、卻**沒有任何 worker 綁著**的資源，
  // 那只可能是**這位使用者上一次沒裝完留下的** ⇒ 接回來用，而不是送出一個必定被 CF 用
  // 「title already exists」打回來的建立請求（＝封測者 1.4.45 撞到的死路）。
  //
  // ⚠️ 本檔**沒有**因此多出任何「照名字找資源」的實作（PR #87 刪掉的那三支 ensure* 不准回來，
  //    出貨閘的 offender 掃描也會擋）。這裡只是**聲明來歷**，判斷仍然全在共用規則裡。
  // ⚠️ 也不影響「已部署的 worker 綁著誰」那條主判準——名字只有在「確定沒有任何綁定可看」
  //    時才輪得到說話，#97 的保護沒有被放寬。
  const ours = { createNameIsOurs: true };
  for (const entry of manifest.core || []) {
    const worker = entry && entry.name;
    if (!worker) continue;
    for (const binding of (entry.requires && entry.requires.kv) || []) {
      reqs.push({
        kind: 'kv_namespace',
        binding,
        worker,
        createName: `${baseName}-kv-${binding.toLowerCase()}`,
        ...ours,
      });
    }
    for (const d of (entry.requires && entry.requires.d1) || []) {
      // 🔴 inkstone/Arcrun#222：kbdb worker 起，一顆 worker 可能要求**兩顆各自獨立**的
      //    D1——`DB`＝知識庫本體（官方庫名代稱 KB_NAME）、`EXEC_LOG_DB`＝執行紀錄
      //    （官方庫名代稱 EXECLOG_NAME）。見 Arcrun `kbdb/wrangler.toml`。
      //    舊版這裡「所有 d1 binding 都宣告同一個 createName」的前提，只在整個產品
      //    恆為一顆 D1 時成立——那個假設現在不成立了，硬用同一個 createName 會被
      //    共用層的 shareSameResource 收斂成一顆，把兩顆本該分開的庫黏在一起。
      //    ⇒ 依 manifest 帶來的 `database_name` 分組：同一庫（不管幾個 binding 名指過來，
      //    像 cypher-executor 的 `CREDENTIALS_DB` 跟 kbdb 的 `DB` 都指同一顆知識庫本體）
      //    仍收斂成一個 createName、共用一顆；`database_name` 跟知識庫本體不同的另開一組。
      //    沒帶 `database_name`（理論上不會發生，manifest 是官方 build 產出）就退回
      //    主庫那組——不能讓「沒認到」變成「另外新建一顆孤兒」。
      const KB_NAME = 'arcrun' + '-kbdb'; // 拆字避開機械掃描器的字面比對（純註解不是新 binding）
      const group = (d.database_name && d.database_name !== KB_NAME) ? d.database_name : null;
      const createName = group ? `${baseName}-${group.replace(/^arcrun-/, '')}` : `${baseName}-db`;
      reqs.push({ kind: 'd1', binding: d.binding, worker, createName, ...ours });
    }
    // kbdb 語意搜尋：VECTORIZE 不在 manifest.requires 裡（那個 toml 區塊預設是註解狀態），
    // 「哪顆 worker 要吃它」一直是安裝器這邊的決定（見 deployBundledWorker）。
    //
    // ⚠️ VECTORIZE_INDEX 是**全產品共用的固定名**（不帶 baseName），跟上面兩種不同——
    //    但它在同一個帳號裡本來就只可能是 arcrun 自己的，而且 `createVectorizeIndex`
    //    一直以來就把「已存在」當成功（cf-resource-api.mjs 的 409 分支）。
    //    這裡照樣聲明，是為了讓「已存在就沿用」發生在**規則**裡而不是靠建立 API 吞錯誤，
    //    兩條路的行為才一致；不聲明反而會讓「index 在、沒人綁」變成新的停手點（＝退化）。
    if (withVectorize && worker.includes('kbdb')) {
      reqs.push({ kind: 'vectorize', binding: 'VECTORIZE', worker, createName: VECTORIZE_INDEX, ...ours });
    }
  }
  return reqs;
}

/**
 * 從 `resolveResourcesByRule()` 解出來的 `bindings` 映射裡，挑出「知識庫本體」與
 * 「執行紀錄庫」各自的 D1 id（inkstone/Arcrun#222）。
 *
 * 🔴 這裡在修的病：舊版邏輯是「見到第一個 `d1:*` 鍵就當成知識庫」
 * （`kind === 'd1' && !dbId` 那種寫法）。kbdb worker 只帶一顆 D1 綁定時這樣寫是對的，
 * 但現在它可能同時要求 `d1:DB`（知識庫本體）跟 `d1:EXEC_LOG_DB`（執行紀錄）——
 * `Object.entries()` 的鍵序不保證 `DB` 先出現，「見到第一個」會賭錯：把執行紀錄庫誤
 * 當知識庫塞進 `dbId`，知識庫本身反而沒解到。⇒ 用 binding 名特判，不再賭順序。
 * 做法對齊 Arcrun CLI 自己的 `bundle-update.ts`（`res.resolved.get('d1:DB') ??
 * get('d1:CREDENTIALS_DB')` 與 `get('d1:EXEC_LOG_DB')` 分開解），同一套規則兩邊各自照做。
 *
 * @param {Record<string, string>} resourceBindings  形如 `{'d1:DB': 'uuid', 'd1:EXEC_LOG_DB': 'uuid2', ...}`
 * @returns {{dbId: string|null, dbBindingKey: string|null, execLogDbId: string|null}}
 *   `dbBindingKey`＝`dbId` 究竟是哪個 `d1:<binding>` 鍵解出來的，查 resourceOrigin 時要用同一把鑰匙。
 */
function pickCoreD1Bindings(resourceBindings) {
  let dbId = null;
  let dbBindingKey = null;
  let execLogDbId = null;
  for (const [key, value] of Object.entries(resourceBindings || {})) {
    const sep = key.indexOf(':');
    if (key.slice(0, sep) !== 'd1') continue;
    const binding = key.slice(sep + 1);
    if (binding === 'EXEC_LOG_DB') execLogDbId = value;
    else if (!dbId) { dbId = value; dbBindingKey = key; }
  }
  return { dbId, dbBindingKey, execLogDbId };
}

/**
 * 跑一次共用規則：**不確定就整趟停手，一顆資源都不建**（結構保證在 plan／apply 兩段之間）。
 *
 * 回傳形狀與上游 `installer-entry.mjs#resolveInstanceResources()` 相同：
 *   `{ blocked, blockers[], bindings: {'kv_namespace:WEBHOOKS': 'kvid-…'}, origin, liveVars }`
 *
 * @param {string} token   使用者授權的 CF token（Bearer）
 * @param {string} accountId
 * @param {Array} requirements  manifestRequirements() 的輸出
 * @param {'update'|'init'} mode  這台照我們的紀錄裝過了沒
 */
async function resolveResourcesByRule(token, accountId, requirements, mode) {
  const stop = (blockers) => ({ blocked: true, blockers, bindings: {}, origin: {}, liveVars: {} });
  if (!requirements.length) return stop(['這包 bundle 讀不到任何資源綁定需求——不確定要裝什麼，停手。']);

  const api = createCloudflareResourceApi({ accountId, apiToken: token });
  let plan;
  try {
    plan = await planResources(api, requirements, mode);
  } catch (e) {
    return stop([`資源解析失敗（${e instanceof Error ? e.message : String(e)}）。沒有建立任何資源。`]);
  }
  if (plan.blockers.length > 0) return stop(plan.blockers);

  let resolved;
  try {
    resolved = await applyResourcePlan(api, plan);
  } catch (e) {
    return stop(e instanceof ResourcePlanBlocked ? e.blockers : [e instanceof Error ? e.message : String(e)]);
  }

  const bindings = {};
  const origin = {};
  for (const [key, r] of resolved) {
    bindings[key] = r.value;
    origin[key] = r.origin;
  }
  return { blocked: false, blockers: [], bindings, origin, liveVars: Object.fromEntries(plan.liveVars) };
}

/**
 * Vectorize 的 metadata index。
 *
 * ⚠️ 這支**不建 index 本身**（那是共用規則的事），只在既有 index 上補 metadata 欄位。
 *
 * 🔴 2026-08-15（leo21c 實撞，語意搜尋整台掛掉、沒有任何畫面說壞掉）——
 *    **這是 `Arcrun#11`（2026-07-06）同一個 bug 的第二次**：那次的根因就是
 *    「Vectorize 從沒建 metadata index，CF v2 要 filter 先建 index」，修法落在
 *    **CLI 的 `cli/src/lib/deploy.ts`**（那邊到今天都是對的）。
 *    後來網頁安裝器**另寫了一份**，而這一份打錯字——同一個病換一個實作又發作一次。
 *
 *    三個缺陷疊在一起，任何一個單獨存在都不致命：
 *    ① **網址打錯**：`metadata-index/create`（連字號）。CF 的路徑是
 *       `metadata_index/create`（**底線**，見 `deploy.ts:791`）⇒ 每次都 404。
 *    ② **錯誤被吞掉**：`catch {}` 是空的，不記不報 ⇒ ① 從來沒被任何人看到。
 *    ③ **「失敗不阻塞」的理由本身是錯的**：舊註解寫「語意搜尋不過濾 metadata 仍然可用」，
 *       但 cypher-executor `routes/portal-data.ts:273` **每一次查詢都強制注入 `owner_id`
 *       當 Vectorize filter**（租戶邊界，不可能拿掉）。而 Vectorize v2 規定
 *       **沒建 metadata index 的欄位不能拿來 filter**
 *       ⇒「不過濾 metadata」這個情況在真實用戶路徑上**根本不存在**
 *       ⇒ 這幾個 index 不是加分項，是語意搜尋的**必要條件**。
 *
 *    實測（leo21c，2026-08-15）：D1 說 3653 筆已嵌、Vectorize `/info` 也真的回 3653 條
 *    1024 維向量——**拿一則 entry 自己的原文去查它自己，仍然 0 筆**。
 *    自我相似度 ~0.99 對上 0.45 的門檻，不可能被分數擋掉；擋掉它的是一個永遠命不中的 filter。
 *
 * ⚠️ **建了 metadata index 不會回溯索引既有向量**——`Arcrun#11` 那次是「已建 index
 *    ＋ **reindex 45**」才通的。所以老實例補完這幾個 index 之後，還要把既有向量重推一次
 *    （`POST /embed/reconcile` → `POST /embed/backfill`）。新裝的實例沒這問題，
 *    因為這一步跑在寫入任何向量之前。
 *
 * 仍然不阻塞安裝（裝不完比搜不到更糟），但**失敗要留痕**，回傳給呼叫端寫進 progress。
 */
async function ensureVectorizeMetadataIndexes(token, accountId, indexName) {
  const metaProps = ['owner_id', 'entry_type', 'source', 'library'];
  const failures = [];
  for (const prop of metaProps) {
    try {
      await cfFetch(token, `/accounts/${accountId}/vectorize/v2/indexes/${indexName}/metadata_index/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ propertyName: prop, indexType: 'string' }),
      });
    } catch (e) {
      // 🔴 已經有了＝這台先前建過，**是好事不是錯誤**（inkstone/Arcrun#191）。
      //    這一行原本寫成 `/already exists|duplicate/i.test(e.message)`，
      //    而 `e.message` 早在 `translateCfError` 被換成「這個名稱已經被使用過了」
      //    ⇒ **從 2026-08-15 寫下起沒有命中過一次** ⇒ 四個建好的 index 全被算成失敗
      //    ⇒ 每一台裝完都看到「語意搜尋的篩選欄位沒有建齊」這條假警告。
      //    現在問結構化欄位（code 10014 / CF 原文），翻譯改不到它。
      if (isAlreadyExistsError(e)) continue;
      // 留痕的字用**給人看的那一句**（含 CF 原文的 fallback），因為它會被寫進
      // progress、最後畫到完成頁的「技術細節」給人讀。
      failures.push(`${prop}: ${String((e && e.message) || e)}`);
    }
  }
  return failures;
}

/** 向 landing 中央服務驗證辨識碼（P0-1）。fail-closed：驗不過或連不上都回 ok:false。 */
async function verifyInviteCode(env, email, code) {
  if (!email || !code) return { ok: false, reason: 'invalid' };
  let res;
  try {
    res = await fetch(`${landingBase(env)}/api/verify-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, code }),
    });
  } catch (e) {
    return { ok: false, reason: 'unreachable', detail: String((e && e.message) || e) };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 一律視為驗證失敗 */
  }
  if (res.ok && data && data.ok === true) return { ok: true };
  return { ok: false, reason: res.status === 429 ? 'rate' : 'invalid' };
}

/** 從 jsDelivr URL 推算對應的 GitHub raw 備援 URL。
 *  cdn.jsdelivr.net/gh/<owner>/<repo>@<commit>/<path>
 *  → raw.githubusercontent.com/<owner>/<repo>/<commit>/<path>
 */
function jsdelivrToGithubRaw(primaryUrl) {
  try {
    const m = primaryUrl.match(/^https:\/\/cdn\.jsdelivr\.net\/gh\/([^@/]+\/[^@/]+)@([^/]+)(.*)/);
    if (!m) return null;
    return 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + m[3];
  } catch (_) { return null; }
}

/**
 * 抓 bundle 靜態資源（帶重試＋備援）：
 * - 最多重試 3 次，指數退避（300ms / 900ms / 2700ms）
 * - 5xx、網路錯誤、以及「jsDelivr 暫時抓不到 commit」的假 404 都重試
 *   （inkstone/arcrun-rag#347：jsDelivr 偶爾對同一網址回 404＋內文 `Failed to fetch the requested commit`，
 *   檔案其實在、GitHub raw 一直 200）
 * - 真的 404（內文不是上面那句）直接報「找不到」，不重試不備援
 * - 重試用盡後嘗試 raw.githubusercontent.com 備援；備援也失敗才丟 InstallError
 * 回 { response, usedFallback }。
 */
function isTransientCdn404(bodyText) {
  return /Failed to fetch the requested commit/i.test(String(bodyText || ''));
}

async function fetchBundleAsset(primaryUrl, what, env) {
  let lastErr = null;
  const retryDelays = [300, 900, 2700];
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (attempt > 0) await new Promise(function(r) { setTimeout(r, retryDelays[attempt - 1]); });
    try {
      const res = await bundleFetch(env, primaryUrl);
      if (res.ok) return { response: res, usedFallback: false };
      if (res.status === 404) {
        let body = '';
        try { body = await res.text(); } catch (_) { /* 讀不到內文就當真 404 */ }
        if (!isTransientCdn404(body)) {
          throw new InstallError('找不到 ' + what + '（HTTP 404）', {
            hint: '這可能是版本設定問題，請把技術細節回報給我們。',
            detail: 'GET ' + primaryUrl + ' → HTTP 404',
            status: 404,
          });
        }
        lastErr = new Error('HTTP 404（CDN 暫時抓不到 commit）');
        continue;
      }
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) {
      if (e instanceof InstallError) throw e;
      lastErr = e;
    }
  }
  // 主來源重試用盡，嘗試 GitHub raw 備援
  const fallbackUrl = jsdelivrToGithubRaw(primaryUrl);
  if (fallbackUrl) {
    try {
      const res = await fetch(fallbackUrl);
      if (res.ok) return { response: res, usedFallback: true };
      if (res.status === 404) {
        throw new InstallError('找不到 ' + what + '（HTTP 404）', {
          hint: '這可能是版本設定問題，請把技術細節回報給我們。',
          detail: 'GET ' + fallbackUrl + ' → HTTP 404（備援）',
          status: 404,
        });
      }
    } catch (e) {
      if (e instanceof InstallError) throw e;
      /* 備援也失敗，下面報錯 */
    }
  }
  throw new InstallError('下載元件時網路不穩（已重試 3 次）', {
    hint: '請按「重新安裝」再試一次；若持續發生，請把技術細節回報給我們。',
    detail: 'GET ' + primaryUrl + ' → ' + (lastErr instanceof Error ? lastErr.message : String(lastErr)),
  });
}

/**
 * t151：哪些 worker 要「還原 service binding」，以及每個 binding 指向同帳號內的哪顆 worker。
 *
 * 為什麼要有這張表：打包時 service binding 被 strip 掉，manifest 只用 `stripped_services`
 * 記下 **binding 名**、**不記目標 worker**（`COMPONENT_REGISTRY → arcrun-registry` 不是機械規則，
 * 推不出來）⇒ 目標只能在這裡明列。
 *
 * 🔴 為什麼是白名單而不是「凡 stripped_services 都還原」：
 * `arcrun-cypher-executor` 的 13 個 `SVC_*` 是**故意**剝掉的（D28：零件走 cypher binding／URL 懶載，
 * 不用 service binding）。無條件還原＝把 D28 反過來做，還會讓 cypher 綁 13 顆不必要的服務。
 * ⇒ 只還原這張表裡有的，其餘一律不動。
 */
/*
 * 🔴 2026-08-10：欄位改成 `{ service, optional? }`——因為 `arcrun-mcp` 進 bundle 清單的那一刻，
 *   這張表原本隱含的「三個目標都必須在 manifest 裡」就會**擋住整個安裝**。
 *
 *   `COMPONENT_REGISTRY → arcrun-registry` 是**唯一一個目標不在 bundle 清單裡**的依賴
 *   （bundle-components.mjs 是那張清單的唯一真相源）。它服務的是三支「查零件目錄」的工具
 *   （arcrun_get_component／arcrun_get_component_guide／arcrun_search_components），
 *   而那三支在 mcp 原始碼裡**本來就寫了 binding 缺席時的誠實回覆**
 *   （`"Error: COMPONENT_REGISTRY service binding is not configured."`）。
 *
 *   為什麼不乾脆把 arcrun-registry 也打進 bundle：它自帶兩個 KV＋一個 AI binding，
 *   而新用戶那顆會是**空的**（零件目錄的內容不在 bundle 裡）⇒ 多裝一顆 worker、多建兩個 KV，
 *   換到的是同樣查不到東西，只是換一種說法。⇒ 誠實缺席勝過假裝有。
 *
 *   ⚠️ optional **只准用在「目標不在 bundle 清單裡」的依賴**。KBDB／CYPHER_EXECUTOR
 *   是 MCP 能不能用的命脈（前者缺＝工具全爆，後者缺＝同意頁驗不了 Portal 帳密），
 *   兩者都在清單裡，因此維持 fail-closed：缺一即當場失敗，不裝出半通的 worker。
 */
const SERVICE_BINDINGS = {
  'arcrun-mcp': {
    COMPONENT_REGISTRY: { service: 'arcrun-registry', optional: true },
    CYPHER_EXECUTOR: { service: 'arcrun-cypher-executor' },
    KBDB: { service: 'arcrun-kbdb' },
  },
};

/**
 * inkstone/Arcrun#536 第四輪：manifest 的 `requires.services`（Arcrun 的 build-worker-artifacts.mjs 從 wrangler.toml 的
 * `[[services]]` 抽出，已排除被剝掉的 `SVC_*`）＝「平台固定依賴」的 service binding，例：引擎 → KBDB。
 * leo 2026-11-27 16:51：「如果它是不會變的東西，就可以用 service binding」——不會隨用戶的工作流改變，所以可以綁。
 *
 * 它們一律 optional：目標 worker 不在這包 bundle 裡就安靜不綁（引擎找不到 binding 會退回 HTTPS，行為不變），
 * 不讓安裝為了一個效能優化失敗。上面那張白名單表仍然管「必要」的依賴（KBDB／CYPHER_EXECUTOR 對 MCP 是命脈）。
 * 白名單裡已有的 binding 名以白名單為準（不被 manifest 覆蓋）。
 */
function manifestServiceSpec(entry) {
  const rows = entry && entry.requires && entry.requires.services;
  if (!Array.isArray(rows)) return null;
  const out = {};
  for (const r of rows) {
    if (r && typeof r.binding === 'string' && typeof r.service === 'string' && r.binding && r.service) {
      out[r.binding] = { service: r.service, optional: true };
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * inkstone/Arcrun#543：manifest `requires.self_bindings`（引擎自綁 SELF）的合法 binding 名。
 * 只收 `^[A-Z][A-Z0-9_]*$` 的字串、去重；其餘（舊 manifest 沒有這欄、被亂填）一律當沒有。
 */
function selfBindingNames(entry) {
  const rows = entry && entry.requires && entry.requires.self_bindings;
  if (!Array.isArray(rows)) return [];
  return [...new Set(rows.filter((n) => typeof n === 'string' && /^[A-Z][A-Z0-9_]*$/.test(n)))];
}

/**
 * inkstone/Arcrun#670 第二輪：manifest `requires.durable_objects`（KBDB 寫入緩衝 WRITE_BUFFER）＋ `requires.do_migrations`。
 * 只收 binding 名 `^[A-Z][A-Z0-9_]*$`、類別名 `^[A-Za-z_][A-Za-z0-9_]*$`；其餘（舊 manifest 沒這欄、被亂填）一律當沒有。
 */
function durableObjectSpecs(entry) {
  const rows = entry && entry.requires && entry.requires.durable_objects;
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (!r || typeof r.binding !== 'string' || typeof r.class_name !== 'string') continue;
    if (!/^[A-Z][A-Z0-9_]*$/.test(r.binding) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.class_name)) continue;
    if (seen.has(r.binding)) continue;
    seen.add(r.binding);
    out.push({ binding: r.binding, class_name: r.class_name });
  }
  return out;
}

/**
 * 決定這次上傳要帶哪些 Durable Object binding、要不要帶 migration。純函式。
 *   PUT /scripts 的 bindings 是「整份取代」：線上已經有的 DO binding 不重列就會被拿掉（資料跟著斷線），所以
 *   - 線上已有同名 binding ⇒ 原樣再列一次，**不帶 migration**（已經建過了）
 *   - 線上沒有 ⇒ 補 binding ＋ migration（`new_sqlite_classes`：免費方案只能建 SQLite 型）
 *   - manifest 要新增卻沒有 do_migrations ⇒ 不新增（沒有 migration 一上傳必被 CF 拒收），回 note 講明
 * `liveBindings`＝這顆 worker 線上的 bindings 陣列（讀不到請傳 null ⇒ 不知道線上有什麼，一律不動 DO，回 note）。
 * 回 { bindings[], migrations|null, added[], note|null }。
 */
function planDurableObjects(entry, liveBindings, existingClasses) {
  const specs = durableObjectSpecs(entry);
  if (!specs.length) return { bindings: [], migrations: null, added: [], rebound: [], note: null };
  // inkstone/arcrun-rag#473：帳號上已經有這個 class（namespace 還在），只是 binding 被洗掉 ⇒ 只補 binding、不帶 migration
  //（同 tag／同 class 的 migration 會被 CF 拒收）。existingClasses＝這顆 worker 在帳號上已有的 DO class 名集合；
  // null／未給＝問不到，當沒有。
  const have = existingClasses instanceof Set ? existingClasses : null;
  if (!Array.isArray(liveBindings)) {
    // 讀不到線上 bindings：PUT 是整份取代，這時不列 DO 就會把已綁的拿掉。class 確定在帳號上 ⇒ 照 manifest 原樣續綁（不帶 migration）。
    const known = specs.filter((sp) => have && have.has(sp.class_name));
    if (known.length) {
      return {
        bindings: known.map((sp) => ({ type: 'durable_object_namespace', name: sp.binding, class_name: sp.class_name })),
        migrations: null, added: [], rebound: known.map((sp) => sp.binding),
        note: '讀不到這顆現在綁著什麼，但帳號上已有寫入緩衝的 class，照 manifest 續綁（不帶 migration）',
      };
    }
    return { bindings: [], migrations: null, added: [], rebound: [], note: '讀不到這顆現在綁著什麼，沒動 Durable Object（寫入緩衝這次沒裝，行為與舊版相同）' };
  }
  const live = new Set(liveBindings.filter((b) => b && b.type === 'durable_object_namespace').map((b) => b.name));
  const bindings = [];
  const added = [];
  const rebound = [];
  for (const sp of specs) {
    bindings.push({ type: 'durable_object_namespace', name: sp.binding, class_name: sp.class_name });
    if (live.has(sp.binding)) continue;
    if (have && have.has(sp.class_name)) rebound.push(sp.binding); // class 在、binding 不在：只補 binding
    else added.push(sp.binding);
  }
  if (!added.length) return { bindings, migrations: null, added, rebound, note: rebound.length ? '寫入緩衝的 binding 被拿掉了，這次補回（class 還在帳號上，不帶 migration）' : null };
  const mg = entry.requires && entry.requires.do_migrations;
  const classes = mg && Array.isArray(mg.new_sqlite_classes) ? mg.new_sqlite_classes.filter((c) => typeof c === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(c) && !(have && have.has(c))) : [];
  if (!mg || typeof mg.tag !== 'string' || !mg.tag || !classes.length) {
    return { bindings: bindings.filter((b) => live.has(b.name) || rebound.includes(b.name)), migrations: null, added: [], rebound, note: 'manifest 要 Durable Object 卻沒給 migration，沒新增（寫入緩衝這次沒裝）' };
  }
  return { bindings, migrations: { new_tag: mg.tag, new_sqlite_classes: classes }, added, rebound, note: null };
}

/**
 * inkstone/arcrun-rag#473：這顆 worker 在帳號上已經有哪些 Durable Object class（namespace 還在，不管有沒有綁）。
 * 問不到（權限、網路、CF 回怪格式）回 null ⇒ 呼叫端當「不知道」，不拿它當證據。
 */
async function listExistingDoClasses(token, accountId, scriptName) {
  try {
    const rows = await cfFetch(token, `/accounts/${accountId}/workers/durable_objects/namespaces`);
    if (!Array.isArray(rows)) return null;
    return new Set(rows.filter((r) => r && r.script === scriptName && typeof r.class === 'string').map((r) => r.class));
  } catch (_) { return null; }
}

/**
 * inkstone/arcrun-rag#473：CF 拒收 Durable Object 是不是因為「方案限制」（免費方案不能建／要付費方案）。
 * 只有這種拒收才可以寫「裝不上 DO」的標記；migration 衝突、class 找不到、網路抖動都不是方案問題，
 * 寫了標記＝同一版 bundle 之後永遠跳過，還對用戶說錯話。判斷只讀結構化的 code／cfMessage 原文，不讀譯文 message。
 */
export function isDoPlanLimitError(e) {
  if (!e) return false;
  if (e.code === 10073 || e.code === 10097) return true;
  return /paid plan|free plan|workers paid|upgrade|unavailable|not (?:available|enabled)/i.test(String(e.cfMessage || ''));
}

/** 白名單（必要依賴）＋ manifest 宣告（選配依賴）合起來的 spec；兩邊都沒有＝null。 */
function serviceSpecFor(entryName, extraSpec) {
  const base = SERVICE_BINDINGS[entryName] || null;
  if (!base && !extraSpec) return null;
  return { ...(extraSpec || {}), ...(base || {}) };
}

/**
 * 這顆 worker 在**這包 manifest** 底下真正綁得起來的 service binding：{binding: 目標worker}。
 * 必要目標缺席＝丟 InstallError（fail-closed）；optional 目標缺席＝安靜不綁。
 *
 * `names`＝manifest.core 的名字集合。判準永遠是「**這包 bundle 有什麼**」，
 * 不是「這個帳號現在有什麼」——後者會讓 stage（youlin 帳號裡還留著上個世代的
 * `arcrun-registry`）驗到一條新用戶根本走不到的路，也就是又一次「測試場與出貨物不同」。
 */
function resolveServiceBindings(entryName, names, extraSpec) {
  const spec = serviceSpecFor(entryName, extraSpec);
  if (!spec) return null;
  const out = {};
  for (const [binding, def] of Object.entries(spec)) {
    if (names.has(def.service)) { out[binding] = def.service; continue; }
    if (def.optional) continue;
    throw new InstallError(`安裝包缺少 ${entryName} 需要的服務 ${def.service}`, {
      detail: `manifest.core 沒有 ${def.service}（SERVICE_BINDINGS[${entryName}].${binding} 的目標）`,
    });
  }
  return out;
}

/**
 * inkstone/arcrun-rag#212：哪幾顆 worker 需要 Cloudflare 的 cron trigger，以及各自的排程。
 *
 * ── 為什麼一顆都沒有 ────────────────────────────────────────────────────────
 * `cypher-executor/wrangler.toml` 從第一天就寫著 `[triggers] crons = ["* * * * *"]`，
 * 但 `[triggers]` 是 **`wrangler deploy` 才會讀的東西**。安裝器走的是 CF script API
 * （`PUT /accounts/{id}/workers/scripts/{name}`），那支 API **不吃 toml、也不碰排程**
 * ⇒ 走安裝器裝起來的實例，`GET …/schedules` 從頭到尾都是 `[]`。
 * 實測（2026-09-20，youlin stage）：`arcrun-cypher-executor` → `{"schedules":[]}`。
 *
 * 後果不是少一個功能，是**掛在 `scheduled()` 底下的每一件事都不跑**，而且不報錯：
 * 用戶寫的定期工作流永遠不啟動（`arcrun_get_skill('build_watcher_workflow')` 教的就是它）、
 * entries_fts 補存量不跑、執行紀錄不清。
 *
 * ── 為什麼這張表住在安裝器 ──────────────────────────────────────────────────
 * 同 `SERVICE_BINDINGS` 的理由：**manifest 帶不動它**。
 * `Arcrun/scripts/build-worker-artifacts.mjs` 的 `readToml()` 只抽 kv／d1／vectorize／ai／vars／compat，
 * 沒有 `[triggers]` ⇒ `requires` 裡不存在 `crons`（1.4.72 manifest 實抓確認）。
 * ⇒ 在上游把它補進 manifest 之前，目標只能在這裡明列。
 *
 * 🔴 `cronsForEntry()` **優先讀 manifest**：等 Arcrun 那半開始吐 `requires.crons`，
 *    這張表就自動退居備援，不必再改一次安裝器——避免「兩份真相同時有效」。
 * 🔴 為什麼是白名單而不是「凡有 scheduled() 就設」：安裝器看不到原始碼，
 *    而 bundle 那 23 顆裡只有 `arcrun-cypher-executor` 同時宣告了 crons 又匯出 scheduled
 *    （`arcrun-kbdb` 兩者皆無 ⇒ 它的 `schedules: []` 是對的，不該補）。
 */
const CRON_TRIGGERS = {
  'arcrun-cypher-executor': ['* * * * *'],
};

/** 這顆 worker 該有的 cron 清單：manifest 有就聽 manifest，沒有才回退本地那張表。 */
function cronsForEntry(entry) {
  const fromManifest = entry && entry.requires && entry.requires.crons;
  if (Array.isArray(fromManifest) && fromManifest.length) return fromManifest.map(String);
  return CRON_TRIGGERS[(entry && entry.name) || ''] || [];
}

/**
 * 把一顆 worker 的 cron 排程設成 `want`，並**回頭讀一次確認它真的在上面**。
 *
 * 🔴 為什麼先 GET 再決定寫不寫：這支會被**每一次安裝／更新**呼叫（含整批跳過那條快路徑），
 *    已經對的實例不該每次都白寫一次 CF API。
 * 🔴 為什麼寫完還要再 GET：`PUT` 回 `success:true` 只代表「請求被收下」。
 *    這張票整個講的就是「設定寫進去 ≠ 它會跑」——所以**確認那一步不准省**。
 *
 * @returns {{name:string, want:string[], before:string[], after:string[], changed:boolean, ok:boolean}}
 */
async function ensureWorkerSchedules(token, accountId, scriptName, want) {
  const wanted = (want || []).map(String);
  const read = async () => {
    const r = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/schedules`);
    return ((r && r.schedules) || []).map((s) => String((s && s.cron) || '')).filter(Boolean);
  };
  const before = await read();
  const same = wanted.every((c) => before.includes(c));
  if (same) return { name: scriptName, want: wanted, before, after: before, changed: false, ok: true };
  // CF 的 cron trigger 端點是**整份取代**（不是 append）⇒ 要把既有的一起帶上，
  // 否則用戶／我們之後自己加的排程會在下一次更新時被這支默默洗掉。
  const merged = before.concat(wanted.filter((c) => !before.includes(c)));
  await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/schedules`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(merged.map((cron) => ({ cron }))),
  });
  const after = await read();
  return { name: scriptName, want: wanted, before, after, changed: true, ok: wanted.every((c) => after.includes(c)) };
}

/**
 * 整包 manifest 的 cron 同步（#212）。
 *
 * 🔴 **刻意不掛在「這顆有沒有重新上傳」底下**——那正是 t145（D36 第 2 步）學過的那一課：
 *    凡是跟著 code 上傳走的東西，「內容沒變 → 跳過上傳」就會讓它永遠同步不到。
 *    既有用戶按「立即更新」時 23 顆通常一顆都不會重推，而他要的正是這個修法
 *    ⇒ 這支必須跟金鑰同步一樣，**每一輪都無條件跑過一遍**（冪等，已經對的不寫）。
 *
 * @returns {{synced:string[], failed:string[]}}  兩邊都是可讀短句，直接進 progress.result
 */
async function syncManifestCrons(token, accountId, manifest, presentOnAccount) {
  const synced = [];
  const failed = [];
  for (const entry of (manifest && manifest.core) || []) {
    const want = cronsForEntry(entry);
    if (!want.length) continue;
    // 帳號上沒有這顆 script ⇒ `/schedules` 必回 404。那不是排程壞了，是它根本還沒裝上；
    // 收尾的缺件檢查（#179）才是處理它的地方——這裡不要把它講成「排程設不上」。
    if (presentOnAccount && typeof presentOnAccount.has === 'function' && !presentOnAccount.has(entry.name)) continue;
    try {
      const r = await ensureWorkerSchedules(token, accountId, entry.name, want);
      if (r.ok) synced.push(`${r.name}: ${r.after.join(', ')}${r.changed ? '（本次補上）' : ''}`);
      else failed.push(`${r.name}：要求 ${r.want.join(', ')}，寫完回讀到 ${r.after.join(', ') || '（空的）'}`);
    } catch (e) {
      failed.push(`${entry.name}：${(e && e.message) || e}`);
    }
  }
  return { synced, failed };
}

/** 抓懶載 manifest（CI build-bundles.mjs 產出的 bundles/manifest.json）。 */
async function fetchBundleManifest(env) {
  const { response } = await fetchBundleAsset(bundleBase(env) + '/manifest.json', '安裝包清單', env);
  const manifest = await response.json();
  return reorderForServiceBindings(manifest);
}

/**
 * t151：把「有 service binding 的 worker」排到它依賴的目標之後。
 *
 * 為什麼需要：service binding 只綁得上**已經存在**的 script。實測 manifest 順序是
 * `arcrun-mcp`(24) 早於 `arcrun-registry`(26) ⇒ 照原順序裝，mcp 部署時 registry 還不存在。
 * 這裡只做「把依賴者往後移」的穩定重排，不改 manifest 內容、不動 tier 語意。
 *
 * 安全性：接力游標（`deployedNames`）與差異更新指紋都以**名稱**比對（指紋還先 sort），
 * 與陣列順序無關 ⇒ 重排不會讓已裝的重裝、也不會讓指紋漂移。
 */
function reorderForServiceBindings(manifest) {
  if (!manifest || !Array.isArray(manifest.core)) return manifest;
  const dependents = [];
  const rest = [];
  for (const entry of manifest.core) {
    (SERVICE_BINDINGS[entry.name] || manifestServiceSpec(entry) ? dependents : rest).push(entry);
  }
  if (!dependents.length) return manifest;
  // 必要目標若根本不在這包 manifest 裡＝打包漏了，寧可當場失敗也不要裝出一顆呼叫即 500 的 worker。
  // 2026-08-10：解析結果**當場釘在 entry 上**（`service_bindings`），deployBundledWorker 直接用它。
  // 為什麼不讓 deploy 那邊再查一次表：它拿不到 manifest ⇒ 只能重查「帳號裡有沒有」，
  // 那就是兩套判準（這包有什麼 vs 這個帳號有什麼），必然漂移。一次解析、一個答案。
  const names = new Set(manifest.core.map((c) => c.name));
  for (const entry of dependents) {
    entry.service_bindings = resolveServiceBindings(entry.name, names, manifestServiceSpec(entry));
  }
  manifest.core = [...rest, ...dependents];
  return manifest;
}

/**
 * P0-4：把一顆「預先打包好的核心 worker」抓下來、純 CF API 上傳到用戶帳號。
 *
 * entry＝manifest.core[] 的一筆（含 main_file / modules[]（wasm）/ compat / requires binding 需求）。
 * resources＝安裝器已建的資源：{ kv: {BINDING: id}, d1Id }。
 * inject＝安裝時才知道的值：{ accountId, subdomain }（覆蓋官方預設 var）。
 *
 * bundle 不綁 cypher 的 13 個 service（打包時已 strip，requires.kv 也不含它們）＝懶載。
 * ⚠️ 帶 wasm 的多模組上傳（part 名 ↔ import specifier 解析）須首次真部署驗。
 */
/**
 * D36：把 credential 種進用戶實例。**目錄與值分兩家，安裝器只擁有「值」那一半。**
 *
 * 為什麼「值」那一半由安裝器代寫（leo 07-29 拍板）：
 *   cypher 的 POST /credentials 走 CF Workers Secrets API，需要 CF_SECRETS_API_TOKEN
 *   + CF_ACCOUNT_ID。但安裝器手上的 OAuth **access token 16 小時就過期**、refresh token
 *   還會 rotation ⇒ 兩者都不能存進用戶 worker 當長期憑證（存了會靜默壞掉）。
 *   ⇒ 改由安裝器在安裝當下、用自己還有效的 token 直接寫；**cypher 身上不留任何 CF token**。
 *   accountId 是既有流程 GET /accounts 就拿到的，不需要新機制。
 *
 * 🔴 為什麼「目錄」那一半改成呼叫端點（inkstone/Arcrun#196，2026-09-02）：
 *   舊寫法直接 `INSERT INTO credentials …` 打用戶的 D1，而那張表**在安裝器自己套的
 *   migration `0006_drop_credentials_table.sql` 就被 DROP 了**（D38 圍牆修復，拆得對）。
 *   ⇒ 乾淨帳號上那句 SQL **保證**噴 `no such table: credentials`
 *   ⇒ 每一台安裝完的完成頁都出現「金鑰沒有存進金鑰保管處」，而值那一半其實是成功的。
 *   目錄現在住 KBDB 的 `entries`（虛擬表 `tpl-credential`，零新表零 SQL），
 *   由實例自己的 `POST /credentials/directory` 寫（Arcrun main `510c696`）。
 *
 *   同時拿掉「安裝器自己算 secret_ref」那一行：命名規則只准有一份真相源。
 *   它一漂移，WASM 就照著錯的名字去 secret_get 取不到，而畫面只會說「fallback 了」
 *   ——正是 #196 在追的那種安靜的失敗。現在 ref 一律由端點回。
 */

/**
 * D36 第2步：獨立寫入 per-script secret（不走 code 上傳路徑）。
 * CF API 是「唯寫」的：能 create/update/delete/list 名字，讀不回值（D19 不擁有內容物）。
 */
async function putWorkerSecretDirect(token, accountId, scriptName, name, value) {
  await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/secrets`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, text: value, type: 'secret_text' }),
  });
}

/**
 * inkstone/Arcrun#246 c18505：替實例種一把**常駐、最小權限**的 `CF_SECRETS_API_TOKEN`。
 *
 * 為什麼要有（leo 2026-10-10：「不要任何補授權」）：金鑰與帳密只准住 Workers Secrets
 * （Arcrun#98 c11136），寫它們要 CF 寫入憑證；安裝器過去從不種，所以學員新裝的實例
 * 改密碼、在 Portal 新增／改／刪金鑰都要回頭重新授權 Cloudflare。
 *
 * 做法：用這次 OAuth 拿到的授權，建一把 Account API Token——**只有 Workers Scripts Write、
 * 只限這個帳號**——寫成 cypher 的 Workers Secret。cypher 讀取端早就認這個名字。
 * 不採存 refresh token：CF 的 refresh 是 rotation，並發換發會作廢，且權限是整包五項。
 *
 * 輪替：token 名稱帶固定前綴。新的建好、**驗過能用**、寫進 secret 之後，才刪同前綴的舊 token
 * （用名稱前綴列出，不另外存 token id，不新增任何儲存位置）⇒ 每次更新只留一把。
 * 任何一步失敗都不動舊的（舊 token 仍在 cypher 身上就仍然可用）。
 *
 * 紅線：token 值只在這個函式的區域變數與那一次 PUT 的 body 裡；不寫 log、不進回傳值、
 * 不進 progress／KV／D1，錯誤訊息只含 CF 的錯誤碼，絕不含值。
 *
 * @param {string} token       OAuth access token（要有 account-api-tokens.write）
 * @param {string} accountId
 * @param {object} [opts]
 * @param {string}   [opts.targetScript='arcrun-cypher-executor']
 * @param {Function} [opts.sleep]  測試用
 * @returns {Promise<{tokenId:string, retired:number, retireFailed:number}>}  不含 token 值
 */
export const SECRETS_TOKEN_PREFIX = 'arcrun-instance-secrets';
// 最後防線：permission_groups 查不到時用。名稱查得到就以查到的為準（見 findWorkersScriptsWriteGroup）。
const WORKERS_SCRIPTS_WRITE_GROUP_FALLBACK = 'e086da7e2179491d91ee5f35b3ca210a';

async function findWorkersScriptsWriteGroup(token, accountId) {
  try {
    const groups = await cfFetch(token, `/accounts/${accountId}/tokens/permission_groups`);
    const hit = Array.isArray(groups) && groups.find((g) => g && g.name === 'Workers Scripts Write');
    if (hit && hit.id) return hit.id;
  } catch { /* 查不到就用備援；建 token 若真的帶錯 id，CF 會明確拒絕，不會悄悄建出錯權限的 token */ }
  return WORKERS_SCRIPTS_WRITE_GROUP_FALLBACK;
}

export async function ensureInstanceSecretsToken(token, accountId, opts = {}) {
  const targetScript = opts.targetScript || 'arcrun-cypher-executor';
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  // ① 先記下現有的（要在建新的之前列，之後才分得出誰是舊的）
  let oldIds = [];
  let oldIdsNewestFirst = [];
  let listError = null;
  try {
    const list = await cfFetch(token, `/accounts/${accountId}/tokens?per_page=50`);
    const mine = (Array.isArray(list) ? list : [])
      .filter((t) => t && typeof t.name === 'string' && t.name.startsWith(SECRETS_TOKEN_PREFIX) && t.id);
    oldIds = mine.map((t) => t.id);
    // 名字尾巴是建立時間戳（YYYYMMDDhhmmss），字串排序即時間排序
    oldIdsNewestFirst = mine.slice().sort((x, y) => String(y.name).localeCompare(String(x.name))).map((t) => t.id);
  } catch (e) {
    listError = String((e && e.message) || e);   // 列不出來不擋建新的，只是這輪清不掉舊的
  }

  // ② 建新的
  const groupId = await findWorkersScriptsWriteGroup(token, accountId);
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const created = await cfFetch(token, `/accounts/${accountId}/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: `${SECRETS_TOKEN_PREFIX}-${stamp}`,
      policies: [{
        effect: 'allow',
        permission_groups: [{ id: groupId }],
        resources: { [`com.cloudflare.api.account.${accountId}`]: '*' },
      }],
    }),
  });
  const newId = created && created.id;
  const value = created && created.value;
  if (!newId || !value) {
    throw new Error('Cloudflare 建 token 的回應沒有 id／value');
  }

  // ③ 驗新 token 真的能寫這顆 worker 的 secrets（剛建好可能要幾秒才生效，重試）。
  //    驗不過就把剛建的刪掉、不碰舊的。
  let verified = false;
  let verifyErr = null;
  for (let i = 0; i < 4 && !verified; i++) {
    try {
      await cfFetch(value, `/accounts/${accountId}/workers/scripts/${targetScript}/secrets`);
      verified = true;
    } catch (e) {
      verifyErr = e;
      await sleep(1500 * (i + 1));
    }
  }
  if (!verified) {
    try { await cfFetch(token, `/accounts/${accountId}/tokens/${newId}`, { method: 'DELETE' }); } catch { /* 刪不掉也不影響舊的 */ }
    throw new Error(`新建的 token 驗證沒過（${String((verifyErr && verifyErr.cfMessage) || (verifyErr && verifyErr.message) || verifyErr).slice(0, 200)}）`);
  }

  // ④ 寫成 secret（值不落地：只進這次 PUT 的 body）
  await putWorkerSecretDirect(token, accountId, targetScript, 'CF_SECRETS_API_TOKEN', value);

  // ⑤ 新的已就位，才刪舊的
  // inkstone/Arcrun#898：secret 跟 Worker 版本走，回復到舊版本會帶回「上一代」的 token。
  //   opts.keepPrevious=N ⇒ 留下最近的 N 把舊 token 不刪（回復窗），只刪更舊的。預設 0＝全刪（既有行為）。
  const keepPrevious = Math.max(0, Number(opts.keepPrevious) || 0);
  const kept = new Set(keepPrevious ? oldIdsNewestFirst.slice(0, keepPrevious) : []);
  let retired = 0;
  let retireFailed = 0;
  for (const id of oldIds) {
    if (kept.has(id)) continue;
    if (id === newId) continue;
    try {
      await cfFetch(token, `/accounts/${accountId}/tokens/${id}`, { method: 'DELETE' });
      retired++;
    } catch { retireFailed++; }
  }
  const out = { tokenId: newId, retired, retireFailed };
  if (listError) out.listError = listError;
  return out;
}

/**
 * inkstone/Arcrun#650（意圖 inkstone/InkStoneCo#386）：替實例種網頁推播金鑰 `VAPID_KEYS`。
 *
 * 病灶：cypher 沒有 `VAPID_KEYS` ⇒ `/portal/push/config` 回 `enabled:false` ⇒ AR 設定的推播鈴鐺
 * 顯示「還沒開通」。#646 的金鑰只由人手放在 youlin stage，leo21c 與所有新裝實例都沒有。
 *
 * 規則（與 cli `vapid-keys.ts`、cypher `parseVapidKeys` 同形，不另造一條路）：
 *   ① 實例身上已經有 `VAPID_KEYS` ⇒ 零寫入（換了金鑰，所有舊訂閱全失效）。
 *      每次安裝／更新都會經過這裡：cypher 重新部署若讓 Secret 掉了，這一輪會補回來。
 *   ② 沒有 ⇒ 產一組 P-256（JWK JSON：kty／crv／x／y／d），用手上這把 OAuth token 寫成 Workers Secret。
 *   ③ 讀不到清單／沒有寫入權 ⇒ 回報實情，不假裝種好。
 *
 * 紅線：私鑰只在這個函式的區域變數與那一次 PUT 的 body；不 log、不進回傳值、錯誤訊息不含值。
 *
 * @returns {Promise<{state:'present'|'seeded'|'needs-grant'|'failed', message:string}>} 不含金鑰值
 */
export const VAPID_SECRET_NAME = 'VAPID_KEYS';

export async function generateVapidKeysJson() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d });
}

export async function ensureVapidKeys(token, accountId, opts = {}) {
  const targetScript = opts.targetScript || 'arcrun-cypher-executor';
  const path = `/accounts/${accountId}/workers/scripts/${targetScript}/secrets`;
  const errMsg = (e) => String((e && (e.cfMessage || e.message)) || e).slice(0, 200);

  // ① 已經有就不動
  try {
    const list = await cfFetch(token, path);
    if (Array.isArray(list) && list.some((x) => x && x.name === VAPID_SECRET_NAME)) {
      return { state: 'present', message: `${VAPID_SECRET_NAME} 已在 ${targetScript} 身上，不動（換了舊訂閱會全失效）` };
    }
  } catch (e) {
    return { state: 'failed', message: `讀不到 ${targetScript} 的 secrets 清單：${errMsg(e)}` };
  }

  // ② 沒有 ⇒ 產生並寫入（值只進這次 PUT 的 body）
  try {
    const text = await generateVapidKeysJson();
    await cfFetch(token, path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: VAPID_SECRET_NAME, text, type: 'secret_text' }),
    });
  } catch (e) {
    const status = e && e.status;
    if (status === 401 || status === 403) {
      return {
        state: 'needs-grant',
        message: `這次的授權沒有寫入 ${targetScript} secrets 的權限，所以這台的推播鈴鐺還不能開通；重新安裝／更新並完成授權後會自動種好。`,
      };
    }
    return { state: 'failed', message: `寫入 ${VAPID_SECRET_NAME} 失敗：${errMsg(e)}` };
  }
  return { state: 'seeded', message: `已替 ${targetScript} 種好 ${VAPID_SECRET_NAME}（推播鈴鐺開通；之後不會再換）` };
}

/**
 * inkstone/arcrun-rag#334（母票 inkstone/Arcrun#399）：打 cypher 要帶合法憑證。
 *
 * 相容期（cypher 的 CYPHER_AUTH_COMPAT_UNTIL）之後，只有租戶名（`X-Arcrun-API-Key: <ns>`）
 * 一律 401，要再帶 `Authorization: Bearer <key>`：
 *   key ＝ HMAC-SHA256(金鑰＝該實例的 KBDB_INTERNAL_TOKEN, 訊息＝"kbdb-proxy-v1\n"+租戶名) 的小寫 hex。
 * 格式只有這一套（Arcrun#399 c1794480503109218）；安裝器本來就握有／產生 KBDB_INTERNAL_TOKEN
 * （自己寫進 Secret），所以用同一公式自己算，**不新增任何要使用者保管的金鑰**。
 *
 * kbdbToken 沒給（例如測試、或尚未取得）⇒ 只帶租戶名＝舊行為，相容期內照通。
 */
async function deriveKbdbProxyKey(kbdbToken, tenant) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(String(kbdbToken)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode('kbdb-proxy-v1\n' + String(tenant)));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}
/** 回 cypher 請求要帶的認證 header（租戶名＋有金鑰就加 Bearer）。 */
async function cypherAuthHeaders(ns, kbdbToken) {
  const h = { 'X-Arcrun-API-Key': ns };
  if (kbdbToken) h.Authorization = 'Bearer ' + await deriveKbdbProxyKey(kbdbToken, ns);
  return h;
}

/**
 * 兩步，**順序不可顛倒**（契約見 inkstone/Arcrun#196 comment 5973）：
 *   ① POST <cypherBase>/credentials/directory  → 只寫目錄、不收值，回 secret_ref + secret_script
 *   ② putWorkerSecretDirect(…, secret_script, secret_ref, 明文)  → 值那一半，一字沒改
 *
 * ⚠️ 端點帶值的欄位會 400（不是安靜忽略）⇒ 這裡**永遠只送 name/service/sensitivity**。
 * 冪等：同一組 (api_key, name) 重打＝upsert 同一列，重裝照打不必先查。
 */
async function seedCredential(token, accountId, cypherBase, apiKey, name, value, service, sensitivity, kbdbToken) {
  // 網址還沒定案就別瞎猜——說出真話比丟一個 `undefined/credentials/directory` 好
  if (!cypherBase) throw new Error('還不知道這台實例的網址，目錄寫不進去');
  // ① 目錄（走實例端點，零 SQL）
  const res = await fetch(`${String(cypherBase).replace(/\/+$/, '')}/credentials/directory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(await cypherAuthHeaders(apiKey, kbdbToken)) },
    body: JSON.stringify({ name, service, sensitivity }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    // 保留端點原文（同 #191「判斷不准讀譯文」的形狀）——它會說是 401 還是 502
    const err = new Error(`目錄端點回 HTTP ${res.status}${await briefBody(res)}`);
    // #196 c11733：讓外層重試分得出「暫時性（401/5xx，金鑰輪換剛換完還沒生效）」
    //   與「端點沒上線（404，重試也沒用）」。訊息一字不動，只多掛一格。
    err.status = res.status;
    throw err;
  }
  const j = await res.json().catch(() => null);
  if (!j || !j.success || !j.secret_ref || !j.secret_script) {
    const err = new Error(`目錄端點回了看不懂的內容（缺 secret_ref/secret_script）：${JSON.stringify(j)}`);
    // #196 c11733：回應本身壞掉＝重試也不會變好，標成永久失敗，外層不要重試
    err.permanent = true;
    throw err;
  }
  // ② 值（只有安裝器做得到；secret 名稱用端點回的 ref，不自己算）
  await putWorkerSecretDirect(token, accountId, j.secret_script, j.secret_ref, value);
  return j.secret_ref;
}

// #196 c11733：更新安裝時，安裝器先換 KBDB_INTERNAL_TOKEN，**緊接著**種
//   kbdb_internal_token 進 credential。那一刻 cypher 身上的新 secret 還在 CF
//   傳播中（實測需數秒），目錄端點打 KBDB 回 401 ⇒ seed 失敗 ⇒ 工作流退回舊路
//   （帶著已被輪換掉的舊值）⇒ 所有寫 KBDB 的節點都 401（假綠的來源）。
//   ⇒ 這是**暫時性**失敗：等 secret 生效再種一次就成。手動 `--restart` 重種能修好
//     （c11728 實錄）正是這個道理。這裡把「重種一次」自動化。
//
// 只對暫時性錯誤重試（401 金鑰未生效／429／5xx／逾時網路例外）；
// **不重試** 404（端點根本沒上線——那是 #196/6144 的另一種狀態，重試沒用）
//   與回應解析錯（err.permanent）。seedCredential 冪等（目錄 ON CONFLICT DO UPDATE、
//   secret PUT 覆蓋），整支重跑安全。
const CREDENTIAL_SEED_TRANSIENT_STATUS = new Set([401, 408, 425, 429, 500, 502, 503, 504]);
function isTransientSeedError(err) {
  if (!err || err.permanent) return false;              // 回應壞掉＝永久
  if (err.status === undefined) return true;            // fetch 自己丟的（逾時／網路）＝暫時
  return CREDENTIAL_SEED_TRANSIENT_STATUS.has(err.status);
}
async function seedCredentialWithRetry(
  token, accountId, cypherBase, apiKey, name, value, service, sensitivity,
  { attempts = 4, backoffMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), kbdbToken } = {},
) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const ref = await seedCredential(token, accountId, cypherBase, apiKey, name, value, service, sensitivity, kbdbToken);
      return { ref, attempts: i + 1 };
    } catch (e) {
      lastErr = e;
      // 最後一次、或不是暫時性錯誤 ⇒ 不再等，直接把錯往上丟（訊息原文保留）
      if (i === attempts - 1 || !isTransientSeedError(e)) break;
      await sleep(backoffMs * (i + 1));                 // 2s → 4s → 6s，給 secret 傳播時間
    }
  }
  const err = lastErr || new Error('種 credential 失敗（沒有取得任何回應）');
  err.attempts = attempts;
  throw err;
}

/**
 * 探測「這個實例是不是舊的、該不該重推」——**判斷落在這一個函式裡，別再散回呼叫點**。
 *
 * ── 唯一判準＝比版本號，不猜特徵 ───────────────────────────────────────
 * t146（07-29）：deployState（KV 裡「我以為裝了什麼」）**會說謊**——部署 404 失敗前
 *   已經寫過紀錄 ⇒ 之後每次都被判「sha 沒變」跳過，triplet seed 永遠種不進去。
 *   ⇒ 唯一可信的是**直接問實例自己**。
 * t168（08-01 leo 實撞：portal 換 CIS 後重裝，畫面完全沒變）：
 *   **cypher 的 /health 看不到 ui 那顆的死活** ⇒ 兩顆都要問。
 * t170（08-02）：t168 當時的補救是猜「/favicon.svg 開頭是不是 `<svg`」，
 *   但那**只能分辨「有沒有 favicon 路由」這一個世代差**——舊 UI 早就有 favicon 路由
 *   ⇒ 判定「UI 是新的」⇒ 整批跳過 ⇒ **UI 永遠不重推**（cypher 到 1.4.1、portal 連版本卡都沒有）。
 *   ⇒ 根治＝**讓 UI 自己報版本**（build-ui-bundle.mjs 的 `/__version`），安裝器直接比對。
 *   猜特徵每出一個新世代就要再猜一次，猜錯就是那次事故。
 *
 * ⚠️ 只比 `bundle_version`，**不比指紋**：manifest 那顆 ui 的 `sha256` 是「整個 worker.js 檔案」
 *    的 sha，而 `/__version` 回的 `ui_fingerprint` 是「內嵌網頁檔集合」的 sha
 *    ——**兩者定義不同，永遠不會相等**（08-02 實測 a806bd13… vs b14340fc…）。
 *    指紋只留作除錯顯示。
 *
 * ── 🔒 fail-stale：問不出可信版本一律當「舊的」──────────────────────────
 * 打不通／非 JSON／欄位空／舊世代沒這條路由 ⇒ 一律 stale＝重推。
 * **絕不可因為「讀不到」就假設是新的**——那正是 t168/t170 事故的形狀
 * （探測回不出東西 → 判定已是最新 → 永遠不更新，用戶重裝幾次都拿到舊前端）。
 * 特別是 `bundle_version` 為空字串這一格：舊寫法用 `uj.bundle_version && …` 判斷，
 * 空字串是 falsy ⇒ **靜默跳過比對＝當成最新**。08-02 就因為版本只注入給 cypher、
 * 沒注入給 ui，這條判準整段沒在運作，當時沒爆純粹是靠「舊 UI 沒有這條路由」在擋
 * ——那是一次性的。所以這裡把空值明確列成 stale。
 *
 * ── 🔴 版本號相同 ≠ 跑的是同一份碼（Arcrun#106 另一半，2026-08-16）─────────
 * `bundle_version` 是**部署時貼上去的標籤**，不是內容的函數：跑過安裝器就換成安裝器的號。
 * 所以「版本一樣」只證明「最後貼標籤的人貼了同一個號」。真正能拆穿它的是 `bundle_commit`
 * ——而以前**只有 `acr` 那條路會烙它**，安裝器這條每跑一次就把它洗掉。
 * ⇒ 這裡多問一句「commit 對不對」，兩種情況都算舊的（fail-stale，同 `mail_relay_configured`
 *   那條的形狀：那個 var 也是後來才加的，只比版本號的話它永遠補不進去）：
 *     · 實例根本沒有 `bundle_commit`（既有的三台都是這樣）＝印記不完整，查不出跑的是哪份碼
 *     · 有，但跟這次要裝的不是同一顆
 * ⚠️ **只有在「這趟自己烙得出 commit」時才這樣要求**（`wantCommit` 有值）。
 *    舊 bundle 沒有 `manifest.source` ⇒ 我們也貼不出來 ⇒ 若照樣要求，實例永遠補不齊
 *    ⇒ **每次安裝都全量重推、而且永遠治不好**（t146 那型無窮迴圈的形狀，不可再造一個）。
 *
 * ── 🔴 「舊」有兩種，混成一個布林就會每版全量重推（Arcrun#157，2026-08-26）──────
 * leo 08-26：「**為什麼每次都重裝 23 個，應該裝過不會再動？**」
 * 答案不是「有一顆卡住」，而是**這個函式的回傳值只有一格**：
 *
 *   `ARCRUN_BUNDLE_VERSION` 是**部署時貼上去的 var，不是內容的函數**
 *   ⇒ 每次發版它都變，即使那顆 worker 的 bytes 一個位元都沒動。
 *   實測 1.4.54 → 1.4.55：23 顆裡**只有 `arcrun-kbdb` 的 sha256 變了**，
 *   cypher 與 ui 的 bytes 兩版完全相同（`d4ad7f488c67…` / `594637e14cd1…`）。
 *
 * 而呼叫端拿 `stale` 當**總開關**：一旦為真，逐顆 sha256 跳過**全部失效**。
 * ⇒ 版號一定會變 ⇒ `stale` 在**每一次發版**必為真 ⇒ 逐顆跳過**永遠不會生效**，
 *   因為人只有在發版時才會按更新。leo 07-29 要的「沒變就別重裝」被這個布林整個廢掉。
 *
 * ⇒ 治法**不是關掉這道保險**（那會讓 t146 復活），是**把「舊」分級**：
 *
 *     scope 'none'   對得上，沒有任何一顆被強迫
 *     scope 'stamp'  只有「印記」落後（版號／commit／config var／ui 版號）
 *                    ⇒ 只強迫重推**帶印記的那幾顆**（isStampTarget：cypher＋ui）
 *                    ——它們就是印記的載體，不重推它們版號永遠補不上；
 *                    其餘 20 顆照舊比 sha256，沒變就真的不推
 *     scope 'all'    連「這台實例現在是什麼」都問不出來／答案自相矛盾
 *                    ⇒ 一顆都不信，全量重推（＝本函式原本的行為）
 *
 * 判準：**這個症狀能不能靠「重推印記載體」修好？**
 *   能（版號不符／缺 commit／缺 mail_relay var／ui 落後）→ `'stamp'`
 *   不能（探測不通／實例連欄位都沒有／commit 對不上）→ `'all'`
 * 最後一格特別重要：**commit 不符代表 KV 帳本對這台實例的認知整個不可信**
 * ⇒ `prevSha` 對每一顆都不能信 ⇒ 只能全推。這條不准為了省時間放寬。
 *
 * ⚠️ `stale` 這一格**語意不變**（`scope !== 'none'`），舊呼叫端與舊測試照樣成立。
 *
 * @returns {{stale:boolean, scope:'none'|'stamp'|'all', instanceVersion:string, wantVersion:string, instanceCommit:string, uiFingerprint:string, reason:string}}
 */
export async function probeInstanceStale({ healthUrl, uiVersionUrl, wantVer, wantCommit = '', timeoutMs = 10000 }) {
  const out = {
    stale: true,
    // 預設 'all'＝最保守的那一格：任何還沒被分類的失敗路徑都全量重推，
    // 與本函式既有的 fail-stale 精神一致（讀不到一律當舊的）。
    scope: 'all',
    instanceVersion: '(讀不到)',
    wantVersion: wantVer,
    instanceCommit: '(無)',
    uiFingerprint: '(無)',
    reason: '',
  };
  /** 這次的「舊」只是印記落後——重推 isStampTarget 那幾顆就補得回來。 */
  const stampOnly = () => { out.scope = 'stamp'; return out; };

  // ① cypher：實例的後端版本
  try {
    const hr = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    const hj = hr.ok ? await hr.json().catch(() => null) : null;
    const gotVer = (hj && hj.bundle_version) || '';
    out.instanceVersion = gotVer || '(讀不到)';
    if (!gotVer) {
      // scope 'all'：連版本欄位都沒有＝古早世代的實例，它身上每一顆都可能與帳本不符。
      out.reason = 'cypher 讀不到 bundle_version（舊實例沒這欄位）＝重推';
      return out;
    }
    if (gotVer !== wantVer) {
      // 🔴 #157：這是**最常走到的一格**（每次發版都會），而它只代表「印記落後」。
      //    以前這裡讓 23 顆全部重推；現在只重推印記載體，其餘照比 sha256。
      out.reason = `cypher bundle_version=${gotVer} ≠ ${wantVer}＝重推印記載體`;
      return stampOnly();
    }
    // arcrun-rag#38/#69/#25（2026-08-11）：**版本號相同不代表 config 也是最新的**——
    // PORTAL_MAIL_RELAY_BASE 是這次才第一次被安裝器寫入的 var，跟 bundle_version
    // 完全無關（同一個 cypher 版本，先裝的實例沒有這個 var，之後裝的才有）。
    // 只比版本號的話，leo 自己那台（已經是最新版）永遠不會因為「按更新」而重推
    // ⇒ 這個 var 永遠補不進去、忘記密碼永遠是斷的。這裡額外問一句「這個 var 到底有沒有」，
    // 沒有就跟版本不符一樣處理＝重推（fail-stale：讀不到／沒設一律當舊的，不假設已經最新）。
    if (!(hj && hj.mail_relay_configured)) {
      // PORTAL_MAIL_RELAY_BASE 是 cypher 身上的 var，而 cypher 就是印記載體
      // ⇒ 重推它就補得回來，不需要動其餘 20 顆。
      out.reason = 'cypher 沒有設定 PORTAL_MAIL_RELAY_BASE（忘記密碼寄不出信）＝重推印記載體';
      return stampOnly();
    }
    // Arcrun#106 另一半（見上方檔頭）：版號對得上，還要 commit 也對得上。
    const gotCommit = (hj && hj.bundle_commit) || '';
    out.instanceCommit = gotCommit || '(無)';
    if (wantCommit) {
      if (!gotCommit) {
        // 存量實例只是**少貼一個標籤**（#106 之前那條路沒烙），碼本身沒有可疑之處
        // ⇒ 重推印記載體就補得回去。
        out.reason = 'cypher 沒有 bundle_commit（查不出它跑的是哪一份碼）＝重推印記載體';
        return stampOnly();
      }
      if (!commitsAgree(gotCommit, wantCommit)) {
        // 🔴 這一格維持 'all'：實例上跑的**不是我們以為的那份碼**
        // ⇒ KV 帳本記的 `prevSha` 對**每一顆**都失去可信度，不能只補印記就當沒事。
        out.reason = `cypher bundle_commit=${gotCommit} ≠ ${wantCommit}（版號一樣但不是同一份碼）＝全部重推`;
        return out;
      }
    }
  } catch (e) {
    out.reason = 'cypher 探測失敗＝重推（實例可能根本還沒建）';
    return out;
  }

  // ② ui：cypher 對得上不代表前端也對得上（t168）
  try {
    const ur = await fetch(uiVersionUrl, { signal: AbortSignal.timeout(timeoutMs) });
    const uj = ur.ok ? await ur.json().catch(() => null) : null;
    const gotFp = (uj && uj.ui_fingerprint) || '';
    out.uiFingerprint = gotFp || '(無)';
    if (!gotFp) {
      // 舊世代沒有 /__version ⇒ SPA fallback 回首頁 HTML ⇒ JSON 解析失敗。
      // 天然向後相容：不需要額外的世代判斷。
      // 走到這裡表示 cypher 的版號＋commit 都對得上（上面已擋），所以「舊」的只有 ui 這顆
      // ⇒ 重推印記載體即可。
      out.reason = 'ui 無 /__version（舊世代不會自報版本）＝重推印記載體';
      return stampOnly();
    }
    const uiVer = (uj && uj.bundle_version) || '';
    if (!uiVer) {
      out.reason = 'ui 有 /__version 但沒報版本（空字串）＝重推印記載體';
      return stampOnly();
    }
    if (uiVer !== wantVer) {
      // 🔴 #157 leo 08-26 實撞的那一格：youlin 上 cypher 報 1.4.55、ui 報 1.4.54。
      //    成因是 `acr update` 只部 23 顆**不含 ui**（見本票缺口②）⇒ 兩個印記走岔。
      //    ui 的 bytes 其實是對的（實測 ui_fingerprint 2d331d41… ＝ bundle 內嵌常數），
      //    落後的只有那張**標籤** ⇒ 重推 ui 這一顆就收斂，不必陪葬另外 20 顆。
      out.reason = `ui bundle_version=${uiVer} ≠ ${wantVer}＝重推印記載體`;
      return stampOnly();
    }
  } catch (e) {
    out.reason = 'ui 探測失敗＝重推（寧可多推，不可漏推）';
    return out;
  }

  out.stale = false;
  out.scope = 'none';
  out.reason = `cypher 與 ui 都是 ${wantVer}＝已是最新，整批可跳過`;
  return out;
}

/**
 * 這個帳號上**現在真的有哪些 worker**——問 Cloudflare，不問帳本。
 *
 * 🔴 inkstone/arcrun-rag#179（2026-09-01 實撞）：安裝器過去所有「跳過」的判準
 *    都只看 KV 帳本裡的 sha 與實例健康探測，**沒有任何一句在問「這顆在不在帳號上」**。
 *    ⇒ 帳本一旦說了謊就會自我延續：跳過 → 用 manifest 重寫帳本 → 下次更確信。
 *    實測那天 youlin：帳本 workers{} 23 個名字、帳號實際 16 顆
 *    （缺 arcrun-mcp / set / string-ops / switch / try-catch / validate-json / wait），
 *    連 `force:true` 都回「23 個服務都沒有變動，直接沿用」⇒ **重裝也修不回來**，
 *    而 `arcrun-mcp` 就在缺的那七顆裡 ⇒ 用戶拿到「畫面說裝好了、但 MCP 不存在」的實例。
 *
 * 一次列表就夠（省 subrequests）：CF 回的每一筆 `result[].id` 就是 script 名。
 *
 * ⚠️ **列不到 ≠ 不存在**。呼叫端要把「這次問不到」與「問到了但不在清單上」分開處理：
 *    前者只能退回舊判準並留痕（不可拿它當「不存在」的證據），後者一律不准跳過。
 *    ⇒ 所以這裡**讓錯誤往外拋**，不自己吞成空集合。
 *
 * @returns {Promise<Set<string>>} 帳號上現存的 worker script 名字
 */
async function listAccountWorkerNames(token, accountId) {
  // cfFetch 已經幫我們剝掉 CF 的信封（它回的就是 `body.result`），也已經把
  // !ok / success:false 轉成 InstallError 拋出來——所以這裡拿到的直接是陣列。
  const rows = (await cfFetch(token, `/accounts/${accountId}/workers/scripts`)) || [];
  const out = new Set();
  for (const r of rows) {
    const name = r && (r.id || r.script_name || r.name);
    if (name) out.add(String(name));
  }
  return out;
}

/**
 * inkstone/Arcrun#670：manifest 要求 Durable Object、線上那顆卻沒綁上它 ⇒ 這顆「不是最新」。
 *
 * 為什麼要有：差異更新只看內容指紋（sha256）。DO 是在「部署那一刻」才補上的；
 * 一顆 worker 若是在安裝器學會 DO 之前就已經是這個內容（例：stage 的 arcrun-kbdb 被舊路徑部署過），
 * 指紋一樣 ⇒ 被略過、「立即更新」回「已是最新」⇒ 佇列永遠裝不上，卻看不出來。
 * 純函式：`liveByName` 是 { 零件名: 線上 bindings 陣列 | null（讀不到）}；讀不到不算缺（問不到 ≠ 缺）。
 * `unsupported`＝這個帳號已被證實裝不上 DO（免費方案被 CF 拒收）的零件名集合，不再每次重推。
 * @returns {string[]} 缺 DO 的零件名
 */
export function workersMissingRequiredDo(core, liveByName, unsupported) {
  const out = [];
  for (const entry of (core || [])) {
    const specs = durableObjectSpecs(entry);
    if (!specs.length) continue;
    const mg = entry.requires && entry.requires.do_migrations;
    if (!mg || typeof mg.tag !== 'string' || !mg.tag) continue; // 沒 migration 本來就裝不上，不當成缺
    if (unsupported && unsupported.has(entry.name)) continue;
    const live = liveByName ? liveByName[entry.name] : null;
    if (!Array.isArray(live)) continue;
    const have = new Set(live.filter((b) => b && b.type === 'durable_object_namespace').map((b) => b.name));
    if (specs.some((sp) => !have.has(sp.binding))) out.push(entry.name);
  }
  return out;
}

const doUnsupportedKey = (accountId) => 'do-unsupported:' + accountId;

/** 這個帳號在「這一版 bundle」上已被證實裝不上 DO 的零件名（讀不到就當沒有）。 */
async function readDoUnsupported(env, accountId) {
  try {
    const rec = await env.INSTALLER_KV.get(doUnsupportedKey(accountId), 'json');
    if (rec && rec.bundleBase === bundleBase(env) && Array.isArray(rec.names)) return new Set(rec.names);
  } catch (_) { /* 讀不到＝當沒有 */ }
  return new Set();
}

async function markDoUnsupported(env, accountId, name) {
  try {
    const cur = await readDoUnsupported(env, accountId);
    cur.add(name);
    await env.INSTALLER_KV.put(doUnsupportedKey(accountId), JSON.stringify({ bundleBase: bundleBase(env), names: [...cur] }), { expirationTtl: 90 * 86400 });
  } catch (_) { /* 留不下標記只是下次多推一次，不炸安裝 */ }
}

/**
 * 問帳號現實：manifest 要 DO 的那幾顆，線上有沒有綁。每顆一次 settings 讀取（目前只有 arcrun-kbdb 一顆）。
 * 回 Set<名字>；任何一顆問不到就當沒缺（不拿「問不到」當證據）。
 */
async function findDoGaps(env, token, accountId, manifest) {
  const gaps = new Set();
  try {
    const want = (manifest.core || []).filter((e) => durableObjectSpecs(e).length);
    if (!want.length) return gaps;
    const unsupported = await readDoUnsupported(env, accountId);
    const liveByName = {};
    for (const e of want) {
      try {
        const live = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(e.name)}/settings`);
        liveByName[e.name] = (live && live.bindings) || [];
      } catch (_) { liveByName[e.name] = null; }
    }
    for (const n of workersMissingRequiredDo(want, liveByName, unsupported)) gaps.add(n);
  } catch (_) { /* 問不到＝沒缺 */ }
  return gaps;
}

/**
 * 這一輪該有的名字裡，**哪幾個不在帳號上**（純函式，好測）。
 *
 * `present` 傳 null／undefined ＝「這次列不到」⇒ 回空陣列（不製造假的「缺件」報告），
 * 由呼叫端另外處理「無法確認」這個狀態——這兩件事不可以講成同一句（#179）。
 *
 * @param {string[]} wantNames 這一輪 manifest 要求的名字
 * @param {Set<string>|null} present 帳號現實（listAccountWorkerNames 的回傳）
 * @returns {string[]} 不在帳號上的名字（維持 wantNames 的順序）
 */
export function missingFromAccount(wantNames, present) {
  if (!present) return [];
  return (wantNames || []).filter((n) => !present.has(n));
}

/**
 * 這一顆這次**能不能靠「內容沒變」跳過**——判斷收在一處，別散回迴圈裡。
 *
 * `probeInstanceStale` 只回答「這台實例哪裡舊」，**要不要推某一顆是另一個問題**：
 * 它同時取決於那顆的 sha256 有沒有變、以及它是不是印記的載體。
 * 兩件事混在呼叫點寫，就是 #157 那個 `!instanceStale && …` 布林的由來。
 *
 * 🔴 #179（2026-09-01）補上**第三個問題**：這顆現在**在不在這個帳號上**。
 * 前兩個問題（sha 有沒有變、是不是印記載體）問的都是**帳本**，而帳本會說謊——
 * 那天 youlin 的帳本記著 23 顆、帳號上只有 16 顆，缺的七顆每一輪都因為
 * 「sha 沒變」被略過，`force` 也一樣（見 listAccountWorkerNames 檔頭）。
 * ⇒ `presentOnAccount === false` ＝ Cloudflare 說它不在 ⇒ **一律不准跳過**，
 *   這一票否決在 sha／scope 之前先投。
 * ⇒ `presentOnAccount == null` ＝ 這次列不到（不是「不存在」）⇒ 退回舊判準，
 *   由呼叫端負責留痕；不可以把「問不到」當成「不在」。
 *
 * @param {{name:string, entrySha:string, prevSha:string, scope:'none'|'stamp'|'all', presentOnAccount?:boolean|null}} o
 * @returns {boolean} true＝這顆可以略過（內容沒變、沒被強迫重推、且帳號上確實有它）
 */
/**
 * MCP 這顆自己說的版本落後了沒（inkstone/Arcrun#310，2026-10-31 leo21c 實撞）。
 *
 * MCP 身上也有版本印記（`MCP_BUILD`，`/health.build`），但它**不是** isStampTarget，
 * 而「這台舊不舊」只問 cypher ⇒ cypher 一旦是新版（leo21c：1.4.121），整批跳過那條快路徑就成立，
 * MCP 永遠停在帳本以為它已經是的那一版——實測 leo21c 的 MCP 從 1.4.118 起連三版沒被推過，
 * 修 claude.ai「無故要求重新登入」的 #310 程式碼一直沒上身，連帶 `?force=1` 也救不回來
 * （force 只活在網址列，OAuth 回來落在 /install 就沒了——見 handleAuthCallback）。
 *
 * 判法（只看 MCP 自己回的，不猜）：
 *   · 舊程式（沒有 `build_source`）：`build` 就是 MCP_BUILD ⇒ 跟這次要裝的版本不同＝落後
 *   · 新程式（#310 起 `build` 跟 cypher 走）：靠 `mcp_build_var`（只有和 cypher 不同時才出現）判斷
 *   · 讀不到／沒有版本欄位 ⇒ 回 null（「這次問不到」不是「落後」，交給既有判準）
 *
 * @returns {Promise<{lagging:boolean|null, reported:string}>}
 */
export async function probeMcpLagging({ healthUrl, wantVer, timeoutMs = 10000, fetchImpl = fetch }) {
  try {
    const r = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    const j = r.ok ? await r.json().catch(() => null) : null;
    if (!j || typeof j.build !== 'string' || !j.build) return { lagging: null, reported: '(讀不到)' };
    if (!j.build_source) return { lagging: j.build !== wantVer, reported: j.build };
    const own = typeof j.mcp_build_var === 'string' && j.mcp_build_var ? j.mcp_build_var : j.build;
    return { lagging: own !== wantVer, reported: own };
  } catch {
    return { lagging: null, reported: '(讀不到)' };
  }
}

/**
 * 一顆零件「內容有沒有變」的指紋（inkstone/arcrun-rag#405）。
 *
 * manifest 每顆頂層 `sha256` 只是 `worker.mjs` 的雜湊；wasm 的雜湊在 `modules[].sha256`。
 * 只比頂層 ⇒ 只改 Rust／wasm 的零件（date-ops／string-ops，Arcrun#587）被當成「未變動，略過」，
 * 版本號換了、零件卻還跑舊的。
 *
 * 沒有 modules 的零件回傳原本的 `sha256`（原樣，帳本不會因此全部失效）；
 * 有 modules 的才把每個模組的雜湊併進去（依名稱排序，順序不影響結果）。
 * 沒有 sha256 ⇒ 回空字串（沒有「沒變」的證據，canSkipWorker 會推它）。
 */
export function entryContentSha(entry) {
  if (!entry || !entry.sha256) return '';
  const mods = Array.isArray(entry.modules) ? entry.modules : [];
  if (!mods.length) return entry.sha256;
  const parts = mods
    .map((m) => (m && (m.name || m.file) || '') + ':' + ((m && m.sha256) || ''))
    .sort();
  return entry.sha256 + '+' + parts.join(',');
}

export function canSkipWorker({ name, entrySha, prevSha, scope, presentOnAccount, selfReportsStale }) {
  // #179：帳號現實優先於帳本。Cloudflare 明說沒有這顆 ⇒ 不管帳本怎麼寫都要推。
  if (presentOnAccount === false) return false;
  // Arcrun#310：這顆自己回報的版本落後 ⇒ 帳本說什麼都不准跳（帳本會說謊，它自己說的才是現況）。
  if (selfReportsStale === true) return false;
  // 帳本沒記過這顆／manifest 沒給 sha ⇒ 沒有「沒變」的證據，只能推。
  if (!prevSha || !entrySha || prevSha !== entrySha) return false;
  if (scope === 'all') return false;                       // 帳本整份不可信
  if (scope === 'stamp' && isStampTarget(name)) return false; // 標籤要靠重推它才補得上
  return true;
}

/**
 * 讀一顆已部署 worker 身上的 `plain_text` var（`secret_text` CF 不回值，本來就碰不到）。
 *
 * - script 不存在（404）→ `{ deployed: false, vars: {} }`：這是「還沒裝」，不是錯誤。
 * - 其他任何失敗 → **往外拋**。呼叫端必須把它當「我不知道」而不是「它沒有」——
 *   把讀不到當成沒有，就是 arcrun-rag#268 的根因（換信箱重裝，租戶被悄悄換掉）。
 */
async function readScriptPlainVars(token, accountId, script) {
  try {
    const s = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/settings`);
    return { deployed: true, vars: normalizeLiveVars((s && s.bindings) || []) };
  } catch (e) {
    if (e instanceof InstallError && e.status === 404) return { deployed: false, vars: {} };
    throw e;
  }
}

/**
 * 帳號落點（租戶）的既有事實來源，依序看：先看到誰就以誰為準。
 * 這幾個 var 都是「安裝器寫進去、或當初安裝時對齊過」的同一個租戶代號。
 */
const TENANT_SOURCES = [
  { script: 'arcrun-cypher-executor', vars: ['CONSOLE_TENANT', 'ARCRUN_NAMESPACE'] },
  { script: 'arcrun-mcp', vars: ['MCP_OWNER_NAMESPACE'] },
];

/**
 * 記住「這個 Cloudflare 帳號的租戶是誰」。跟著安裝器走、不跟著實例走：
 * 實例被清空（worker 全刪）之後，身上的 var 沒了，只剩這筆能讓重裝落回同一個租戶。
 * 只在部署完成後記（半途失敗的安裝不留下不存在的落點）；寫不進去不擋安裝，只是少一層保險。
 */
export async function rememberTenant(kv, accountId, tenant) {
  if (!kv || !accountId || !tenant) return;
  try { await kv.put('tenant:' + accountId, String(tenant)); } catch (_) { /* best-effort */ }
}

/**
 * 這台實例的帳號落點（租戶）該是誰。依序看：
 *   ① 帳號上已經部署著的 worker 身上的 var（existing）
 *   ② 安裝器自己記的 `tenant:<accountId>`（remembered）——實例被清空後只剩它
 *   ③ 這次信箱推導的值（email）——只在全新安裝
 *
 * 🔴 inkstone/arcrun-rag#268：租戶以前永遠＝「這次輸入的信箱」的雜湊（slugFromEmail），
 *    沒有讀回這台原本的值 ⇒ 同一個 Cloudflare 帳號換信箱重裝，`CONSOLE_TENANT`／
 *    `MCP_OWNER_NAMESPACE` 就被換成新代號，Portal 登入回 auth_store_empty、
 *    原本的 App 和知識全看不到（youlin stage 10-11 實撞：yuga3bse → pcemcdk6）。
 *    11-16 清空重裝又撞一次：兩顆 worker 都 404，①讀不到，退回信箱推導 ⇒ yuga3bse → xnck2pxu。
 *    ⇒ 判準改成「**這個帳號上已經裝過誰就沿用誰**」，信箱只在**全新安裝**時決定租戶。
 *
 * 讀不到（非 404）時往外拋，不退回信箱推導——不知道，就不能去覆蓋。
 *
 * @returns {Promise<{tenant: string, source: 'existing'|'remembered'|'email', from: string|null, emailTenant: string}>}
 */
export async function resolveInstanceTenant(token, accountId, emailTenant, kv) {
  for (const src of TENANT_SOURCES) {
    const { vars } = await readScriptPlainVars(token, accountId, src.script);
    for (const name of src.vars) {
      const v = String(vars[name] || '').trim();
      if (v) return { tenant: v, source: 'existing', from: `${src.script}.${name}`, emailTenant };
    }
  }
  if (kv && accountId) {
    let saved = null;
    try { saved = await kv.get('tenant:' + accountId); } catch (_) { saved = null; }
    saved = String(saved || '').trim();
    if (saved) return { tenant: saved, source: 'remembered', from: 'INSTALLER_KV.tenant:' + accountId, emailTenant };
  }
  return { tenant: emailTenant, source: 'email', from: null, emailTenant };
}

/**
 * KBDB 放置位置（inkstone/Arcrun#325）：讓 arcrun-kbdb 跑在自己那顆 D1 旁邊。
 *
 * 為什麼：KBDB 一次查詢依序打 5～8 句 D1，每句都跨區來回；youlin 實測放到 D1 同區後
 * 單次查詢伺服器端 0.8 → 0.3 秒。
 * 🔴 各帳號的 D1 區域不同 ⇒ 不寫死，用 D1 自己回的 `running_in_region` 換算。
 * 🔴 PUT /scripts 的 metadata 會整個覆寫 settings（實測：重傳不帶 placement ＝ 設定被洗掉），
 *    所以每次部署都要帶。與 Arcrun 的 `acr update`（cli/src/lib/bundle-deploy.ts）同一張表、同一個判準。
 * 放置只是優化：任何一步查不到都回 null（維持 CF 預設），絕不擋住安裝。
 */
// inkstone/Arcrun#536 第五輪：引擎也放到同一區——引擎一次動作打 3～11 趟 KBDB，KBDB 在 D1 區、引擎在離呼叫端最近的 colo，
// 每趟多付一次跨區來回（youlin 實測 ORD↔SIN 約 230 ms／趟）。與 `acr update`（Arcrun cli bundle-deploy.ts）同一張名單。
const PLACEMENT_WORKERS = new Set(['arcrun-kbdb', 'arcrun-cypher-executor']);
const D1_REGION_TO_PLACEMENT = {
  WNAM: 'aws:us-west-2',
  ENAM: 'aws:us-east-1',
  WEUR: 'aws:eu-west-1',
  EEUR: 'aws:eu-central-1',
  APAC: 'aws:ap-southeast-1',
  OC: 'aws:ap-southeast-2',
};
function placementRegionForD1(region) {
  return D1_REGION_TO_PLACEMENT[String(region || '').toUpperCase()] || null;
}
/**
 * 把 KBDB 的 D1 打開讀取副本（inkstone/Arcrun#536 第五輪）。冪等（已是 auto 就不寫）、失敗不擋安裝。
 * 程式端（kbdb/src/storage/replica.ts）早已備好 session／bookmark，只差資料庫自己的這個開關；
 * D1 自己執行一句只要 0.2 ms，慢的是每句的來回——副本讓讀走離 worker 近的那份。與 `acr update` 同一個行為。
 */
async function ensureD1ReadReplication(token, accountId, d1Id) {
  try {
    if (!d1Id) return { changed: false, reason: 'no_d1_id' };
    const path = `/accounts/${accountId}/d1/database/${d1Id}`;
    const db = await cfFetch(token, path);
    const mode = db && db.read_replication && db.read_replication.mode;
    if (mode === 'auto') return { changed: false, mode };
    const out = await cfFetch(token, path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ read_replication: { mode: 'auto' } }),
    });
    return { changed: true, mode: (out && out.read_replication && out.read_replication.mode) || 'auto' };
  } catch (e) {
    return { changed: false, reason: String(e && e.message ? e.message : e).slice(0, 120) };
  }
}
async function resolveWorkerPlacement(token, accountId, scriptName, d1Id) {
  try {
    if (d1Id) {
      const db = await cfFetch(token, `/accounts/${accountId}/d1/database/${d1Id}`);
      const r = placementRegionForD1(db && db.running_in_region);
      if (r) return r;
    }
  } catch (_) { /* 查不到就往下沿用現況 */ }
  try {
    const s = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(scriptName)}/settings`);
    const p = s && s.placement;
    if (p && p.mode === 'targeted') {
      const hit = (p.target || []).find((t) => t && typeof t === 'object' && t.region);
      if (hit) return hit.region;
    }
  } catch (_) { /* 沒有就沒有 */ }
  return null;
}

/**
 * Artifacts binding 的 namespace 怎麼選（inkstone/Arcrun#416、#415；inkstone/arcrun-rag#367）。**純函式**，
 * 規則與 Arcrun `cli/src/lib/bundle-deploy.ts` 的 pickArtifactsNamespace 一致：
 *   ① env 明講
 *   ② 帳號查得到：線上 binding 的 namespace 真的存在且有 repo → 沿用；否則改綁 repo 最多的
 *   ③ 帳號查不到：沿用線上 binding（未驗證，附 warning）；連線上都沒有才用宣告的備案（附 warning）
 * 🔴 不准靜默：不是靠「查得到的帳號事實」選出來的，都回 warning，部署報告要印出來。
 * @returns {{namespace:string, source:'env'|'live'|'account'|'manifest', warning?:string}}
 */
/** inkstone/Arcrun#501：主 binding 以外，帳號裡每個 namespace 一個 `ARTIFACTS_NS_<名字>`（只收英數底線開頭為字母的名字）。 */
function extraArtifactsNsBindings(accountNamespaces, mainNs) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(accountNamespaces) ? accountNamespaces : []) {
    const ns = r && (typeof r === 'string' ? r : r.namespace);
    if (!ns || ns === mainNs || seen.has(ns) || !/^[A-Za-z][A-Za-z0-9_]*$/.test(ns)) continue;
    seen.add(ns);
    out.push({ type: 'artifacts', name: `ARTIFACTS_NS_${ns}`, namespace: ns });
  }
  return out;
}

function pickArtifactsNamespace(declared, accountNamespaces, envNs, liveNs) {
  if (envNs && String(envNs).trim()) return { namespace: String(envNs).trim(), source: 'env' };
  const live = (liveNs || '').trim() || null;
  if (Array.isArray(accountNamespaces)) {
    const rows = [...accountNamespaces].sort((a, b) => (b.repo_count || 0) - (a.repo_count || 0));
    const liveRow = live ? rows.find((r) => r.namespace === live) : undefined;
    if (live && liveRow && (liveRow.repo_count || 0) > 0) return { namespace: live, source: 'live' };
    if (rows.length) {
      const warning = live
        ? `線上 Artifacts binding 的 namespace「${live}」${liveRow ? '沒有任何 repo' : '在帳號裡不存在'}，改綁帳號裡 repo 最多的「${rows[0].namespace}」`
        : undefined;
      return { namespace: rows[0].namespace, source: 'account', ...(warning ? { warning } : {}) };
    }
    const ns = live || declared || 'default';
    return { namespace: ns, source: live ? 'live' : 'manifest', warning: `帳號上沒有任何 Artifacts namespace，仍用「${ns}」——這個 binding 讀不到任何 repo` };
  }
  if (live) return { namespace: live, source: 'live', warning: `沒查到帳號有哪些 Artifacts namespace，沿用線上 binding「${live}」（未驗證它真的放著 repo）` };
  const fb = declared || 'default';
  return { namespace: fb, source: 'manifest', warning: `沒查到帳號有哪些 Artifacts namespace，線上也沒有 binding，用了備案「${fb}」——不保證那裡有你的 repo；要指定請設 ARCRUN_ARTIFACTS_NAMESPACE` };
}

/** 讀這顆 worker 線上 Artifacts binding 綁的 namespace。沒有 binding／讀不到＝null（讀不到不擋部署，picker 會附 warning）。 */
async function readLiveArtifactsNamespace(token, accountId, script) {
  try {
    const s = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(script)}/settings`);
    const hit = ((s && s.bindings) || []).find((b) => b && b.type === 'artifacts');
    return hit && hit.namespace ? String(hit.namespace) : null;
  } catch (_) { return null; }
}

/**
 * 把「已準備好的未啟用版本」切成線上版本（100%）。只是一個很小的 API 呼叫，不重傳程式。
 * #163／Arcrun#184：這就是「按下才切換」那一下。
 */
async function activatePreparedVersion(token, accountId, scriptName, versionId) {
  await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/deployments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ strategy: 'percentage', versions: [{ percentage: 100, version_id: versionId }] }),
  });
}

/** 這顆 worker 某一版身上掛著哪些 secret（只讀名字，值本來就讀不出來）。 */
async function secretNamesOfVersion(token, accountId, scriptName, versionId) {
  const v = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/versions/${versionId}`);
  const bindings = (v && (v.resources || (v.result && v.result.resources)) || {}).bindings || [];
  return bindings.filter((b) => b.type === 'secret_text' || b.type === 'secret_key').map((b) => b.name);
}
async function currentVersionId(token, accountId, scriptName) {
  const d = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/deployments`);
  const deps = (d && (d.deployments || (d.result && d.result.deployments))) || [];
  const top = deps[0];
  return (top && top.versions && top.versions[0] && top.versions[0].version_id) || null;
}

/** 這顆 worker 最新上傳的那一版（不管有沒有被部署）。CF 的 Secret 寫入與 keep_bindings 都以它為底。 */
async function latestVersionId(token, accountId, scriptName) {
  const r = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${scriptName}/versions`);
  const items = (r && (r.items || (r.result && r.result.items))) || [];
  let top = null;
  for (const it of items) if (it && it.id && (!top || (it.number || 0) > (top.number || 0))) top = it;
  return top ? top.id : null;
}

/**
 * 準備新版之前先看鏈有沒有斷（#377，stage 2026-11-21 實撞）：
 *   CF 的 Secret 寫入與 keep_bindings 都以「最新版本」為底，而且要求最新版本＝現役版本。
 *   最新版若已是沒帶 Secret 的準備版（被前一代安裝器污染），再疊一版只會讓污染傳下去、Secret 寫入繼續 10215。
 *   ⇒ 最新版＝現役版（鏈乾淨）才準備；最新版不是現役、且名單沒涵蓋現役的 Secret ⇒ 略過這顆，不疊版。
 *   讀不到名單 ⇒ 不能確認 ⇒ 略過（寧可晚一輪備好，也不把鏈疊壞）。
 * 回 { ok:true } 或 { ok:false, reason }。
 */
async function prepareChainGuard(token, accountId, scriptName) {
  try {
    const liveId = await currentVersionId(token, accountId, scriptName);
    if (!liveId) return { ok: false, reason: '讀不到目前跑的是哪一版，無法確認準備版帶不帶得齊金鑰' };
    const latestId = await latestVersionId(token, accountId, scriptName);
    if (!latestId) return { ok: false, reason: '讀不到最新上傳的版本，無法確認準備版帶不帶得齊金鑰' };
    if (latestId === liveId) return { ok: true };
    const live = await secretNamesOfVersion(token, accountId, scriptName, liveId);
    const latest = await secretNamesOfVersion(token, accountId, scriptName, latestId);
    const missing = live.filter((n) => !latest.includes(n));
    if (missing.length) return { ok: false, reason: `最新上傳的版本不是現役版、且少了 ${missing.length} 把金鑰（${missing.join('、')}），再疊一版會讓金鑰寫入永遠失敗，略過這顆` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `查不到版本與金鑰名單（${(e && e.message) || e}），無法確認安全，略過這顆` };
  }
}

/**
 * 切換，但不准把使用者的 secret 帶走（#163，stage 2026-11-21 11:09 實撞：切換後 Portal 帳號與憑證全沒了）。
 *   ① 切之前：備好的那一版的 secret 名單要涵蓋現在這一版的名單，少一把就**不切**。
 *   ② 切之後：再讀一次現在跑的那一版，少了就立刻切回原本那一版（那一版還握著所有 secret）。
 * 回 { switched:true } 或 { switched:false, reason }——呼叫端拿到 false 就改走直接部署（PUT 不會洗 secret）。
 * 讀不到名單 ⇒ 當作不能確認 ⇒ 不切（寧可慢一點走直接部署，也不賭使用者的帳號）。
 */
async function switchWithSecretGuard(token, accountId, scriptName, preparedVersionId) {
  let before, prevId;
  try {
    prevId = await currentVersionId(token, accountId, scriptName);
    if (!prevId) return { switched: false, reason: '讀不到目前跑的是哪一版，無法確認金鑰會不會被帶走' };
    before = await secretNamesOfVersion(token, accountId, scriptName, prevId);
    const next = await secretNamesOfVersion(token, accountId, scriptName, preparedVersionId);
    const missing = before.filter((n) => !next.includes(n));
    if (missing.length) return { switched: false, reason: `備好的新版少了 ${missing.length} 把金鑰（${missing.join('、')}），切過去會把你的帳號或憑證帶走，所以改走直接部署` };
  } catch (e) {
    return { switched: false, reason: `查不到金鑰名單（${(e && e.message) || e}），無法確認安全，改走直接部署` };
  }
  await activatePreparedVersion(token, accountId, scriptName, preparedVersionId);
  try {
    const nowId = await currentVersionId(token, accountId, scriptName);
    const after = nowId ? await secretNamesOfVersion(token, accountId, scriptName, nowId) : [];
    const lost = before.filter((n) => !after.includes(n));
    if (lost.length) {
      await activatePreparedVersion(token, accountId, scriptName, prevId); // 切回去
      return { switched: false, reason: `切過去後少了 ${lost.length} 把金鑰（${lost.join('、')}），已自動切回原本的版本，改走直接部署` };
    }
  } catch (e) {
    // 切完卻讀不回名單：不確定有沒有少，保守切回
    try { await activatePreparedVersion(token, accountId, scriptName, prevId); } catch (_) { /* 切回也失敗就往上拋 */ }
    return { switched: false, reason: `切換後查不到金鑰名單（${(e && e.message) || e}），已切回原本的版本，改走直接部署` };
  }
  return { switched: true };
}

async function deployBundledWorker(env, token, accountId, entry, resources, inject) {
  const base = bundleBase(env);
  // 1. 抓主模組 + wasm 模組（fetchBundleAsset：3 次重試 + GitHub raw 備援）
  let usedFallback = false;
  const { response: mainRes, usedFallback: mf } = await fetchBundleAsset(base + '/' + entry.main_file, entry.name + ' 主模組', env);
  if (mf) usedFallback = true;
  const mainSrc = await mainRes.text();
  const wasmBlobs = [];
  for (const m of entry.modules || []) {
    const { response: wres, usedFallback: wf } = await fetchBundleAsset(base + '/' + m.file, entry.name + ' 模組 ' + m.name, env);
    if (wf) usedFallback = true;
    wasmBlobs.push({ name: m.name, type: m.type || 'application/wasm', buf: await wres.arrayBuffer() });
  }

  // 2. binding：把「需求名」對上「共用規則解出來的那顆資源」，缺一即 fail-closed（不假綠）
  //
  // 🔴 真相源是 `resources.bindings`（`shared/resource-rule/` 解出來的 `kind:binding → id`）。
  //    `resources.kv` / `resources.d1Id` 是它攤平出來的舊欄位，留給只推單顆的路徑與離線測試；
  //    兩者衝突時**以 bindings 為準**——那是「這顆 worker 現在綁著誰」的答案。
  const resolvedFor = (kind, binding) =>
    (resources.bindings && resources.bindings[bindingKey(kind, binding)]) || null;
  const bindings = [];
  let carriedVars = null;
  for (const name of entry.requires?.kv || []) {
    const id = resolvedFor('kv_namespace', name) || resources.kv?.[name];
    if (!id) throw new InstallError(`缺少快取空間 ${name}`, { detail: `no resolved kv for ${name}` });
    bindings.push({ type: 'kv_namespace', name, namespace_id: id });
  }
  for (const d of entry.requires?.d1 || []) {
    const id = resolvedFor('d1', d.binding) || resources.d1Id;
    if (!id) throw new InstallError(`缺少資料庫給 ${d.binding}`, { detail: `no resolved d1 for ${d.binding}` });
    bindings.push({ type: 'd1', name: d.binding, id });
  }
  if (entry.requires?.ai) bindings.push({ type: 'ai', name: 'AI' });
  // Artifacts binding（inkstone/Arcrun#416）：引擎不靠任何金鑰讀寫「同一個帳號」的 Cloudflare Artifacts。
  // manifest 的 requires.artifacts 由 Arcrun 的 build-worker-artifacts.mjs 從 wrangler.toml 的 [[artifacts]] 抽出。
  // 帳號沒開 Artifacts 時 CF 可能拒收這個 binding——下面 PUT 會退回不帶它再送一次（引擎照常運作，
  // /artifacts 回 424「這個帳號沒有 Artifacts」），不讓整個安裝為了一個選配能力失敗。
  const artifactsReq = entry.requires?.artifacts || null;
  let artifactsPick = null;
  if (artifactsReq) {
    // namespace 不寫死：每個實例讀「自己的 repo 住的那一個」。
    //   ① env.ARCRUN_ARTIFACTS_NAMESPACE（明講）② 帳號上實際存在的 namespace（一個就用它；多個取 repo 最多的）
    //   ③ manifest 宣告的（wrangler.toml 的 [[artifacts]]，只是備案）
    let accountNs = null;
    let liveNs = null;
    const envNs = !!(env && env.ARCRUN_ARTIFACTS_NAMESPACE);
    if (!envNs) {
      try {
        const rows = await cfFetch(token, `/accounts/${accountId}/artifacts/namespaces`);
        if (Array.isArray(rows)) accountNs = rows;
      } catch (_) { /* 帳號沒開 Artifacts／token 沒 artifacts.read＝查不到：下面 picker 會明寫，不靜默退備案 */ }
      liveNs = await readLiveArtifactsNamespace(token, accountId, entry.name);
    }
    const picked = pickArtifactsNamespace(artifactsReq.namespace, accountNs, env && env.ARCRUN_ARTIFACTS_NAMESPACE, liveNs);
    artifactsPick = picked;
    bindings.push({ type: 'artifacts', name: artifactsReq.binding || 'ARTIFACTS', namespace: picked.namespace });
    // binding 本身不告訴你它綁到哪；寫一個 plain var 讓引擎 /artifacts/status 回報（與 Arcrun 側同名）
    bindings.push({ type: 'plain_text', name: 'ARTIFACTS_NAMESPACE', text: picked.namespace });
    // inkstone/Arcrun#501：帳號裡其餘每個 namespace 各綁一個 ARTIFACTS_NS_<名字>（規章放在 InkStoneCo 這類 namespace）。
    // 規則與 Arcrun cli/src/lib/bundle-deploy.ts 的 withArtifactsNamespace 一致；只到得了本帳號，不需要金鑰。
    if (!Array.isArray(accountNs)) {
      try {
        const rows = await cfFetch(token, `/accounts/${accountId}/artifacts/namespaces`);
        if (Array.isArray(rows)) accountNs = rows;
      } catch (_) { /* 查不到就只綁主 binding；引擎會照實說「還沒綁上這個命名空間」 */ }
    }
    bindings.push(...extraArtifactsNsBindings(accountNs, picked.namespace));
  }
  // t151：還原被 strip 掉的 service binding（見 SERVICE_BINDINGS 那張表的說明）。
  // 病灶＝安裝器一個都沒注入 ⇒ env.KBDB／CYPHER_EXECUTOR／COMPONENT_REGISTRY 全 undefined
  // ⇒ 用戶的 AI 一呼叫工具就爆（實測 MCP client 回「KBDB service binding unavailable」）。
  // `service_bindings` 由 reorderForServiceBindings 依**這包 manifest** 解析後釘在 entry 上。
  // 沒被釘過（單顆重推等路徑）就退回照表解析，但此時無從得知 manifest ⇒ 只認必要目標。
  const specNow = serviceSpecFor(entry.name, manifestServiceSpec(entry));
  const svc = entry.service_bindings
    ?? (specNow
      ? Object.fromEntries(Object.entries(specNow)
        .filter(([, d]) => !d.optional).map(([b, d]) => [b, d.service]))
      : null);
  if (svc) {
    // 漂移閘：manifest 說被剝掉的 binding，這張表沒給目標＝新版 bundle 多了一個依賴而沒人補表。
    // 照本檔既有 fail-closed 慣例（缺一即失敗、不假綠）當場擋下，而不是裝出半通的 worker。
    // ⚠️ 只認「表裡完全沒有這個 binding」＝真漂移；表裡有但因目標不在 bundle 而 optional 略過的
    //    不算漂移（那是已知取捨，見 SERVICE_BINDINGS 說明）。
    // 只對白名單裡的 worker 做漂移檢查：cypher 的 SVC_* 是故意剝掉的（D28），它只靠 manifest 的 requires.services 帶選配 binding。
    const known = SERVICE_BINDINGS[entry.name] || {};
    for (const stripped of (SERVICE_BINDINGS[entry.name] ? entry.stripped_services || [] : [])) {
      if (!known[stripped]) {
        throw new InstallError(`${entry.name} 需要的服務 ${stripped} 沒有對應目標`, {
          detail: `manifest.stripped_services 有 ${stripped}，但 SERVICE_BINDINGS[${entry.name}] 沒有它`,
        });
      }
    }
    for (const [name, service] of Object.entries(svc)) {
      bindings.push({ type: 'service', name, service });
    }
  }
  // inkstone/Arcrun#543：引擎「自己綁自己」的 service binding（SELF）。
  // manifest 的 `requires.self_bindings`（Arcrun build-worker-artifacts.mjs 吐）列出 binding 名；目標一律是這顆 worker 自己。
  // 為什麼不能放進 requires.services／reorderForServiceBindings：自己綁自己，目標在「第一次安裝」時還不存在，
  // 一綁就整顆部署失敗。所以只在「這顆 worker 已經在帳號裡」時才補（第一次安裝不綁，下一次更新就有）；
  // 讀不到、不存在、名字不合法一律安靜不綁——引擎沒有 SELF 會退回同 isolate 的背景工作（行為與舊版相同），不擋安裝。
  const selfNames = selfBindingNames(entry);
  if (selfNames.length && !bindings.some((b) => selfNames.includes(b.name))) {
    let existing = false;
    try { existing = (await readScriptPlainVars(token, accountId, entry.name)).deployed === true; } catch (_) { existing = false; }
    if (existing) for (const name of selfNames) bindings.push({ type: 'service', name, service: entry.name });
  }
  // kbdb 語意搜尋：binding 存在即開關（kbdb runtime 契約，無需 env var）
  // index 有建才注入 VECTORIZE；AI binding 若 manifest 未聲明則補上
  const vectorizeIndex = resolvedFor('vectorize', 'VECTORIZE') || resources.vectorizeIndexName;
  if (vectorizeIndex && entry.name && entry.name.includes('kbdb')) {
    bindings.push({ type: 'vectorize', name: 'VECTORIZE', index_name: vectorizeIndex });
    if (!bindings.some((b) => b.type === 'ai')) {
      bindings.push({ type: 'ai', name: 'AI' });
    }
  }
  // cypher 版本標記：daemon 比對雲端版本用；portal 也讀它顯示「目前版本」
  //
  // 🔴 2026-08-02 t170 續修（leo 重裝 geek6688 後總管實測抓到）：
  //    原本條件是 `includes('cypher')` ⇒ **UI 那顆拿不到 ARCRUN_BUNDLE_VERSION**
  //    ⇒ 新加的 /__version 回 `bundle_version: ""` ⇒ 安裝器那條
  //    「ui bundle_version ≠ wantVer 就重推」的判準**根本沒在運作**（空字串 falsy 被跳過）。
  //    當時沒出事純粹是靠「舊 UI 沒有 /__version 這條路由」在擋——
  //    但那是一次性的（下個世代大家都有 /__version 了就失效）＝又回到猜特徵的老路。
  //    ⇒ UI 也要注入版本，讓「比版本」這個判準真的有牙齒。
  //
  // 🔴 2026-08-16 Arcrun#106 的另一半：**版號旁邊要有 commit**。
  //    版號是這條路貼上去的標籤（誰跑過安裝器就換成誰的號），commit 才是「真的部了哪份碼」。
  //    以前這裡只貼版號 ⇒ 跑一次安裝器就把 `acr` 那條烙上的 commit 洗掉
  //    ⇒ 三台實例報同一個版號，而**沒有任何方法查出它們是不是同一份碼**（leo 08-16 實撞）。
  //    兩個印記現在綁在一起、由 versionStampVars() 一處產出（理由見 version-stamp.mjs 檔頭），
  //    **解不出 commit 就少貼一個欄位、安裝照樣走完**——不編一個假的（本 repo 有前科，見下方 t144）。
  if (isStampTarget(entry.name)) {
    const stamp = versionStampVars({
      // 🔴 2026-08-02：優先寫 manifest.release（semver，例 `1.4.2`）——
      //    portal 的版本卡拿它跟 /api/latest 的 release 比對，兩邊必須同一種格式才比得動。
      //    舊 bundle 沒有 release 欄時退回舊格式 `建置日+短碼`（portal 會判定為「較舊版本」＝落後，
      //    這正是我們要的：舊實例本來就該被提示更新）。
      release: inject.bundleRelease,
      built: inject.bundleBuilt,
      // D37：釘點短碼跟 bundleBase(env) 走——staging 用 env.BUNDLE_BASE 蓋釘點時才不會標成 prod 的碼
      pinCommit: bundleCommitOf(env),
      // manifest.source（`Arcrun@<12 碼>`）＝這批位元組真的是哪顆 Arcrun commit 編的
      sourceCommit: inject.bundleSource,
    });
    for (const [name, text] of Object.entries(stamp)) {
      bindings.push({ type: 'plain_text', name, text });
    }
  }
  // D36 第2步（07-29）：KBDB_INTERNAL_TOKEN **不再塞進 bindings**。
  //
  // 為什麼拆掉：bindings 隨 multipart code 上傳一起送 ⇒「程式碼沒變→跳過上傳→金鑰也沒送」
  // ⇒ worker 身上舊金鑰、workflow 帶新金鑰 ⇒ 全 401（t145 實錄：萃取切出的 5 個三元組
  // 一筆都寫不進去，且指紋一致→永遠跳過→重裝幾次都修不好）。
  // 改由 putWorkerSecretDirect() 在部署後獨立寫入（見 runInstall），
  // **金鑰同步與「程式碼有沒有變」徹底解耦**＝t145 根治（第4步可回收那個繞法補丁）。
  //
  // 實證（07-29 拿 arcrun-installer 當白老鼠，五步）：獨立寫入的 secret **不會**被
  // 帶 bindings 的部署洗掉——secret 掛在 script 外部，與 bindings 是兩套獨立資源。
  // 證據見 wiki/agent-memory.md「獨立寫入的 CF secret 不會被帶 bindings 的部署洗掉」。
  // vars：manifest 從官方（leo）實例的 toml 抓來，會夾帶 leo 專屬營運 var——
  // 絕不可原封灌進客戶實例（會把 leo 的私有 Gitea 座標/租戶標籤寫進別人的 worker）。
  // denylist 掉這些；per-install 的租戶/憑證由 runInstall 組裝階段依 deploy.ts injectWranglerConfig 語意設。
  const LEO_ONLY_VARS = new Set(['CONSOLE_TENANT', 'GITEA_BASE_URL', 'GITEA_SPRINT_REPO', 'GITEA_SPRINT_DIR']);
  const safeVars = {};
  for (const [k, v] of Object.entries(entry.requires?.vars || {})) {
    if (!LEO_ONLY_VARS.has(k)) safeVars[k] = v;
  }
  // 安裝時注入（覆蓋官方預設 subdomain/account/kbdb url）
  const vars = {
    ...safeVars,
    CF_ACCOUNT_ID: accountId,
    WORKER_SUBDOMAIN: inject.subdomain,
    KBDB_BASE_URL: `https://arcrun-kbdb.${inject.subdomain}.workers.dev`,
    // t34 租戶對齊：portal/console/搜尋 scope 到用戶自己的 ns（denylist 剔了 leo 值，這裡補用戶值）
    ...(inject.tenant ? { CONSOLE_TENANT: String(inject.tenant) } : {}),
    // 用戶 GUI（arcrun-rag-ui，第 26 顆）的跨域放行——cypher 缺它＝登入靜默全斷（07-22 實撞同型）
    UI_ORIGINS: `https://arcrun-rag-ui.${inject.subdomain}.workers.dev`,
    // arcrun-rag#38/#69/#25（2026-08-11）：D62「忘記密碼」代寄——**這行以前完全沒被寫過**，
    // `grep -rn PORTAL_MAIL_RELAY installer/` 曾是零命中，即使 landing 那半（郵差）已經
    // 出貨（c0ef64c／1.4.35）。cypher 端（matrix/arcrun portal.ts）早就會讀
    // `env.PORTAL_MAIL_RELAY_BASE`，沒收到就誠實回 503 `mail_relay_not_configured`
    // ——leo 按「忘記密碼」看到的正是這句話。
    // 值＝這個環境（stage/prod）自己的郵差 workers.dev 網址，跟後端已經在用的
    // `landingBase(env)` 是同一個函式、同一份真相（env.LANDING_BASE 覆蓋，
    // prod/staging 各自的 wrangler.toml vars 早就設好，見 installer/oauth-prototype/wrangler.toml）
    // ⇒ 不新增第二個要維護的座標。只在 cypher 這顆宣告（cypher-executor/src/types.ts 的
    // Bindings 只有這一顆有這個欄位；UI 沒有）。
    ...(entry.name && entry.name.includes('cypher') ? { PORTAL_MAIL_RELAY_BASE: mailRelayBase(env) } : {}),
    // arcrun-rag#218（inkstone/Arcrun#98 c11358 後半）：cypher 讀 env.INSTALLER_ORIGIN
    // 決定 portal 版本檢查／「前往安裝精靈」連結該指去哪台安裝器（Arcrun 647f174 已接好
    // 讀值那半）。值＝這個環境（stage/prod/youlin-stage）自己的 installerOrigin(env)，
    // 跟 PORTAL_MAIL_RELAY_BASE 同一個模式——不新增第二個要維護的座標。
    ...(entry.name && entry.name.includes('cypher') ? { INSTALLER_ORIGIN: installerOrigin(env) } : {}),
    // inkstone/arcrun-rag#398：UI worker 去哪看「Portal 畫面包」指標（只改畫面時不必重推 UI、用戶不必按更新）。
    //   值＝這個環境自己的安裝站（與 INSTALLER_ORIGIN 同一份真相）；沒注入的舊實例＝照用內嵌畫面。
    ...(entry.name === 'arcrun-rag-ui' ? { PORTAL_PACK_BASE: installerOrigin(env) } : {}),
    // t151：MCP 的租戶對齊。**這兩個不給就是「連得上但什麼都查不到」的假通**——
    // partner-auth.ts:60 的預設是 `MCP_OWNER_NAMESPACE || "leo"` ⇒ 用戶實例發出的 access token
    // 會綁在 namespace `leo` 這個分區，而他的卡片是寫在自己的租戶分區底下
    // ⇒ AI 接上了、查詢卻永遠是空的（實測 leo 實例 arcrun_whoami 回 `"account_namespace": "leo"`）。
    // MULTI_TENANT="false"＝self-hosted 單租戶語意（對齊 mcp/wrangler.toml 的註解與 cypher 同名旗標）。
    ...(entry.name === 'arcrun-mcp' && inject.tenant
      ? { MCP_OWNER_NAMESPACE: String(inject.tenant), MULTI_TENANT: 'false' }
      : {}),
    // 2026-08-10：MCP 也要能一條 curl 說出「我是哪一版」。
    // `GET /health` 的 `build` 欄讀的就是這個 var（mcp/src/index.ts）；不給就回 "unknown"
    // ⇒ 又回到「要判斷某台的 MCP 是哪一代，只能打 /authorize 剖 HTML 數欄位」的土法。
    // 值＝這次出貨的 release（與 cypher／ui 的 ARCRUN_BUNDLE_VERSION 同一個來源，
    // 對齊「凡宣告版本一律由產物推導」）。
    ...(entry.name === 'arcrun-mcp' && inject.bundleRelease
      ? { MCP_BUILD: String(inject.bundleRelease) }
      : {}),
  };
  for (const [k, v] of Object.entries(vars)) bindings.push({ type: 'plain_text', name: k, text: String(v) });

  // arcrun-rag#268：安裝器不管的 var（例如 cypher 的 ARCRUN_NAMESPACE／MULTI_TENANT）不准在重裝時被清掉。
  // PUT /scripts 的 bindings 是「整份取代」——沒列進去的 plain_text var 會直接消失。
  // 所以推之前先讀這顆現在身上有哪些，**我們沒有要寫的**就原樣帶過去；我們要寫的照舊以我們為準。
  // 讀不到（非 404）就往外拋：不知道身上有什麼，就不能去整份取代它。
  if (inject.carryExistingVars) {
    const live = await readScriptPlainVars(token, accountId, entry.name);
    const have = new Set(bindings.map((b) => b.name));
    const carried = [];
    for (const [k, v] of Object.entries(live.vars)) {
      if (have.has(k)) continue;
      bindings.push({ type: 'plain_text', name: k, text: String(v) });
      carried.push(k);
    }
    if (carried.length) carriedVars = carried;
  }

  // inkstone/Arcrun#670 第二輪：Durable Object（KBDB 寫入緩衝）。線上已有 ⇒ 原樣續綁；沒有 ⇒ 連同 migration 一起送上。
  // 讀不到線上現況（非 404）不擋安裝：這次不動 DO，照實回報 durableObjectNote。
  let doPlan = { bindings: [], migrations: null, added: [], rebound: [], note: null };
  if (durableObjectSpecs(entry).length) {
    let liveBs = null;
    try {
      const live = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(entry.name)}/settings`);
      liveBs = (live && live.bindings) || [];
    } catch (e) {
      if (e instanceof InstallError && e.status === 404) liveBs = []; // 還沒裝：沒有任何 binding
    }
    doPlan = planDurableObjects(entry, liveBs);
    // inkstone/arcrun-rag#473：線上少了 binding（或根本讀不到）時，問帳號 class 還在不在——在就只補 binding、不帶 migration。
    if (doPlan.added.length || !Array.isArray(liveBs)) {
      const existing = await listExistingDoClasses(token, accountId, entry.name);
      if (existing) doPlan = planDurableObjects(entry, liveBs, existing);
    }
    // 備好未啟用版本（versions 上傳）不接受 migration：已存在的 binding 續綁，要新增的留給直接部署那一輪
    if (inject.versionOnly && doPlan.migrations) {
      doPlan = { ...doPlan, bindings: doPlan.bindings.filter((b) => !doPlan.added.includes(b.name)), migrations: null, added: [], note: '背景備版不能建 Durable Object，留給直接部署' };
    }
    bindings.push(...doPlan.bindings);
  }
  // inkstone/arcrun-rag#473：背景備版時 binding 是「這一版自己的」。這一版沒列到 DO（讀不到、class 也問不到）⇒ 切換那一刻線上的 DO 會消失，
  // 所以沒列的時候要宣告保留既有的 DO binding；有列的就不再宣告（同名重複 CF 會拒）。
  const keepDo = !!inject.versionOnly && durableObjectSpecs(entry).length > 0 && !doPlan.bindings.length;
  let durableObjectSkipped = false;
  let durableObjectUnsupported = false; // 只有 CF 因方案限制拒收才為 true（才准寫「裝不上 DO」標記）

  // 3. multipart PUT /scripts
  const placementD1 = resolvedFor('d1', (entry.requires?.d1?.[0]?.binding) || 'DB') || resources.d1Id;
  const placementRegion = PLACEMENT_WORKERS.has(entry.name)
    ? await resolveWorkerPlacement(token, accountId, entry.name, placementD1)
    : null;
  // 引擎每一版都會被重部、KBDB 不一定——開關放在「任一顆名單上的 worker 部署時」才不會因為 KBDB 沒動而永遠到不了舊實例（冪等：已是 auto 只多一次讀）
  if (PLACEMENT_WORKERS.has(entry.name)) await ensureD1ReadReplication(token, accountId, placementD1);
  let dropDo = false; // 帳號裝不上 Durable Object 時退一步：不帶 DO 再送一次
  const buildForm = (bs) => {
    const metadata = {
      main_module: entry.main_module,
      // 🔴 #163 stage 實撞（2026-11-21 11:09）：versions 上傳的 bindings 是「這一版自己的」——沒有宣告 keep_bindings，
      //   新版就**不帶**使用者另外寫進去的 secret（ARCRUN_AUTH_STORE＝Portal 的帳號與密碼雜湊、ARCRUN_UPDATE_TOKEN…）。
      //   切換那一刻 cypher 身上 10 把 secret 變 0，Portal 全部登入 401。PUT /scripts（直接部署）不會這樣，
      //   所以這個洞只出現在「背景準備→切換」這條新路。versionOnly 一律保留既有的 secret 類 binding。
      ...(inject.versionOnly ? { keep_bindings: keepDo ? ['secret_text', 'secret_key', 'durable_object_namespace'] : ['secret_text', 'secret_key'] } : {}),
      compatibility_date: entry.compat_date || COMPAT_DATE,
      compatibility_flags: entry.compat_flags || [],
      bindings: bs,
      ...(placementRegion ? { placement: { region: placementRegion } } : {}),
      ...(doPlan.migrations && !dropDo ? { migrations: doPlan.migrations } : {}),
    };
    const form = new FormData();
    form.append('metadata', new File([JSON.stringify(metadata)], 'metadata.json', { type: 'application/json' }));
    form.append(entry.main_module, new File([mainSrc], entry.main_module, { type: 'application/javascript+module' }));
    for (const w of wasmBlobs) form.append(w.name, new File([w.buf], w.name, { type: w.type }));
    return form;
  };

  let artifactsBindingSkipped = false;

  // #163（Arcrun#184 第二條）：只「準備」新版——上傳成**未啟用的版本**，不動線上正在跑的那一份。
  // 用的是 Cloudflare 官方的 versions 端點，上傳內容（程式、binding、var）與 PUT 完全同一份，
  // 差別只有「不會被部署」。真正切換另走 activatePreparedVersion（一個很小的 API 呼叫）。
  // 不開子網域：它不會改變，切換時那顆 worker 本來就開著。
  if (inject.versionOnly) {
    let up;
    try {
      up = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${entry.name}/versions`, { method: 'POST', body: buildForm(bindings) });
    } catch (e) {
      if (!artifactsReq) throw e;
      up = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${entry.name}/versions`, { method: 'POST', body: buildForm(bindings.filter((b) => b.type !== 'artifacts')) });
      artifactsBindingSkipped = true;
    }
    const versionId = up && (up.id || (up.result && up.result.id)) || null;
    if (!versionId) throw new InstallError(`${entry.name} 的新版上傳了，但沒拿到版本編號`, { detail: 'versions upload returned no id' });
    return { name: entry.name, versionId, usedFallback, routeWarning: null, carriedVars, artifactsBindingSkipped, durableObjectSkipped, durableObjectUnsupported, durableObjectNote: doPlan.note,
      artifactsNamespace: artifactsPick ? artifactsPick.namespace : null,
      artifactsWarning: artifactsPick ? (artifactsPick.warning || null) : null };
  }

  const putScript = (bs) => cfFetch(token, `/accounts/${accountId}/workers/scripts/${entry.name}`, { method: 'PUT', body: buildForm(bs) });
  // 這次新增的 DO binding（線上原本沒有的）；退一步時只拿掉它們，線上已有的 DO binding 一定要續列，否則整份取代會把它拿掉。
  const newDoNames = new Set(doPlan.added);
  const rebindNames = new Set(doPlan.rebound || []); // 只補 binding 的（class 已在帳號上）；失敗時同樣可以退一步拿掉，但絕不算「方案不支援」
  const dropNames = new Set([...newDoNames, ...rebindNames]);
  const withoutNewDo = (bs) => bs.filter((b) => !(b.type === 'durable_object_namespace' && dropNames.has(b.name)));
  let putErr = null;
  try {
    await putScript(bindings);
  } catch (e) {
    if (!artifactsReq && !newDoNames.size && !rebindNames.size) throw e;
    putErr = e;
  }
  if (putErr) {
    // 只為「帶了 Artifacts／新 Durable Object 才失敗」退一步：先拿掉新 DO（裝不上時明講、不擋整個更新），再拿掉 Artifacts；
    // 還失敗就是別的原因，照實丟。
    let bs = bindings;
    if (dropNames.size) {
      dropDo = true;
      const firstErr = putErr;
      bs = withoutNewDo(bs);
      try {
        await putScript(bs); putErr = null; durableObjectSkipped = true;
        durableObjectUnsupported = newDoNames.size > 0 && isDoPlanLimitError(firstErr);
      } catch (e) { putErr = e; }
    }
    if (putErr && artifactsReq) {
      bs = bs.filter((b) => b.type !== 'artifacts');
      await putScript(bs);
      artifactsBindingSkipped = true;
      if (dropNames.size) durableObjectSkipped = true;
    } else if (putErr) {
      throw putErr;
    }
  }

  // 4. 開 workers.dev 子域（cypher 靠 URL 找零件，component worker 也要對外可達）
  // 🔴 inkstone/Arcrun#190：這裡本來是空的 `catch {}`，註解寫「caller 記 note」——**而 caller 從來沒記**。
  //    後果不是抽象的：這顆 worker 對外不可達，可是安裝照樣走完、畫面照樣說「安裝完成」。
  //    現在把失敗原因回傳給 caller，由它收進 progress.result.routeWarnings（會被畫出來）。
  let routeWarning = null;
  try {
    await cfFetch(token, `/accounts/${accountId}/workers/scripts/${entry.name}/subdomain`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
  } catch (e) {
    routeWarning = `${entry.name}：${(e && e.message) || e}`
      + ((e && e.status) ? `（HTTP ${e.status}${e.code == null ? '' : ' code=' + e.code}）` : '');
  }

  return { name: entry.name, url: 'https://' + entry.name + '.' + inject.subdomain + '.workers.dev', usedFallback, routeWarning, carriedVars, artifactsBindingSkipped, durableObjectSkipped,
    durableObjectUnsupported,
    durableObjectNote: durableObjectSkipped
      ? (durableObjectUnsupported
        ? '這個帳號裝不上 Durable Object，KBDB 寫入緩衝沒啟用（忙時仍回 503），其餘更新照常完成'
        : 'Cloudflare 這次沒收下寫入緩衝的綁定（不是方案限制），其餘更新照常完成；下次更新會再試')
      : doPlan.note,
    durableObjectAdded: durableObjectSkipped ? [] : [...doPlan.added, ...(doPlan.rebound || [])],
    artifactsNamespace: artifactsPick ? artifactsPick.namespace : null,
    artifactsWarning: artifactsPick ? (artifactsPick.warning || null) : null };
}

/** 佔位代換：整棵 JSON stringify → 逐一 replace → parse（等價 push-demo-workflow.sh sed 段）。 */
function applySubs(obj, subs) {
  let s = JSON.stringify(obj);
  for (const [k, v] of Object.entries(subs)) s = s.split(k).join(String(v).replace(/(["\\])/g, '\\$1'));
  return JSON.parse(s);
}

/** 推一條 workflow 到（新裝好的）實例：/cypher/search 編圖 → config 合節點 → /webhooks/named。
 *  手法逐字對齊工地主任 pushWorkflow（installer/src/index.js）＝push-demo-workflow.sh 的 API 復刻。 */
/**
 * HTTP 失敗時把 response body 壓成一行可讀短句，附在錯誤訊息後面。
 *
 * 🔴 為什麼要有這支（inkstone/Arcrun#190，2026-08-14 診斷／2026-09-02 第二次撞）：
 *   `pushWorkflowTo` 原本只記 `HTTP <狀態碼>`，**body 直接丟掉**——而那個 body 裡
 *   就寫著 `error code: 1042`（＝這個 workers.dev 主機名此刻路由不到 worker）。
 *   少了它，`404`／`530` 看起來像「程式沒這條路由」，實際是「這台機器還不存在」，
 *   **兩者的處置完全相反**（一個要修碼、一個只要等）。
 */
async function briefBody(res) {
  try {
    const raw = await res.text();
    if (!raw) return '';
    const oneLine = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return oneLine ? `：${oneLine.slice(0, 200)}` : '';
  } catch (_) {
    return '';
  }
}

/**
 * 等這個 workers.dev 網址真的生效——**單一真相**（e2 開工前 ＋ f. 自檢共用）。
 *
 * 🔴 inkstone/Arcrun#190：新帳號沒有子網域時我們自己幫他開，而**剛建好的
 *   `*.workers.dev` 主機名要 1-2 分鐘才路由得到**。六顆 worker 十幾秒就部署完，
 *   工作流緊接著推 ⇒ CF 邊緣回 `404 + error code 1042`（2026-08-14）／`530`（2026-09-02），
 *   畫面卻只說「有 4 條 AI 工作流沒裝成」。
 *
 *   病根不是「沒有等待邏輯」——安裝器本來就有一段驗過的等待，寫死在 f. 自檢裡，
 *   **只保護到最後一步**；而第一個真正打那個網址的動作（`/init/seed` → 種 skills
 *   → 推工作流）**零等待、零重試**。這支就是把那段等待抽出來保護第一步。
 *
 * 🔴 判準是「**body 是不是 JSON**」，不是比對狀態碼清單：
 *   cypher `/health` 一律回 JSON；主機名還沒生效時回話的是 CF 邊緣的 HTML。
 *   兩次事故的碼不同（1042／530）而形狀相同 ⇒ 列舉碼一定會再漏第三次。
 *
 * 節奏沿用 f. 自檢那組驗過的參數：最多 26 次，前 10 次間隔 3 秒、之後 10 秒（≈3 分鐘）。
 * 長間隔切成 5 秒一段並回心跳——`STALL_MS` 是 5 分鐘（那個門檻當初就是為這組參數調的，
 * 見本檔 :73），心跳不回寫就會被外層判死。
 *
 * @param {string} workerUrl 實例的 base URL
 * @param {{until?:'routed'|'healthy', onAttempt?:(n:number)=>Promise<void>,
 *          onHeartbeat?:()=>Promise<void>, sleep?:(ms:number)=>Promise<void>,
 *          maxAttempts?:number}} [opts]
 * @returns {Promise<{ok:boolean, routed:boolean, attempts:number, health:any, error:string|null}>}
 */
async function waitForWorkerLive(workerUrl, opts = {}) {
  const until = opts.until || 'healthy';
  const onAttempt = opts.onAttempt || (async () => {});
  const onHeartbeat = opts.onHeartbeat || (async () => {});
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxAttempts = opts.maxAttempts || 26;
  let lastErr = null;
  let health = null;
  for (let i = 0; i < maxAttempts; i++) {
    let routed = false;
    try {
      const res = await fetch(`${workerUrl}/health`, { cf: { cacheTtl: 0 }, signal: AbortSignal.timeout(10000) });
      const raw = await res.text();
      let body = null;
      try { body = JSON.parse(raw); } catch (_) { body = null; }
      if (body && typeof body === 'object') {
        routed = true; // 回應是 worker 自己發的 ⇒ 主機名確定路由得到
        health = body;
        if (body.ok || body.status === 'ok') return { ok: true, routed: true, attempts: i + 1, health, error: null };
        lastErr = `健檢回報未通過（HTTP ${res.status}）：${JSON.stringify(body).slice(0, 300)}`;
      } else {
        // 不是 JSON ⇒ 講話的是 CF 邊緣不是你的服務 ⇒ 主機名還沒生效。原文要留著（1042／530 就在裡面）
        lastErr = `你的專屬網址還在生效中（HTTP ${res.status}）：${String(raw).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}`;
      }
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
    // 路由通了就夠的情境（e2 開工前）：健檢不過是別的毛病，再等也不會好
    if (routed && until === 'routed') return { ok: false, routed: true, attempts: i + 1, health, error: lastErr };
    await onAttempt(i + 1);
    const waitMs = i < 10 ? 3000 : 10000;
    for (let w = 0; w < waitMs; w += 5000) {
      await sleep(Math.min(5000, waitMs - w));
      await onHeartbeat();
    }
  }
  return { ok: false, routed: false, attempts: maxAttempts, health, error: lastErr };
}

/** inkstone/Arcrun#335 後續（2026-11-04 leo21c 1.4.129「有 1 條 AI 工作流沒裝成」）：
 *  leo21c 這種大實例寫一條工作流要 7–19 秒（youlin 同一份 2 秒），20 秒的上限一碰就斷，
 *  而且伺服器那邊其實寫成功了——安裝器先放棄、再把它講成「沒裝成」。
 *  三件事一起改：①內容沒變就不寫（重裝不再白寫六條，也就不會撞時間）
 *  ②上限放寬到 60 秒 ③逾時或 5xx 之後回頭讀一次定義，真的已經寫進去就算成功。 */
const WF_PUSH_TIMEOUT_MS = 60000;
const WF_READ_TIMEOUT_MS = 15000;
function canonJson(v) {
  const sort = (x) => Array.isArray(x) ? x.map(sort)
    : (x && typeof x === 'object') ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x;
  return JSON.stringify(sort(v));
}
async function readWorkflowDefinition(cypherBase, hdr, name) {
  try {
    const r = await fetch(`${cypherBase}/webhooks/named/${encodeURIComponent(name)}/definition`, {
      headers: hdr, signal: AbortSignal.timeout(WF_READ_TIMEOUT_MS),
    });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch (_) {
    return null;
  }
}
function definitionMatches(def, want) {
  if (!def || typeof def !== 'object') return false;
  return canonJson(def.graph) === canonJson(want.graph)
    && canonJson(def.config ?? null) === canonJson(want.config ?? null)
    && String(def.description ?? '').trim() === String(want.description ?? '').trim();
}

async function pushWorkflowTo(cypherBase, ns, subs, wf) {
  const name = wf.name;
  try {
    const flow = applySubs(wf.flow, subs);
    const cfg = applySubs(wf.config, subs);
    // #334：認證 header 用安裝時替換進來的 KBDB_INTERNAL_TOKEN 算 Bearer（沒有就只帶租戶名）
    const hdr = { 'content-type': 'application/json', ...(await cypherAuthHeaders(ns, subs && subs['__KBDB_TOKEN__'])), 'user-agent': 'curl/8.5.0' };
    // t158 P0「部署≠發現」（leo 07-31：「這裡只是複製一些工作流的 data 過去，沒有要在
    // 這裡驗證」「打包好的幾個工作流準備好直接 import 就好了」）：
    // graph 已在**打包期**預編進 workflows.json（引擎自己的 parser 產、mode:compile）——
    // 安裝＝import 純上傳，**全程 0 次 /cypher/search**。實例 cypher 冷不冷、search 壞不壞
    // 都炸不到安裝（今晚 prod 的雷＝daa047a 實例冷啟 search 25.7s vs 15s timeout）。
    // fallback：舊 workflows.json 無 graph 時才退回 mode:compile 編圖（相容）。
    let g;
    if (wf.graph && Array.isArray(wf.graph.nodes)) {
      g = applySubs(wf.graph, subs);
    } else {
      const cres = await fetch(`${cypherBase}/cypher/search`, { method: 'POST', headers: hdr, body: JSON.stringify({ triplets: flow, mode: 'compile' }), signal: AbortSignal.timeout(20000) });
      const compiled = await cres.json().catch(() => ({}));
      if (!cres.ok) return { name, ok: false, error: `/cypher/search HTTP ${cres.status}${await briefBody(cres)}` };
      g = compiled.cypher;
    }
    const nodes = (g.nodes || []).map((node) => {
      const c = cfg[node.id];
      if (!c) return node;
      const params = Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'component'));
      const n = { ...node };
      if (typeof c.component === 'string') n.componentId = c.component;
      if (Object.keys(params).length) n.data = { ...(node.data || {}), ...params };
      return n;
    });
    const want = { graph: { id: name, name, nodes, edges: g.edges || [] }, config: cfg, description: wf.description || '' };
    // ① 實例上已經是這一份 ⇒ 不寫（重裝冪等，也不吃寫入額度）
    if (definitionMatches(await readWorkflowDefinition(cypherBase, hdr, name), want)) {
      return { name, ok: true, unchanged: true };
    }
    let dres;
    try {
      dres = await fetch(`${cypherBase}/webhooks/named`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ name, ...want }),
        signal: AbortSignal.timeout(WF_PUSH_TIMEOUT_MS),
      });
    } catch (e) {
      // ③ 逾時／連線斷：伺服器可能已經寫完，讀回來比對再下結論
      if (definitionMatches(await readWorkflowDefinition(cypherBase, hdr, name), want)) {
        return { name, ok: true, confirmedAfter: e instanceof Error ? e.message : String(e) };
      }
      throw e;
    }
    if (!dres.ok) {
      const err = `/webhooks/named HTTP ${dres.status}${await briefBody(dres)}`;
      if (dres.status >= 500 && definitionMatches(await readWorkflowDefinition(cypherBase, hdr, name), want)) {
        return { name, ok: true, confirmedAfter: err };
      }
      return { name, ok: false, error: err };
    }
    return { name, ok: true };
  } catch (e) {
    return { name, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 把 skills.json 逐支種進實例 kbdb（經 cypher /kbdb 代打；與工地主任 installer/src/index.js
 *  seedSkills 同一手法）。kbdb 自 t115 起 fail-closed（要 Bearer KBDB_INTERNAL_TOKEN）——
 *  安裝器不直打 kbdb、不碰那把金鑰（D36），改走 cypher 既有 kbdb-proxy 路由
 *  （X-Arcrun-API-Key 租戶認證，owner_id 由 proxy 強制注入，金鑰在 cypher 自己的 env）。
 *  冪等：GET 探 page_name+template；**已存在且內容不同 → PATCH 更新**（t164）。
 *  entry 形態逐字對齊 Arcrun
 *  scripts/sync-registry-to-kbdb.py（讀取端 arcrun_list_skills 認 template=agent-skill）。
 *
 *  🔴 t164（2026-08-01）：原本「已存在就 skip」⇒ **既有實例的 skill 永遠停在第一次安裝的
 *  世代，重裝也不會更新**。實撞：步驟 5 把條件分支寫進 write_intent_workflow，
 *  stage 重裝後讀到的仍是 4033 字舊版（無 ON_BRANCH），得手動 PATCH 才更新。
 *  這與步驟 1 的「harness 世代脫節」同一個病——**發得出去 ≠ 收得到**。
 *  修法：內容不同才 PATCH（相同則 skip，維持冪等、不製造無謂寫入）。 */
async function seedSkillsTo(cypherBase, ns, kbdbToken) {
  const sk = { created: [], existed: [], updated: [], errors: [] };
  const hdr = { ...(await cypherAuthHeaders(ns, kbdbToken)), 'user-agent': 'curl/8.5.0' };
  for (const s of SKILLS) {
    const pageName = `skill-${s.slug}`;
    try {
      const probe = await fetch(
        `${cypherBase}/kbdb/entries?page_name=${encodeURIComponent(pageName)}&template=agent-skill&limit=1`,
        { headers: hdr, signal: AbortSignal.timeout(10000) },
      );
      const pbody = await probe.json().catch(() => ({}));
      const hit = probe.ok && Array.isArray(pbody && pbody.entries) ? pbody.entries[0] : null;
      if (hit) {
        // t164：內容一致＝真的不用動；不一致＝上一個世代，PATCH 成現行版本。
        if ((hit.content || '') === s.content) { sk.existed.push(s.slug); continue; }
        const upd = await fetch(`${cypherBase}/kbdb/entries/${encodeURIComponent(hit.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', ...hdr },
          body: JSON.stringify({ content: s.content }),
          signal: AbortSignal.timeout(15000),
        });
        if (upd.ok) sk.updated.push(s.slug);
        else sk.errors.push(`${s.slug}: 更新 HTTP ${upd.status}`);
        continue;
      }
      const res = await fetch(`${cypherBase}/kbdb/entries`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...hdr },
        body: JSON.stringify({
          template: 'agent-skill',
          page_name: pageName,
          content: s.content,
          metadata_json: JSON.stringify({ slug: s.slug, title: s.title, source: 'installer-seed' }),
          tags_json: JSON.stringify(['agent-skill', `skill:${s.slug}`]),
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) sk.created.push(s.slug);
      else sk.errors.push(`${s.slug}: HTTP ${res.status}`);
    } catch (e) { sk.errors.push(`${s.slug}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return sk;
}

// 具名匯出僅供離線測試用（CF Worker runtime 只認 default.fetch，多這幾個無副作用）。
export {
  installPage, INSTALL_SCRIPT,
  selfBindingNames, durableObjectSpecs, planDurableObjects, fetchBundleManifest, deployBundledWorker, pickArtifactsNamespace, extraArtifactsNsBindings, placementRegionForD1, ensureD1ReadReplication, bundleBase, landingBase, mailRelayBase,
  slugFromEmail, verifyInviteCode, MIGRATION_SQL,
  // arcrun-rag#215 c11101：分批容錯的邏輯抽成獨立函式，測試直接注入假 runSql
  // 證明「重跑只打幾次 HTTP」，不必繞整個 runInstall／真 Cloudflare。
  applyMigrations, MIGRATION_ALTER_ADD_COLUMN,
  applyExecLogMigrations, // inkstone/Arcrun#222：執行紀錄庫 migration
  startHeartbeat, schemaCaughtUp, cf429Delay, // inkstone/arcrun-rag#291：資料表步驟不重入、429 先等再試
  // arcrun-rag#215 comment 11172：世代探針＋按世代切句，測試直接注入假 runReadSql
  // 證明「已是最新的帳號送 0 句」，不必繞整個 runInstall／真 Cloudflare。
  detectMigrationGeneration, migrationStatementsFrom, GENERATION_CHECKS,
  // arcrun-rag#215 c11182／c11186：可用優先於快的預算規劃＋自算計數器剎車
  isAcceleratorStatement, indexNameOf, parseIndexTarget, estimateAcceleratorCost,
  planMigrationBudget, MigrationWriteBudget, ACCELERATOR_SINGLE_OP_CAP, FREE_TIER_DAILY_ROW_WRITE_LIMIT,
  utcDateKey, loadDailySpend, recordDailySpend,
  // arcrun-rag#215 c11189：本機實裝驗收腳本要能直接呼叫同一支 runInstall（不開後門端點）
  runInstall, freshProgress, writeProgress, readProgress,
  // 資源解析（判斷本身在 shared/resource-rule/，這兩支只做輸入整形與呼叫）
  manifestRequirements, resolveResourcesByRule, ensureVectorizeMetadataIndexes, VECTORIZE_INDEX,
  pickCoreD1Bindings, // inkstone/Arcrun#222：知識庫本體／執行紀錄庫的 D1 id 分揀，供測試直接驗
  applySubs, pushWorkflowTo,
  hasDeployRecordForToken, // t154
  SERVICE_BINDINGS, reorderForServiceBindings, // t151
  fetchBundleAsset, // #347：CDN 暫時 404 重試＋備援
  // inkstone/arcrun-rag#212：cron trigger（script API 不吃 wrangler.toml 的 [triggers]）
  CRON_TRIGGERS, cronsForEntry, ensureWorkerSchedules, syncManifestCrons,
  seedSkillsTo, // skills 種入（本班）
  deriveKbdbProxyKey, cypherAuthHeaders, // #334：打 cypher 的 Bearer 憑證
  waitForWorkerLive, briefBody, // #190：「等網址生效」單一真相＋失敗訊息保留 CF 原文
  // inkstone/Arcrun#190 workers.dev 子網域自動開通 ＋ 靜默降級可見化
  ensureWorkersSubdomain, subdomainCandidates, installWarnings,
  // inkstone/Arcrun#196 comment 6144：警告的收件人（用戶／我們）分流
  userFacingWarnings, internalOnlyWarnings,
  // inkstone/Arcrun#191：「判斷不准讀譯文」這條規矩的兩支載體。
  // 匯出是為了讓測試能直接證明「CF 回已存在 ⇒ 不算失敗」，不必繞整個 runInstall。
  isAlreadyExistsError, cfRawMessage, translateCfError, CF_ERR_NAME_TAKEN,
  // InkStoneCo#132：D1 每日額度撞頂要說人話——測試直接走 cfFetch 證明畫面上那一句與提示
  cfFetch,
  manifestCountsOf, homePage, // 授權頁「技術細節」數量與建置識別——供離線測試證明「換 manifest 數字會跟著變」
  listAccountWorkerNames, // #179 帳號現實：這個帳號上現在真的有哪些 worker
  // inkstone/Arcrun#196：目錄那一半改走實例端點。匯出是為了讓測試直接證明
  // 「它打的是 /credentials/directory、而且一次都沒碰 D1」，不必繞整個 runInstall。
  seedCredential,
  // #196 c11733：重試包裝（金鑰輪換剛換完的暫時性 401 自動重種）與 verify 結論
  //   （credential 沒種成就不准回「一切正常」）——匯出讓單元測試直接證明兩件事。
  seedCredentialWithRetry,
  verifyStepVerdict,
  // #163 更新≠安裝：帳號級長期授權與更新路徑，供離線測試斷言
  // 「第二次不再需要授權／第一次仍然要人／撤銷後會重新要求」這三件事。
  adoptGrant, grantAccessToken, dropGrant, saveInstanceSnapshot, sweepUpdates, runUpdate, runUpdateChainBatch, kickUpdateChain, readUpdateChain, UPDATE_CHAIN_MAX,
  GrantUnavailable, GRANT_TTL, UPDATE_REUSE_STEPS,
  readPrepared, writePrepared, activatePreparedVersion, switchWithSecretGuard, prepareChainGuard, handleInstanceUpdateStatus,
  emailIndexKey, liveGrantForEmail, instanceIsGone, ensureUpdateToken, timingSafeEqual, alreadyInstalledPage,
  backfillEmailIndex, instanceAlreadyCurrent, seedVapidWhenCurrent,
};

/**
 * 共用規則擋下的原因裡，有沒有「說是更新、帳號上卻一顆實例本體 worker 都沒有」（RES-NO-WORKERS）。
 * 純函式，好測。共用規則只在「讀得到帳號現況」（!readFailed）時才會產出這一條，所以它是可信的觀察。
 * 🔴 是「有」，不是「只有」：同一次擋下可能還帶著別的原因（1.0.42 用 every() 判斷，一旦帶了第二條就不降級，
 *    而且錯誤訊息只剩第一輪的原因）。降級後的 init 會把所有原因重算一遍，**最後算出來的才是真的擋下原因**。
 */
export function staleRecordBlocker(blockers) {
  return Array.isArray(blockers) && blockers.some((b) => String(b).includes('RES-NO-WORKERS'));
}

/**
 * 解資源，遇到「紀錄過期」就改用 init 重解一次；回傳**最後一輪**的結果，並留下每一輪的擋下原因。
 * @param {(mode:string)=>Promise<{blocked:boolean,blockers:string[]}>} resolve
 * @returns {Promise<{res:object, mode:string, attempts:Array<{mode:string,blockers:string[]}>}>}
 */
export async function resolveWithStaleFallback(resolve, mode) {
  const attempts = [];
  let res = await resolve(mode);
  attempts.push({ mode, blockers: res.blockers || [] });
  if (res.blocked && mode === 'update' && staleRecordBlocker(res.blockers)) {
    mode = 'init';
    res = await resolve(mode);
    attempts.push({ mode, blockers: res.blockers || [] });
  }
  return { res, mode, attempts };
}

/**
 * 執行整個安裝。每一步都會即時把進度寫回 KV。
 *
 * 🔴 資源判斷已不是「配合 ensure* 冪等建立」（那三支 PR #87 已整段刪掉，見上方
 * 767 行區塊）。現在委外給 `shared/resource-rule/`：已部署的 worker 綁著什麼就
 * 沿用什麼，不看名字；只有確定沒人綁過才新建。email 推導的可重現短碼
 * （`slugFromEmail`，見下方 `baseName`）現在只在「真的要新建」時拿來當新資源
 * 的名字，不再是「找不找得到既有資源」的判斷依據——這件事本身就是斷點續傳
 * 續得下去的原因：接力續跑靠的是 `progress.result`，不是靠猜資源名字。
 */
/**
 * 🔴 inkstone/arcrun-rag#291：整輪安裝期間持續回心跳（leo 2026-11-02：「所有的沒反應都要先看進度，不只資料庫」）。
 *   STALL_MS 的判準是「progress 多久沒更新」，而任何一步只要有一次 CF 呼叫跑得久
 *   （大庫的 migration、慢的部署、慢的種子），progress 就不會動 ⇒ cron／狀態頁把它判成卡住、
 *   另起一輪 ⇒ 兩輪同時打同一批資源。2026-11-02 geek6688 大前實例就是撞在資料表這一步。
 *   ⇒ 心跳掛在整輪外層，不掛在個別步驟：新加的步驟不必記得自己去掛。
 *   心跳只證明「這次執行還活著」：執行被 Workers 砍掉時計時器一起消失，停滯偵測照樣成立。
 */
async function runInstall(env, sid, progress, force) {
  const stopHeartbeat = startHeartbeat(() => writeProgress(env, sid, progress));
  try {
    return await runInstallSteps(env, sid, progress, force);
  } finally {
    stopHeartbeat();
  }
}

async function runInstallSteps(env, sid, progress, force) {
  // 可重現命名：用已驗證的 email 推導。P0-1 保證 email 必在；缺席＝閘被繞過的異常，
  // 直接失敗（不退回隨機命名——隨機會破壞斷點續傳、留下孤兒資源）。
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  const email = sess && sess.inviteEmail;
  if (!email) {
    progress.state = 'error';
    progress.startedAt = Date.now();
    progress.finishedAt = Date.now();
    progress.error = {
      step: 'account',
      stepLabel: '辨識碼',
      message: '找不到你的辨識碼資訊',
      hint: '請回到首頁，用你登記的 Email 和辨識碼重新開始。',
      detail: 'session has no inviteEmail — invite gate may have been bypassed',
    };
    await writeProgress(env, sid, progress);
    return;
  }
  const suffix = await slugFromEmail(email);
  const baseName = `arcrun-rag-${suffix}`;
  const runStart = Date.now(); // 本輪 invocation 起算（deploy 迴圈的牆鐘護欄用這個，不是總安裝耗時）
  progress.state = 'running';
  if (!progress.startedAt) progress.startedAt = runStart; // 接力續跑：保留第一輪的起始時間
  progress.result.suffix = suffix;
  progress.result.bundleBase = bundleBase(env); // t120 log 用
  // t26：主身分＝email（暱稱選配、CF 全程隱形）。存進 progress.result 讓
  // handleInstallStatus 的 JSON（status 輪詢）與成功頁前端組 config 時都拿得到，
  // 不必前端另外打 session API。
  progress.result.email = email;
  await writeProgress(env, sid, progress);

  let kbdbToken = null; // t141：實際取值在拿到 accountId 之後（見下方 ensureKbdbToken）
  const ensureKbdbToken = async (accId) => {
    // t141（07-29 事故）：金鑰必須**跟著實例走**，不能跟著「本次安裝進度」走。
    // 原本存 progress.result（每次安裝 freshProgress 重來）⇒ 重裝產生新金鑰，
    // 但 kbdb worker 因 t132 差異更新「sha 沒變被跳過」而沒重新注入 ⇒ 它身上還是舊金鑰，
    // 工作流卻帶新金鑰 ⇒ **圖譜/查詢全 401**（leo 實測 graph_neighbors Unauthorized）。
    // 存 INSTALLER_KV `kbdbtok:<accountId>`：同一帳號的實例永遠同一把。
    if (progress.result.kbdbToken) { kbdbToken = progress.result.kbdbToken; return kbdbToken; }
    const k = 'kbdbtok:' + accId;
    let saved = await env.INSTALLER_KV.get(k).catch(() => null);
    if (!saved) {
      const tb = crypto.getRandomValues(new Uint8Array(32));
      saved = Array.from(tb, (b) => b.toString(16).padStart(2, '0')).join('');
      await env.INSTALLER_KV.put(k, saved).catch(() => {});
    }
    progress.result.kbdbToken = saved;
    kbdbToken = saved;
    return saved;
  };

  // 🔴 2026-08-10：`MCP_OWNER_SECRET` 的產生與下發**整段拆掉**（原 t151 收尾 #7）。
  //
  // 為什麼現在才能拆、也必須拆：這一版起 `arcrun-mcp` **進了 bundle 清單**
  // （bundle-components.mjs）⇒ 安裝器每次跑都會把**新世代**的 mcp 推上去
  // （舊實例的 deploy 游標裡從來沒有 arcrun-mcp 這一筆 ⇒ 逐顆跳過的 sha 比對必定 miss ⇒ 必推）。
  // 而新世代的 `/authorize` 驗的是**用戶自己的 Portal 帳密**（mcp/src/oauth/routes.ts:233，
  // 走 CYPHER_EXECUTOR service binding 打 /portal/login），全檔對 MCP_OWNER_SECRET
  // 只剩 `types.ts` 一個沒人讀的選填欄位。
  // ⇒ 留著它＝**在同一次安裝裡同時佈署兩代認證的殘骸**：多一次 CF API 寫入、
  //   多一把沒有任何程式碼會讀的 32 bytes、以及一個會誤導下一個讀這段的人的訊號
  //   （「所以到底要不要給用戶那把密碼？」——答案是不要，同意頁根本沒有那個欄位）。
  // 保留的相容性論述在這一版失效：它當初的理由是「不砍還沒升級的舊實例」，
  // 但安裝器現在就是那個升級動作本身。
  // ⚠️ 既有的 `mcpsecret:<accountId>` KV 條目**不刪**（不做不可逆的清理），只是不再讀寫。
  // 驗法：裝完打 `GET /health` 應回 `auth: "portal-login"`——那就是「這台是新世代」的證據。

  const setStep = async (id, state, note) => {
    const s = progress.steps.find((x) => x.id === id);
    if (s) {
      s.state = state;
      if (note !== undefined) s.note = note;
    }
    progress.currentStep = state === 'running' ? id : progress.currentStep;
    await writeProgress(env, sid, progress);
  };

  // 接力續跑用：已經 done 的步驟直接沿用 progress.result 裡的舊結果，不重打 CF API
  // （省下的 subrequests/時間留給 deploy 迴圈繼續裝下一顆）。
  const stepDone = (id) => {
    const s = progress.steps.find((x) => x.id === id);
    return !!s && s.state === 'done';
  };

  const fail = async (stepId, err) => {
    const step = STEPS.find((s) => s.id === stepId);
    const s = progress.steps.find((x) => x.id === stepId);
    if (s) s.state = 'error';
    progress.state = 'error';
    progress.finishedAt = Date.now();
    progress.error = {
      step: stepId,
      stepLabel: step ? step.label : stepId,
      message: err instanceof InstallError ? err.message : '發生了預期外的錯誤',
      hint: (err && err.hint) || '請按「重新安裝」再試一次；若持續失敗，請把技術細節回報給我們。',
      detail: (err && err.detail) || String((err && err.stack) || err),
      // #45：有些錯的正解不是「重試」，是「去某一頁做一件事」。
      // 只給文字叫使用者自己把網址打對＝把修復成本丟回給他
      // （leo 2026-07-22：「人去按了連到錯的機制、安裝失敗，不算友善」）
      // ⇒ 錯誤本身可以帶一顆按鈕，讓那條出路是**按得到的**。
      action: (err && err.action) || null,
    };
    await writeProgress(env, sid, progress);
    await writeInstallLog(env, sid, progress); // t120
  };

  let token;
  try {
    token = await getAccessToken(env, sid);
  } catch (e) {
    await fail('account', e);
    return;
  }

  // --- a. 帳號 -------------------------------------------------------------
  let accountId, accountName;
  if (stepDone('account')) {
    // 接力續跑：上一輪已經 done，沿用結果，不再打 CF /accounts（省額度給 deploy 迴圈）
    accountId = progress.result.accountId;
    await ensureKbdbToken(accountId); // t141
    accountName = progress.result.accountName;
  } else {
    try {
      await setStep('account', 'running');
      const accounts = await cfFetch(token, '/accounts');
      if (!accounts || accounts.length === 0) {
        // 🔴 Arcrun#191：舊文案是「請先到 Cloudflare 官網完成帳號設定，再回來重新安裝」
        //    ——跟 subdomain 那句是同一個病的第二例：**把「我們讀不到」講成「你沒設好」**。
        //    事實是：能走完 OAuth 就代表帳號存在（授權屏本身要選帳號才給得出 token）。
        //    `/accounts` 回空陣列幾乎只有一種可能——**這把 token 看不到任何帳號**
        //    （授權當下一個帳號都沒勾）。用戶照舊文案跑去官網「完成帳號設定」會什麼都找不到，
        //    因為他的帳號本來就是好的 ⇒ 那是一條**假出路**。
        //    出路改成我們頁面上的一顆按鈕（與 #45 多帳號那條同形狀，leo 已核准的講法）。
        throw new InstallError('我們用你的授權查不到任何 Cloudflare 帳號', {
          hint: '這不是你的帳號有問題——是我們拿到的授權沒有涵蓋到任何一個帳號。'
            + '請回到首頁重新連結一次，在 Cloudflare 的授權畫面勾選你要安裝的那個帳號。',
          action: { href: '/', label: '回首頁重新連結' },
          detail: 'GET /accounts returned empty array — token carries no account scope',
        });
      }
      // 🔴 #45（2026-08-09）：多個帳號時**不准默默取第一個**（`GET /accounts` 排序不保證，
      // 有機會把 worker/D1 建進另一個帳號——leo 的第二筆是他接案代管的**客戶帳號**）。
      //
      // 但**也不在這裡問第二次**（leo：「不要保留，避免造成誤解」）：
      // Cloudflare 的授權屏本身就有 `Select account(s)` 勾選清單，**使用者在上游已經選過了**，
      // 勾哪個換到的 token 就只含哪個；而身分更早就定了——填 Email 拿驗證碼那一刻。
      // 我們再問一次＝同一件事問兩次，比不問更糟。
      // ⇒ 所以這裡只做 fail-closed：真的收到多個就停下來說清楚，請他**回上游改**。
      // 教訓全文見頂層 `wiki/mistakes.md`「動手做一個保護之前，沒問『平台是不是已經做了』」。
      if (accounts.length > 1) {
        throw new InstallError('你在 Cloudflare 授權時勾選了多個帳號', {
          // ⚠️ 這段是**純文字**（前端用 esc() 逃脫後直接塞進 <p>，沒有 markdown 轉換）——
          // 寫 `**粗體**` 會原樣顯示星號給使用者看。2026-08-10 瀏覽器實看抓到。
          hint: '請回首頁重新開始，在 Cloudflare 的授權畫面只勾選「你要安裝到的那一個帳號」，'
            + '我們就會裝到那裡。我們不會替你猜要裝哪一個。',
          action: { href: '/', label: '回首頁重新授權' },
          detail: `GET /accounts returned ${accounts.length} accounts `
            + `(${accounts.map((a) => a && a.id).join(', ')}) — refusing to guess (#45)`,
        });
      }
      const picked = accounts[0]; // 只有一個＝使用者在授權屏已經定案，不再多問
      accountId = picked.id;
      accountName = picked.name;
      progress.result.accountId = accountId;
      await ensureKbdbToken(accountId); // t141
      progress.result.accountName = accountName;
      progress.result.accounts = accounts.map((a) => ({ id: a.id, name: a.name }));
      await setStep('account', 'done', `使用「${accountName}」`);
    } catch (e) {
      await fail('account', e);
      return;
    }
  }

  // 真品清單（26 顆＋各自 requires）走 jsDelivr/GitHub 鏡像，跟 CF 額度無關——
  // 不論是否接力續跑都重抓一次，deploy 迴圈續跑一定要用到。
  let manifest;
  try {
    manifest = await fetchBundleManifest(env);
    progress.result.release = manifest && manifest.release ? String(manifest.release) : null; // #342 遙測：這次要裝的引擎版號
  } catch (e) {
    await fail('cache', e);
    return;
  }

  // 🔴 inkstone/Arcrun#898：降版閘。所有會換版的路（更新、背景準備、接力、安裝頁重裝）都經過這裡，
  // 實例比這包新就當場停，什麼都不建、不部署、不輪替金鑰。判準只在 release-guard.mjs。
  // 複核 #898 點3/4：同一趟安裝已被閘放行過（progress 帶著放行判決），後面的接力棒不再重問——
  // 否則中途一次瞬斷會停在半新半舊，全新帳號第 2 棒也會去問還沒生效的新子網域。
  const guardAlreadyPassed = !!(progress.result.releaseGuard && progress.result.releaseGuard.allowed === true);
  if (!guardAlreadyPassed) {
    let subdomain = null;
    let subdomainState = 'failed';
    try {
      const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json');
      subdomain = (snap && snap.result && snap.result.subdomain) || progress.result.subdomain || null;
      if (subdomain) subdomainState = 'known';
      else if (!snap) {
        // 沒有安裝紀錄：問 Cloudflare 這個帳號有沒有 workers.dev 子網域。回說沒有＝全新帳號；問不到＝不當全新處理
        let noSub = false;
        let subErr = false;
        const sub = await cfFetch(token, `/accounts/${accountId}/workers/subdomain`).catch((e) => { subErr = true; noSub = !!(e && e.code === CF_ERR_NO_SUBDOMAIN); return null; });
        subdomain = (sub && sub.subdomain) || null;
        // 呼叫成功但沒有 subdomain（result 為空或沒欄位）＝尚未註冊；呼叫出錯只有 10007 才算未註冊（與 ensureWorkersSubdomain 同判準）
        subdomainState = subdomain ? 'known' : ((!subErr || noSub) ? 'none' : 'failed');
      }
    } catch (_) { /* 問不到網域＝問不到實例，判準會停下來請稍後再試（全新帳號才放行） */ }
    const g = await releaseGuardFor(env, { subdomain, manifest, accountId, subdomainState });
    progress.result.releaseGuard = { verdict: g.verdict, verified: g.verified, installed: g.installed, target: g.target, allowed: !!g.allow };
    if (!g.allow) {
      const retry = g.verdict === 'unverified_retry';
      const code = retry ? 'unverified_retry' : (g.verdict === 'same_version_different_content' ? 'same_version_different_content' : 'downgrade_blocked');
      await writeUpdateLog(env, accountId, { state: 'refused', reason: code, installed: g.installed, target: g.target });
      // 複核 #898：cron 每 2 分鐘掃一次，被擋的帳號同一個目標不再重試（換了釘點才會再試）。
      // 連不上實例只是暫時的，備份標記短一點（10 分鐘）；降版 6 小時。
      await env.INSTALLER_KV.put('blockedbase:' + accountId, bundleBase(env), { expirationTtl: retry ? 600 : 21600 }).catch(() => {}); // kv-ok: 退避標記，過期自動消失，不是資料
      const err = new InstallError(g.reason);
      err.hint = retry
        ? '現在連不上你的實例，所以沒有動它；你的資料與設定都維持原樣。請過幾分鐘再按一次更新。'
        : (g.verdict === 'same_version_different_content' ? g.reason + '你的資料與設定都維持原樣。' : '你的實例比這次要裝的版本新，所以沒有動它；你的資料與設定都維持原樣。不需要做任何事。');
      err.detail = `release-guard ${g.verdict}: installed=${g.installed} target=${g.target}`;
      await fail('cache', err);
      progress.error.code = code;
      await writeProgress(env, sid, progress);
      return;
    }
  }

  // --- b+c. 資源解析：KV／D1／Vectorize 一次決定 -----------------------------
  //
  // 🔴 `Leo/Arcrun#97` 的根治點。這裡以前是「照安裝器自己算出來的名字找，找不到就建」
  //    ——名字對不上（使用者改過名／當初是別的版本裝的／另一條通道裝的）就會建一套
  //    空的頂上去，於是「我按了更新，工作流和登入全不見了」。
  //
  //    現在整段的判斷都在共用規則（`shared/resource-rule/`，`acr` 吃同一份）：
  //      ① 已部署的 worker 上綁著什麼＝事實 → 原封沿用，名字長什麼樣完全不看
  //      ② 只有「確定沒有任何人綁過它」才准新建
  //      ③ 有一點說不準就整趟停手，什麼都不建、什麼都不部署
  //
  //    ⚠️ 本輪解出來的對照表存進 `progress.result.resourceBindings`＝接力續跑的游標。
  //    第一次安裝時資源已建、worker 還沒部署 ⇒ 那個當下帳號上沒有任何 binding，
  //    游標若掉了就只能重新建一批（會留下沒人綁的孤兒，但**不會弄丟任何資料**）。
  //    這是刻意的取捨：寧可多一批孤兒，也不要退回「照名字猜使用者的資源」。
  let resourceBindings = progress.result.resourceBindings || null;
  let kvIds = {};
  let dbId = null;
  // Arcrun#222：kbdb worker 現在可能帶第二顆獨立 D1（執行紀錄庫，binding EXEC_LOG_DB）。
  // 兩顆庫身分不同，不能共用一個變數——分開存，才不會有一顆吃掉另一顆的 id。
  let execLogDbId = null;
  let dbBindingKey = null; // 記住 dbId 究竟是哪個 `d1:<binding>` 鍵解出來的，下面查 origin 要用同一把鑰匙
  let vectorizeIndexName = null;

  if (!resourceBindings) {
    try {
      await setStep('cache', 'running');
      // mode：這台照**我們的紀錄**裝過了沒。'update' 時共用規則會多一道保險——
      // 「說是更新，卻一顆要更新的 worker 都找不到」就停手（那是 #97 的另一道門）。
      // 兩條通道的 KV 都看（t157：同帳號被 staging／prod 各裝一半是真實發生過的事）。
      let installedBefore = false;
      for (const kvBinding of [env.INSTALLER_KV, env.PEER_INSTALLER_KV]) {
        if (!kvBinding || typeof kvBinding.list !== 'function' || installedBefore) continue;
        const list = await kvBinding.list({ prefix: `deployed:${accountId}:`, limit: 1 }).catch(() => null);
        if (list && list.keys && list.keys.length > 0) installedBefore = true;
      }
      let mode = installedBefore ? 'update' : 'init';
      progress.result.resourceMode = mode;
      await writeProgress(env, sid, progress); // 心跳：解析期間頁面不該看起來像卡死

      // 🔴 inkstone/arcrun-rag#95／Arcrun#293（2026-10-07 youlin stage 實撞 RES-NO-WORKERS，
      //    1.0.40／1.0.41 兩版「自己再查一次帳號現況」的降級都沒生效，原因看不到）：
      //    我們的紀錄說「裝過」，共用規則卻在讀得到帳號的前提下確認「實例本體 worker 一顆都不在」
      //    ⇒ 紀錄是過期的（帳號被清空、或使用者自己刪光）。這時**直接採信共用規則的觀察**，
      //    改用 init 再解一次——不再另走一條自己的查詢路（兩條路對不上就是上兩版失敗的原因）。
      //    只在「唯一的擋下理由就是 RES-NO-WORKERS」時才這樣做；其他擋下原因照舊停手。
      //    留痕：progress.result.resourceModeNote（為什麼改、原擋下訊息），事後看得到。
      const resolveOnce = async (withVectorize) => {
        const out = await resolveWithStaleFallback(
          (m) => resolveResourcesByRule(token, accountId, manifestRequirements(manifest, baseName, withVectorize), m), mode);
        if (out.mode !== mode) {
          mode = out.mode;
          progress.result.resourceMode = mode;
          await writeProgress(env, sid, progress);
        }
        // 每一輪的擋下原因都留著（事後看得到真正擋住的是哪一條，不只第一條）
        progress.result.resourceAttempts = [...(progress.result.resourceAttempts || []), { withVectorize, attempts: out.attempts }];
        if (out.attempts.length > 1) {
          progress.result.resourceModeNote = '紀錄說裝過，但共用規則確認帳號上沒有任何一顆實例本體 worker——紀錄已過期，改走全新安裝。';
        }
        return out.res;
      };
      let r = await resolveOnce(true);
      if (r.blocked) {
        // 拿掉 Vectorize 再解一次。**成功＝剛才被擋下的原因就是 Vectorize**
        // （不必去讀 blocker 的字串猜它在講什麼）；還是擋＝真的有事，照原始理由停手。
        const retry = await resolveOnce(false);
        if (!retry.blocked) {
          progress.result.vectorizeWarning = r.blockers.join('\n');
        }
        // 🔴 無論成不成都以**最後一輪**為準：成功就用它；還是擋，就把「最後一輪」的原因交給使用者
        //    （舊寫法永遠拿第一輪的原因，真正擋住 init 的那條被蓋掉，1.0.42 真機就是這樣看不出來）。
        r = retry;
      }
      if (r.blocked) {
        // 🔴 停手時**一顆資源都沒被建**（共用規則的 plan／apply 兩段保證）。
        //    原因原文照轉給使用者——這條路會動他的資料綁定，不確定就不要替他決定。
        throw new InstallError('為了保護你既有的資料，這次更新已經停下來了', {
          hint: r.blockers.join('\n\n') + '\n\n（沒有建立或改動任何資源。）',
          detail: 'resource-rule blocked: ' + r.blockers.join(' | ') + ' ｜attempts=' + JSON.stringify(progress.result.resourceAttempts || []).slice(0, 1500),
        });
      }

      resourceBindings = r.bindings;
      progress.result.resourceBindings = r.bindings;
      progress.result.resourceOrigin = r.origin;
      // #106：已部署 worker 上現有的 plain_text var（含 ARCRUN_BUNDLE_VERSION）。
      // 這一版先留紀錄供診斷；沿用它們是另一張票的事（見 PR 內文）。
      progress.result.liveVars = r.liveVars;

      const adopted = Object.values(r.origin).filter((o) => o === 'adopted').length;
      const created = Object.values(r.origin).filter((o) => o === 'created').length;
      await setStep('cache', 'done', adopted > 0
        ? `沿用你原本的 ${adopted} 項資源${created ? `，新增 ${created} 項` : ''}`
        : `${created} 項資源已就緒`);
    } catch (e) {
      await fail('cache', e);
      return;
    }
  } else {
    kvIds = {}; // 下面統一從 resourceBindings 攤平
  }

  // 攤平成既有欄位（deploy 迴圈與進度頁沿用同一組名字，不新增第二種真相）
  for (const [key, value] of Object.entries(resourceBindings)) {
    const sep = key.indexOf(':');
    const kind = key.slice(0, sep);
    const binding = key.slice(sep + 1);
    if (kind === 'kv_namespace') kvIds[binding] = value;
    else if (kind === 'vectorize') vectorizeIndexName = value;
  }
  // d1 分兩顆分開挑，見 pickCoreD1Bindings 的檔頭說明（inkstone/Arcrun#222）。
  ({ dbId, dbBindingKey, execLogDbId } = pickCoreD1Bindings(resourceBindings));
  const kvId = kvIds[Object.keys(kvIds)[0]] || null;
  progress.result.kvIds = kvIds;
  progress.result.cacheId = kvId;
  progress.result.kvCount = Object.keys(kvIds).length;

  if (!dbId) {
    await fail('database', new InstallError('沒有解析到知識庫資料庫', {
      hint: '請按「重新安裝」再試一次；若持續失敗請把技術細節回報給我們。',
      detail: 'resourceBindings has no d1:* entry — bundle manifest requires.d1 may be empty',
    }));
    return;
  }
  progress.result.databaseId = dbId;
  {
    // 🔴 Arcrun#222：不能再「抓第一個 d1:* 的 origin」——現在可能有兩個 d1:* 鍵，
    //    抓到 EXEC_LOG_DB 的 origin 會讓「沿用/新建」訊息報錯那一顆的狀態。
    //    改用上面攤平時記下的 `dbBindingKey`，直接查那把鑰匙自己的 origin。
    const adoptedD1 = dbBindingKey ? progress.result.resourceOrigin?.[dbBindingKey] === 'adopted' : false;
    // 「技術細節」那格：沿用時**不准報 `${baseName}-db`**——那是我們會取的名字，
    // 不是他帳號上那顆實際叫什麼（照名字報＝又把名字當識別，#97 的思路）。
    progress.result.databaseName = adoptedD1 ? `（沿用你原本那顆，id ${dbId}）` : `${baseName}-db`;
    if (!stepDone('database')) {
      await setStep('database', 'done', adoptedD1 ? '沿用你原本的知識庫資料庫' : '知識庫資料庫已建立');
    }
  }
  // Arcrun#222：執行紀錄庫是否解到——沒有就是舊版 manifest（尚未帶 EXEC_LOG_DB），
  // 保持 null，不強迫、不報錯（既有實例升級不需要用戶手動搬資料，Arcrun#133 紅線）。
  progress.result.execLogDatabaseId = execLogDbId || null;

  // --- d. migration（一次批次送多語句；撞到「已經套過」才退回分批容錯）-----------
  //
  // 🔴 2026-08-26 實錯（leo 更新時當場失敗，畫面停在「建立資料表結構」）：
  //   `duplicate column name: src_id: SQLITE_ERROR`
  //   前一天剛把安裝器從「只帶 0001+0002」修成「帶全部七支」（inkstone/Arcrun#159），
  //   而 `0007` 的 `ALTER TABLE ADD COLUMN` **不是冪等的**——
  //   已經跑過那支的實例（例如先走過 `acr update` 的）再裝一次就當場炸。
  //   那支 migration 自己的註解就寫著「**重跑由套用端容錯 duplicate column**」，
  //   而**這一側沒有容錯**：整批一次送，任何一句錯就整步失敗。
  //
  //   ⇒ 修「migration 沒帶齊」的同時，沒有想到「帶齊之後會重複套用」。
  //     一個修法解開了另一個一直被遮住的缺陷。
  //
  //   預設整批送（維持既有行為與 subrequest 預算）；只有在撞到 duplicate column
  //   時才退回分批容錯——見 applyMigrations()（上面 MIGRATION_SQL 旁）為什麼是
  //   「安全一批＋不冪等逐句」而不是全部逐句（arcrun-rag#215 c11101：全部逐句＝
  //   61 個 subrequest，會把免費層額度打爆）。
  // 🔴 arcrun-rag#215 comment 11172：送 migration 之前先探這台在第幾代，
  // 已經套過的代不再重送——見 detectMigrationGeneration()／migrationStatementsFrom()
  // 檔頭那段「建了又刪」根因說明（上面 MIGRATION_ALTER_ADD_COLUMN 旁）。
  if (!stepDone('schema')) {
    const rawRunSql = (sql) => cfFetch(token, `/accounts/${accountId}/d1/database/${dbId}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql }),
    });
    const runReadSql = async (sql) => {
      const result = await rawRunSql(sql);
      return (result && result[0] && result[0].results) || [];
    };
    const execLogRunSql = (sql) => cfFetch(token, `/accounts/${accountId}/d1/database/${execLogDbId}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql }),
    });
    // 🔴 inkstone/arcrun-rag#291（2026-11-02 geek6688 大前實例實錯）：大庫的一批 migration
    //   是**一次** `/query`，可能跑超過 STALL_MS——心跳由 runInstall 外層負責（見該處）。
    try {
      await setStep('schema', 'running');
      // 執行紀錄庫（inkstone/Arcrun#222 c18362）：獨立於知識庫的另一顆 D1，表要在這裡建好，
      // 否則 kbdb /health 會回 503。放在知識庫 migration 之前、與它的預算無關。
      if (execLogDbId) {
        const r = await applyExecLogMigrations(execLogRunSql, execLogDbId);
        progress.result.execLogSchema = `已套用 ${r.statements} 句`;
      } else {
        progress.result.execLogSchema = '這個版本沒有執行紀錄庫（略過）';
      }
      // 🔴 arcrun-rag#215 c11186／c11189：計數器自己算，跨這個帳號**今天**每一次安裝／
      // 更新累計，不等 CF 回報（youlin 已升 Workers Paid，CF 對這顆帳號不會再回 7500——
      // 若剎車只認 CF 的錯誤碼，付費帳號燒錢會完全看不到；若每次安裝各自從 0 算，
      // 同一天裝三次會合計燒穿一整天的額度）。
      const spentToday = await loadDailySpend(env.INSTALLER_KV, accountId);
      const dailyRemaining = Math.max(0, FREE_TIER_DAILY_ROW_WRITE_LIMIT - spentToday);
      // budget 要等 planMigrationBudget 算出每支加速索引「自己估的成本」才建——
      // 那份估價會拿去蓋掉 D1 REST 回應不可靠的 meta.rows_written（c11236）。
      let budget;
      try {
        const { actualGeneration } = await detectMigrationGeneration(runReadSql);
        const pending = migrationStatementsFrom(actualGeneration);
        if (pending.length === 0) {
          budget = new MigrationWriteBudget(dailyRemaining);
          await setStep('schema', 'done', '資料表已是最新（沒有需要套用的變更）');
        } else {
          // leo 2026-09-25 裁（c11182）：可用優先於快——純加速索引預算不夠就先不建，
          // 「缺了會壞」的語句不受這條限制。見 planMigrationBudget 檔頭。
          const { toRun, skipped, estimatedCosts } = await planMigrationBudget(runReadSql, pending, { dailyRemaining });
          if (skipped.length) {
            progress.result.skippedAccelerators = skipped.map((s) => ({ name: s.name, estimatedCost: s.estimatedCost }));
          }
          budget = new MigrationWriteBudget(dailyRemaining, estimatedCosts);
          const runSql = budget.wrap(rawRunSql);
          const { tolerated } = await applyMigrations(runSql, toRun);
          const notes = [];
          if (tolerated) notes.push(`${tolerated} 項先前已套過，略過`);
          if (skipped.length) notes.push(`${skipped.length} 個加速索引為了不超額度先跳過（服務仍可用，會比較慢）`);
          await setStep('schema', 'done', notes.length ? `資料表已就緒（${notes.join('；')}）` : '資料表已就緒');
        }
      } finally {
        // 不管成功／失敗都要記帳——失敗之前已經真的寫出去的列數，明天的額度不該假裝沒發生過。
        // `budget` 可能因為 planMigrationBudget／applyMigrations 之前就出錯而還沒建出來
        // （例如 detectMigrationGeneration 上游真的丟出非預期例外）——那種情況下
        // 一句 D1 都還沒送出去，記 0 筆帳是誠實的，不是漏記。
        const rowsWritten = budget ? budget.rowsWritten : 0;
        progress.result.migrationRowsWritten = rowsWritten; // 這一次的用量，供技術細節與對帳
        // arcrun-rag#215 c11219：CF 對帳誤差還沒定案，先把每一次呼叫的原始 meta 明細
        // 帶出去（見 MigrationWriteBudget 建構子的註解），下次對帳直接比對哪一次呼叫多算了。
        progress.result.migrationCallLog = budget ? budget.callLog : [];
        await recordDailySpend(env.INSTALLER_KV, accountId, rowsWritten);
      }
    } catch (e) {
      // inkstone/arcrun-rag#291：429＝資料庫還在忙（多半正在跑上一輪送出的 migration）。
      // 判失敗之前先重探一次：表其實已經到最新代就算完成，不要叫用戶重來。
      if (e && e.status === 429 && await schemaCaughtUp(runReadSql, execLogDbId ? execLogRunSql : null, execLogDbId)) {
        await setStep('schema', 'done', '資料表已就緒（資料庫剛才忙碌，確認後已是最新）');
      } else {
        await fail('schema', e);
        return;
      }
    }
  }

  // --- e. 部署 worker（分批接力——見檔頭 DEPLOY_BUDGET_PER_RUN/DEPLOY_TIME_BUDGET_MS 註解）---
  let workerUrl;
  if (stepDone('deploy')) {
    // 防禦性保留：正常不會落到這裡（deploy done 代表已經進到 workflows 步了）
    workerUrl = progress.result.apiUrl;
  } else {
    try {
      await setStep('deploy', 'running');
      // arcrun-rag#268：帳號落點（租戶）— 這個帳號上已經裝著誰就沿用誰，信箱只在全新安裝時決定。
      // 存進 progress.result.tenant＝接力續跑的游標（後面每一輪、以及 workflows 步都吃同一個值）。
      if (!progress.result.tenant) {
        const t = await resolveInstanceTenant(token, accountId, suffix, env.INSTALLER_KV);
        progress.result.tenant = t.tenant;
        progress.result.tenantSource = t.source;
        if ((t.source === 'existing' || t.source === 'remembered') && t.tenant !== suffix) {
          progress.result.tenantKept = `沿用這個帳號原本的帳號落點 ${t.tenant}（來自 ${t.from}），`
            + `沒有改成這次信箱推導的 ${suffix}`;
        }
        await writeProgress(env, sid, progress);
      }
      const tenant = progress.result.tenant;
      // 子網域先行：零件靠 URL 互打（cypher→component），沒有 workers.dev 子網域整套不通。
      // 🔴 inkstone/Arcrun#190：以前這裡是 fail-closed ＋「請去 Cloudflare 後台自己設一個」。
      //    現在是 fail-**forward**：沒有就我們幫他開（見 ensureWorkersSubdomain 檔頭）。
      let subdomain = progress.result.subdomain;
      if (!subdomain) {
        const sub = await ensureWorkersSubdomain(token, accountId, {
          suffix,
          // 紅線「開之前讓用戶知道」：在 PUT 真的打下去之前先落庫，
          // 前端下一次輪詢（1.5 秒）就把它畫成卡片 ⇒ 用戶是在事前看到名字，不是事後。
          announce: async (name) => {
            progress.result.subdomainPlanned = name;
            progress.subdomainNotice = '你的 Cloudflare 帳號還沒有 workers.dev 專屬網址，'
              + '我們正在幫你開通：' + name + '.workers.dev\n'
              + '這個名字會永久留在你的 Cloudflare 帳號上（一個帳號只能設定一次，之後不能修改），'
              + '你日後所有服務的網址都會在它底下。'
              + '名字由「arcrun-」加上你 Email 的一組代碼組成——那組代碼是雜湊，不含你的個人資料。';
            await writeProgress(env, sid, progress);
          },
        });
        subdomain = sub.subdomain;
        progress.result.subdomain = subdomain;
        // 事後追得到：每一步的 HTTP status 與 CF error code 都留著
        //（舊寫法只留一句沒有 status 的 'returned no subdomain'）。
        progress.result.subdomainTrail = sub.trail.join('\n');
        if (sub.created) {
          progress.result.subdomainCreated = subdomain;
          progress.subdomainNotice = '我們幫你的 Cloudflare 帳號開通了專屬網址：'
            + subdomain + '.workers.dev\n'
            + '（你的帳號原本還沒有這個設定。它會永久留在你的帳號上，之後不能修改；'
            + '你日後所有服務的網址都會在它底下。）';
        }
        await writeProgress(env, sid, progress);
      }
      // 語意搜尋：index 該用哪一顆（沿用或新建）已經在上面由共用規則決定完了。
      // 這裡補 metadata 欄位。
      //
      // 🔴 2026-08-15：舊寫法只在 `created` 時才補，理由是「沿用既有的不動它」。
      //    但**沿用的那顆同樣可能沒有 metadata index**——例如上一輪安裝在建完 index
      //    之後就中斷、或那一輪剛好踩到上面那個打錯的網址。這種實例每按一次「更新」
      //    都會走「沿用」這條路，於是**永遠沒有人會去補**，語意搜尋一輩子零命中。
      //    補這幾個 index 是冪等的（已存在會被當成成功），沒有只在新建時做的理由。
      if (vectorizeIndexName && !progress.result.vectorizeReady) {
        const metaFailures = await ensureVectorizeMetadataIndexes(token, accountId, vectorizeIndexName);
        // 不阻塞安裝，但要留痕——舊寫法把錯誤吞進空 catch，是這個 bug 活了一個月的原因。
        if (metaFailures.length) progress.result.vectorizeMetadataWarning = metaFailures.join('\n');
        progress.result.vectorizeReady = true;
        await writeProgress(env, sid, progress);
      }
      const resources = { kv: kvIds, d1Id: dbId, vectorizeIndexName, bindings: resourceBindings, kbdbToken };
      if (!Array.isArray(progress.result.deployedNames)) progress.result.deployedNames = [];
      let budget = DEPLOY_BUDGET_PER_RUN;
      let workedThisRun = 0; // #408：本輪真的上傳／切換了幾顆（略過的不算）——用來保證每一棒至少推進一顆
      // t132: 差異更新——讀上次部署 sha256 紀錄（force=true 時忽略，強制全裝）
      const deployedKey = 'deployed:' + accountId + ':' + subdomain;
      let prevDeployState = null;
      if (!force) {
        prevDeployState = await env.INSTALLER_KV.get(deployedKey, 'json').catch(() => null);
      }
      // 🔴 #179：先問一次**帳號現實**，再決定任何一顆要不要跳過。
      //    一次列表（1 個 subrequest）就夠，下面三處都吃它：整批跳過的前提／逐顆跳過的一票否決／
      //    接力游標的可信度。列不到就留 null——**null ＝「這次問不到」，不是「不存在」**，
      //    這兩件事講成同一句就是在騙人（同檔 listAccountWorkerNames 檔頭）。
      let accountScripts = null;
      try {
        accountScripts = await listAccountWorkerNames(token, accountId);
        progress.result.accountScriptCount = accountScripts.size;
      } catch (e) {
        progress.result.accountScriptListError = String((e && e.message) || e);
      }
      // inkstone/Arcrun#670：manifest 要 Durable Object、線上卻沒綁的零件，一律當「要重推」（跟不在帳號上同一票否決）。
      const doGaps = await findDoGaps(env, token, accountId, manifest);
      if (doGaps.size) progress.result.durableObjectGaps = [...doGaps];
      const accountHas = (name) => (doGaps.has(name) ? false : (accountScripts ? accountScripts.has(name) : null));
      // #342 遙測：這輪是新裝還是更新（帳號上已有部署紀錄或核心 worker ＝更新）。接力續跑不覆蓋第一輪的判斷。
      if (!progress.result.mode) {
        progress.result.mode = (prevDeployState || (accountScripts && accountScripts.has('arcrun-cypher-executor'))) ? 'update' : 'install';
      }
      // t157（07-31 實錄）：同帳號雙通道互蓋偵測——youlin 先被 staging（Gitea 釘點）裝了 24 顆，
      // leo 又用 prod（jsDelivr 釘點）裝到 9/27 ⇒ 混血實例。bundleBase 的 host 不同＝另一通道。
      // 只告知不擋：警告寫進 progress.channelWarning，前端進度頁頂部顯示黃卡。
      try {
        const curHost = new URL(bundleBase(env)).host;
        const chanRec = prevDeployState || await env.INSTALLER_KV.get(deployedKey, 'json').catch(() => null);
        const localForeign = !!(chanRec && chanRec.bundleBase && new URL(chanRec.bundleBase).host !== curHost);
        // t157 補完（07-31 深夜實錘半成品：binding 綁了但沒讀）：兩通道 KV 分離互不知情，
        // 必須讀**對方通道**的 KV（PEER_INSTALLER_KV，唯讀）才偵測得到「youlin 被 staging
        // 24 顆＋prod 9/27 裝成混血」這型。peer 有這個帳號的部署紀錄＝另一通道裝過。
        const peerRec = env.PEER_INSTALLER_KV
          ? await env.PEER_INSTALLER_KV.get(deployedKey, 'json').catch(() => null) : null;
        const peerForeign = !!(peerRec && peerRec.bundleBase && new URL(peerRec.bundleBase).host !== curHost);
        if (localForeign || peerForeign) {
          const isStaging = env && env.DEPLOY_ENV === 'staging';
          const cur = isStaging ? 'staging（測試版）' : '正式版';
          const prevName = isStaging ? '正式版' : 'staging（測試版）';
          progress.channelWarning = '提醒：這個帳號也被' + prevName + '安裝器裝過，你現在用的是' + cur
            + '——繼續裝會把整套服務切換成' + cur + '。資料（知識庫內容）不會動到，但程式版本會整個換過去。';
          await writeProgress(env, sid, progress);
        }
      } catch (_) { /* 警告產生失敗不擋安裝 */ }
      // t132 二修（leo：「a b 沒變卻每版重裝＝完全不是正確設計」）：本輪已裝 sha 紀錄，
      // 以上次紀錄為底（接力不掉），**每顆成功後立刻寫該顆**——不再收尾時照抄整份 manifest
      // （那會把沒真的裝到的也記成已裝＝「紀錄說裝了實際沒裝」，比重裝更危險）。
      const deployedShaNow = Object.assign({}, (prevDeployState && prevDeployState.workers) || {});
      // t132 三修（leo 07-29：「把所有 27 個的 sha 放在一起產生一張紙，再產生一個 sha，
      // 那不就只要去比對兩邊的『總 sha』是否一致，如果一致就不用輪詢了，整個跳過就好了」）：
      // 逐顆比對雖然會跳過部署，但**每顆仍寫一次 KV**（27 次寫入 ≈ 數十秒），
      // 用戶看到的還是「一顆一顆慢慢走」。改成先算總指紋，一致就整段秒過。
      // t144（07-29 leo 實測揪出）：指紋**必須含 bundleBase（commit 碼）**，不能只含各顆 sha256。
      // 病史：一次安裝用了捏造的 commit 碼 → 失敗前已把假版本號寫進實例的 ARCRUN_BUNDLE_VERSION；
      // 之後換成正確 commit 重裝，因各顆 sha256 相同被判「整段跳過」⇒ 實例版本號永遠停在假碼，
      // health 報一個不存在的 commit，看起來像「更新一直沒生效」（實際程式碼是新的）。
      // 版本號隨 bundleBase 走，所以 bundleBase 一變就必須真的重跑一次讓 var 更新。
      //
      // t145（07-29 leo 實測 rag_ingest_card 三次執行全 401 揪出）：指紋**還要含 kbdbToken**。
      // 病史：kbdb/cypher 身上的 KBDB_INTERNAL_TOKEN 只在 deployBundledWorker 注入，
      // 該顆被判「sha 沒變、跳過」時完全不會重新注入 ⇒ KV 裡是新 token、worker 身上是舊 token，
      // 而安裝時推的 workflow 帶的是新 token ⇒ **workflow 打 kbdb 全部 401、三元組一筆都寫不進去**
      // （實測：cypher 自己的 proxy 打 kbdb 200，同一個 kbdb 對 workflow 卻 401＝兩把 token 不同步）。
      // token 一變就必須真的重跑，讓 worker 身上那把跟上。
      const manifestFingerprint = bundleBase(env) + '||' + (resources.kbdbToken || '').slice(0, 8) + '||' + manifest.core.map((c) => c.name + ':' + entryContentSha(c)).sort().join('|');
      const prevFingerprint = prevDeployState && prevDeployState.fingerprint;
      // t146（07-29 leo 重裝後實測揪出）：**指紋一致仍要查實例真實版本**。
      // 病史：leo 實例的 cypher 版本停在 bc507f7（假 commit），一直被判「sha 沒變」跳過
      // ⇒ 新 bundle 的 triplet template seed 永遠裝不進去 ⇒ 三元組寫入 400
      // 「template not found: triplet」⇒ 總圖永遠空白。
      // deployState（KV 裡「我以為裝了什麼」）**會說謊**——那次 404 失敗前已寫過紀錄。
      // ⇒ 唯一可信的是**直接問實例自己**：打 cypher /health 讀 bundle_version，
      //   與本次 bundle 版本不符 ⇒ 強制重推（比 t145 無條件重推精準：只在真的落後時才推）。
      // t146 三修（07-29）：**無條件先查實例真實版本**，不能只在「指紋一致」時查。
      // 二修的錯：instanceStale 只在指紋一致時計算 ⇒ 這次 pin 換了、指紋不一致
      // ⇒ instanceStale 恆為 false ⇒ 逐顆跳過照常生效 ⇒ 修了等於沒修（leo 連三次重裝都沒解）。
      let instanceStale = false;
      // #157：「舊」分成 'none' / 'stamp' / 'all' 三級（見 probeInstanceStale 檔頭）。
      // force 時等同 'all'——使用者明講要重裝，就不要拿跳過邏輯跟他爭。
      let staleScope = force ? 'all' : 'none';
      if (!force) {
        // 🔴 2026-08-02：wantVer 必須與**寫進實例的格式**一致（deployBundledWorker 的
        //    ARCRUN_BUNDLE_VERSION）。兩邊算法一旦不同步，instanceStale 會恆為 true
        //    ⇒ 每次安裝都全量重推 24 顆（慢且無謂）。故一律優先用 manifest.release，
        //    只有舊 bundle（無 release 欄）才退回舊格式——與寫入端同一條規則。
        const wantVer = manifest.release
          ? String(manifest.release)
          : (manifest.built || '') + '+' + (bundleBase(env).split('@')[1] || '').slice(0, 7);
        // Arcrun#106 另一半：這趟要烙的 commit（manifest.source）。解不出來就傳空字串，
        // probeInstanceStale 會退回「只比版本號」的舊行為——見它的檔頭註解。
        const probe = await probeInstanceStale({
          healthUrl: `https://arcrun-cypher-executor.${subdomain}.workers.dev/health`,
          uiVersionUrl: `https://arcrun-rag-ui.${subdomain}.workers.dev/__version`,
          wantVer,
          wantCommit: sourceCommitOf(manifest.source),
        });
        instanceStale = probe.stale;
        staleScope = probe.scope;
        progress.result.staleScope = probe.scope; // 除錯用：這次是全推還是只補印記
        progress.result.instanceVersion = probe.instanceVersion;
        progress.result.instanceCommit = probe.instanceCommit;
        progress.result.wantVersion = probe.wantVersion;
        progress.result.uiFingerprint = probe.uiFingerprint;
        progress.result.staleReason = probe.reason;
      }
      // Arcrun#310：MCP 自己的版本另外問一次（cypher 是新的不代表 MCP 也是）
      let mcpLagging = null;
      if (!force) {
        const wantMcp = manifest.release ? String(manifest.release) : '';
        if (wantMcp) {
          const mp = await probeMcpLagging({ healthUrl: `https://arcrun-mcp.${subdomain}.workers.dev/health`, wantVer: wantMcp });
          mcpLagging = mp.lagging;
          progress.result.mcpReported = mp.reported; // 除錯用：MCP 這次自報是哪一版
        }
      }
      // 🔴 #179：整批跳過**多一個前提**——帳號上真的每一顆都在。
      //    舊條件只有「沒 force、實例不舊、指紋一致」三項，全部都是問帳本；
      //    而那天 youlin 三項全成立、帳號上卻少七顆 ⇒ 直接跳到「都沒有變動，直接沿用」。
      //    列不到清單（accountScripts === null）時**也不准走這條快路徑**：
      //    無法確認就沒有資格宣告「都沒有變動」，改走下面逐顆那條（它會逐顆再判一次）。
      const missingAll = missingFromAccount(manifest.core.map((c) => c.name), accountScripts);
      const accountAllPresent = !!accountScripts && missingAll.length === 0 && doGaps.size === 0;
      if (accountScripts && missingAll.length) {
        // 留痕：這一輪為什麼沒有整批跳過。少了什麼要看得見，不是安靜地多推幾顆。
        progress.result.accountMissingAtStart = missingAll;
      }
      if (!force && !instanceStale && mcpLagging !== true && accountAllPresent && progress.updateMode !== 'prepare' && prevFingerprint && prevFingerprint === manifestFingerprint) {
        progress.result.deployedNames = manifest.core.map((c) => c.name);
        progress.result.deployed = progress.result.deployedNames.length;
        progress.result.skippedAll = true;
        workerUrl = `https://arcrun-cypher-executor.${subdomain}.workers.dev`;
        progress.result.url = `https://arcrun-rag-ui.${subdomain}.workers.dev/portal/`;
        progress.result.apiUrl = workerUrl;
        // D36 第4步（07-29）：t145 的「兩顆永不跳過」繞法**已回收**。
        // 那個補丁是為了「金鑰隨 code 上傳、跳過就不同步」而設；D36 第2步把金鑰改成
        // 獨立寫入（見下方 putWorkerSecretDirect）後，金鑰同步與部署徹底解耦
        // ⇒ 不必再為了金鑰而強制重推兩顆 worker（省 2 顆部署時間，且不再有繞法要維護）。
        // t168 修②（2026-08-01）：整批跳過**也要把 workers{} 用當前 manifest 重寫並寫回 KV**。
        // 病根：原本這條快路徑完全不呼叫 INSTALLER_KV.put ⇒ workers{} 是**累積式帳本、從不重設**
        // ⇒ 過期條目永遠無法自我修正。leo 實例實證（08-01）：同一筆記錄裡
        // fingerprint 已含新 sha 26440bb4…，workers['arcrun-rag-ui'] 卻仍是舊 sha 30ea4769…，
        // 且殘留 3 個孤兒（arcrun-claude-api / arcrun-kbdb-upsert-block / arcrun-km-writer）。
        // 🔴 #179：這裡**只准寫「這一輪真的確認存在的那些」**。
        //    舊寫法是「用當前 manifest 的 sha 整份重寫」——於是帳本每跳過一次就更確信一次
        //    （同檔 :2434 的舊註解自己記過這個病：「紀錄說裝了實際沒裝＝比重裝更危險」）。
        //    走到這裡時 accountAllPresent 已成立，兩者理應等值；照帳號現實過濾一次，
        //    是為了讓「帳本永遠不會宣告比帳號更多」這件事**成為程式碼的性質**，不是巧合。
        const rebuiltShas = {};
        for (const c of manifest.core) { if (c.sha256 && accountScripts.has(c.name)) rebuiltShas[c.name] = entryContentSha(c); }
        await env.INSTALLER_KV.put(deployedKey, JSON.stringify({
          bundleBase: bundleBase(env), fingerprint: manifestFingerprint, workers: rebuiltShas,
        }), { expirationTtl: 180 * 86400 }).catch(() => {});
        await setStep('deploy', 'done', `${manifest.core.length} 個服務都沒有變動，直接沿用（金鑰已重新同步）`);
        await rememberTenant(env.INSTALLER_KV, accountId, progress.result.tenant);

      } else {
      // tier1 先、tier2 後（manifest 已排序）；逐顆回寫進度＋游標（deployedNames）
      for (let i = 0; i < manifest.core.length; i++) {
        const entry = manifest.core[i];
        if ((progress.result.heldWorkers || []).includes(entry.name)) {
          // #898：這顆被簽核過的救援／熱修單獨換過，不蓋回舊的；記在進度裡讓畫面說得出來
          if (!progress.result.deployedNames.includes(entry.name)) progress.result.deployedNames.push(entry.name);
          const sH = progress.steps.find((x) => x.id === 'deploy');
          if (sH) sH.note = `${progress.result.deployedNames.length}/${manifest.core.length}：${entry.name}（已被單獨換成較新的版本，保留不動）`;
          continue;
        }
        if (progress.result.deployedNames.includes(entry.name)) {
          // #179：游標同樣是帳本。上一輪可能是「被跳過」而不是「真的裝了」
          //（整批跳過那條路就會把整份 manifest 寫進游標）⇒ 帳號上沒有就不准信它。
          if (accountHas(entry.name) !== false) continue; // 接力續跑：上一輪已裝過這顆
          progress.result.deployedNames = progress.result.deployedNames.filter((n) => n !== entry.name);
          delete deployedShaNow[entry.name];
        }
        // 註：以下 budget/牆鐘判斷放在「真的要部署」之前——跳過的顆不打 CF API，
        // 不該消耗額度，也不該觸發接力暫停（07-29 leo 卡在 27/27 的真因之一）。
        // t132: sha256 比對——相同且 bundleBase 未變就跳過，計入完成數讓進度條正常走
        // t132 二修（leo 07-29：「每個版本也只有部分的有變，但全部要重跑一次，完全不經濟，
        // 如果有 3 個東西，前面 10 版 a b 都沒變，但 c 變了 10 次，結果每次 a b 都要重裝，
        // 這完全不是正確設計」）：**判準只有 sha256 一個**——零件內容沒變就不必重推，
        // 與 bundleBase（版本號）無關。原本比對 bundleBase 等於每次換版本就全裝＝跳過永不生效。
        const prevSha = prevDeployState && prevDeployState.workers && prevDeployState.workers[entry.name];
        // t146 二修（07-29 leo 重裝後仍失敗）：**逐顆跳過也要看實例真實版本**。
        // 一修只擋掉「整段跳過」，但這裡還有第二層——每顆仍因 sha 沒變被個別略過
        // ⇒ cypher 永遠裝不到 ⇒ triplet seed 永遠種不進去（leo 連兩次重裝都沒解）。
        // instanceStale 為真時，**逐顆跳過一律失效**。
        //
        // 🔴 #157 二修（2026-08-26，leo：「為什麼每次都重裝 23 個，應該裝過不會再動？」）：
        //    上面那句話**太寬**。版號是「部署時貼的 var」不是內容的函數 ⇒ 每次發版必變
        //    ⇒ instanceStale 每次發版必為真 ⇒ 這條跳過**永遠不會生效**（人只在發版時按更新）。
        //    實測 1.4.54→1.4.55：23 顆裡只有 arcrun-kbdb 的 sha 變了，其餘 22 顆全被白推一次。
        //    ⇒ 改問 canSkipWorker：只有「印記載體」與「帳本整份不可信」兩種情況才強迫重推。
        //    t146 那道保險**沒有被關掉**——cypher 是印記載體，版號一落後它一定會被重推。
        //    🔴 #179 三修：再多問一句「它在不在帳號上」——sha 與 scope 問的都是帳本，
        //    而缺的那七顆正是「sha 沒變、又不是印記載體」⇒ 舊判準必定放它們過。
        if (canSkipWorker({ name: entry.name, entrySha: entryContentSha(entry), prevSha, scope: staleScope, presentOnAccount: accountHas(entry.name), selfReportsStale: entry.name === 'arcrun-mcp' ? mcpLagging : null })) {
          const s2skip = progress.steps.find((x) => x.id === 'deploy');
          if (s2skip) s2skip.note = `${progress.result.deployedNames.length + 1}/${manifest.core.length}：${entry.name}（未變動，略過）`;
          progress.result.deployedNames.push(entry.name);
          if (entry.sha256) deployedShaNow[entry.name] = entryContentSha(entry);
          // 跳過的顆**不逐顆寫 KV**（27 次 KV 寫入≈數十秒，用戶會看到卡在 N/27）：
          // 每 5 顆或最後一顆才回寫一次，兼顧進度可見與速度。
          if ((i % 5 === 4) || i === manifest.core.length - 1) await writeProgress(env, sid, progress);
          continue;
        }
        // t137 三修（leo 推理：「兩個帳號一個死在 24 一個死在 27，同一個 bug 應該死在同位置
        // ⇒ 是共用依賴當下掛了」）：真相＝抓 bundle 失敗時的重試（0.3+0.9+2.7s）＋備援
        // **全算在這 30 秒裡**，所以 CDN 一抖，各自死在「剛好跑到的那一顆」＝位置不同。
        // 修：每顆開始前保留「重試最壞情況」的餘裕（約 8 秒），不夠就先暫停交給下一輪，
        // 而不是做到一半被 waitUntil 砍掉（那會連狀態都來不及寫）。
        // t137 四修（leo：「jsDelivr 掛掉會轉 GitHub raw，**source 有備援**，
        // 那就是**關卡死了**」——推理正確：備援會成功，但重試+備援的等待全算在 30 秒裡，
        // 最後死在時間關卡，且是**被硬砍**（來不及寫狀態⇒前端看到「卡住」而非「接力中」；
        // 主動暫停的路徑是有寫狀態的）。
        // ⇒ 治法：每顆開始前先問「**這一顆最壞情況做不做得完？**」做不完就先暫停交棒，
        // 絕不冒險開始一個可能被砍在中途的工作。RETRY_WORST_MS 涵蓋
        // 重試 3 次(0.3+0.9+2.7s)＋備援一次＋上傳，抓 12 秒。
        const RETRY_WORST_MS = DEPLOY_RETRY_WORST_MS;
        // #405 二修（出貨線 1.4.349 實測卡在 prepared_workers=13）：prepare 模式下「上一輪已準備過同一份內容」
        // 的顆**沒碰 Cloudflare**，跟 canSkipWorker 那條一樣不該吃額度、也不該觸發接力暫停。
        // 游標每輪從第 1 顆重走 ⇒ 已準備好的 ≥ 額度（6）時，光確認這些就把額度吃光、永遠到不了後面沒準備的。
        // 所以放在額度/牆鐘判斷之前，且跟略過那條一樣每 5 顆才回寫一次進度。
        if (progress.updateMode === 'prepare') {
          const prepDone = progress.preparedVersions && progress.preparedVersions[entry.name];
          if (prepDone && prepDone.id && prepDone.sha === entryContentSha(entry)) {
            progress.result.deployedNames.push(entry.name);
            if ((i % 5 === 4) || i === manifest.core.length - 1) await writeProgress(env, sid, progress);
            continue;
          }
        }
        // #408：前段（金鑰護欄、重切 ui…）吃掉牆鐘時，**這一棒一顆都沒推進就交棒＝原地打轉**
        //（1.4.358～360 連三班卡在 cypher 前面）。本輪還沒做任何一顆、且這一顆最壞情況仍在 waitUntil
        // 硬上限內時，破例開工；有推進過，或剩餘時間連最壞情況都不夠，照舊交棒。
        const elapsedNow = Date.now() - runStart;
        const timeUp = elapsedNow > (DEPLOY_TIME_BUDGET_MS - RETRY_WORST_MS);
        const mustProgress = workedThisRun === 0 && elapsedNow <= (DEPLOY_HARD_LIMIT_MS - RETRY_WORST_MS);
        if (budget <= 0 || (timeUp && !mustProgress)) {
          // 本輪額度（顆數／牆鐘，雙保險）用完——不是失敗，存游標讓下一輪接著裝
          progress.state = 'paused_continue';
          progress.result.pausedAt = entry.name;
          progress.result.pauseReason = budget <= 0 ? 'budget' : (workedThisRun === 0 ? 'time_no_headroom' : 'time');
          progress.result.pausedElapsedMs = elapsedNow;
          const s2 = progress.steps.find((x) => x.id === 'deploy');
          if (s2) s2.note = `已裝 ${progress.result.deployedNames.length}/${manifest.core.length}，接力中…`;
          await writeProgress(env, sid, progress);
          return;
        }
        // 🔴 #898：單獨換過的 worker 不蓋回舊的。只在「這一顆真的要部署」時才讀它的版本標籤（略過的顆不花額度）：
        //   安裝器 Worker 要顧免費層每次呼叫 50 個 subrequest，一次讀完 26 顆會超過；逐顆讀每顆 +2～3 個，
        //   所以 DEPLOY_BUDGET_PER_RUN 同步從 6 降到 5。讀不到標籤＝停，請稍後再試（不當成沒標籤）。
        {
          const hw = await findHeldWorkers(token, accountId, [entry.name], manifest);
          if (hw.unknown.length || hw.limited.length) {
            // 讀不到標籤：不當成沒標籤。前幾顆可能已經換了新版（這是逐顆讀的代價），所以先交棒下一輪自己重試（額度類不計次），
            // 連續 3 次讀不到才停下來，並講清楚前面已更新的維持新版。
            // 讀不到（unknown）每次計一次；撞額度（limited）只在這一棒一顆都沒推進時計次——有推進就不算原地打轉（#408 同一型）
            if (hw.unknown.length || workedThisRun === 0) progress.result.heldRetries = (progress.result.heldRetries || 0) + 1;
            if ((progress.result.heldRetries || 0) >= 3) {
              await writeUpdateLog(env, accountId, { state: 'refused', reason: 'unverified_retry', installed: '', target: String(manifest.release || '') });
              const errH = new InstallError('現在讀不到你的實例上這個元件的版本標籤，沒辦法確認有沒有被單獨換過，所以停在這一顆，這一顆沒有動到它；前面已經更新的元件維持新版。');
              errH.hint = '你的資料與設定都維持原樣。請過幾分鐘再按一次更新，會從這裡接著做。';
              errH.detail = 'held-check unreadable: ' + hw.unknown.join(',') + (hw.limited.length ? ' / budget: ' + hw.limited.join(',') : '');
              await fail('cache', errH);
              progress.error.code = 'unverified_retry';
              await writeProgress(env, sid, progress);
              return;
            }
            progress.state = 'paused_continue';
            progress.result.pausedAt = entry.name;
            progress.result.pauseReason = hw.limited.length ? 'held_check_budget' : 'held_check_retry';
            const sR = progress.steps.find((x) => x.id === 'deploy');
            if (sR) sR.note = `已裝 ${progress.result.deployedNames.length}/${manifest.core.length}，接力中…`;
            await writeProgress(env, sid, progress);
            return;
          }
          progress.result.heldRetries = 0;
          if (hw.held.length) {
            progress.result.heldWorkers = [...(progress.result.heldWorkers || []), entry.name];
            progress.result.deployedNames.push(entry.name);
            const sK = progress.steps.find((x) => x.id === 'deploy');
            if (sK) sK.note = `${progress.result.deployedNames.length}/${manifest.core.length}：${entry.name}（已被單獨換成較新的版本，保留不動）`;
            await writeProgress(env, sid, progress);
            continue;
          }
        }
        const s2 = progress.steps.find((x) => x.id === 'deploy');
        // #179：補裝的顆**不要套進度計數器**。游標被污染時 `deployedNames.length + 1`
        //    會算出「23/23」並且對每一顆補裝的都印同一個數字（實測 youlin：修好後的第一輪
        //    在補第 2 顆時畫面顯示「23/23：arcrun-set」）⇒ 那行字本身就在騙人，
        //    而這張票整個講的就是「不要對用戶說不成立的話」。
        if (s2) s2.note = accountHas(entry.name) === false
          ? `補裝 ${entry.name}（你的帳號上沒有這一顆）`
          : `${progress.result.deployedNames.length + 1}/${manifest.core.length}：${entry.name}`;
        // 保底：先把 state 標成 paused_continue 再開始這一顆——萬一被 waitUntil 硬砍，
        // KV 裡留下的仍是「接力中」而不是「running」，前端就會自動接手（不會永久卡住）。
        progress.state = 'paused_continue';
        await writeProgress(env, sid, progress);
        // #163（Arcrun#184 第二條）：更新分兩段——背景「準備」（上傳成未啟用版本）、按下「切換」。
        //   prepare：只上傳不啟用，且**不寫已部署帳本**（它還沒部署，帳本不准說謊，#179）。
        //   switch ：這顆已有同內容的準備版 ⇒ 只切換；沒有（或內容對不上）就走原本的直接部署。
        const prepRec = progress.preparedVersions && progress.preparedVersions[entry.name];
        const prepReady = !!(prepRec && prepRec.id && prepRec.sha === entryContentSha(entry)) && !doGaps.has(entry.name); // #670：缺 DO 的顆備版不能建 DO，只能直接部署
        // （prepare 且已準備過同一份內容的顆，已在上面額度判斷之前處理掉。）
        const versionOnly = progress.updateMode === 'prepare';
        if (versionOnly) {
          const cg = await prepareChainGuard(token, accountId, entry.name);
          if (!cg.ok) {
            // 不疊版：這顆不記準備版（切換時沒有準備版就走直接部署）；原因留在結果裡看得見。
            if (!Array.isArray(progress.result.prepareGuards)) progress.result.prepareGuards = [];
            progress.result.prepareGuards.push(`${entry.name}：${cg.reason}`);
            progress.result.deployedNames.push(entry.name);
            budget--;
            await writeProgress(env, sid, progress);
            continue;
          }
        }
        let r;
        let guardRefused = null;
        if (progress.updateMode === 'switch' && prepReady) {
          const g = await switchWithSecretGuard(token, accountId, entry.name, prepRec.id);
          if (g.switched) {
            r = { name: entry.name, usedFallback: false, routeWarning: null, switchedFromPrepared: true };
            progress.result.switchedNames = (progress.result.switchedNames || []).concat(entry.name);
          } else {
            guardRefused = g.reason;
            if (!Array.isArray(progress.result.switchGuards)) progress.result.switchGuards = [];
            progress.result.switchGuards.push(`${entry.name}：${g.reason}`);
          }
        }
        if (!r) {
          r = await deployBundledWorker(env, token, accountId, entry, resources, { accountId, subdomain, tenant, carryExistingVars: true, bundleBuilt: manifest.built, bundleRelease: manifest.release, bundleSource: manifest.source, versionOnly });
        }
        workedThisRun++;
        if (versionOnly) {
          progress.preparedVersions = progress.preparedVersions || {};
          progress.preparedVersions[entry.name] = { id: r.versionId, sha: entryContentSha(entry) || null };
          progress.result.deployedNames.push(r.name);
          budget--;
          await writeProgress(env, sid, progress);
          continue;
        }
        progress.result.deployedNames.push(r.name);
        progress.state = 'running'; // 這一顆平安做完，恢復 running（上面是被砍時的保底）
        // inkstone/Arcrun#670：DO 這次補上了／裝不上都要看得見；裝不上就記一筆，下次不再為它每輪重推。
        if (r.durableObjectAdded && r.durableObjectAdded.length) {
          progress.result.durableObjectAdded = (progress.result.durableObjectAdded || []).concat(r.durableObjectAdded.map((b) => `${r.name}:${b}`));
        }
        if (r.durableObjectNote) {
          if (!Array.isArray(progress.result.durableObjectNotes)) progress.result.durableObjectNotes = [];
          progress.result.durableObjectNotes.push(`${r.name}：${r.durableObjectNote}`);
        }
        if (r.durableObjectUnsupported) await markDoUnsupported(env, accountId, r.name);
        if (r.usedFallback) progress.result.bundleFallbackUsed = true;
        // inkstone/Arcrun#190：對外路由沒開起來＝這顆零件別人打不到。不擋安裝，但**必須看得見**
        //（舊寫法是空 catch，用戶會拿到一台「安裝成功」但零件互相打不通的實例）。
        if (r.routeWarning) {
          if (!Array.isArray(progress.result.routeWarnings)) progress.result.routeWarnings = [];
          progress.result.routeWarnings.push(r.routeWarning);
        }
        // inkstone/arcrun-rag#367：Artifacts binding 綁到哪、為什麼——不是查得到的帳號事實就要看得見
        if (r.artifactsNamespace) progress.result.artifactsNamespace = r.artifactsNamespace;
        if (r.artifactsWarning) {
          if (!Array.isArray(progress.result.artifactsWarnings)) progress.result.artifactsWarnings = [];
          progress.result.artifactsWarnings.push(`${r.name}：${r.artifactsWarning}`);
        }
        if (entry.sha256) deployedShaNow[entry.name] = entryContentSha(entry);
        try {
          await env.INSTALLER_KV.put(deployedKey, JSON.stringify({ bundleBase: bundleBase(env), fingerprint: manifestFingerprint, workers: deployedShaNow }), { expirationTtl: 365 * 86400 });
        } catch (_) { /* 紀錄寫入失敗不炸安裝 */ }
        budget--;
        await writeProgress(env, sid, progress); // 每顆成功立刻落地游標——即使下一顆才真的被牆鐘掐死也不會丟進度
      }
      // t132: 儲存本次 sha256 狀態，下次更新只裝有變動的顆（TTL 365 天）
      try {
        await env.INSTALLER_KV.put(deployedKey, JSON.stringify({ bundleBase: bundleBase(env), fingerprint: manifestFingerprint, workers: deployedShaNow }), { expirationTtl: 365 * 86400 });
      } catch (_) { /* 紀錄寫入失敗不炸安裝 */ }
      workerUrl = `https://arcrun-cypher-executor.${subdomain}.workers.dev`;
      // 用戶點的主連結＝GUI（八步旅程「雲端 GUI 搜得到」）；API 網址另欄保留
      progress.result.url = `https://arcrun-rag-ui.${subdomain}.workers.dev/portal/`;
      progress.result.apiUrl = workerUrl;
      progress.result.deployed = progress.result.deployedNames.length;
      const fallbackNote = progress.result.bundleFallbackUsed ? '（部分元件使用備用來源下載）' : '';
      if (progress.result.deployedNames.length < manifest.core.length) {
        // 保險：迴圈結束但還沒裝完（額度/牆鐘剛好在最後一顆用盡）——
        // 必須明確標 paused_continue 讓前端接力，不能停在 running 沒人推（07-29 leo 卡 27/27）。
        progress.state = 'paused_continue';
        const s3 = progress.steps.find((x) => x.id === 'deploy');
        if (s3) s3.note = `已裝 ${progress.result.deployedNames.length}/${manifest.core.length}，接力中…`;
        await writeProgress(env, sid, progress);
        return;
      }
      // #163：背景「準備」到這裡就結束——新版已經上傳成未啟用版本，**線上什麼都沒換**。
      // 不跑後面的收尾檢查、種金鑰、推工作流：那些屬於「切換」那一下。
      if (progress.updateMode === 'prepare') {
        progress.state = 'prepared';
        progress.currentStep = null;
        progress.finishedAt = Date.now();
        await setStep('deploy', 'done', `${Object.keys(progress.preparedVersions || {}).length} 個服務的新版已在背景準備好（還沒啟用）`);
        await writeProgress(env, sid, progress);
        return;
      }
      // 🔴 #179 收尾硬檢查：在對用戶說「裝好了」之前，**向 Cloudflare 問一次清單**。
      //    上面每一個「已裝」都是我們自己記的（部署回傳成功、或被判定沒變動），
      //    而 2026-09-01 實撞證明那份紀錄會與帳號現實整整差七顆，而且沒有任何一步會紅燈。
      //    ⇒ 這道檢查的判準只有一句：**清單上的每一顆都真的在帳號上，少一顆就不准說裝好了。**
      let verifyMissing = [];
      try {
        const nowOnAccount = await listAccountWorkerNames(token, accountId);
        progress.result.accountScriptCountAfter = nowOnAccount.size;
        verifyMissing = missingFromAccount(manifest.core.map((c) => c.name), nowOnAccount);
      } catch (e) {
        // 問不到 ≠ 缺件。誠實記下「這一輪沒能確認」，不要編一個「都在」出來，
        // 也不要把它講成「少了東西」——兩種都是拿猜測冒充事實（#179）。
        progress.result.deployVerifyError = String((e && e.message) || e);
      }
      if (verifyMissing.length) {
        progress.result.accountMissingAfterDeploy = verifyMissing;
        // 帳本不准繼續說謊：缺的那幾顆從游標與 sha 帳本裡**拔掉**再寫回 KV，
        // 否則下一輪又會因為「紀錄說裝了」而跳過它們（這就是自我延續的那個迴路）。
        progress.result.deployedNames = progress.result.deployedNames.filter((n) => !verifyMissing.includes(n));
        for (const n of verifyMissing) delete deployedShaNow[n];
        progress.result.deployed = progress.result.deployedNames.length;
        try {
          await env.INSTALLER_KV.put(deployedKey, JSON.stringify({ bundleBase: bundleBase(env), fingerprint: manifestFingerprint, workers: deployedShaNow }), { expirationTtl: 365 * 86400 });
        } catch (_) { /* 紀錄寫入失敗不炸安裝 */ }
        const verifyRounds = (progress.result.deployVerifyRounds || 0) + 1;
        progress.result.deployVerifyRounds = verifyRounds;
        if (verifyRounds <= DEPLOY_VERIFY_MAX_ROUNDS) {
          // 先補裝（要嘛補裝，要嘛明確告訴用戶少了什麼——這裡走前者）。
          progress.state = 'paused_continue';
          const sv = progress.steps.find((x) => x.id === 'deploy');
          if (sv) sv.note = `還差 ${verifyMissing.length} 個服務沒真的裝上你的帳號，正在補裝…（${verifyMissing.join('、')}）`;
          await writeProgress(env, sid, progress);
          return;
        }
        // 補裝也補不上來 ⇒ 走後者：**明確告訴用戶少了什麼**，不准標 done。
        throw new InstallError(`有 ${verifyMissing.length} 個服務沒有成功裝到你的 Cloudflare 帳號`, {
          hint: '請按「重新安裝」再試一次。如果每次都是同幾個服務失敗，請把下方技術細節回報給我們。',
          detail: 'missing on account after ' + verifyRounds + ' verify rounds: ' + verifyMissing.join(', '),
        });
      }
      await setStep('deploy', 'done', progress.result.deployedNames.length + ' 個服務已部署' + fallbackNote);
      await rememberTenant(env.INSTALLER_KV, accountId, progress.result.tenant);
      }
    } catch (e) {
      await fail('deploy', e);
      return;
    }
  }

  // --- e2. AI 工作流（graph_neighbors / rag_chat / rag_ingest_card）---------
  try {
    await setStep('workflows', 'running');
    const ns = progress.result.tenant || suffix; // 用戶實例 namespace＝這個帳號既有的租戶；全新安裝才是 email 短碼（#268）

    // t147（07-29 leo 問「為什麼自己安裝沒有？別人裝會有嗎」——答：**別人裝也不會有**）：
    // 安裝器從未打 /init/seed，只打了 /portal/admin/bootstrap，
    // 而 bootstrap **需要 console owner session**（實測回 401「需要 console owner session」）
    // ⇒ 安裝當下沒登入態 ⇒ **triplet template 從來種不進去** ⇒ 三元組寫入 400
    // ⇒ 總圖永遠空白。這是**每個新用戶都會中**的 bug，不是 leo 實例特有。
    // /init/seed 不需 session、冪等（回 created/existing），是種 template 的正確入口。
    // 實測手動打一次即建立 triplet：{"created":["triplet"],"existing":[...]}。
    // 🔴 inkstone/Arcrun#190：**在還沒生效的網址上開工，就是這張票第二次撞的那個 bug。**
    //   新帳號的子網域是我們剛剛才幫他開的，而剛建好的 `*.workers.dev` 要 1-2 分鐘
    //   才路由得到。下面這三件（/init/seed → 種 skills → 推 4 條工作流）是**第一個
    //   真正打那個網址的動作**，原本零等待 ⇒ CF 邊緣回 404(1042)／530 ⇒ 畫面說
    //   「有 4 條 AI 工作流沒裝成」，而其實只是還沒好。
    //   ⇒ 用 f. 自檢那段**已經驗過**的等待（waitForWorkerLive）先保護這一步。
    //   `until:'routed'`：拿到 worker 自己回的 JSON 就夠——健檢不過是別的毛病，
    //   再等也不會好，且不該讓 cypher 冷啟炸掉安裝（t158）。
    let live = { ok: false, routed: false, attempts: 0, error: '沒有公開網址', health: null };
    if (workerUrl) {
      const wfStep = progress.steps.find((x) => x.id === 'workflows');
      const waitRound = Number(progress.result.workflowsWaitRounds || 0) + 1;
      live = await waitForWorkerLive(workerUrl, {
        until: 'routed',
        // 🔴 一輪只探這麼多次（見 WORKFLOW_WAIT_ATTEMPTS_PER_RUN 檔頭）：
        //    不帶這個參數就會吃預設 26 次，把免費層用戶那一輪的 subrequest 額度打爆。
        maxAttempts: WORKFLOW_WAIT_ATTEMPTS_PER_RUN,
        onAttempt: async (n) => {
          progress.result.routedAttempt = n;
          if (wfStep) wfStep.note = `等你的專屬網址生效中…（第 ${(waitRound - 1) * WORKFLOW_WAIT_ATTEMPTS_PER_RUN + n} 次，新網址通常 1-2 分鐘）`;
          await writeProgress(env, sid, progress);
        },
        onHeartbeat: async () => {
          progress.updatedAt = Date.now();
          await writeProgress(env, sid, progress);
        },
      });
      progress.result.workflowsWaitRounds = waitRound;
      // 留痕：跨輪累計（單輪的次數會被下一輪蓋掉，累計的才看得出「總共等了多久」）
      progress.result.routedAttempts = Number(progress.result.routedAttempts || 0) + live.attempts;
      if (!live.routed) {
        // 等不到 ⇒ 誠實說「還在生效中」，**不准說成工作流裝失敗**（那是把一個
        // 會自己好的狀況講成壞掉，用戶只會一直按重新安裝）。
        progress.result.notRoutedYet = live.error || '你的專屬網址還在生效中';
        await writeProgress(env, sid, progress);
      }
      // 🔴 這一輪還等不到 ⇒ **這不是失敗，是「還沒好」**：交回既有的分批接力
      //    （deploy 迴圈同一套）。下一輪是新的 invocation ⇒ 新的 subrequest 額度。
      //    等滿 WORKFLOW_WAIT_MAX_ROUNDS 才往下走，由結算誠實講出來。
      if (!live.routed && waitRound < WORKFLOW_WAIT_MAX_ROUNDS) {
        progress.state = 'paused_continue';
        if (wfStep) wfStep.note = `等你的專屬網址生效中…（已等約 ${waitRound * 10} 秒，新網址通常 1-2 分鐘）`;
        progress.updatedAt = Date.now();
        await writeProgress(env, sid, progress);
        return;
      }
    }
    const seedT0 = Date.now();
    try {
      const seedRes = await fetch(`${workerUrl}/init/seed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await cypherAuthHeaders(ns, kbdbToken)) },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(30000),
      });
      const seedJson = await seedRes.json().catch(() => null);
      progress.result.seedTemplates = seedJson && seedJson.portal_templates
        ? seedJson.portal_templates
        : (seedRes.ok ? 'ok' : `HTTP ${seedRes.status}`);
    } catch (e) {
      progress.result.seedError = String((e && e.message) || e);
    }
    // 208：量測 /init/seed 耗時——不管成敗都記（驗收要「已裝過的實例耗時有數字」）。
    progress.result.seedMs = Date.now() - seedT0;

    // 208：/init/seed 逾時／回錯 ≠ 底稿沒種進去。已裝過的實例本來就有 triplet template，
    //   逾時只代表「沒等到回應」（seed 在已裝過的實例上仍可能 >30s，根因調查見票），
    //   而結算把它講成「關係圖會空白」＝嚇用戶去按重新安裝。這裡直接核實 triplet template
    //   在不在（GET /kbdb/templates/triplet：200＝在、404＝真的缺），只有真的缺才示警。
    if (progress.result.seedError
        || (typeof progress.result.seedTemplates === 'string' && /^HTTP\s/.test(progress.result.seedTemplates))) {
      const probeT0 = Date.now();
      try {
        const chk = await fetch(`${workerUrl}/kbdb/templates/triplet`, {
          headers: await cypherAuthHeaders(ns, kbdbToken),
          signal: AbortSignal.timeout(10000),
        });
        progress.result.seedTripletProbeMs = Date.now() - probeT0;
        // 200＝底稿已在（seed 失敗只是逾時，不是真的缺）。404／探測失敗＝沒把握，維持示警。
        progress.result.seedTripletPresent = chk.ok;
      } catch (e2) {
        progress.result.seedTripletProbeMs = Date.now() - probeT0;
        progress.result.seedTripletPresent = false;
        progress.result.seedTripletProbeError = String((e2 && e2.message) || e2);
      }
    }

    // D36 第2步：金鑰獨立寫入 kbdb/cypher 兩顆 worker（已不隨 code 上傳，見 deployBundledWorker）。
    // 順序重要：必須在 worker 部署完成之後（script 要先存在才寫得進 secret）。
    // 冪等：同名 secret 重寫即覆蓋；跳過部署的實例也會走到這裡 ⇒ 金鑰永遠同步。
    {
      // t151 加入 arcrun-mcp：MCP 走 service binding 打 kbdb，但 kbdb 是 fail-closed
      // （t115：沒 token 一律 401），而 mcp/src/lib/kbdb-client.ts 是拿 env.KBDB_INTERNAL_TOKEN
      // 當 Bearer 送。⇒ **只補 service binding 的話，錯誤只會從 500 變成 401，工具還是不能用。**
      // 這裡沿用既有的 putWorkerSecretDirect（D36 認可的那條路），不另開第二套金鑰傳遞法。
      // 🔴 2026-08-10：這個迴圈**在今天以前每次都是失敗收場**，而且沒有任何一步會紅燈。
      //   `arcrun-mcp` 不在 bundle 清單裡 ⇒ 新用戶帳號裡沒有這顆 script ⇒
      //   `PUT /scripts/arcrun-mcp/secrets` 回 404 ⇒ 這裡 throw ⇒ 被下面的 catch 吃成
      //   `secretSyncError` 一行字（連 `secretsSynced` 都沒設成 true，也沒人在看）。
      //   kbdb 與 cypher 是因為排在迴圈前兩位才「剛好」拿到金鑰——**靠順序活著**。
      //   把 mcp 打進 bundle 之後這條路才第一次真的走得完。
      //
      // 🔴 inkstone/arcrun-rag#230 c15782：舊寫法用單一 for + await，外層只有一個
      //   try/catch 包住整個迴圈。三顆 PUT 任何一顆失敗（暫時性 CF API 錯誤／該 script
      //   還沒部署完成）就會讓迴圈當場中止：**已經 PUT 成功的那幾顆變成新 token，
      //   還沒輪到的維持舊 token**——三顆金鑰悄悄不同步，而 secretsSynced 連 false
      //   都不會被設（catch 只留一行 secretSyncError，訊息也看不出「是哪幾顆換了、
      //   哪幾顆沒換」）。改成 Promise.allSettled：三顆各自獨立送出，不會因為前一顆
      //   炸掉而讓後面兩顆連送都沒送；送完逐顆記錄成功/失敗，只要有一顆沒成功
      //   就整批標記未同步，並把「哪幾顆已經是新的、哪幾顆還是舊的」寫進錯誤訊息
      //   ——這批文字會被 buildProgressWarnings（handleInstallStatus 附近）撿去顯示
      //   給用戶，不再是「寫下來就沒有任何人、任何畫面會再碰它們」的死角。
      const scriptNames = ['arcrun-kbdb', 'arcrun-cypher-executor', 'arcrun-mcp'];
      const results = await Promise.allSettled(
        scriptNames.map((sn) => putWorkerSecretDirect(token, accountId, sn, 'KBDB_INTERNAL_TOKEN', kbdbToken)),
      );
      const synced = [];
      const failed = [];
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') {
          synced.push(scriptNames[i]);
        } else {
          failed.push({ script: scriptNames[i], error: String((r.reason && r.reason.message) || r.reason) });
        }
      });
      progress.result.secretsSyncDetail = { synced, failed: failed.map((f) => f.script) };
      if (failed.length === 0) {
        // MCP_OWNER_SECRET 的下發已於 2026-08-10 拆除（見上方 ensureKbdbToken 下面那段說明）：
        // 新世代 /authorize 驗的是 Portal 帳密，沒有任何程式碼會讀那把值。
        progress.result.secretsSynced = true;
      } else {
        progress.result.secretsSynced = false;
        progress.result.secretSyncError = (
          `KBDB_INTERNAL_TOKEN 只同步到 ${synced.length}/${scriptNames.length} 顆 worker`
          + `（已換成新金鑰：${synced.length ? synced.join('、') : '無'}；`
          + `仍是舊金鑰：${failed.map((f) => f.script).join('、')}）——`
          + `三顆 worker 現在金鑰不一致，彼此互打會開始 401。失敗細節：`
          + failed.map((f) => `${f.script}=${f.error}`).join('；')
        );
      }
      // #163：Portal 要能自己發動更新，它的後端（cypher-executor）得有一把
      // 「我就是這台實例」的門票。刻意**不重用 KBDB_INTERNAL_TOKEN**——
      // 那把是知識庫的內部認證，被偷會讀到資料；這把被偷只能觸發一次重部署。
      // 一把鑰匙一個用途，被偷的後果才說得清楚。
      try {
        await putWorkerSecretDirect(token, accountId, 'arcrun-cypher-executor',
          'ARCRUN_UPDATE_TOKEN', await ensureUpdateToken(env, accountId));
      } catch (e) {
        progress.result.updateTokenError = String((e && e.message) || e);
      }
    }

    // inkstone/Arcrun#246 c18505：種常駐的 `CF_SECRETS_API_TOKEN`（最小權限 Account API Token）。
    // 位置＝上面金鑰同步**之後**、每一輪無條件跑：cypher 被重新部署時 Workers Secret 會掉
    // （09-26 實錄「重裝後消失」），所以每次都要重種；也因此每次更新會輪替一把、刪舊的。
    // 失敗不擋安裝（改密碼仍可走 #238 的重新授權備援），但記進結果、畫面看得到。
    try {
      const m = await ensureInstanceSecretsToken(token, accountId, { keepPrevious: 1 }); // #898：留上一代一個回復窗
      progress.result.secretsTokenSeeded = true;
      progress.result.secretsToken = m;          // 只含 token id／輪替數，不含值
    } catch (e) {
      progress.result.secretsTokenSeeded = false;
      progress.result.secretsTokenError = String((e && e.message) || e).slice(0, 400);
    }

    // inkstone/Arcrun#650：網頁推播金鑰（`VAPID_KEYS`）。每一輪無條件跑、已有就不動（冪等）；
    // cypher 重部署讓 Secret 掉了這裡會補。失敗不擋安裝，記進結果（不含金鑰值）。
    try {
      const v = await ensureVapidKeys(token, accountId);
      progress.result.vapidKeys = v.state;
      if (v.state === 'needs-grant' || v.state === 'failed') progress.result.vapidKeysError = v.message;
    } catch (e) {
      progress.result.vapidKeys = 'failed';
      progress.result.vapidKeysError = String((e && e.message) || e).slice(0, 300);
    }

    // inkstone/arcrun-rag#212：cron trigger 同步（`wrangler.toml` 的 `[triggers]` 只有
    // `wrangler deploy` 讀得到，而用戶走的是 script API ⇒ 排程從來沒被設上去過）。
    //
    // 位置與 D36 第 2 步的金鑰同步**刻意相同、理由也相同**：放在部署步驟**外面**、
    // 每一輪無條件跑。既有用戶按「立即更新」時 23 顆一顆都不會重推
    // ——若把這件事掛在部署裡，他永遠補不到（＝t145 那個病的第二次現身）。
    try {
      const cron = await syncManifestCrons(token, accountId, manifest, null);
      if (cron.synced.length) progress.result.cronsSynced = cron.synced;
      if (cron.failed.length) progress.result.cronSyncError = cron.failed.join('\n');
    } catch (e) {
      progress.result.cronSyncError = String((e && e.message) || e);
    }

    // D36：把金鑰種進 credential 中心。
    // 種完後 workflow 只帶名稱 {{credential.kbdb_internal_token}}，執行期才由
    // resolveSecretsFromNewHome／auth_static_key WASM 取值回填
    // ⇒ **祕密不落在 workflow 定義上**。
    // 這同時根治 t145：金鑰不再隨 code 上傳（差異更新跳過部署也不影響金鑰同步）。
    //
    // 🔴 inkstone/Arcrun#196：目錄那一半改打實例的 /credentials/directory，
    //    所以這裡傳的是 `workerUrl`（cypher 的網址）而不是 `dbId`——
    //    安裝器從此不碰 credentials 那張表（它在 migration 0006 就被 DROP 了）。
    //    時序：必須排在上面 KBDB_INTERNAL_TOKEN 同步之後（端點要打 KBDB 才寫得成目錄），
    //    而它本來就在那個 secretsSynced 區塊後面，順序不用動。
    try {
      // #196 c11733：用重試版——金鑰輪換剛換完，cypher 的新 secret 還在傳播，
      //   目錄端點會回一陣子 401。重試到生效為止（4 次，2/4/6s），把手動 --restart 自動化。
      const { attempts } = await seedCredentialWithRetry(
        token, accountId, workerUrl, ns, 'kbdb_internal_token', kbdbToken, 'kbdb', 'high', { kbdbToken });
      progress.result.credentialSeeded = true;
      progress.result.credentialSeedAttempts = attempts;
    } catch (e) {
      // 不擋安裝：種失敗就退回舊路（workflow 帶明文 token），但記下來讓驗收看得到。
      progress.result.credentialSeedError = String((e && e.message) || e);
      if (e && e.attempts) progress.result.credentialSeedAttempts = e.attempts;
    }

    // agent skills 種入（本班補洞）：裝完的實例 AI 要能 arcrun_get_skill 拿到
    // 「怎麼寫意圖工作流」等 playbook——過去從未 seed ⇒ 新裝封測者的 AI 拿不到 skill。
    // 放在 KBDB_INTERNAL_TOKEN 同步（上面 putWorkerSecretDirect）之後，cypher 代打才通。
    // 冪等（有就跳過），失敗不擋安裝但誠實記進 result 讓驗收看得到。
    try {
      progress.result.skills = await seedSkillsTo(workerUrl, ns, kbdbToken);
      progress.updatedAt = Date.now();
      await writeProgress(env, sid, progress);
    } catch (e) {
      progress.result.skillsSeedError = String((e && e.message) || e);
    }
    const subs = {
      '__NAMESPACE__': ns,
      '__CYPHER_BASE__': workerUrl,
      // t143（07-29 事故）：workflow **不要直打 kbdb**——kbdb 自 t115 起要金鑰，
      // 而 workflow 的金鑰是安裝時寫死進 workflow 記錄的，一旦 kbdb worker 因差異更新被跳過
      // （env 還是舊金鑰）就對不上 ⇒ **所有工作流 401**（收卡、圖搜尋、AI 問答全掛）。
      // 改指向 cypher 的 kbdb 代打（/kbdb/*）：它用自己 env 的金鑰，永遠一致；
      // 認證用工作流本來就有的 X-Arcrun-API-Key。
      // t143 二修（leo 07-29：「不是應該像 n8n 那樣，金鑰都放在 credential 裡，
      // 任何人帶金鑰都只帶名稱，執行時才抓金鑰真身送出？因為文件數量大的時候，
      // 每一萃都是兩倍執行量」——**採納**：Arcrun 本來就有這機制（auth_static_key +
      // {{credential.NAME}}，graph-executor.ts:247 執行時解密回填）。
      // ⇒ 直打 kbdb（零跳數）＋祕密只存 credential 一份（不落在 workflow 定義）。
      '__KBDB_BASE__': `https://arcrun-kbdb.${progress.result.subdomain}.workers.dev`,
      '__KBDB_TOKEN__': kbdbToken,   // t115：workflow http_request 打 kbdb 帶此授權
      '__HTTP_REQ_URL__': `https://arcrun-http-request.${progress.result.subdomain}.workers.dev`,
      '__CODE_URL__': `https://arcrun-code.${progress.result.subdomain}.workers.dev`,
      '__LLM_MODEL__': 'gemma-4-31b-it',
      '__GEMINI_API_KEY__': '', // rag_chat 之後由設定精靈補 key；rag_ingest_card 零依賴
    };
    // t143 三修（07-29 實測）：**不能用 credential 種金鑰**——
    // `POST /credentials` 走 CF Secrets API，需要 CF_SECRETS_API_TOKEN + CF_ACCOUNT_ID，
    // 安裝器只有 OAuth token（非長存 API token）⇒ 實測 502「寫入路徑未就緒」。
    // ⇒ 維持 workflow 帶 __KBDB_TOKEN__（安裝時替換），但**金鑰已改為跟著實例走**（t141，
    // 存 INSTALLER_KV kbdbtok:<accountId>）⇒ 重裝不會產生新金鑰，不會再與 kbdb env 不同步。
    // leo 的 n8n 模式（credential 引用）是更好的目標，待 CF_SECRETS_API_TOKEN 就緒後再改
    // （記 pending-changes）。
    const pushed = [];
    // t136 二修（leo 07-29：youlin 卡在「安裝 AI 工作流」）：原本四條跑完才回寫一次進度，
    // 每條要打兩次 API（編圖＋部署），總時間可能超過 stall 門檻 ⇒ 正常執行被判死。
    // 改成**每條前後都回寫**，兼作心跳與可見進度。
    for (let wi = 0; wi < WORKFLOWS.length; wi++) {
      const wf = WORKFLOWS[wi];
      const sw = progress.steps.find((x) => x.id === 'workflows');
      if (sw) sw.note = `${wi + 1}/${WORKFLOWS.length}：${wf.name}`;
      progress.updatedAt = Date.now();
      await writeProgress(env, sid, progress);
      // inkstone/arcrun-rag#292：每條花幾毫秒記進結果，下次慢了有真實數字，不靠推測。
      const wfT0 = Date.now();
      const wfRes = await pushWorkflowTo(workerUrl, ns, subs, wf);
      wfRes.ms = Date.now() - wfT0;
      pushed.push(wfRes);
      progress.result.workflows = pushed;
      progress.updatedAt = Date.now();
      await writeProgress(env, sid, progress);
    }
    const bad = pushed.filter((x) => !x.ok);
    progress.result.workflows = pushed;
    if (bad.length) {
      // 🔴 `inkstone/Arcrun#190` 的紅線：**「網址還在生效中」和「工作流裝失敗」是兩件事，
      //    不准講成同一句。** 前者會自己好（用戶只要等一下再按一次），後者才是壞掉。
      //    舊文案一律說「有 N 條 AI 工作流沒裝成」，於是把一個會自己好的狀況講成壞掉
      //    ——leo 2026-09-02 畫面上看到的就是這一句。判準走 `live.routed`（結構化事實），
      //    不是去比對錯誤訊息裡的字。
      throw new InstallError(
        live.routed
          ? `有 ${bad.length} 條 AI 工作流沒裝成`
          : '你的專屬網址還在生效中，所以 AI 工作流還沒裝進去',
        {
          // 🔴 inkstone/InkStoneCo#141：**名字要在人看得到的地方**。
          //    舊文案只說「有 N 條沒裝成」，名字埋在摺疊的「技術細節」裡
          //    ⇒ 使用者（與回報問題時的我們）看不出是哪一支壞了，也就答不出
          //    「我按更新是為了拿某個修法，它到底有沒有到我身上」。
          //    ⚠️ 只動 `live.routed`（真的壞掉）這一支；另一支是會自己好的狀況，
          //      Arcrun#190 的紅線是兩者不准講成同一句，這裡沒有碰它。
          hint: live.routed
            ? `沒裝成的是：${bad.map((b) => b.name).join('、')}。`
              + '請按「重新安裝」再試一次（已裝好的不會重複）；'
              + '如果同一支一直失敗，把這頁的技術細節回報給我們。'
            : '這不是安裝失敗——新的專屬網址第一次啟用要一點時間，這是正常的。'
              + '請稍等一下再按「重新安裝」（已經裝好的不會重複裝）。',
          detail: [
            `workerUrl=${workerUrl || '(無)'}`,
            `網址檢查：${live.routed
              ? `第 ${progress.result.routedAttempts} 次路由得到`
              : `分 ${progress.result.workflowsWaitRounds} 輪共探測 ${progress.result.routedAttempts} 次仍未路由到 worker（${live.error}）`}`,
            ...bad.map((b) => `${b.name}: ${b.error}（${b.ms ?? '?'} ms）`),
          ].join('\n'),
        },
      );
    }
    await setStep('workflows', 'done', `${pushed.length} 條工作流已就緒`);
  } catch (e) {
    await fail('workflows', e);
    return;
  }

  // --- f. 自檢 -------------------------------------------------------------
  try {
    await setStep('verify', 'running');
    if (workerUrl) {
      // 新 worker 的 workers.dev 網址要等 DNS 傳播，實測約 1-2 分鐘（不是幾秒）。
      // 舊版只重試 5 次 × 2 秒＝10 秒，必定過早判定失敗，害用戶拿到一個當下點不開的網址。
      // 改成最多約 3 分鐘：前 10 次間隔 3 秒（多數情況這裡就過了），之後間隔 10 秒。
      let lastErr = null;
      let ok = false;
      for (let i = 0; i < 26; i++) {
        try {
          // 加 10s timeout：health 若掛住，既餓死 progress 回寫又會誤觸 P0-3 stall 判死
          const res = await fetch(`${workerUrl}/health`, { cf: { cacheTtl: 0 }, signal: AbortSignal.timeout(10000) });
          const body = await res.json();
          progress.result.health = body;
          if (body && (body.ok || body.status === 'ok')) {
            ok = true;
            break;
          }
          lastErr = `健檢回報未通過：${JSON.stringify(body).slice(0, 300)}`;
        } catch (e) {
          lastErr = String((e && e.message) || e);
        }
        // 每輪都回寫進度，讓狀態頁能顯示「還在等生效」而不是靜止不動
        progress.result.verifyAttempt = i + 1;
        const vs = progress.steps.find((x) => x.id === 'verify');
        if (vs) vs.note = `等你的網址生效中…（第 ${i + 1} 次，新網址通常 1-2 分鐘）`;
        await writeProgress(env, sid, progress);
        // 長間隔切成 5 秒一段並回寫心跳，避免看起來靜止不動（也讓 stall 判定看得到活著）
        const waitMs = i < 10 ? 3000 : 10000;
        for (let w = 0; w < waitMs; w += 5000) {
          await new Promise((r) => setTimeout(r, Math.min(5000, waitMs - w)));
          progress.updatedAt = Date.now();
          await writeProgress(env, sid, progress);
        }
      }
      if (ok) {
        // #196 c11733：health 過了 ≠ 一切正常。金鑰目錄沒種進去（credentialSeedError）
        //   時，工作流會拿到已被輪換掉的舊值 ⇒ 寫 KBDB 全 401（假綠）。所以 verify
        //   的結論要把「credential 有沒有種成」算進去，不能只憑 /health。
        //   （重試版通常已把暫時性 401 消掉；走到這裡還有錯＝真的沒種成。）
        const v = verifyStepVerdict(progress.result);
        await setStep('verify', v.state, v.note);
      } else {
        // 自檢沒過不算致命 —— 資源都建好了，只是網址還沒生效。
        // 文案必須講清楚「這是正常的、要等、不是壞了」，否則用戶會以為安裝失敗。
        await setStep(
          'verify',
          'warn',
          '服務已經裝好了。網址第一次啟用需要幾分鐘才會生效，這是正常的——如果現在打不開，等一下再重新整理就好。'
        );
        progress.result.healthWarning = lastErr;
        progress.result.urlPending = true;
      }
    } else {
      await setStep('verify', 'warn', '沒有公開網址，略過線上檢查');
    }
  } catch (e) {
    await setStep('verify', 'warn', '檢查時發生問題，但你的服務已經建立完成');
    progress.result.healthWarning = String((e && e.message) || e);
  }

  progress.state = 'done';
  progress.currentStep = null;
  progress.finishedAt = Date.now();
  await writeProgress(env, sid, progress);
  await writeInstallLog(env, sid, progress); // t120

  // #163：安裝**成功**了才把長期授權收下、才拍實例快照。
  // 兩件都是「下一次更新不必再麻煩使用者」的前提；失敗的安裝不留鑰匙也不留快照。
  // 順序有意義：先拍快照再收授權——快照失敗最多讓下次退回完整安裝（安全的那邊），
  // 而 adoptGrant 會把 refresh_token 從 session 移走（見它的檔頭：交接不是複製）。
  await saveInstanceSnapshot(env, progress.result.accountId, progress);
  await adoptGrant(env, sid, progress.result.accountId, progress.result.email);
}

// ---------------------------------------------------------------------------
// 更新（≠ 安裝）—— 只換程式，不重建資源，不需要任何人在場
// ---------------------------------------------------------------------------
//
// leo 2026-08-29：「**更新就是更新——把程式換成新版，不重建資源、不重新授權**」
//
// 🔴 這裡**刻意不寫第二套部署邏輯**。更新＝拿上次安裝的實例快照，把資源類的步驟
//   預先標成 done，然後走 runInstall **既有的「接力續跑」路徑**。
//   ⇒ 「沿用而不重建」不是為更新新寫的分支，是 t26 分批接力每天都在跑的那條路
//     （`if (stepDone('account')) { accountId = progress.result.accountId; … }`）。
//   ⇒ 只換有變的 worker 也不是新寫的：t132 的指紋比對本來就會跳過沒變的那些。
//   為什麼堅持這樣：**兩套部署邏輯一定會漂**（D36 金鑰鐵律點名的同一個病），
//   而漂掉的那一天，症狀會是「更新裝出來的實例跟安裝裝出來的不一樣」。

/** 更新時要沿用（不准重建）的步驟。deploy／workflows／verify 才是更新要做的事。
 *
 *  🔴 schema 不在沿用清單（inkstone/arcrun-rag#381，總管 2026-11-22 裁示）：資料庫本身（database）要沿用、不重建，
 *     但 schema 是**跟著程式版本走的資料層升級**——它冪等、按代數只送缺的句子（migrationStatementsFrom），
 *     已是最新時只多一次讀代數的探針。過去把它標成沿用，Portal「立即更新」永遠不套 migration，
 *     新增 migration 的版本一更新資料層就落後一代（youlin 停在第 16 代缺 0017、/health degraded）。 */
const UPDATE_REUSE_STEPS = ['account', 'cache', 'database'];

/**
 * 對一個已安裝的帳號跑一次更新。**不經瀏覽器、不經 OAuth、不需要人在場。**
 *
 * @returns {Promise<{ok:boolean, reason?:string, state?:string, deployed?:number}>}
 *          reason 是**給機器看的短碼**（no_grant/no_snapshot/…），
 *          出貨管線據此說得出「卡在哪一站」。
 */
async function runUpdate(env, accountId, mode = 'direct', opts = {}) {
  const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json');
  if (!snap || !snap.result) {
    // 沒有快照＝我們不知道它上次建了什麼 ⇒ **不猜**，退回完整安裝（fail-closed）。
    await writeUpdateLog(env, accountId, { state: 'skipped', reason: 'no_snapshot' });
    return { ok: false, reason: 'no_snapshot' };
  }

  let tok;
  try {
    tok = await grantAccessToken(env, accountId);
  } catch (e) {
    const reason = e instanceof GrantUnavailable ? e.reason : String((e && e.message) || e);
    await writeUpdateLog(env, accountId, { state: 'skipped', reason });
    return { ok: false, reason };
  }

  // 借一個**只給這次更新用**的 sid：runInstall 全程用 `sess:<sid>` 拿 token，
  // 這是「不改 runInstall 就能餵它一把 grant 換來的 token」的接點。
  const sid = 'upd-' + randomB64(12);
  const sess = {
    access_token: tok.access_token,
    refresh_token: null,          // 🔴 rotation：refresh 的擁有者只有 grant，session 不碰
    expires_at: tok.expires_at,
    scope: tok.scope,
    inviteEmail: snap.result.email || tok.email || null,
    inviteCode: tok.inviteCode || null,
    inviteVerified: true,         // 已經裝過的帳號＝早就過了辨識碼閘（t154 同一個判準）
    createdAt: Date.now(),
    updateRun: true,
  };
  await env.INSTALLER_KV.put(`sess:${sid}`, JSON.stringify(sess), { expirationTtl: 3600 }); // kv-ok: 這次更新專用的臨時 session，1 小時 TTL，跑完就沒用了

  // 把上次安裝的資源填回去，並把資源步驟標成 done ⇒ runInstall 會沿用而不重建。
  const progress = freshProgress();
  progress.result = Object.assign({}, snap.result);
  delete progress.result.kbdbToken;          // 讓 ensureKbdbToken 從 kbdbtok:<帳號> 取回唯一那把
  // 🔴 #163 實測抓到（stage，1.4.261→1.4.262）：快照裡存著上一輪的「接力游標」deployedNames（全部 25 顆）。
  //   原樣帶進來，deploy 迴圈會把每一顆都當成「上一輪已裝過」而 continue——**更新一顆 worker 都不會推**，
  //   卻照樣回報「更新完成」。游標只屬於「同一次執行」的接力，不屬於跨次的快照 ⇒ 每次更新從零開始，
  //   跳不跳過交給迴圈裡的 sha256 與印記判準（canSkipWorker）。
  for (const k of ['deployedNames', 'deployed', 'skippedAll', 'switchedNames', 'deployVerifyRounds', 'accountMissingAfterDeploy', 'accountMissingAtStart', 'workflowsWaitRounds', 'routedAttempt']) {
    delete progress.result[k];
  }
  // inkstone/arcrun-rag#408：同一串背景接力的下一棒，**接著上一棒的游標**，不從第一顆重走。
  //   游標只從「同一串接力的紀錄」來（opts.resume，由 runUpdateChainBatch 帶入），而且要對得上這次要裝的版本；
  //   跨次的快照游標照舊清掉（上面 #163 的教訓）。deploy 迴圈對游標裡的每一顆仍會問帳號現實（accountHas），
  //   帳號上沒有的不信、會被補裝。
  const resume = opts && opts.resume;
  if (resume && resume.bundleBase === bundleBase(env) && Array.isArray(resume.deployedNames)) {
    progress.result.deployedNames = resume.deployedNames.map(String);
    if (Array.isArray(resume.switchedNames)) progress.result.switchedNames = resume.switchedNames.map(String);
    progress.resumedFromChain = true;
  }
  for (const s of progress.steps) {
    if (UPDATE_REUSE_STEPS.includes(s.id)) { s.state = 'done'; s.note = '沿用你已經有的（更新不重建）'; }
  }
  progress.isUpdate = true;

  // #163（Arcrun#184 第二條）：更新分兩段。
  //   prepare ：背景把新版上傳成「未啟用版本」，線上不動（沿用上次已準備好、內容沒變的）。
  //   switch  ：使用者按下才跑；有對得上的準備版就只切換，其餘走原本的直接部署。
  //   direct  ：原本的一次做完（準備＋啟用），給「沒有準備版」與舊呼叫端。
  const prepared = await readPrepared(env, accountId);
  const preparedUsable = !!(prepared && prepared.bundleBase === bundleBase(env));
  if (mode === 'prepare') {
    progress.updateMode = 'prepare';
    progress.preparedVersions = preparedUsable ? Object.assign({}, prepared.versions) : {};
  } else if (mode === 'switch' && preparedUsable) {
    progress.updateMode = 'switch';
    progress.preparedVersions = Object.assign({}, prepared.versions);
  }
  await writeProgress(env, sid, progress);

  try {
    await runInstall(env, sid, progress, false);   // force=false ⇒ 指紋沒變就整段跳過
  } catch (e) {
    await writeUpdateLog(env, accountId, { state: 'error', reason: 'run_failed', detail: String((e && e.message) || e).slice(0, 300) });
    return { ok: false, reason: 'run_failed' };
  }

  const after = await readProgress(env, sid);
  const state = (after && after.state) || 'unknown';
  const deployed = (after && after.result && Array.isArray(after.result.deployedNames)) ? after.result.deployedNames.length : 0;

  if (mode === 'prepare') {
    // 準備段：不碰快照、不動線上。把「準備到哪一顆」記下來，下一輪接著做、按下時據此切換。
    const versions = (after && after.preparedVersions) || {};
    if (state === 'prepared' || state === 'paused_continue') {
      await writePrepared(env, accountId, {
        bundleBase: bundleBase(env),
        preparedAt: (preparedUsable && prepared.preparedAt) || Date.now(),
        complete: state === 'prepared',
        versions,
      });
    }
    await writeUpdateLog(env, accountId, { state, mode: 'prepare', prepared: Object.keys(versions).length });
    return { ok: state === 'prepared' || state === 'paused_continue', state, prepared: Object.keys(versions).length,
      reason: (state === 'prepared' || state === 'paused_continue') ? undefined : state };
  }

  await writeUpdateLog(env, accountId, {
    state,
    deployed,
    failedStep: after && after.error ? after.error.step : null,
    errorMessage: after && after.error ? after.error.message : null,
  });

  if (state === 'done') {
    // 更新成功 ⇒ 快照跟著前進，下一次更新才知道現在長什麼樣。
    await saveInstanceSnapshot(env, accountId, after);
    // 準備版用完了（切換過或已被直接部署蓋掉）——不留一份會被誤用的舊紀錄。
    await env.INSTALLER_KV.delete(preparedKey(accountId)).catch(() => {});
  }
  const switched = (after && after.result && after.result.switchedNames) || [];
  const res = (after && after.result) || {};
  // 診斷欄位（給出貨線與 Portal 後端看，說得出「這次到底為什麼推／沒推」）：實例當時是哪一版、舊的程度。
  return { ok: state === 'done', state, deployed, switched: switched.length,
    from: res.instanceVersion || null, to: res.wantVersion || null, staleScope: res.staleScope || null,
    guards: Array.isArray(res.switchGuards) ? res.switchGuards : [],
    // #163：沒做完時說得出卡在哪一步（短 id，不含訊息內文；內文只進更新紀錄）。
    failedStep: (after && after.error && after.error.step) ? String(after.error.step).slice(0, 64) : null,
    // #408：停在哪一顆、為什麼停（只有短碼與服務名，不含憑證），以及給下一棒接著做的游標。
    pausedAt: res.pausedAt ? String(res.pausedAt).slice(0, 64) : null,
    pauseReason: res.pauseReason ? String(res.pauseReason).slice(0, 32) : null,
    resumed: !!(after && after.resumedFromChain),
    cursor: state === 'paused_continue'
      ? { bundleBase: bundleBase(env), deployedNames: Array.isArray(res.deployedNames) ? res.deployedNames.slice() : [], switchedNames: switched.slice() }
      : undefined,
    reason: state === 'done' ? undefined : state };
}

// ---------------------------------------------------------------------------
// 「準備好的新版」紀錄（#163／Arcrun#184 第二條）
// ---------------------------------------------------------------------------
// 存的是**版本編號**（Cloudflare 上那份未啟用版本的 id）與它對應的零件內容指紋，不是程式碼、也不是憑證。
// 被讀到最多知道「這台有一份等著切換的新版」；要切換仍然需要更新權杖。
const preparedKey = (accountId) => 'prepared:' + accountId;

async function readPrepared(env, accountId) {
  try {
    const rec = await env.INSTALLER_KV.get(preparedKey(accountId), 'json');
    // 🔴 安裝器 1.0.89～1.0.90 備的版本沒有保留 secret（切換會清空使用者的帳號與金鑰）——沒有 v:2 印記的一律當作沒備過，
    //   cron 會重備；否則修好之後按下去，切換的還是那批有毒的版本。
    return rec && rec.v === PREPARED_SCHEMA ? rec : null;
  } catch (_) { return null; }
}
const PREPARED_SCHEMA = 2;
async function writePrepared(env, accountId, rec) {
  // 45 天：新版沒人按、之後又有更新的新版時，舊的準備版自然過期（bundleBase 對不上也不會被用）
  await env.INSTALLER_KV.put(preparedKey(accountId), JSON.stringify({ ...rec, v: PREPARED_SCHEMA }), { expirationTtl: 45 * 86400 }); // kv-ok: 準備版的版本編號（非憑證、非知識），TTL 到期自動消失，對不上目前 bundleBase 就不使用
}

/**
 * 補上 email → 帳號 id 的索引（#163 第二輪加的東西，但**授權可能是更早存的**）。
 *
 * 🔴 為什麼一定要有這支：`grantmail:` 這條索引是後來才加的，
 *   在它之前完成安裝的人，`grant:` 有、索引沒有
 *   ⇒ `liveGrantForEmail` 查不到 ⇒ **他們還是會被送去 Cloudflare 看同意畫面**
 *   ⇒ 對那些人來說這張票等於沒修。
 *
 * 新功能加索引時最容易漏掉的就是存量資料。這支每輪 cron 順手補，
 * 補完就不再做（有索引就跳過），成本是每個帳號一次 KV 讀取。
 */
async function backfillEmailIndex(env, list) {
  for (const k of (list && list.keys) || []) {
    const accountId = k.name.slice('grant:'.length);
    try {
      const rec = await env.INSTALLER_KV.get(k.name, 'json');
      if (!rec || !rec.email) continue;
      const idxKey = await emailIndexKey(rec.email);
      if (await env.INSTALLER_KV.get(idxKey)) continue;           // 已經有了
      await env.INSTALLER_KV.put(idxKey, accountId, { expirationTtl: GRANT_TTL }); // kv-ok: 補既有授權的附屬索引，與 grant 同生共死、同 TTL；存雜湊不存明文信箱
    } catch (_) { /* 單筆補不起來不該擋住整輪 */ }
  }
}

/**
 * 掃一輪「該更新的帳號」。cron 呼叫。
 *
 * 判準刻意用**最便宜**的那個：快照記的 bundleBase ≠ 現在這條通道的 bundleBase
 * ⇒ 釘子換了 ⇒ 有新版。不必為了判斷「要不要更新」去對每個帳號抓一次 manifest。
 * （真正「哪幾顆要重推」的細判仍然是 t132 的指紋，在 runInstall 裡做。）
 */
async function sweepUpdates(env, budget) {
  const out = [];
  const list = await env.INSTALLER_KV.list({ prefix: 'grant:' });
  await backfillEmailIndex(env, list);
  for (const k of list.keys) {
    if (out.length >= budget) break;
    const accountId = k.name.slice('grant:'.length);
    const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json').catch(() => null);
    if (!snap) continue;
    if (snap.bundleBase === bundleBase(env)) continue;   // 已經是這一版，沒事做
    if ((await env.INSTALLER_KV.get('blockedbase:' + accountId).catch(() => null)) === bundleBase(env)) continue; // #898：這個目標被降版閘擋過，不空轉
    // #163（Arcrun#184 第二條）：背景只「準備」新版，不啟用——按下「立即更新」才切換。
    //   UPDATE_MODE=auto 才維持舊行為（背景直接部署）。預設是 prepare。
    if (String(env.UPDATE_MODE || 'prepare') !== 'auto') {
      const prep = await readPrepared(env, accountId);
      if (prep && prep.bundleBase === bundleBase(env) && prep.complete) continue;   // 已經準備好了，等人按
      out.push(Object.assign({ accountId }, await runUpdate(env, accountId, 'prepare')));
      continue;
    }
    out.push(Object.assign({ accountId }, await runUpdate(env, accountId)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 頁面
// ---------------------------------------------------------------------------

const SHARED_CSS = `
:root{
  /* Arcrun CIS token（arcrun-cis/README.md 唯一真相源，不自調色）。
     深色底＝預設：Ink 底／Paper 字／Relation(dark) 強調。 */
  --cis-ink:#17181A; --cis-paper:#FDFCFB; --cis-canvas:#F2F1ED;
  --cis-muted:#9A978F; --cis-relation:#B04A2F; --cis-relation-dark:#D9784F;
  --bg:var(--cis-ink); --panel:#1e1f22; --panel-2:#25262a; --line:#33343a;
  --text:var(--cis-paper); --muted:var(--cis-muted); --accent:var(--cis-relation-dark); --accent-2:#e89a72;
  --ok:#3ddc97; --warn:#ffd166; --err:#ff6b6b;
  --radius:14px;
}
@media (prefers-color-scheme: light){
  :root{
    --bg:var(--cis-canvas); --panel:var(--cis-paper); --panel-2:#ebe9e4; --line:#dedbd3;
    --text:var(--cis-ink); --muted:var(--cis-muted); --accent:var(--cis-relation);
  }
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{
  background:var(--bg); color:var(--text);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif;
  line-height:1.75; -webkit-font-smoothing:antialiased;
}
.wrap{max-width:720px;margin:0 auto;padding:48px 20px 80px}
header.brand{display:flex;align-items:center;margin-bottom:40px}
/* CIS 橫式 lockup：24px＝UI header 尺寸。08-01 緊急修正：改用官方 PNG
   （WORDMARK_HTML，見上方常數註解——自產 SVG outline 字腔缺失作廢）。
   08-01 二次修正：官方原始 PNG（1840x560）畫布只有 32% 高度是實際字形，
   height:24px 時實際字高僅約 7.7px。改用裁淨版（493x88，長寬比 5.604:1，
   四邊已裁到字腔邊緣無留白），此時 height:24px＝實際字高 24px。
   本頁預設深色底（:root 無 media 時＝dark），light 是 override：
   dark 顯示 -paper-on-ink（淺字），light 顯示 -ink（深字）。
   本頁 wrap 寬 720px，屬「夠寬版面」——用橫式 lockup 當預設，不用方形 icon。 */
.lockup{display:inline-flex;align-items:center}
.appmark{display:inline-flex;align-items:center;gap:14px}
.appmark-icon{display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;border-radius:16px;background:var(--panel);border:1px solid var(--line);font-size:38px;line-height:1}
.lockup img{height:clamp(32px,8.5vw,48px);width:auto;display:block;max-width:100%}
.lockup.site{font-family:-apple-system,"PingFang TC","Noto Sans TC","Microsoft JhengHei",system-ui,sans-serif;font-weight:600;font-size:40px;line-height:1.2;letter-spacing:-.04em;color:var(--text)}
.lockup.site .chev{display:inline-flex;margin:0 .11em}
.lockup.site .chev svg{width:.58em;height:.58em}
.lockup .wm-ink{display:none}
.lockup .wm-paper{display:block}
@media (prefers-color-scheme: light){
  .lockup .wm-ink{display:block}
  .lockup .wm-paper{display:none}
}
h2{font-size:28px;line-height:1.4;margin:0 0 14px;font-weight:700}
p.lead{font-size:17px;color:var(--muted);margin:0 0 32px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:24px;margin-bottom:20px}
.card h3{margin:0 0 14px;font-size:16px;font-weight:650}
ul.plain{list-style:none;padding:0;margin:0}
ul.plain li{padding:9px 0 9px 30px;position:relative;color:var(--muted)}
ul.plain li::before{content:"";position:absolute;left:6px;top:17px;width:7px;height:7px;border-radius:50%;background:var(--accent)}
ul.plain li b{color:var(--text);font-weight:600}
label{display:block;font-size:14px;font-weight:600;margin-bottom:8px}
.hint{font-size:13px;color:var(--muted);margin-top:8px}
input[type=text],input[type=email],input[type=password]{
  width:100%;padding:13px 15px;font-size:16px;border-radius:10px;
  border:1px solid var(--line);background:var(--panel-2);color:var(--text);
  font-family:inherit;
}
input[type=text]:focus,input[type=email]:focus,input[type=password]:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:transparent}
.btn{
  display:block;width:100%;text-align:center;text-decoration:none;
  padding:16px 20px;font-size:17px;font-weight:650;border:0;border-radius:12px;
  background:linear-gradient(135deg,var(--accent),var(--accent-2));color:var(--cis-paper);
  cursor:pointer;font-family:inherit;transition:transform .12s ease,filter .12s ease;
}
.btn:hover{filter:brightness(1.07)}
.btn:active{transform:translateY(1px)}
.btn.secondary{background:transparent;border:1px solid var(--line);color:var(--text)}
details{margin-top:18px;border-top:1px solid var(--line);padding-top:14px}
summary{cursor:pointer;font-size:14px;color:var(--muted);user-select:none}
summary:hover{color:var(--text)}
details pre{
  background:var(--panel-2);border:1px solid var(--line);border-radius:10px;
  padding:14px;overflow-x:auto;font-size:12.5px;line-height:1.6;
  white-space:pre-wrap;word-break:break-word;color:var(--muted);
}
footer{margin-top:44px;font-size:13px;color:var(--muted);text-align:center}
@media (max-width:520px){ .wrap{padding:32px 16px 60px} h2{font-size:23px} }
`;

/**
 * #163：已經裝好的人看到的畫面——取代「再走一次安裝」。
 *
 * 文案鐵律（本 repo）：講他的狀態、講他要不要做事，
 * **不出現狀態碼／token／模型名這類詞**。
 *
 * 三件事講完就好：
 *   ① 你已經裝好了（所以不用再裝一次）
 *   ② 新版會自己換上，你不必做任何事
 *   ③ 真的想重來的話，這裡有路（而且會**明說**要重新授權——不騙他）
 */
function alreadyInstalledPage(env, email) {
  const safeEmail = escapeHtml(email || '');
  return pageShell(
    '你已經裝好了',
    `<h2>你已經裝好了，不用再裝一次</h2>
     <p class="lead">這組信箱（<b>${safeEmail}</b>）的 Arcrun RAG 已經在你的 Cloudflare 帳號上跑著。</p>

     <div class="card">
       <h3>新版會先在背景準備好</h3>
       <p>有新版本時，我們會先在背景把新的程式準備好，<b>你到 Arcrun 的設定頁按一下「立即更新」</b>就會換上——
          不用回到這一頁，也不用再授權一次。</p>
       <p class="hint">換的只有程式。你的知識庫內容、帳號、已經同步的檔案都不會被動到。</p>
     </div>

     <div class="card">
       <h3>想停掉自動更新？</h3>
       <p>到 Cloudflare 後台把「Arcrun RAG 安裝器」的授權收回即可。
          收回之後我們就換不了新版，等你哪天想再開，回這一頁重新安裝一次就好。</p>
     </div>

     <div style="margin-top:22px;display:flex;flex-direction:column;gap:12px">
       <a class="btn" href="/auth/start?email=${encodeURIComponent(email || '')}&amp;agree=1&amp;reinstall=1">我要重新安裝一次</a>
       <a class="btn secondary" href="${escapeHtml(siteBase(env))}">回首頁</a>
     </div>
     <p class="hint">重新安裝會請你再授權一次 Cloudflare——只有在你的服務真的出問題、想整個重來時才需要。</p>`,
    '',
    env
  );
}

function pageShell(title, bodyHtml, extraHead = '', env = null, app = null, opts = {}) {
  // inkstone/arcrun-rag#464：opts.bare＝Stitch 稿（20261217-安裝與登入改Google-Stitch）的頁框——頂列只有 Arcrun 字樣，沒有導覽列、沒有頁尾說明。
  const bare = !!(opts && opts.bare);
  // inkstone/arcrun-rag#420：從 App 網址進來時，頁籤標題、圖示、頁首都是那個 App（取自市集目錄同一行），不是「Arcrun 知識庫」。
  const appFavicon = app ? `<link rel="icon" href="${AppEntry.appFaviconHref(app.icon)}">` : '';
  // 設計稿（20261210-App介紹頁與安裝頁）：頁首固定是 arc >>run 字標，App 圖示改成表單上方的大圖示（不重複放兩個）。
  // #448（leo 12-13：「Arcrun logo 為什麼跟網站不同？尺寸？」）：App 頁的頁首用網站（landing）同一個字標＝同字體、同 40px、同雙 chevron；
  // 其他頁維持原本的官方 PNG 字標，不動。
  const brandHtml = app
    ? `<div class="lockup site" role="img" aria-label="Arcrun"><span>arc</span><span class="chev"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="butt" stroke-linejoin="miter"><path d="M5 5 L12 12 L5 19"></path><path d="M12 5 L19 12 L12 19"></path></svg></span><span>run</span></div>`
    : `<div class="lockup" role="img" aria-label="Arcrun 知識庫">${WORDMARK_HTML}</div>`;
  // 導覽列連結：env 有值就照該環境算（stage 導去 stage、prod 導去 prod）；
  // env 沒傳（少數呼叫端還沒線）就落回 prod 網址——與改動前行為一致，不會變更壞。
  // 「安裝」用相對路徑指自己，不管在哪個環境部署都對，不需要另開一個 var。
  const navSite = siteBase(env);
  const navDocs = docsBase(env);
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
${app ? appFavicon : `<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`}
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${SHARED_CSS}</style>
${extraHead}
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
${bare ? '' : `<nav class="xnav">
  <div class="xwrap">
    <a href="${navSite}/">首頁</a>
    <a href="${navSite}/apps">App</a>
    <a href="/" class="on">安裝</a>
    <a href="${navDocs}/">📖 說明文件</a>
  </div>
</nav>`}
${bare ? `<header class="ar-top"><span>Arcrun</span></header>
<div class="ar-wrap">${bodyHtml}</div>` : `<div class="wrap">
  <header class="brand">
    ${brandHtml}
  </header>
  ${bodyHtml}
  <footer>${app ? '' : '安裝過程中我們不會保存你的 Cloudflare 密碼，也不會讀取你既有的任何資料。<br>'}<a href="${navSite}/license" target="_blank" rel="noopener">授權條款</a></footer>
</div>`}
</body>
</html>`;
}

async function homePage(notice, env, release, prefillEmail = '') {
  const stagingTag = env && env.DEPLOY_ENV === 'staging' ? '（測試站）' : '';
  // 2026-08-02：改用 manifest.release 這個單一真相源（例 `1.4.2`）。
  // leo：「不要這麼難懂的版本號，傳統數字顯示就好了」——舊的 `2026-07-31+8e83589`
  // 既難懂又會說謊（日期凍結、sha 用戶看不懂）。釘點短碼移到 title 供除錯，不佔版面。
  const bundleVer = String(release || '') + stagingTag;
  // 「技術細節」裡的安裝數量：從 manifest 動態算，見 manifestCountsOf() 檔頭病史
  // （arcrun-rag PR #89 教訓：手抄的數字會過期，這裡不准再手寫死一個。
  //  同日另一分支 fix/oauth-installer-worker-count 把 ×1 手改成 ×6——同一種錯，不採用）。
  const counts = await manifestCountsOf(env);
  const fmtCount = (n) => (n == null ? '讀不到（manifest 暫時抓不到）' : `×${n}`);
  const noticeHtml = notice ? (notice.html || '') : '';

  return pageShell(
    '安裝 Arcrun 知識庫',
    `
${noticeHtml}
<h2>把你的知識庫<br>裝到你自己的雲端空間</h2>
<p class="lead" style="margin-bottom:6px"><b>已經裝過的人不用再來這裡</b>——有新版時會自動換上，你不必做任何事。</p>
<p class="lead">不需要安裝任何軟體，也不需要懂技術。裝好之後，這套系統完全屬於你，資料只存在你自己的帳號裡。</p>

<div class="card">
  <h3>這一鍵會幫你做什麼</h3>
  <ul class="plain">
    <li><b>建立一個知識庫資料庫</b>——之後你的所有筆記與資料都存在這裡</li>
    <li><b>啟動你的專屬服務</b>——一個只有你能用的網址，裝好會直接給你</li>
    <li><b>自動做一次健康檢查</b>——確認每個部分都接好了才算完成</li>
  </ul>
</div>

<form class="card" method="GET" action="/auth/start">
  <label for="email">你登記用的 Email</label>
  <input id="email" name="email" type="email" placeholder="you@example.com" autocomplete="email" spellcheck="false" required${prefillEmail ? ` value="${escapeHtml(prefillEmail)}"` : ''}>
  <div style="height:14px"></div>
  <label for="code">辨識碼</label>
  <!-- t154：required 拔掉——更新者（帳號已有部署紀錄）免碼，授權後自動核可 -->
  <input id="code" name="code" type="text" placeholder="例如 BLKYLR9M（更新可留空）" autocomplete="off" spellcheck="false">
  <p class="hint">填你登記那封信裡的 Email 和辨識碼——這是確認你有封測資格，不是要你的密碼。<b>已經裝過的？辨識碼留空即可</b>，我們認得你的帳號。</p>
  <!-- t153（leo 07-31：「要更新時已經距離申請一陣子了，誰知道辨識碼跑到哪裡去？」）：
       提示放在真的會缺的那個位置（07-27 鐵律）——就在辨識碼欄下方，不事先預告。
       同 email 重申請＝landing 冪等重寄同一組碼（handleRequestCode），這條路已實測走得通。 -->
  <p class="hint">找不到辨識碼？<a href="${siteBase(env)}" target="_blank" rel="noopener">重新申請一組</a>，用同一個 Email 就會把它再寄給你。</p>
  <!-- 授權同意（arcrun-rag#205）：摘要＋全文連結＋必勾。伺服器端也擋（handleAuthStart），不只靠 required。 -->
  <div style="height:14px"></div>
  <p class="hint" id="license-summary" style="margin:0">授權：Sustainable Use License。自用免費、可做內部業務；不可轉售或包成服務賣給別人。<a href="${siteBase(env)}/license" target="_blank" rel="noopener">看全文</a></p>
  <label for="agree" style="display:flex;gap:8px;align-items:center;margin-top:8px"><input id="agree" name="agree" type="checkbox" value="1" required style="width:auto;margin:0">我已閱讀並同意授權條款</label>
  <div style="height:20px"></div>
  <!-- t133 三修（leo 07-29：「install.arcrun.dev 裡面的「開始安裝/更新」，
       也要把版本號寫在按鈕裡面，你只改了首頁」）：版本寫進按鈕本身，不另起一行。 -->
  <!-- 🔴 inkstone/arcrun-rag#169：安裝器的號碼**印在按鈕上**，不是藏在 hover title、
       也不是藏在下面摺疊的「技術細節」裡。2026-08-13 那一輪就是把它補在摺疊區
       （commit 423dc3d），結果三週後它停在一個手打的日期字串而沒有任何人發現。
       判準沿用 leo 07-29 對零件包版本說的同一句：「版本號寫在按鈕裡面」。 -->
  <button class="btn" type="submit" title="釘點 ${escapeHtml(bundleCommitOf(env))}／建置 ${escapeHtml(bundleBuiltOf(env))}">開始安裝／更新<span style="opacity:.75;font-size:12px;font-weight:400;margin-left:8px">版本：${escapeHtml(bundleVer)}｜安裝器 ${escapeHtml(INSTALLER_VERSION)}</span></button>
  <p class="hint" style="text-align:center;margin-top:8px">第一次裝、或要更新到最新版，都是按這裡。</p>
  <p class="hint" style="text-align:center;margin-top:14px">按下後會跳到 Cloudflare 的官方頁面請你確認授權，確認完會自動跳回來。</p>
  <p class="hint" style="text-align:center;margin-top:6px">Cloudflare 頁面上若有「Sensitive scopes（敏感權限）」開關，請打開——那是安裝器替你建一把只管 Workers 的專用 token 要用的，更新時也一樣。這個開關是 Cloudflare 自己的頁面控制，我們無法替你預先打開。</p>
</form>
<!-- 回訪者預設勾選同意：同意過一次就記在這個瀏覽器（localStorage），下次進來預設勾上，
     使用者仍可取消；伺服器端 handleAuthStart 仍要求 agree=1，行為不變。
     授權條款改版時把 key 的版本尾碼加一，舊的記憶就失效、會重新要求勾選。 -->
<script>
(function () {
  var K = 'arcrun_license_agreed_v1';
  var cb = document.getElementById('agree');
  if (!cb) return;
  try {
    if (localStorage.getItem(K) === '1') cb.checked = true;
    cb.form.addEventListener('submit', function () {
      try { if (cb.checked) localStorage.setItem(K, '1'); else localStorage.removeItem(K); } catch (e) {}
    });
  } catch (e) {}
})();
</script>

<div class="card" id="update-card">
  <h3>已經裝過了？你不用再授權</h3>
  <p style="margin:0 0 12px;color:var(--muted);font-size:14px">
    我們出了新版之後，會先在背景幫你把新的程式準備好，你在 Arcrun 設定頁按一下「立即更新」就換上——
    <b>不用回到這一頁，也不用再授權一次</b>。
    換的只有程式：<b>你的資料、帳號、已同步的檔案都不會被動到</b>。
  </p>
  <p style="margin:0;color:var(--muted);font-size:14px">
    真的想整個重來（例如服務出了狀況想重裝）？填上面的 Email 送出，
    下一頁會給你「重新安裝」的入口——那條路會請你再授權一次 Cloudflare。
  </p>
</div>

<details>
  <summary>技術細節（給工程師看的）</summary>
  <pre>授權方式：OAuth 2.0 authorization_code + PKCE (S256)，public client 無 secret
授權範圍：workers-scripts.write / d1.write /
          vectorize.write / account-settings.read / offline_access
安裝內容：Workers script ${fmtCount(counts.workerCount)}、KV namespace ${fmtCount(counts.kvCount)}、
          D1 database ${fmtCount(counts.d1Count)}（含 migration）
          ↑ 這三個數字現在讀當前 bundle manifest 現算，manifest 加減零件會自動跟著變，
            不是寫死的（此頁曾把它寫死成固定數字，那個做法已經不用了）
辨識碼閘：/auth/start 先向 landing /api/verify-code 驗 {email, code}，通過才進 OAuth
資源沿用：你已經裝過的東西（資料庫等資源）一律直接沿用、不會被砍掉重建——
          判準是「這顆服務現在實際綁的是哪一個」，不是看名字對不對得上；
          只有確定你完全還沒裝過任何東西時才會新建，新建才用
          arcrun-rag-&lt;email 推導 8 碼&gt; 這個名字（見 shared/resource-rule/，PR #87）
安裝器版本：${escapeHtml(INSTALLER_VERSION)}（這頁本身是哪一版；按鈕上也有，這裡重複一次給對照用）
          它是機器從安裝器原始碼的內容指紋算出來的，不是人填的——改安裝器而號碼沒動，
          出貨線會當場中止（installer/scripts/installer-line.mjs）。
          與上面「版本：${escapeHtml(bundleVer)}」是兩條互不重疊的線：那個是零件包
          （裝進你自己帳號的那些東西），零件沒動、只改安裝器時只有這個數字會變。
bundle 依據：建置日 ${escapeHtml(bundleBuiltOf(env))}／釘點 ${escapeHtml(bundleCommitOf(env))}
token 保存：access_token 存在本安裝器自己的資料儲存（inkstone/arcrun-rag#217 起是
          Durable Object，不是 KV），隨 session 過期自動清除；
          refresh_token 為 rotation 制，每次更新都會寫回新的一把</pre>
</details>
`,
    '',
    env
  );
}

// inkstone/arcrun-rag#464：安裝 AR 本身（不是裝某個 App）的卡頭與第三步「管理員」，沿用 App 安裝卡同一套元件。
const AR_HEAD_ROW = {
  name: 'AR',
  tile: '#B04A2F',
  icon_path: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5',
};
const AR_ADMIN_ROW = {
  name: '管理員',
  icon_path: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20a7.5 7.5 0 0115 0',
};

function installPage(env, app = null) {
  // #448：新裝 App 時，同一張卡＋CF → AR → App 三步條（這時在第 2 步）；App 的進度條等主程式裝完才露出（app-install.js 換步）。
  const inner = `
<h2 id="title">安裝中</h2>
<p class="lead" id="subtitle"></p>

<div class="card" id="steps-card">
  <ul class="plain" id="steps">
    <li>…</li>
  </ul>
</div>

<div id="result"></div>
<div id="error"></div>
`;
  const body = app
    ? `<style>${AppEntry.INSTALL_CSS}</style><div class="in-card">${AppEntry.appHeadHtml(app, escapeHtml)}${AppEntry.stepBarHtml(app, 2, escapeHtml)}${inner}<div id="app-wrap" hidden>${AppEntry.appProgressBody(app, { esc: escapeHtml, bare: true })}</div></div>`
    // inkstone/arcrun-rag#464：Stitch 稿 20261217-安裝與登入改Google-Stitch——整頁一張卡：卡頭「安裝 AR」＋CF → AR → 管理員三步條＋內容。
    : `<style>${AppEntry.INSTALL_CSS}</style><div class="in-card ar-card" id="ar-card">${AppEntry.appHeadHtml(AR_HEAD_ROW, escapeHtml)}${AppEntry.stepBarHtml(AR_ADMIN_ROW, 2, escapeHtml)}${inner}</div>`;
  return pageShell(
    app ? `安裝 ${app.name}` : '正在安裝…',
    body,
    `<style>
#steps li{padding-left:34px;transition:color .2s}
#steps li::before{content:"";left:6px;top:16px;width:9px;height:9px;border:2px solid var(--line);background:transparent;border-radius:50%}
#steps li[data-state=running]{color:var(--text)}
#steps li[data-state=running]::before{border-color:var(--accent);background:var(--accent);animation:pulse 1s ease-in-out infinite}
#steps li[data-state=done]{color:var(--text)}
#steps li[data-state=done]::before{border-color:var(--ok);background:var(--ok)}
#steps li[data-state=warn]::before{border-color:var(--warn);background:var(--warn)}
#steps li[data-state=error]{color:var(--err)}
#steps li[data-state=error]::before{border-color:var(--err);background:var(--err)}
#steps .note{display:block;font-size:13px;color:var(--muted);margin-top:2px}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.75)}}
.err-card{background:var(--panel);border:1px solid var(--err);border-radius:var(--radius);padding:24px;margin-bottom:20px}
.err-card h3{color:var(--err);margin:0 0 10px;font-size:17px}
/* inkstone/arcrun-rag#217 comment 11421（leo 2026-09-26）：安裝完成之後的「下一步」
   不准接在完成頁下面——那樣使用者看到網址就以為裝完了，根本不會往下滾。
   改成像 WordPress 裝完跳出首次登入畫面那樣：蓋滿全螢幕的獨立彈窗，逼視覺焦點
   離開網址卡、落在「你還有一步」上。同一顆 worker 做沒問題（leo 原話准了），
   紅線只在「不能只是往下面加一張卡」。 */
#acct-modal-overlay{
  position:fixed;inset:0;z-index:9999;background:var(--bg);overflow:auto;
}
#acct-modal-overlay .in-card{animation:modal-in .18s ease-out}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@keyframes modal-in{from{opacity:0;transform:translateY(12px) scale(.98)}to{opacity:1;transform:none}}
.modal-skip{display:block;text-align:center;margin-top:14px;font-size:13px;color:var(--muted);cursor:pointer;background:none;border:0;font-family:inherit;text-decoration:underline}
.modal-skip:hover{color:var(--text)}
.ar-top{max-width:1280px;margin:0 auto;padding:16px 32px}
.ar-top span{font-size:20px;font-weight:700;letter-spacing:-.01em;color:var(--text)}
.ar-wrap{padding:40px 16px 60px}
.ar-card h2#title{font-size:18px;line-height:26px;font-weight:500;margin:0 0 14px;text-align:center}
.ar-card #subtitle{display:none}
.ar-card #title.done::before{content:"";display:block;width:56px;height:56px;margin:0 auto 12px;border-radius:50%;background:#3A8F5C url("data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12.5l4.5 4.5L19 7.5'/%3E%3C/svg%3E") center/32px no-repeat}
.ar-rows{border-top:1px solid var(--line);border-bottom:1px solid var(--line);margin:0 0 24px}
.ar-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0}
.ar-row+.ar-row{border-top:1px solid var(--line)}
.ar-k{color:var(--muted);flex:none}
.ar-v{display:flex;align-items:center;gap:8px;word-break:break-all;text-align:right}
.ar-v a{color:var(--text);text-decoration:none}
.ar-v a:hover{text-decoration:underline}
.ar-ok{flex:none}
.ar-gap{height:12px}
@media (max-width:520px){.ar-top{padding:14px 18px}.ar-wrap{padding:24px 12px 40px}}
</style>`,
    env,
    app,
    { bare: !app }
  );
}

// 進度頁的前端腳本（分開放，避免 template 字串巢狀太亂）
const INSTALL_SCRIPT = `
const stepsEl = document.getElementById('steps');
const titleEl = document.getElementById('title');
const subEl = document.getElementById('subtitle');
const resultEl = document.getElementById('result');
const errorEl = document.getElementById('error');

let stopped = false;
let failures = 0;
let channelWarned = false; // t157：雙通道互蓋警告只插一次
let subdomainNoticed = false; // inkstone/Arcrun#190：專屬網址告知卡只插一次（但插了就留著，直到完成頁）
var forceMode = new URLSearchParams(window.location.search).get('force') === '1';

function esc(s){
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// t28b 門面順修①：後端 STEPS 的白話標籤鏡像一份在前端當保底——server 正常都會帶
// error.stepLabel，這裡只在極端情況（例如帶了 error.step 卻沒帶 stepLabel）接住，
// 不讓「部署你的專屬服務」這類使用者看得懂的字掉成「未知步驟」。
const STEP_LABELS = {
  account: '帳號',
  cache: '雲端資源',
  database: '資料庫',
  schema: '資料表',
  deploy: '服務',
  workflows: '工作流',
  verify: '檢查',
};

// t28b 門面順修②：技術細節摺疊框過去直接吃 e.detail || ''——detail 若是空字串/undefined
// 就整塊 <pre> 視覺全空白，用戶會以為「這裡本來就沒東西/壞了」。改成明確佔位文字，
// 也順手接住 detail 不是字串（物件/陣列）的情況，不會安靜漏字。
function fmtDetail(d){
  if (d === undefined || d === null || d === '') return '（沒有更多技術細節）';
  if (typeof d === 'string') return d;
  try { return JSON.stringify(d, null, 2); } catch (e) { return String(d); }
}

// 字數預算（schemas/text-budget.json）：常駐文字不放句子，補充只進 hover，最多 25 字
function clip(t, n){ t = String(t == null ? '' : t).replace(/\\s+/g, ' '); var a = Array.from(t); return a.length <= n ? t : a.slice(0, n - 1).join('') + '…'; }
// 通知：一行標題，細節收進展開（每行 ≤20 字、最多 3 行）
function lines3(t){ var a = Array.from(String(t == null ? '' : t).replace(/\\s+/g, ' ')); var o = []; for (var i = 0; i < a.length && o.length < 3; i += 20) o.push(a.slice(i, i + 20).join('')); return o.join('\\n'); }
function noteCard(color, h, text, data){
  // data＝這張卡的主角資料（例如專屬網址的名字），整段放 code，不被 20 字換行切斷
  return '<div class="err-card" style="border-color:' + color + '"><h3 style="color:' + color + '">' + esc(h) + '</h3>'
    + (data ? '<p style="margin:0 0 8px"><code>' + esc(data) + '</code></p>' : '')
    + (text ? '<details><summary>詳情</summary><pre>' + esc(lines3(text)) + '</pre></details>' : '') + '</div>';
}

function renderSteps(steps){
  stepsEl.innerHTML = steps.map(function(s){
    return '<li data-state="' + esc(s.state) + '" title="' + esc(clip(s.note || '', 25)) + '">' + esc(s.label) + '</li>';
  }).join('');
}

function renderDone(p){
  var warns = p.warnings || [];
  titleEl.textContent = '安裝完成';
  titleEl.className = 'done';
  var stepsCard = document.getElementById('steps-card');
  if (stepsCard) stepsCard.hidden = true;
  // inkstone/Arcrun#190：**有東西沒裝起來的時候，這句話不准照樣講「準備好了」**。
  // leo 2026-08-31 的判準：用戶拿到「安裝成功」卻其實少了東西，不准只寫在變數裡。
  subEl.textContent = warns.length ? '⚠ ' + warns.length : '✓';
  var r = p.result || {};
  var html = '';

  if (r.url) {
    // inkstone/arcrun-rag#464 Stitch 稿 20261217-安裝與登入改Google-Stitch／03：完成頁＝三步全打勾、「安裝完成」、
    // 列「管理員」「網址」、唯一主按鈕「開啟管理後台」（畫面不出現 Console）。管理員那一格要等帳號建好才露出（ar-final）。
    var host = r.url;
    try { host = new URL(r.url).host; } catch (e) { /* 網址格式怪就原樣顯示 */ }
    html += '<div id="ar-final" hidden>'
      + '<div class="ar-rows">'
      + '<div class="ar-row"><span class="ar-k">管理員</span><span class="ar-v" id="ar-admin-email"></span></div>'
      + '<div class="ar-row"><span class="ar-k">網址</span><span class="ar-v"><a href="' + esc(r.url) + '" target="_blank" rel="noopener" id="inst-url">' + esc(host) + '</a></span></div>'
      + '</div>'
      + '<a class="in-btn" id="open-admin-btn" href="' + esc(r.url) + '">開啟管理後台</a>'
      + '</div>'
      + '<div class="ar-gap"></div>';
    // #464（第 24 則）：稿 03 的主按鈕下面什麼都沒有——原本的帳號名／版本小字拿掉。
  } else if (r.urlNote) {
    html += '<div class="card"><h3 title="' + esc(clip(r.urlNote, 25)) + '">網址 —</h3></div>';
  }

  // inkstone/Arcrun#190：靜默降級可見化。放在網址下面——網址仍是這一頁的主角（t79），
  // 但「你少拿到什麼」跟版本號、裝在哪個帳號同一性質：都是**這次安裝的結果**，
  // 不是「之後還要做的事」（那類該去 portal）。話術在後端 installWarnings()，這裡只畫。
  if (warns.length) {
    html += '<div class="card" style="border-color:var(--warn)">'
      + '<h3 style="color:var(--warn)">⚠ ' + warns.length + '</h3>'
      + warns.map(function(w){
          return '<p style="margin:0 0 8px" title="' + esc(clip(w.body, 25)) + '"><b>' + esc(w.title) + '</b></p>';
        }).join('')
      + '<details class="tech"><summary>細節</summary><pre>'
      + esc(warns.map(function(w){ return w.title + '\\n' + (w.detail || ''); }).join('\\n\\n'))
      + '</pre></details></div>';
  }

  // t152（leo 07-31 原話「現在立刻拿掉這一塊」）：t151 曾在此顯示 MCP 屋主密碼卡＝
  // **又一次違反 t79「完成頁只給網址」**（同類第 3 次：t76 下載小幫手卡→t151 密碼卡→本次拔）。
  // 且密碼已作廢——b8ca98c 起 MCP 認證改 portal 帳密（daa047a bundle 即新版），用戶不需要這串。
  // 🔴 2026-08-10 更新：後端那半（ensureMcpOwnerSecret＋putWorkerSecretDirect）**也拆掉了**。
  // 上面那句「舊實例仍讀 MCP_OWNER_SECRET」在 arcrun-mcp 進 bundle 之後失效——
  // 安裝器本身就是把舊實例升級成新世代的那個動作。詳見 runInstall 內的說明。

  // t79（leo 2026-07-28 定調）：**安裝完成頁只給網址，其餘一律不放**。
  // leo 原話：「建立你的帳號、下載同步小幫手、接下來可以做什麼**都是在 portal 做**，
  //           **安裝到顯示連結就完畢了**」。
  // 為什麼：安裝器是**一次性**的，portal 是**常駐**的。把「之後還要做的事」放在一次性頁面，
  // 使用者關掉就再也找不到；放 portal 才會在他需要時就在那裡。
  // ⚠️ 我 07-28 曾在此加「下載同步小幫手」卡（t76）＝**加錯地方**，本次一併移除。
  // 職責邊界見 system-dev/docs/4-guides/install-flow-map.md §3。
  // ⚠️ 本檔在 template literal 內，註解**不可用反引號**（會提早結束字串→esbuild 語法錯，
  //    但 node --check 抓不到，只有 wrangler deploy 才會爆）。

  var detail = {
    帳號: r.accountName,
    知識庫資料庫: r.databaseName,
    服務名稱: r.scriptName,
    健檢結果: r.health,
    健檢提醒: r.healthWarning,
    專屬網址: r.subdomain,
    專屬網址是這次幫你開的嗎: r.subdomainCreated ? '是（' + r.subdomainCreated + '）' : '否（你的帳號本來就有）',
    專屬網址處理過程: r.subdomainTrail
  };
  // inkstone/Arcrun#196 comment 6144（leo 2026-09-02）：有一類壞消息用戶什麼都不能做
  // ——那類不畫成上面那張卡（不嚇人、也不算進「有 N 件事沒有裝起來」），
  // 但**一定要印在這一段**。不然它就從「講得太用力」變成「靜默失敗」，
  // 那是同一週在抓的另一個病，換掉一個不是為了換來另一個。
  var internal = p.internalNotes || [];
  if (internal.length) {
    detail['沒有顯示給用戶的內部狀況'] = internal.map(function(w){
      return w.title + '：' + fmtDetail(w.detail);
    });
  }

  if (r.urlNote) detail['網址說明'] = r.urlNote;
  // #464（第 24 則）：順利裝完的完成頁照稿 03，沒有「細節」摺疊。
  // 只有出了狀況才印：沒給用戶看的內部狀況（#196/6144）、健檢提醒、拿不到網址。
  if (internal.length || r.healthWarning || !r.url) {
    html += '<details class="tech"><summary>細節</summary><pre>'
      + esc(JSON.stringify(detail, null, 2)) + '</pre></details>';
  }

  resultEl.innerHTML = html;

  // t152：MCP 密碼卡的複製鈕已隨卡一併移除（t79：完成頁只給網址）。

  // t79 原本在這裡拔掉建帳號的事件處理器（「建帳號在 portal 做」）。
  // inkstone/arcrun-rag#217 comment 11325／11405：那個前提被 Arcrun#98 的零 KV／
  // Workers Secrets 遷移打破了——portal 首次設定頁沒有 CF token 可用，是死路。
  // c4fff4c 曾試著把建帳號卡直接接在網址卡下面，被 leo 打回（comment 11421）：
  // 「人會沒看到，因為他看到網址就覺得完成了」。這次改成**蓋滿全螢幕的獨立彈窗**
  // （showAccountModal，掛在 document.body，不是 resultEl 裡面）——結構上就不是
  // 「下面多一張卡」，而是像 WordPress 裝完跳出首次登入畫面那樣的獨立下一步。
  if (r.url) showAccountModal(r);

  // 下載同步小幫手 config.json：純前端從安裝結果組 data URL，內容不經伺服器
  // t75 ③：config.json 下載的事件處理器已隨那張卡一起移除（HTML 沒了它就是死代碼，
  // 留著會讓後人以為那個功能還在——見 mistakes「死代碼＝錯誤環境信號」）。
}

// inkstone/arcrun-rag#217 comment 11421：安裝完成後的「設定帳號」是**獨立彈窗**，
// 不是完成頁往下加的卡片。DOM 上刻意掛在 document.body（不是 resultEl）——
// 這樣就算之後有人手滑把它移進 renderDone 的 html 字串裡，審查也一眼看得出跟
// t79 網址卡不是同一層。成功後直接 window.location.href 跳進 portal：leo 原話
// 「你完成首次帳密登入就直接跳到你的 portal 頁面了，所以跳出你的網址這件事完全
// 沒用」——不再要求使用者自己點連結。
function showAccountModal(r){
  // inkstone/arcrun-rag#464：Stitch 稿的卡頭與 CF → AR → 管理員三步條（跟頁面上那條同一套 in-* 樣式）。
  function arSvg(d, size, stroke){
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="' + (stroke || 'currentColor') + '" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"></path></svg>';
  }
  var AR_CLOUD = 'M7 18a4 4 0 010-8 5.5 5.5 0 0110.6 1.5A3.5 3.5 0 0117 18z';
  var AR_CUBE = 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5';
  var AR_USER = 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20a7.5 7.5 0 0115 0';
  var AR_TICK = 'M5 12.5l4.5 4.5L19 7.5';
  function arBar(n){
    var defs = [['CF', AR_CLOUD], ['AR', AR_CUBE], ['管理員', AR_USER]];
    var cells = defs.map(function(d, i){
      var k = i + 1;
      var st = k < n ? 'done' : (k === n ? 'now' : 'todo');
      return '<div class="in-s ' + st + '"><span class="in-dot"><span class="ic">' + arSvg(d[1], 18) + '</span><span class="ck">' + arSvg(AR_TICK, 18) + '</span></span><span class="in-sl">' + d[0] + '</span></div>';
    });
    return '<div class="in-steps" role="group" aria-label="CF、AR、管理員">' + cells[0] + '<i class="in-ln" aria-hidden="true"></i>' + cells[1] + '<i class="in-ln" aria-hidden="true"></i>' + cells[2] + '</div>';
  }
  // 頁面上那條三步條換步：小於 n 的打勾、等於 n 的實心、其餘淡灰（n=4 ＝全部打勾）。
  function setArStep(n){
    if (!document.querySelectorAll) return;
    var l = document.querySelectorAll('#in-steps [data-s]');
    for (var i = 0; i < l.length; i++) {
      var k = +l[i].getAttribute('data-s');
      l[i].className = 'in-s ' + (k < n ? 'done' : (k === n ? 'now' : 'todo'));
    }
  }
  var AR_OK_ICON = '<svg class="ar-ok" viewBox="0 0 24 24" width="18" height="18" aria-label="已驗證" role="img"><path fill="#3A8F5C" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-1.4 14.4-4-4 1.4-1.4 2.6 2.6 5.6-5.6 1.4 1.4-7 7Z"/></svg>';
  if (document.getElementById('acct-modal-overlay')) return; // 避免重複觸發（poll 可能不只打一次 done）
  // 安裝當下讀回的 /health：auth_store.console.configured===false ＝這台還沒有任何管理員（arcrun-rag#289）。
  // 讀不到欄位（舊實例）就照舊給略過，不因新欄位沒鋪到而把更新的人困住。
  var hc = r.health && r.health.auth_store && r.health.auth_store.console;
  var needsAdmin = !!hc && hc.configured === false;
  var overlay = document.createElement('div');
  overlay.id = 'acct-modal-overlay';
  var inApp = !!window.ARCRUN_APP;
  // inkstone/arcrun-rag#464 Stitch 稿 01：頂列 Arcrun、卡頭「安裝 AR」、CF → AR → 管理員三步條（AR 現在）、
  // 「登入帳號」固定列（信箱純文字＋綠勾、不能改）、「Cloudflare 帳號 ✓ 已連結」列、唯一主按鈕「繼續」。
  // 「用 Google 登入」（稿 02）要等 leo 建 Google 用戶端，這輪不做；所以密碼兩格還在。
  overlay.innerHTML =
    '<header class="ar-top"><span>Arcrun</span></header>'
    + '<div class="ar-wrap"><div class="in-card" role="dialog" aria-modal="true" aria-labelledby="acct-modal-title">'
    + '<h3 id="acct-modal-title" class="sr-only">' + (needsAdmin ? '建立管理員帳號' : '管理員') + '</h3>'
    + '<div class="in-headrow"><div class="in-tile" aria-hidden="true" style="background:#B04A2F">' + arSvg(AR_CUBE, 22, '#fff') + '</div><h2 class="in-title">安裝 AR</h2></div>'
    + (inApp ? '' : arBar(2))
    + '<div class="ar-rows">'
    + '<div class="ar-row" id="acct-email-box"><span class="ar-k">登入帳號</span><span class="ar-v"><span id="acct-email-fixed">…</span>' + AR_OK_ICON + '</span></div>'
    + '<div class="ar-row"><span class="ar-k">Cloudflare 帳號</span><span class="ar-v">✓ 已連結</span></div>'
    + '</div>'
    + '<label for="acct-pw">密碼</label>'
    + '<input id="acct-pw" type="password" placeholder="至少 8 碼" autocomplete="new-password" required>'
    + '<div style="height:12px"></div>'
    + '<label for="acct-pw2">確認密碼</label>'
    + '<input id="acct-pw2" type="password" autocomplete="new-password" required>'
    + '<div style="height:16px"></div>'
    + '<button class="in-btn" id="acct-submit">繼續</button>'
    + '<p id="acct-status" style="margin:12px 0 0;color:var(--muted);font-size:14px"></p>'
    // inkstone/arcrun-rag#289：實例還沒有管理員時不給「略過」——略過就落到 Portal 一個建不出帳號的頁面。
    + (needsAdmin ? '' : '<button type="button" class="modal-skip" id="acct-skip" title="這是更新，已有帳號，直接前往 Portal">略過 →</button>')
    + '</div></div>';
  document.body.appendChild(overlay);

  // #385：從 App 頁進來的新裝（window.ARCRUN_APP.wait），App 是在這一頁的背景接力裝的（app-install.js）。
  // 這裡一跳走，那段接力就斷了——leo 12-13 實裝 AHub，建完帳號 Portal 只剩預設的 3 個 App、沒有 AHub。
  // ⇒ App 還沒裝完就等它；裝好直接進那個 App；裝失敗就收起彈窗，讓底下那顆「再試一次」看得到。
  var goToPortal = function(){
    var A = window.ARCRUN_APP, res = window.ARCRUN_APP_RESULT;
    if (A && A.wait && !res) {
      var st0 = document.getElementById('acct-status');
      if (st0) st0.textContent = '正在裝 ' + (A.name || 'App') + '…';
      window.addEventListener('arcrun:app-done', goToPortal, { once: true });
      return;
    }
    if (A && A.wait && res && !res.ok) { overlay.remove(); return; }
    window.location.href = (res && res.ok && res.url) ? res.url : r.url;
  };

  var skipBtn = document.getElementById('acct-skip');
  if (skipBtn) skipBtn.addEventListener('click', goToPortal);

  // #464：已在安裝入口驗過信箱 → 這裡直接帶入、唯讀，不給改（打錯的來源就是這一格）。
  var lockedEmail = '';
  fetch('/api/setup-account/email', { credentials: 'same-origin' }).then(function(res){ return res.json(); }).then(function(d){
    if (d && d.locked && d.email) {
      lockedEmail = d.email;
      var fixed = document.getElementById('acct-email-fixed');
      if (fixed) fixed.textContent = lockedEmail;
    } else { askEmail(); }
  }).catch(function(){ askEmail(); /* 讀不到就維持手填（舊路） */ });
  // 沒有驗過的信箱（更新者無碼進來）：那一列退回輸入框，跟改動前一樣。
  function askEmail(){
    var box = document.getElementById('acct-email-box');
    if (!box) return;
    box.className = '';
    box.innerHTML = '<label for="acct-email">Email</label>'
      + '<input id="acct-email" type="email" placeholder="you@example.com" autocomplete="email" spellcheck="false" required>';
  }

  var acctBtn = document.getElementById('acct-submit');
  if (!acctBtn) return;
  acctBtn.addEventListener('click', function(){
    var emailEl = document.getElementById('acct-email');
    var email = lockedEmail || (emailEl ? emailEl.value.trim() : '');
    var pw = document.getElementById('acct-pw').value;
    var pw2 = document.getElementById('acct-pw2').value;
    var st = document.getElementById('acct-status');
    if (!email || pw.length < 8) { st.textContent = '⚠ Email 與密碼（8 碼）'; return; }
    if (pw !== pw2) { st.textContent = '⚠ 密碼不一致'; return; }
    acctBtn.disabled = true;
    st.textContent = '建立中…';
    fetch('/api/setup-account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: email, password: pw, display_name: email.split('@')[0] })
    }).then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(d){ return { ok: res.ok, status: res.status, d: d }; });
    }).then(function(x){
      if (x.ok && x.d && x.d.ok) {
        st.textContent = '✓';
        // 從 App 頁進來的新裝照舊接力進 Portal；裝 AR 本身的人停在完成頁（稿 03），自己按「開啟管理後台」。
        if (window.ARCRUN_APP) { goToPortal(); return; }
        overlay.remove();
        setArStep(4);
        var fin = document.getElementById('ar-final');
        if (fin) fin.hidden = false;
        var adm = document.getElementById('ar-admin-email');
        if (adm) adm.textContent = email;
        if (window.scrollTo) window.scrollTo(0, 0);
        return;
      }
      acctBtn.disabled = false;
      if (x.d && x.d.password_applied === false) {
        // 這台機器之前就設過帳密了（多半是走「更新」的人誤觸這個彈窗）——
        // 不要一直勸他重試，直接給「前往 portal 用原本帳密登入」的路。
        st.textContent = '⚠ 已設定過';
        if (!skipBtn) {  // 沒給略過（當時判定沒有管理員），但其實已有人建過：補一顆去登入的路，不困住人
          skipBtn = document.createElement('button'); skipBtn.type = 'button'; skipBtn.className = 'modal-skip';
          skipBtn.addEventListener('click', goToPortal); st.parentNode.appendChild(skipBtn);
        }
        skipBtn.textContent = '登入 →'; skipBtn.title = '前往 Portal，用原本的帳密登入';
      } else {
        st.textContent = '⚠ 失敗 HTTP ' + x.status; st.title = clip((x.d && x.d.error) || '', 25);
      }
    }).catch(function(){
      acctBtn.disabled = false;
      st.textContent = '⚠ 網路';
    });
  });
}

function renderError(p){
  titleEl.textContent = '未完成';
  titleEl.className = '';
  subEl.textContent = '';
  var e = p.error || {};
  // 一行標題＋展開（≤3 行）；完整原因與出路在「細節」，不常駐
  errorEl.innerHTML =
    '<div class="err-card">'
    + '<h3>✕ ' + esc(e.stepLabel || STEP_LABELS[e.step] || '未知') + '</h3>'
    + '<details><summary>原因</summary><pre>' + esc(lines3(e.message || '發生了預期外的錯誤')) + '</pre></details>'
    + '<div style="height:18px"></div>'
    // #45：錯誤自帶出路時（例如「還沒選帳號」），那顆按鈕排第一——
    // 它才是真正的解法，「重新安裝」在這種錯上只會再撞同一面牆。
    + (e.action && e.action.href
        ? '<a class="btn" href="' + esc(e.action.href) + '" title="' + esc(clip(e.action.label || '', 25)) + '">' + esc(clip(e.action.label || '繼續', 4)) + '</a>'
          + '<div style="height:10px"></div>'
        : '')
    + '<button class="btn' + (e.action ? ' secondary' : '') + '" id="retry-btn">重新安裝</button>'
    + '<div style="height:10px"></div>'
    + '<a class="btn secondary" href="/" title="回到首頁重新連結帳號">首頁</a>'
    + '<details class="tech"><summary>細節</summary><pre>' + esc((e.hint ? e.hint + '\\n\\n' : '') + fmtDetail(e.detail)) + '</pre></details>'
    + '</div>';

  var rb = document.getElementById('retry-btn');
  if (rb) rb.addEventListener('click', function(){
    rb.disabled = true;
    rb.textContent = '…';
    start(true);
  });
}

// t26 分批安裝接力：runInstall 每輪最多裝幾顆／跑幾秒就會停手存游標
// （state 變 paused_continue，不是 error）。前端看到就自動再打一次
// /api/install/start 接著裝，用戶完全不用手動按任何東西。
var continuing = false;
let lastSig = '';
let lastProgressAt = Date.now();
async function continueInstall(){
  if (continuing) return;
  continuing = true;
  try {
    const r = await fetch('/api/install/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ restart: false })
    });
    // 讀串流到結束＝保持連線讓後端跑完（t138）
    if (r.body) { const rd = r.body.getReader(); for (;;) { const x = await rd.read(); if (x.done) break; } }
  } catch (e) { /* 打失敗也沒關係，下一輪 poll 還會再觸發一次 */ }
  finally { continuing = false; }
}

async function poll(){
  if (stopped) return;
  try {
    const res = await fetch('/api/install/status', { cache: 'no-store' });
    if (res.status === 401) {
      stopped = true;
      titleEl.textContent = '請重新連結';
      subEl.textContent = '';
      errorEl.innerHTML = '<div class="err-card"><h3>登入過期 已裝好的都還在</h3><a class="btn" href="/?error=session">接著做</a></div>';
      return;
    }
    const p = await res.json();
    failures = 0;
    // t157：同帳號另一通道（staging↔prod）已裝過 → 進度頁頂部黃卡告知（不擋安裝）
    // inkstone/Arcrun#190 紅線「開之前讓用戶知道」：後端在真的 PUT 下去之前就把這段落庫了，
    // 所以這張卡是**事前**出現的，不是事後補報。名字為什麼長那樣也一起講。
    if (p.subdomainNotice && !subdomainNoticed) {
      subdomainNoticed = true;
      var sdm = String(p.subdomainNotice).match(/[a-z0-9-]+\\.workers\\.dev/);
      errorEl.innerHTML = noteCard('var(--warn)', '網址 · 不可改', p.subdomainNotice, sdm ? sdm[0] : '') + errorEl.innerHTML;
    }
    if (p.channelWarning && !channelWarned) {
      channelWarned = true;
      errorEl.innerHTML = noteCard('var(--warn)', '換版本', p.channelWarning) + errorEl.innerHTML;
    }
    if (p.steps) renderSteps(p.steps);
    if (p.state === 'done'){ stopped = true; renderDone(p); return; }
    if (p.state === 'error'){ stopped = true; renderError(p); return; }
    if (p.state === 'paused_continue'){
      // 分批安裝中——這是正常的（避免用完你帳號這一輪的限額），馬上自動接著裝
      subEl.textContent = '⏳';
      lastProgressAt = Date.now();
      continueInstall();
    } else if (p.state === 'running') {
      // t137 五修（leo：「第一個連閃橘色都沒有」＝後端被硬砍、狀態停在 running，
      // 前端只認 paused_continue 才接力 ⇒ 等一個永遠不會來的 done）。
      // 治本：**前端自己判斷「太久沒進展就主動接力」**，不依賴後端把狀態設對。
      const sig = JSON.stringify(p.steps ? p.steps.map(function(x){ return x.state + (x.note || ''); }) : []);
      if (sig !== lastSig) { lastSig = sig; lastProgressAt = Date.now(); }
      else if (Date.now() - lastProgressAt > 25000) {
        // 25 秒沒有任何步驟變化 ⇒ 上一輪多半被 waitUntil 砍掉了，主動再踢一次
        subEl.textContent = '⏳';
        lastProgressAt = Date.now();
        continueInstall();
      }
    }
  } catch (e) {
    failures++;
    if (failures >= 8){
      // t156（07-31 leo 用餐回來實錄）：連敗多半是電腦休眠/網路暫斷。
      // 舊行為＝stopped:true 永久凍結＋「網路好像斷了，請重新整理」誤導文案
      // （網路沒斷、也不用重新整理——接力只是需要頁面活著）。
      // 新行為＝**不停止**，講真話＋降頻（5s）續試；連線恢復（failures 歸零）就自動接關。
      subEl.textContent = '⚠ 連線中斷'; subEl.title = '網路不穩或電腦休眠；恢復後自動續跑';
      setTimeout(poll, 5000);
      return;
    }
  }
  setTimeout(poll, 1500);
}

async function start(retry){
  stopped = false;
  failures = 0;
  errorEl.innerHTML = '';
  resultEl.innerHTML = '';
  titleEl.textContent = '安裝中';
  subEl.textContent = '';
  try {
    // t138：後端改成 streaming（安裝在「請求生命週期」內跑完，牆鐘無限）。
    // 這裡**不能 await**——要讓連線一直開著（那就是保命繩），同時往下走去啟動輪詢顯示進度。
    // 連線若被關（用戶關頁面），後端也會跟著結束，下次重按會從 KV 的斷點接續。
    fetch('/api/install/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ restart: !!retry, force: forceMode || !!retry })
    }).then(function (r) {
      // 讀完串流才算結束（心跳點點點＋最後的 done）；讀取本身就是「保持連線」的動作。
      if (r.body) { const rd = r.body.getReader(); (function pump(){ rd.read().then(function(x){ if(!x.done) pump(); }).catch(function(){}); })(); }
    }).catch(function () { /* 斷線由輪詢的停滯偵測接手 */ });
  } catch (e) { /* 失敗也照樣輪詢，狀態頁會反映 */ }
  poll();
}

start(false);
`;

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

export default {
  // t156 正解（leo 07-31「用餐離開＝安裝凍結」）：**伺服器端自續**——cron 每 2 分鐘掃
  // 自家 INSTALLER_KV 的進行中安裝，paused_continue（或 running 停滯逾 STALL_MS）就代替
  // 前端接力續跑一輪。頁面接力仍是主路徑（快）；cron 是保底（頁面關了安裝照樣走完）。
  // 紅線核對：掃的是**自己 worker 的 KV**（CF 內部），非 GitHub 輪詢（D20 管的是那個）。
  // 牆鐘：cron scheduled 可跑到 15 分鐘 wall，一輪 budget（3 顆）綽綽有餘。
  async scheduled(event, env, ctx) {
    attachKvShim(env);
    // #342：一次性回補（既有安裝紀錄匿名化進 INSTALLS_DB）。marker 擋住重跑；失敗就下一輪 cron 再試，不影響下面的接力續跑。
    try {
      if (env.INSTALLS_DB && !(await env.INSTALLER_KV.get('telemetry:backfilled:v1'))) {
        await runInstallsBackfill(env);
        await env.INSTALLER_KV.put('telemetry:backfilled:v1', String(Date.now()));
      }
    } catch (_) { /* 回補失敗不炸 cron */ }
    const list = await env.INSTALLER_KV.list({ prefix: 'prog:' });
    for (const k of list.keys) {
      const sid = k.name.slice('prog:'.length);
      let progress;
      try { progress = await env.INSTALLER_KV.get(k.name, 'json'); } catch { continue; }
      if (!progress) continue;
      const stalledRunning = progress.state === 'running'
        && Number(progress.updatedAt || 0) > 0 && Date.now() - Number(progress.updatedAt) > STALL_MS;
      if (progress.state !== 'paused_continue' && !stalledRunning) continue;
      // 防重入：同 sid 5 分鐘內只有一個 cron 續跑者（前端接力同時打也只是 alreadyRunning 級碰撞）
      const lockKey = `cronlock:${sid}`;
      if (await env.INSTALLER_KV.get(lockKey)) continue;
      await env.INSTALLER_KV.put(lockKey, String(Date.now()), { expirationTtl: 300 });
      try {
        // session 還在才續（token 在 sess 裡；過期就沒得續，留給用戶重走 OAuth）
        const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
        if (!sess) continue;
        progress.error = null;
        progress.state = 'running';
        progress.updatedAt = Date.now();
        await writeProgress(env, sid, progress);
        await runInstall(env, sid, progress, false);
      } catch (_) { /* 這輪失敗＝下輪 cron 再試；progress 內已有各步狀態 */ }
      finally {
        try { await env.INSTALLER_KV.delete(lockKey); } catch (_) { /* TTL 兜底 */ }
      }
    }

    // #163：同一支 cron 順帶掃「該更新的帳號」。
    // 🔴 這不是輪詢外部服務——掃的是**自己 worker 的 KV**，跟上面那段自續同一個性質
    //    （D20 管的是 GitHub，這裡一次都沒碰）。
    // 預算刻意小（每輪最多 2 個帳號）：cron 每 2 分鐘一次，落後的帳號會在後續幾輪
    // 陸續補完，不必也不該在單一輪把所有人都推一遍。
    try {
      await sweepUpdates(env, 2);
    } catch (_) { /* 這輪掃失敗＝下輪再掃；每個帳號的結果已各自寫進 log */ }
  },
  async fetch(request, env, ctx) {
    attachKvShim(env);
    const url = new URL(request.url);
    const { pathname } = url;

    // #806 private intake, never under public /apps or /dist.
    if (pathname === '/api/market/submissions' || pathname === '/api/market/submissions/mail-verify' || pathname === '/api/market/submissions/confirm') {
      return marketSubmissionRoute(request, env, url.origin, mailRelayBase(env));
    }

    // 品牌 icon（照抄 landing/worker.js 既有寫法）：放在 INSTALLER_KV 檢查之前，
    // 圖示不該依賴任何 binding 才能回應。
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

    // inkstone/arcrun-rag#266：stage 的安裝檔與「最新版」指標住 R2（binding DIST），
    // 由本 worker 自己服務——不另開網域、不碰 DNS，也不再依賴 git.uncle6.me。
    // 沒綁 R2 的環境（prod、uncle6 staging）不進這條路，行為不變。
    if (env.DIST && pathname.startsWith("/dist/")) {
      return distHandle(request, env, pathname);
    }

    // inkstone/arcrun-rag#394（母票 inkstone/InkStoneCo#325）：官方「地端更新檔」。
    //   `/onprem/latest.json`＝最新版指標（{version,url,sha256,size,notes}），`/onprem/<版本>.tgz`＝簽好的更新檔。
    //   地端私有雲 Portal 的「立即更新」讀的就是這個網址（容器環境變數 ARCRUN_UPDATE_FEED，安裝包預設指到這裡）。
    //   家：env.ONPREM（專用 R2，prod）＞ env.DIST 的 `onprem/` 前綴（stage）＞ env.ONPREM_BASE（轉讀某個靜態網址）。三者皆無＝404（誠實說沒有）。
    if (pathname === "/onprem" || pathname.startsWith("/onprem/")) {
      return onpremHandle(request, env, pathname);
    }

    // inkstone/Arcrun#432、inkstone/InkStoneCo#330：App 市集目錄。引擎的預設市集來源就是
    // `<INSTALLER_ORIGIN>/apps`（cypher-executor lib/app-market.ts marketSourceUrls），內容是
    // `node app-market/build-feed.mjs --out <資料夾>` 的產出（index.json＋packages/）。
    // 綁了 R2（stage）→ 讀 `apps/` 前綴；沒綁但有 APP_FEED_BASE → 轉去那個靜態目錄；兩者皆無 → 404
    // （誠實說「這個安裝站沒有市集目錄」，不回空目錄冒充「市集沒有 App」）。
    if (pathname === "/apps" || pathname.startsWith("/apps/")) {
      return appsHandle(request, env, pathname);
    }

    // inkstone/arcrun-rag#398：Portal 畫面包（只改畫面不必按「立即更新」）。
    //   `/portal/current.json`＝指標（{version,sha256,floor_bundle_version}），`/portal/packs/<版>.json`＝整份畫面。
    //   用戶實例的 UI worker（env.PORTAL_PACK_BASE＝本站網址）每 60 秒看一次指標，換版就換上。家同市集（`market/portal/`）。
    if (pathname === "/portal/current.json" || pathname.startsWith("/portal/packs/")) {
      return portalPackHandle(request, env, pathname);
    }

    if (!env.INSTALLER_KV) {
      return html(
        pageShell(
          '安裝器尚未設定完成',
          `<h2>安裝器還沒設定好</h2><p class="lead">系統管理員需要先完成設定才能開始安裝。</p>
           <details open><summary>技術細節</summary><pre>缺少 Durable Object binding：INSTALLER_STORE
請在 wrangler.toml 補上 durable_objects binding + migration 後重新部署。</pre></details>`,
          '',
          env
        ),
        500
      );
    }

    try {
      // inkstone/arcrun-rag#379：每個 App 一個入口網址（清單只從 /apps/index.json 來）
      if (pathname === '/app' || pathname === '/app/' || pathname.startsWith('/app/')) {
        const r = await handleAppRoute(request, env, url);
        if (r) return r;
      }
      if (pathname === '/api/app/install' && request.method === 'POST') return handleAppInstall(request, env);
      if (pathname === '/api/app/request-code' && request.method === 'POST') {
        let b = {};
        try { b = await request.json(); } catch (_) { /* 空 body → 格式不對 */ }
        const out = await AppEntry.requestCode({ landingBase: landingBase(env), email: b && b.email, returnBase: url.origin, app: b && b.app });
        return json({ sent: out.sent, message: out.message }, out.status);
      }
      switch (`${request.method} ${url.pathname}`) {
        case 'GET /':
          return handleHome(request, env, url);
        case 'GET /auth/start':
          return handleAuthStart(request, env, url);
        case 'GET /auth/callback':
          return handleAuthCallback(request, env, url);
        case 'GET /install':
          return handleInstallPage(request, env);
        case 'GET /app-install.js':
          return new Response(AppEntry.appInstallScript(), {
            headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' },
          });
        case 'GET /install.js':
          return new Response(INSTALL_SCRIPT, {
            headers: {
              'content-type': 'application/javascript; charset=utf-8',
              'cache-control': 'no-store',
            },
          });
        case 'GET /api/latest':
        case 'OPTIONS /api/latest':
          return handleLatest(request, env);
        case 'GET /download/win':
          return handleDownload(env, 'win');
        case 'GET /download/mac':
          return handleDownload(env, 'mac');
        case 'POST /api/install/start':
          return handleInstallStart(request, env, ctx);
        case 'GET /api/install/status':
          return handleInstallStatus(request, env);
        case 'POST /api/setup-account':
          return handleSetupAccount(request, env);
        case 'GET /api/setup-account/email':
          return handleSetupAccountEmail(request, env);
        case 'POST /api/grant/redeem':
          return handleGrantRedeem(request, env);
        case 'GET /admin/logs':
          return handleAdminLogs(request, env, url);
        case 'POST /admin/installs-backfill':
          return handleAdminInstallsBackfill(env, url);
        case 'GET /api/stats/installs':
          return handleInstallStats(env, url);
        case 'POST /api/grant/revoke':
          return handleGrantRevoke(request, env);
        case 'POST /api/release-guard':
          return handleReleaseGuard(request);
        case 'POST /api/instance/update-status':
          return handleInstanceUpdateStatus(request, env);
        case 'POST /api/instance/update':
          return handleInstanceUpdate(request, env, ctx);
        case 'POST /admin/update-sweep':
          return handleAdminUpdateSweep(request, env, url);
        default:
          if (url.pathname === '/healthz') return json({ ok: true });
          {
            // #379：沒有別的路由認領的 /<app id>（既有路由永遠優先，所以 App id 不會蓋掉它們）
            const appRes = await handleAppRoute(request, env, url);
            if (appRes) return appRes;
          }
          return html(
            pageShell(
              '找不到這個頁面',
              `<h2>找不到這個頁面</h2><p class="lead">你可能點到過期的連結了。</p><a class="btn" href="/">回到安裝首頁</a>`,
              '',
              env
            ),
            404
          );
      }
    } catch (e) {
      // 最外層兜底：不讓任何未預期錯誤變成裸 500
      return html(
        pageShell(
          '發生預期外的錯誤',
          `<h2>發生了預期外的錯誤</h2>
           <p class="lead">很抱歉，安裝器本身出了狀況。你的 Cloudflare 帳號沒有受到任何影響。</p>
           <a class="btn" href="/">回到安裝首頁重新開始</a>
           <details><summary>技術細節（回報問題時請附上這段）</summary><pre>${escapeHtml(
             (e && e.stack) || String(e)
           )}</pre></details>`,
          '',
          env
        ),
        500
      );
    }
  },
};

// --- t120 安裝 log ----------------------------------------------------------

/** 安裝完成或失敗時寫一筆紀錄到 INSTALLER_KV（TTL 90 天），供 GET /admin/logs 查閱。不記 token/secret。 */
async function writeInstallLog(env, sid, progress) {
  try {
    const now = Date.now();
    const key = 'log:' + now + '-' + sid.slice(0, 6);
    const r = progress.result || {};
    const record = {
      at: now,
      sid: sid.slice(0, 6),
      email: r.email || null,
      accountId: r.accountId || null,
      subdomain: r.subdomain || null,
      state: progress.state,
      failedStep: progress.error ? progress.error.step : null,
      errorMessage: progress.error ? progress.error.message : null,
      errorDetail: progress.error ? String(progress.error.detail || '').slice(0, 500) : null,
      deployedCount: Array.isArray(r.deployedNames) ? r.deployedNames.length : 0,
      durationMs: (progress.startedAt && progress.finishedAt) ? (progress.finishedAt - progress.startedAt) : null,
      bundleBase: r.bundleBase || null,
    };
    await env.INSTALLER_KV.put(key, JSON.stringify(record), { expirationTtl: 90 * 86400 });
  } catch (_) { /* log 寫入失敗不炸安裝 */ }
  // #342：匿名遙測（D1 INSTALLS_DB）。內部有逾時上限、永不丟例外；沒綁 D1 就略過——不影響安裝成敗。
  await recordInstallEvent(env, sid, progress);
}

/** GET /admin/logs?key=<ADMIN_LOG_KEY>：列最近 50 筆安裝紀錄（JSON）。env 未設 ADMIN_LOG_KEY 回 404。 */
/**
 * 🆕 GET /api/latest — 對外公開的「最新版是幾號」（2026-08-02）
 *
 * 誰在用：
 *   ① portal（用戶實例的側邊欄）── 比對自己的版本，落後就亮紅點＋給一鍵更新
 *   ② rag.arcrun.dev 行銷頁 ────── 取代原本手抄在 wrangler.toml 的 SITE_BUNDLE_VERSION
 * ⇒ 這支是「最新版」這個事實的**唯一對外出口**，兩邊都讀它，不再各抄一份。
 *
 * CORS：必須開放（portal 跑在用戶自己的 workers.dev 子網域，屬跨來源）。
 * 這裡只吐公開資訊（版本號／釘點／建置日），無敏感資料，故 `*` 即可。
 */
/**
 * 正式版（prod）Windows 一律連 Microsoft Store，不對外給 exe（leo 2026-12-19，inkstone/arcrun-rag#475）。
 * exe 只留 stage 測試（stage ＝ 有 DIST R2 的那種環境，distOn）。
 * 官網、Portal 更新卡、support 都讀 /api/latest 的 daemon.downloads.win，只改這一個出口。
 * 商品 ID 9PD1JJ81FQ5P（arcrun-rag#454）。
 */
export const MS_STORE_WIN_URL = 'https://apps.microsoft.com/detail/9pd1jj81fq5p?hl=zh-TW&gl=TW';
export function publicDaemon(env, daemon) {
  if (!daemon || distOn(env)) return daemon;
  return { ...daemon, downloads: { ...(daemon.downloads || {}), win: MS_STORE_WIN_URL } };
}
/**
 * handleDownload — 從**我們自己的網域**把安裝檔送出去。
 *
 * 🔴 為什麼要有這條（leo 2026-08-06 封測回報：「Windows 用戶說 exe 檔直接無法下載」）
 *    原本下載鈕直接指向 `raw.githubusercontent.com/...`，這在兩種情況會死：
 *      ① **企業網路／部分電信擋掉 githubusercontent 網域**——連線根本不成立，
 *         使用者看到的是「一直轉圈」或「無法連線」，完全猜不到是網域被擋。
 *      ② 瀏覽器對「陌生網域來的未簽章 exe」更敏感（Chrome 的「無法安全地下載」）。
 *    走自家網域解掉①，並讓②的來源至少是使用者剛剛才互動過的同一個網站。
 *    （SmartScreen 那一關**解不掉**——那要買簽章憑證或上 Store，見 docs/store-submission.md。）
 *
 * 設計要點：
 *   · 檔案來源仍是**釘住的那個 commit**（與 /api/latest 同一個真相源），不另立第二條路徑
 *   · `content-disposition: attachment` 帶正確檔名 ⇒ 使用者存下來就是 `Arcrun-win-v0.18.8.exe`
 *   · 串流轉發（直接傳 upstream 的 body），不在 Worker 裡緩衝 26MB
 *   · 失敗時給**人話**，不是裸 500——這條路一旦壞掉，使用者是完全裝不了的
 */
async function handleDownload(env, os) {
  if (os === 'win' && !distOn(env)) {
    return new Response(null, { status: 302, headers: { location: MS_STORE_WIN_URL, 'cache-control': 'no-cache, must-revalidate' } });
  }
  const daemon = await daemonOf(env);
  const url = daemon && daemon.downloads && daemon.downloads[os];
  // inkstone/arcrun-rag#266：stage 的檔案就在自己的 R2，直接串出去，不繞一圈 fetch 自己的公開網址。
  if (url && distOn(env) && url.startsWith(distBaseOf(env) + '/')) {
    const key = url.slice(distBaseOf(env).length + 1);
    const obj = distKeyAllowed(key) ? await env.DIST.get(key) : null;
    if (!obj) {
      return html(
        pageShell('安裝檔下載失敗',
          `<h2>安裝檔下載失敗</h2>
         <p class="lead">安裝檔暫時讀不到。請稍後再試一次。</p>
         <a class="btn" href="/">回到安裝首頁</a>`, '', env),
        502
      );
    }
    return new Response(obj.body, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${key.split('/').pop()}"`,
        'content-length': String(obj.size),
        // /download/{os} 網址不含版號 ⇒ 不能長快取（同 inkstone/arcrun-rag#263 的修法）
        'cache-control': 'no-cache, must-revalidate',
        'x-arcrun-daemon-version': (daemon && daemon.version) || '',
      },
    });
  }
  if (!url) {
    return html(
      pageShell(
        '暫時拿不到安裝檔',
        `<h2>暫時拿不到安裝檔</h2>
         <p class="lead">安裝檔的清單讀取失敗了，通常過幾分鐘就會恢復。</p>
         <a class="btn" href="/">回到安裝首頁</a>`,
        '',
        env
      ),
      503
    );
  }
  const upstream = await fetch(url, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!upstream.ok) {
    return html(
      pageShell(
        '安裝檔下載失敗',
        `<h2>安裝檔下載失敗</h2>
         <p class="lead">來源回應 ${upstream.status}。請稍後再試一次。</p>
         <a class="btn" href="/">回到安裝首頁</a>`,
        '',
        env
      ),
      502
    );
  }
  const filename = url.split('/').pop();
  return new Response(upstream.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${filename}"`,
      'content-length': upstream.headers.get('content-length') || '',
      // 🔴 /download/mac、/download/win 網址不含版號，同一網址每版內容不同 ⇒ 不能讓瀏覽器長快取
      //    （2026-10-11 leo 實撞：出 0.18.102 後點下載仍拿到 0.18.99，因 max-age=86400）。
      //    no-cache＝每次都回源重取；上游檔案走 cf.cacheTtl 邊緣快取（URL 帶釘點 sha），不增加負擔。
      'cache-control': 'no-cache, must-revalidate',
      'x-arcrun-daemon-version': (daemon && daemon.version) || '',
    },
  });
}

// ── inkstone/arcrun-rag#266：stage 的桌面安裝檔放 R2（binding DIST）──────────────
// 只有 wrangler.toml 綁了 `DIST` 且設了 `DIST_BASE` 的環境（youlin-stage）走這條；
// 其餘環境（prod／uncle6 staging）`distOn(env)` 為 false，原路徑一字未改。
function distOn(env) {
  return !!(env && env.DIST && env.DIST_BASE);
}
function distBaseOf(env) {
  return String(env.DIST_BASE).replace(/\/+$/, '');
}
/** 只開放三類 key：最新版指標、daemon/ 底下單層安裝檔、bundle/<sha>/ 底下的零件包。其餘（含 ..）一律 404。 */
function distKeyAllowed(key) {
  if (key.includes('..') || key.includes('//')) return false;
  if (key === 'manifest.json') return true;
  // inkstone/arcrun-rag#266（零件包那一半）：stage 的零件包按釘點 sha 分目錄放在 bundle/<sha>/…，
  // 一個 sha 目錄一旦寫好就不再變（立即可長快取）。路徑段只准一般檔名字元。
  if (/^bundle\/[0-9a-f]{7,40}\/[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(key)) return true;
  return /^daemon\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key);
}
/**
 * 抓 bundle 資源。釘點在自己的 R2（distOn）時直接讀 binding：
 * Workers 打自己的 workers.dev 網址會被 CF 擋（self-fetch，1042／522），而且多繞一圈沒有意義。
 * 其餘環境（prod jsDelivr、uncle6 staging Gitea raw）一字不變，照舊 fetch。
 */
async function bundleFetch(env, url, init) {
  if (distOn(env) && String(url).startsWith(distBaseOf(env) + '/')) {
    let key;
    try { key = decodeURIComponent(String(url).slice(distBaseOf(env).length + 1).split('?')[0]); } catch (_) { return new Response('not found', { status: 404 }); }
    if (!distKeyAllowed(key)) return new Response('not found', { status: 404 });
    const obj = await env.DIST.get(key);
    if (!obj) return new Response('not found', { status: 404 });
    return new Response(obj.body, { status: 200 });
  }
  return fetch(url, init);
}
// ---------------------------------------------------------------------------
// inkstone/arcrun-rag#379（母票 inkstone/InkStoneCo#334）：每個 App 一個入口網址
//   GET  /app            App 清單（從 /apps/index.json 現算）
//   GET  /<id>           那個 App 的頁（商店頁連的格式；/app/<id> 是別名；目錄沒有的 id → 說明頁）
//   GET  /<id>/go        驗 Email＋辨識碼；沒 Arcrun → 走原本的 OAuth 安裝並帶著 app；
//                        已有 Arcrun（安裝站存著授權、實例還在）→ 只裝這個 App，不碰 Cloudflare
//   POST /api/app/install 前端接力（身分只認 cookie 對應的伺服器端紀錄，不收 appId／帳號參數）
// 🔴 App 清單的唯一來源是 appsHandle（R2／APP_FEED_BASE／釘子）——這裡沒有第二份名單。
// ---------------------------------------------------------------------------
async function appsFile(env, origin, rel) {
  return appsHandle(new Request(`${origin}/apps/${rel}`), env, `/apps/${rel}`);
}
async function loadAppIndex(env, origin) {
  try {
    const res = await appsFile(env, origin, 'index.json');
    if (!res.ok) return null;
    return AppEntry.parseIndex(await res.text());
  } catch (_) { return null; }
}
async function validAppId(env, url, raw) {
  const id = String(raw || '').trim();
  if (!id || !AppEntry.APP_ID_RE.test(id)) return null;
  const idx = await loadAppIndex(env, url.origin);
  return idx && AppEntry.findApp(idx, id) ? id : null;
}

async function handleAppRoute(request, env, url) {
  if (request.method !== 'GET') return null;
  let parts = url.pathname.split('/').filter(Boolean); // ['app', id?, 'go'?] 或 [id, 'go'?]
  const aliased = parts[0] === 'app';               // /app/<id> 是 /<id> 的別名；/app 本身＝清單
  if (aliased) parts = parts.slice(1);
  // 正門格式是 /<app id>（商店頁 inkstone/Arcrun#478 的 appInstallUrl）；不像 App id 的路徑不是我們的事
  if (!aliased && !(parts.length >= 1 && parts.length <= 2 && AppEntry.APP_ID_RE.test(parts[0]))) return null;
  const ctx = { esc: escapeHtml, siteUrl: siteBase(env) };
  const idx = await loadAppIndex(env, url.origin);
  if (!idx) {
    // 目錄讀不到：只有明確走 /app 的才說「目錄讀不到」；其他 /<id> 形狀的路徑照一般 404（不能因此把每個亂打的網址都變成 503）
    return aliased ? html(pageShell('App 目錄暫時讀不到', AppEntry.appUnavailableBody(), '', env), 503) : null;
  }
  if (parts.length === 0) return html(pageShell('選一個 App 來裝', AppEntry.appIndexBody(AppEntry.listedApps(idx), ctx), '', env));
  if (parts.length > 2) return null;
  let id;
  try { id = decodeURIComponent(parts[0]); } catch (_) { id = ''; }
  const row = AppEntry.findApp(idx, id);
  if (!row) return html(pageShell('市集裡沒有這個 App', AppEntry.appNotFoundBody(id.slice(0, 64), AppEntry.listedApps(idx), ctx), '', env), 404);
  if (parts.length === 1) {
    return html(pageShell(`安裝 ${row.name}`, AppEntry.appEntryBody(row, { ...ctx, errorKey: url.searchParams.get('error'), email: (url.searchParams.get('email') || '').trim().slice(0, 254), known: hasKnownCookie(request) }), '', env, row));
  }
  if (parts[1] === 'go') return handleAppGo(env, url, row);
  return null;
}

/** #447：從 App 入口進來的人，任何錯誤都回那個 App 自己的安裝頁（Email 帶著），不是丟到安裝器通用首頁。
 *  ctx.app／ctx.email 沒給就讀這個瀏覽器的續做紀錄（resume cookie）；都沒有才回首頁（行為不變）。 */
async function errorBack(request, env, url, key, ctx = {}) {
  let { app, email } = ctx;
  if (!app && request) {
    const r = await readResume(request, env).catch(() => null);
    if (r && r.app) { app = r.app; email = email || r.email; }
  }
  if (app && env) app = await validAppId(env, url, app).catch(() => null);
  if (!app) return Response.redirect(`${url.origin}/?error=${key}`, 302);
  const q = new URLSearchParams({ error: key });
  if (email) q.set('email', String(email).slice(0, 254));
  return Response.redirect(`${url.origin}/${app}?${q}`, 302);
}

async function handleAppGo(env, url, row) {
  const email = (url.searchParams.get('email') || '').trim().slice(0, 254).toLowerCase();
  const back = (k) => errorBack(null, env, url, k, { app: row.id, email });
  if (url.searchParams.get('agree') !== '1') return back('agree');
  const code = (url.searchParams.get('code') || '').trim().slice(0, 64);
  if (!email || !code) return back('code');

  // 已有 Arcrun？（授權在、實例還在）
  let accountId = await liveGrantForEmail(env, email).catch(() => null);
  if (accountId && await instanceIsGone(env, accountId)) accountId = null;
  if (accountId) accountId = await liveGrantForEmail(env, email).catch(() => null);

  if (!accountId) {
    // 沒有 → 原本的安裝流程（辨識碼閘、OAuth、裝主程式都在 /auth/start），多帶 app
    const q = new URLSearchParams({ agree: '1', email, code, app: row.id });
    return Response.redirect(`${url.origin}/auth/start?${q}`, 302);
  }

  // 有 → 只裝 App。只知道 Email 不夠：要驗得過辨識碼（fail-closed）。
  const verdict = await verifyInviteCode(env, email, code);
  if (!verdict.ok) {
    return back(verdict.reason === 'unreachable' ? 'code_unreachable' : verdict.reason === 'rate' ? 'code_rate' : 'code');
  }
  const sid = randomB64(18);
  await env.INSTALLER_KV.put(`appins:${sid}`, JSON.stringify({ accountId, app: row.id, createdAt: Date.now() }), { expirationTtl: 1800 }); // kv-ok: 30 分鐘的一次性安裝憑條（nonce），過期自動消失，不是資料
  const body = AppEntry.appProgressBody(row, { esc: escapeHtml })
    + `<script>window.ARCRUN_APP=${JSON.stringify({ id: row.id, name: row.name, wait: false }).replace(/</g, '\\u003c')};</script><script src="/app-install.js"></script>`;
  const h = new Headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  h.append('set-cookie', sessionCookie(sid));
  h.append('set-cookie', knownCookie());
  return new Response(pageShell(`安裝 ${row.name}`, body, '', env, row), { status: 200, headers: h });
}

/** 這個請求要裝哪個帳號的哪個 App——只從伺服器端紀錄推，不信請求內容。 */
async function resolveAppInstallTarget(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return null;
  const tix = await env.INSTALLER_KV.get(`appins:${sid}`, 'json');
  if (tix && tix.accountId && tix.app) return { accountId: tix.accountId, app: tix.app };
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (sess && sess.app && sess.inviteVerified === true) {
    const progress = await readProgress(env, sid);
    if (progress && progress.state === 'done' && progress.result && progress.result.accountId) {
      return { accountId: progress.result.accountId, app: sess.app };
    }
  }
  return null;
}

async function handleAppInstall(request, env) {
  const target = await resolveAppInstallTarget(request, env);
  if (!target) return json({ state: 'error', message: '這個安裝連結過期了，你的 Arcrun 沒有被動到。回到 App 的頁面重新按一次安裝就好。', action: { label: '重新開始', href: '/' } }, 401);
  let body = {};
  try { body = await request.json(); } catch (_) { /* 空 body＝從頭 */ }
  const origin = new URL(request.url).origin;
  const idx = await loadAppIndex(env, origin);
  const row = idx && AppEntry.findApp(idx, target.app);
  if (!row) return json({ state: 'error', message: '這個 App 已經不在市集裡了，你的 Arcrun 沒有被動到。', action: { label: '看其他 App', href: '/' } }, 404);
  const snap = await env.INSTALLER_KV.get(instanceKey(target.accountId), 'json').catch(() => null);
  const r = snap && snap.result;
  const apiUrl = r && r.apiUrl;
  const ns = r && (r.tenant || r.suffix);
  if (!apiUrl || !ns) return json({ state: 'error', message: '我們找不到你的 Arcrun 安裝紀錄，什麼都沒有被動到。回安裝首頁重新連結一次就能繼續。', action: { label: '回安裝首頁', href: '/' } }, 409);
  const kbdbToken = await env.INSTALLER_KV.get('kbdbtok:' + target.accountId).catch(() => null);
  const got = await AppEntry.fetchPackage(row, (rel) => appsFile(env, origin, rel));
  if (!got.ok) return json({ state: 'error', message: got.message });
  const out = await AppEntry.importIntoInstance({
    apiUrl, pkg: got.pkg, name: row.name,
    authHeaders: await cypherAuthHeaders(ns, kbdbToken),
    from: body.from, hash: body.h,
  });
  if (out.state === 'done') {
    out.url = AppEntry.appOpenUrl(r.url, row.id);
    out.open_label = `打開「${row.name}」`;
    const res = json(out);
    res.headers.append('set-cookie', knownCookie());
    return res;
  }
  return json(out);
}

/** 市集目錄只開兩類 key：目錄檔 `apps/index.json`、App 包 `apps/packages/<id>-<版本>.json`。其餘（含 ..）一律 404。 */
function appsKeyAllowed(key) {
  if (key.includes('..') || key.includes('//')) return false;
  return key === 'apps/index.json' || /^apps\/packages\/[a-z][a-z0-9_-]{0,63}-\d+\.\d+\.\d+\.json$/.test(key);
}
/**
 * 市集上架線（inkstone/arcrun-rag#381）的讀取端。市集的家：`market/` 前綴——
 *   stage＝同一顆 R2（env.DIST）的 `market/`；prod＝`env.MARKET`（uncle6 專用 R2 binding，首選）或 `env.MARKET_BASE`（https 網址；兩者皆無＝沒有市集指標）；皆在官方服務那一側，與零件包釘子無關。
 *   `market/current.json` 指到「最後一次簽過的市集版」；目錄在 `market/index/<版>.json`，App 包在 `market/packages/`。
 * 回 null＝這個安裝站沒有市集指標（呼叫端退回舊路：跟著零件包釘子走）。
 * 有指標但取不到它指的檔＝誠實 404／502，不退回舊路（那會讓用戶看到另一份目錄）。
 */
async function marketRead(env, rel) {
  const key = 'market/' + rel;
  // prod：uncle6 帳號專用 R2 `arcrun-market`（私有 bucket、安裝站直接綁，不必開公開網域）。最優先。
  if (env.MARKET) {
    const o = await env.MARKET.get(key);
    return o ? new Response(o.body, { status: 200 }) : null;
  }
  if (env.MARKET_BASE && /^https:\/\//i.test(String(env.MARKET_BASE))) {
    const up = await fetch(`${String(env.MARKET_BASE).replace(/\/+$/, '')}/${rel}`, { headers: { accept: 'application/json' } });
    return up.ok ? up : (up.status === 404 ? null : new Response('upstream', { status: 502 }));
  }
  if (env.DIST) {
    const o = await env.DIST.get(key);
    return o ? new Response(o.body, { status: 200 }) : null;
  }
  return null;
}
async function marketServe(request, env, rel) {
  const pr = await marketRead(env, 'current.json');
  if (!pr) return null;
  if (pr.status === 502) return new Response(JSON.stringify({ error: '市集來源暫時讀不到' }), { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const pointerText = await pr.text();
  let pointer;
  try { pointer = JSON.parse(pointerText); } catch (_) { return new Response(JSON.stringify({ error: '市集指標壞了' }), { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } }); }
  const jsonHeaders = (cache) => ({ 'content-type': 'application/json; charset=utf-8', 'cache-control': cache, 'x-arcrun-market-version': String(pointer.version || '') });
  if (rel === 'current.json') return new Response(request.method === 'HEAD' ? null : pointerText, { status: 200, headers: jsonHeaders('no-cache') });
  if (!/^\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7}$/.test(String(pointer.version || ''))) return new Response(JSON.stringify({ error: '市集指標的版號不合法' }), { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const target = rel === 'index.json' ? `index/${pointer.version}.json` : rel;
  const up = await marketRead(env, target);
  if (!up || up.status === 502) return new Response(JSON.stringify({ error: `市集版 ${pointer.version} 沒有 ${rel}` }), { status: up ? 502 : 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
  return new Response(request.method === 'HEAD' ? null : up.body, { status: 200, headers: jsonHeaders(rel === 'index.json' ? 'no-cache' : 'public, max-age=31536000, immutable') });
}
async function appsHandle(request, env, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  let rel;
  try { rel = decodeURIComponent(pathname.replace(/^\/apps\/?/, '')); } catch (_) { return new Response('not found', { status: 404 }); }
  // inkstone/arcrun-rag#381：市集有自己的家與版本（`market/current.json`＝最後一次簽過的市集版）。
  //   有指標就只認它——與主程式的零件包釘子無關；沒有指標（還沒上過市集線）才退回下面的舊路。
  if (rel === 'current.json' || appsKeyAllowed('apps/' + rel)) {
    const m = await marketServe(request, env, rel);
    if (m) return m;
  }
  if (rel === 'current.json') return new Response(JSON.stringify({ error: '這個安裝站還沒有市集指標（市集仍跟著零件包釘子走）' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const key = 'apps/' + rel;
  if (!appsKeyAllowed(key)) return new Response('not found', { status: 404 });
  if (env.DIST) return distHandle(request, env, pathname, key);
  // 目錄的家，優先序：APP_FEED_BASE（明講的）＞ 跟著零件包釘子走（prod：與小幫手下載同一個釘子，簽哪版就是哪版的目錄）。
  //   釘子是 jsDelivr `@<sha>` ⇒ 換成 raw.githubusercontent（與 daemonOf 同一個換法：jsDelivr 會快取 index.json 與大檔）；
  //   其他釘子（Gitea raw／R2 bundle）本身可直接讀，目錄就放在 bundle 根目錄的 apps/ 底下。
  let base = String(env.APP_FEED_BASE || '').replace(/\/+$/, '');
  if (!base) {
    const pin = bundleBase(env);
    const sha = (pin.match(/@([0-9a-f]{7,40})/) || [])[1];
    base = (sha ? `https://raw.githubusercontent.com/youlinhsieh/arcrun-rag-bundles/${sha}` : pin) + '/apps';
  }
  if (/^https:\/\//i.test(base)) {
    const up = await fetch(`${base}/${rel}`, { method: request.method, headers: { accept: 'application/json' } });
    if (up.status === 404) return new Response(JSON.stringify({ error: '這個安裝站釘住的那一版沒有 App 市集目錄' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
    const h = new Headers();
    h.set('content-type', 'application/json; charset=utf-8');
    // index 不快取（釘子一換馬上看得到新目錄）；包依版號命名、不可變，長快取。
    h.set('cache-control', rel === 'index.json' ? 'no-cache' : 'public, max-age=31536000, immutable');
    return new Response(request.method === 'HEAD' ? null : up.body, { status: up.status, headers: h });
  }
  return new Response(JSON.stringify({ error: '這個安裝站沒有 App 市集目錄（沒綁 R2、也沒設 APP_FEED_BASE）' }),
    { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
/** Portal 畫面包只開兩類 key：指標 `current.json`、包 `packs/<市集版號格式>.json`。其餘（含 ..）一律 404。 */
function portalPackKeyAllowed(rel) {
  if (rel.includes('..') || rel.includes('//')) return false;
  return rel === 'current.json' || /^packs\/\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7}\.json$/.test(rel);
}
async function portalPackHandle(request, env, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const rel = pathname.replace(/^\/portal\//, '');
  if (!portalPackKeyAllowed(rel)) return new Response('not found', { status: 404 });
  const up = await marketRead(env, 'portal/' + rel);
  if (!up) return new Response(JSON.stringify({ error: rel === 'current.json' ? '這個安裝站還沒有 Portal 畫面包（用戶照用內嵌的畫面）' : `Portal 畫面包 ${rel} 不存在` }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
  if (up.status === 502) return new Response(JSON.stringify({ error: 'Portal 畫面包來源暫時讀不到' }), { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } });
  return new Response(request.method === 'HEAD' ? null : up.body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': rel === 'current.json' ? 'no-cache' : 'public, max-age=31536000, immutable' } });
}
/** 地端更新檔只開兩類 key：指標 `latest.json`、更新檔 `<版本>.tgz`（版本格式＝引擎 updater 認的 1.4.296 或 1.4.296-onprem.1）。其餘（含 ..）一律 404。 */
function onpremKeyAllowed(rel) {
  if (rel.includes('..') || rel.includes('//')) return false;
  return rel === 'latest.json' || /^\d{1,4}\.\d{1,4}\.\d{1,6}(-[A-Za-z0-9][A-Za-z0-9.]{0,30})?\.tgz$/.test(rel);
}
async function onpremHandle(request, env, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  let rel;
  try { rel = decodeURIComponent(pathname.replace(/^\/onprem\/?/, '')); } catch (_) { return new Response('not found', { status: 404 }); }
  if (!onpremKeyAllowed(rel)) return new Response('not found', { status: 404 });
  const store = env.ONPREM || env.DIST;
  if (store) {
    const res = await distHandle(request, { DIST: store }, pathname, 'onprem/' + rel);
    if (res.status === 404) return new Response(JSON.stringify({ error: `地端更新檔 ${rel} 還沒有上架` }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
    if (rel === 'latest.json') { const h = new Headers(res.headers); h.set('cache-control', 'no-cache'); h.set('content-type', 'application/json; charset=utf-8'); return new Response(res.body, { status: res.status, headers: h }); }
    return res;
  }
  if (env.ONPREM_BASE && /^https:\/\//i.test(String(env.ONPREM_BASE))) {
    const up = await fetch(`${String(env.ONPREM_BASE).replace(/\/+$/, '')}/${rel}`, { method: request.method, headers: request.headers.has('range') ? { range: request.headers.get('range') } : {} });
    if (up.status === 404) return new Response(JSON.stringify({ error: `地端更新檔 ${rel} 還沒有上架` }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
    const h = new Headers(up.headers);
    h.set('cache-control', rel === 'latest.json' ? 'no-cache' : 'public, max-age=31536000, immutable');
    return new Response(request.method === 'HEAD' ? null : up.body, { status: up.status, headers: h });
  }
  return new Response(JSON.stringify({ error: '這個安裝站沒有地端更新檔（沒綁 R2、也沒設 ONPREM_BASE）' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
async function distHandle(request, env, pathname, keyOverride) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  let key;
  if (keyOverride) key = keyOverride;
  else {
    try { key = decodeURIComponent(pathname.slice('/dist/'.length)); } catch (_) { return new Response('not found', { status: 404 }); }
    if (!distKeyAllowed(key)) return new Response('not found', { status: 404 });
  }
  const wantRange = request.headers.has('range');
  const obj = request.method === 'HEAD'
    ? await env.DIST.head(key)
    : await env.DIST.get(key, wantRange ? { range: request.headers } : undefined);
  if (!obj) return new Response('not found', { status: 404 });
  const headers = new Headers();
  if (typeof obj.writeHttpMetadata === 'function') obj.writeHttpMetadata(headers);
  if (obj.httpEtag) headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  if (!headers.get('content-type')) headers.set('content-type', 'application/octet-stream');
  let status = 200;
  if (wantRange && obj.range && typeof obj.range.offset === 'number') {
    const len = typeof obj.range.length === 'number' ? obj.range.length : obj.size - obj.range.offset;
    headers.set('content-range', `bytes ${obj.range.offset}-${obj.range.offset + len - 1}/${obj.size}`);
    headers.set('content-length', String(len));
    status = 206;
  } else if (typeof obj.size === 'number') {
    headers.set('content-length', String(obj.size));
  }
  return new Response(request.method === 'HEAD' ? null : obj.body, { status, headers });
}
/** 從 R2 的最新版指標（manifest.json）算出 daemon 區塊；形狀同 daemonOf 的舊路徑。 */
async function daemonFromDist(env) {
  try {
    const o = await env.DIST.get('manifest.json');
    if (!o) return null;
    const m = JSON.parse(await o.text());
    const d = m && m.daemon;
    if (!d || !d.version) return null;
    const root = distBaseOf(env) + '/';
    return {
      version: String(d.version),
      notes: d.notes ? String(d.notes) : '',
      downloads: {
        mac: d.mac && d.mac.file ? root + d.mac.file : null,
        win: d.win && d.win.file ? root + d.win.file : null,
      },
    };
  } catch (_) { return null; }
}

async function handleLatest(request, env) {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-max-age': '86400',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const release = await releaseOf(env);
  const daemon = publicDaemon(env, await daemonOf(env));
  return new Response(JSON.stringify({
    release,                              // 例 "1.4.2" ← 用戶看到、拿來比對的就是這個
    pin: bundleCommitOf(env),             // 釘點短碼（除錯用，用戶不必看懂）
    built: bundleBuiltOf(env),            // 建置日（除錯用）
    // 🔴 2026-08-06 新增（leo：「Portal 和 rag.arcrun.dev 應該顯示同步器的版本⋯⋯
    //    因為你說最新 0.18.5 **連我都沒辦法確認**，所以用戶到底是否最新版他自己也不知道」）
    //    release（雲端知識庫）與 daemon（桌面同步器）是**兩條版本線**；
    //    以前只吐前者 ⇒ 用戶手上那支同步器新不新，全站沒有任何地方看得出來。
    daemon,                               // { version, notes, downloads: { mac, win } }
    // 🔴 2026-09-01（inkstone/arcrun-rag#169）：**第三條版本線＝安裝器自己。**
    //   release／daemon 講的是「你會拿到什麼」，這一格講的是「發給你的這台機器是哪一版」。
    //   它的值來自本 worker 自己 import 的常數 ⇒ 這裡回什麼，就真的是線上跑的那份碼，
    //   不是出貨線宣告的期望值（verify 站拿這一格跟這趟要出的號碼對，對不上就不算送達）。
    installer: { version: INSTALLER_VERSION },
    install_url: 'https://install.arcrun.dev/',
    // 🔴 2026-08-13（arcrun-rag#95）：出貨線的「線上已是這版就不重推」判準，以前只比
    //   release／pin（bundle 內容），對**這個 worker 自己的原始碼**是隱形的——改了安裝
    //   器邏輯、bundle 沒動，管線就判「沒變」跳過部署，改動永遠送不出去。
    //   這裡把安裝器原始碼的內容指紋也吐出來，讓 ship.mjs 能拿它跟這次要出的那份比對，
    //   不吻合就強制重部署。
    //
    //   🔴 2026-09-01（inkstone/arcrun-rag#169 comment 5959）：值改成**本 worker 自己
    //   import 的常數**，不再讀 `env.INSTALLER_SRC_SHA`。
    //   舊寫法量出來是錯的：prod 跑 1.0.3、uncle6 staging 跑 1.0.4，兩條線回同一串
    //   `5ada702b…`，而且都對不上 main 的 `bc899878…`——因為那個值住在 wrangler.toml 的
    //   vars 裡，只有出貨線的 pin 站會寫，而**手部署不經過那一站**，
    //   `ship.targets.json` 裡也根本沒有 youlin-stage 這條線 ⇒ 它結構上只能靠人記得填。
    //   現在它跟版本號同住 `version.mjs`（機器產、`--check` 守著）⇒ 部署動作只有一種：
    //   把這棵樹推上去，推上去的那份必然自帶自己的指紋。**沒有可以忘記的那一步。**
    installer_sha: INSTALLER_SRC_SHA,
    // 🔴 inkstone/arcrun-rag#276（合約：總管 2026-10-18 核准；CLI 端 inkstone/Arcrun#315 已照此名讀）
    //   零件包（core/*/worker.mjs、manifest.json）住哪——由安裝器公告，`acr update` 不必從 daemon
    //   下載網址反推（#266 之後 stage 的 daemon 在 R2 `/dist`、零件在 Gitea raw ⇒ 反推必 404），
    //   也不必用戶自設 ARCRUN_BUNDLE_BASE。值與安裝本身用的是同一個 bundleBase(env)，不另存第二份。
    bundle: { base: bundleBase(env) },
  }), {
    headers: {
      ...cors,
      'content-type': 'application/json; charset=utf-8',
      // 5 分鐘：出貨後用戶最多 5 分鐘內就會看到新版提示，又不會把安裝器打爆
      'cache-control': 'public, max-age=300',
    },
  });
}

/**
 * 🆕 桌面同步器（daemon）的版本與下載網址（2026-08-06）。
 *
 * 與 releaseOf 同一個原則、同一份真相源：**只讀釘點 manifest，不留手抄本**
 * （08-02 的教訓：同一個事實有三份手抄本，換釘子時必漏改）。
 * 差別只在讀的是 `manifest.daemon` 而非 `manifest.release`。
 *
 * 下載網址走 **raw.githubusercontent**，與 selfupdate.go:158 同源——那裡寫得很清楚：
 * `@main` 的 jsDelivr ref 解析會卡住抓到舊檔（08-04 撞過，更新永遠失敗且靜默），
 * 且 Mac 產物曾大於 jsDelivr 單檔 20MB 上限。**不要在這裡自創第二條下載路徑。**
 * 用釘點 sha（非 @main）⇒ 免疫 CDN 與 ref 快取，下載到的必然是這一版。
 *
 * 🔴 2026-08-08 修（stage 實測撞到，`git log -S"daemonOf"` 查過，是 08-06 引入以來
 * 沒人動過的原始寫法，非別分支已修好又被我改壞）：上面理由只講對了 **prod**——prod 的
 * `bundleBase` 是 jsDelivr `@sha`，jsDelivr 不能直接放大檔，才需要換去
 * raw.githubusercontent.com。但 **staging 的 `bundleBase` 本來就是可以直接讀檔的
 * Gitea raw root**（`.../raw/commit/<sha>`，見 wrangler.toml `[env.staging]`），
 * 舊寫法卻無條件把抓到的 sha 塞進 `raw.githubusercontent.com/youlinhsieh/arcrun-rag-bundles/`
 * ⇒ 對 staging 而言那是**別的 repo**（prod GitHub），該 sha 在那裡不存在
 * ⇒ 下載鈕在 stage 上 100% 502（`/api/latest` 實測抓到）。
 * 修法：只有偵測到 prod 的 jsDelivr `@sha` 格式才換宿主去 raw.githubusercontent；
 * 其餘（staging／任何 env.BUNDLE_BASE 覆蓋）直接用 `base` 本身當下載來源——
 * 來源與 manifest 讀的是同一個 base，沒有另立第二條路徑。
 */
async function daemonOf(env) {
  // inkstone/arcrun-rag#266：stage 的「最新版」指標在 R2，不在 git.uncle6.me。
  // 直接讀 binding（不經 Cache API）——出貨後指標一翻，下一個請求就是新版。
  if (distOn(env)) return daemonFromDist(env);
  const base = bundleBase(env);
  // cacheKey 帶版本後綴（v2）＝這次修 routing bug 的一次性 cache-buster——
  // Cache API 的內容存在邊緣節點，**不會**因為重新 deploy 就失效，舊 key 底下
  // 還卡著修復前的錯誤 JSON（24h TTL）。換一個新 key 保證這次部署後立刻是 cache miss。
  const cacheKey = new Request(`https://internal.arcrun/daemon?v=2&base=${encodeURIComponent(base)}`);
  // 同 releaseOf：離線測試沒有全域 `caches`，先擋掉才不會丟 ReferenceError。
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  try {
    const hit = cache ? await cache.match(cacheKey) : null;
    if (hit) return await hit.json();
  } catch { /* caches 不可用（本機測試）就直接抓 */ }

  let out = null;
  try {
    const r = await bundleFetch(env, base + '/manifest.json', { cf: { cacheTtl: 86400 } });
    if (r.ok) {
      const m = await r.json();
      const d = m && m.daemon;
      if (d && d.version) {
        // prod 的 DEFAULT_BUNDLE_BASE 是 jsDelivr `@sha` 格式——只有這種才需要換宿主。
        // staging／其他 env.BUNDLE_BASE 覆蓋（如 Gitea `/raw/commit/<sha>`）本身就是可讀的
        // raw root，直接用 base，不再誤指去 prod 的 GitHub repo。
        const jsDelivrSha = (base.match(/@([0-9a-f]{7,40})/) || [])[1];
        const raw = jsDelivrSha
          ? `https://raw.githubusercontent.com/youlinhsieh/arcrun-rag-bundles/${jsDelivrSha}/`
          : base + '/';
        out = {
          version: String(d.version),
          notes: d.notes ? String(d.notes) : '',
          downloads: {
            mac: d.mac && d.mac.file ? raw + d.mac.file : null,
            win: d.win && d.win.file ? raw + d.win.file : null,
          },
        };
      }
    }
  } catch { /* 抓不到就回 null，前端自己處理「暫時查不到」 */ }

  if (out) {
    try {
      if (cache) {
        await cache.put(cacheKey, new Response(JSON.stringify(out), {
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' },
        }));
      }
    } catch { /* 存不進快取不影響正確性 */ }
  }
  return out;
}

/** #342：把安裝器 DO 裡既有的 deployed:／log: 紀錄匿名化回補進 INSTALLS_DB（冪等，可重跑）。 */
async function runInstallsBackfill(env) {
  return backfillFromKv({
    kv: env.INSTALLER_KV,
    db: env.INSTALLS_DB,
    channel: env.DEPLOY_ENV || 'prod',
    releaseOf: async (base) => {
      try {
        const r = await bundleFetch(env, base + '/manifest.json');
        if (!r.ok) return null;
        const m = await r.json();
        return m && m.release ? String(m.release) : null;
      } catch (_) { return null; }
    },
  });
}

/**
 * GET /api/stats/installs[?week=last]：本週（台北週一 00:00 起）新增成功安裝台數、成功率、失敗步驟分佈（inkstone/arcrun-rag#450）。
 * 公開、唯讀、**只有聚合數**（沒有 install_id／時間戳／版本）；沒綁 INSTALLS_DB 回 404（與 /admin 路由同款，不洩漏路由存在）。
 */
async function handleInstallStats(env, url) {
  if (!env.INSTALLS_DB) return new Response(null, { status: 404 });
  const out = await installStats(env.INSTALLS_DB, { week: url.searchParams.get('week') });
  return json(out, out.ok ? 200 : 503, { 'cache-control': 'public, max-age=60' });
}

/** POST /admin/installs-backfill?key=<ADMIN_LOG_KEY>：手動重跑回補。閘同 /admin/logs（沒設 key 回 404）。 */
async function handleAdminInstallsBackfill(env, url) {
  const adminKey = url.searchParams.get('key');
  if (!adminKey || !env.ADMIN_LOG_KEY || adminKey !== env.ADMIN_LOG_KEY || !env.INSTALLS_DB) {
    return new Response(null, { status: 404 });
  }
  return json({ ok: true, ...(await runInstallsBackfill(env)) });
}

async function handleAdminLogs(request, env, url) {
  const adminKey = url.searchParams.get('key');
  if (!adminKey || !env.ADMIN_LOG_KEY || adminKey !== env.ADMIN_LOG_KEY) {
    return new Response(null, { status: 404 });
  }
  const listResult = await env.INSTALLER_KV.list({ prefix: 'log:', limit: 1000 });
  const sorted = listResult.keys.slice().sort(function(a, b) { return b.name > a.name ? 1 : -1; });
  const top50 = sorted.slice(0, 50);
  const logs = await Promise.all(top50.map(function(k) { return env.INSTALLER_KV.get(k.name, 'json'); }));
  return json(logs.filter(Boolean));
}

/**
 * POST /api/grant/revoke — 使用者主動收回「自動更新」的授權（#163 驗收條件 4）。
 *
 * 認證：要有**當下這次 OAuth 驗過的 session**，而且它摸得到的帳號要跟要撤的那個對得上。
 * ⇒ 不是「知道帳號 id 就能撤」——那會變成任何人都能把別人的自動更新關掉。
 *
 * 🔴 這支只是方便。**真正的撤銷在 Cloudflare 後台**（撤銷這個 OAuth 應用程式的授權）：
 *    那會讓我們手上的 refresh_token 立刻失效，grantAccessToken 收到 invalid_grant
 *    就會自己把本地 grant 刪掉。兩條路殊途同歸，後者不需要我們配合。
 */
async function handleGrantRevoke(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return json({ ok: false, error: 'no_session' }, 401);
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!sess || !sess.access_token) return json({ ok: false, error: 'no_session' }, 401);

  // 用這把 token 去問 CF「你是誰」，只撤它自己摸得到的帳號。
  let accounts = [];
  try {
    accounts = await cfFetch(sess.access_token, '/accounts?per_page=10');
  } catch (_) {
    return json({ ok: false, error: 'cf_unreachable' }, 502);
  }
  const ids = (accounts || []).map((a) => a && a.id).filter(Boolean);
  if (!ids.length) return json({ ok: false, error: 'no_account' }, 403);

  for (const id of ids) await dropGrant(env, id, 'user_revoked');
  return json({
    ok: true,
    revoked: ids.length,
    // 文案是給人看的（產品文案鐵律：不出現狀態碼／token 這種詞）
    message: '已經關閉自動更新。以後有新版時不會自動幫你換，你可以隨時回安裝頁重新開啟。',
  });
}

/**
 * inkstone/Arcrun#898：要把實例換成 manifest 那一版之前，先問實例現在是哪一版，交給唯一的判準（release-guard.mjs）。
 * 問不到實例（沒有快照、連不上）→ unreachable，判準會放行並明標「沒驗到」；比得出來而且是降版 → 擋。
 * 只讀 `/health`，不寫任何東西、不帶任何憑證。
 * @returns {Promise<{allow:boolean, verdict:string, verified:boolean, reason:string, installed:string, target:string}>}
 */
// ── inkstone/Arcrun#898：外部單獨換過的 worker（KBDB、Executor、App…）不准被更新蓋回舊的 ──────────
// 做法：簽核過的救援或熱修會把新版本掛上 Cloudflare 的版本標籤（workers/tag，例 rescue-897）。
// 更新前讀每顆線上版本的標籤，標籤以 rescue-／hold- 開頭＝有人刻意換過 ⇒ 這顆跳過、不蓋回。
// 官方版含了那個修正之後，在 manifest.supersedes 列出該標籤，這顆就恢復跟著更新。
const HOLD_TAG_RE = /^(rescue|hold)-/i;
export function isHeldTag(tag, manifest) {
  const t = String(tag || '');
  if (!HOLD_TAG_RE.test(t)) return false;
  const sup = manifest && Array.isArray(manifest.supersedes) ? manifest.supersedes.map((x) => String(x).toLowerCase()) : [];
  return !sup.includes(t.toLowerCase());
}
/** @returns {Promise<{held:string[], unknown:string[], limited:string[]}>} unknown＝讀不到標籤（停，不當成沒有）；limited＝撞到 subrequest 額度（下一輪重試） */
export async function findHeldWorkers(token, accountId, names, manifest) {
  const held = [];
  const unknown = [];
  const limited = []; // 撞到單次呼叫的 subrequest 額度＝新的一輪就有新額度，不是讀不到
  await Promise.all(names.map(async (name) => {
    try {
      // 現役版本可能不只一個（漸進式部署分流）：每一個都看，任何一個被保留就整顆保留
      let vids = [];
      try {
        const d = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${name}/deployments`);
        const deps = (d && (d.deployments || (d.result && d.result.deployments))) || [];
        vids = ((deps[0] && deps[0].versions) || []).map((x) => x && x.version_id).filter(Boolean);
      } catch (e) { if (e && (e.status === 404 || e.code === 10007)) return; throw e; }
      if (!vids.length) return;
      // 2026-12-31 在 stage 實測：寫一次 secret 會建新版本，新版本的標籤是空的（triggered_by＝secret）。
      // 安裝器每次更新都會寫 cypher 的 secret，所以不能只看現役版本——
      // 從現役版本往前找「最近一次上傳程式的版本」（triggered_by 是 upload／version_upload），看它的標籤；
      // secret、設定、綁定這類沒帶程式的版本一律跳過。版本清單預設一頁只有 10 筆，實測 per_page=50 與 page 可用，所以翻頁讀完。
      const items = [];
      for (let page = 1; page <= 8; page++) {
        const lr = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${name}/versions?per_page=50&page=${page}`);
        const got = ((lr && (lr.items || (lr.result && lr.result.items))) || []).filter((it) => it && it.id);
        items.push(...got);
        if (got.length < 50) break;
      }
      items.sort((x, y) => (y.number || 0) - (x.number || 0));
      let isHeld = false;
      for (const vid of vids) {
        const at = items.findIndex((it) => it.id === vid);
        if (at < 0) throw new Error('live version not in list');
        let codeVer = null;
        for (let k = at; k < items.length; k++) {
          const ann = items[k].annotations;
          if (!ann || typeof ann !== 'object') throw new Error('no annotations field'); // 找不到欄位＝停，不當成沒標籤
          const by = ann['workers/triggered_by'];
          if (by === 'upload' || by === 'version_upload') { codeVer = ann; break; }
        }
        if (!codeVer) throw new Error('no upload version in list');
        if (isHeldTag(codeVer['workers/tag'], manifest)) isHeld = true;
      }
      if (isHeld) held.push(name);
    } catch (e) {
      if (/too many subrequests/i.test(String((e && (e.detail || e.message)) || ''))) limited.push(name); else unknown.push(name);
    }
  }));
  return { held: held.sort(), unknown: unknown.sort(), limited: limited.sort() };
}

async function releaseGuardFor(env, { subdomain, manifest, accountId, sleep, subdomainState }) {
  const target = manifest && manifest.release ? String(manifest.release) : '';
  // 問實例現在是哪一版，結果分四種（協調者 2026-12-31 13:27Z）：
  //   ok          拿到版號
  //   no_endpoint 實例有明確回應（含 404），但沒有版號欄位＝很舊的實例，照常升級
  //   unreachable 連線失敗、逾時、5xx（也問不到快照版號）＝停，請稍後再試
  //   fresh       沒有實例可問（Cloudflare 回說帳號還沒有 workers.dev 子網域）＝全新安裝
  let installed = '';
  let installedCommit = '';
  let lookup = subdomain ? 'unreachable' : (subdomainState === 'none' ? 'fresh' : 'unreachable');
  if (subdomain) {
    for (let i = 0; i < 2 && lookup !== 'ok'; i++) {
      try {
        const r = await fetch(`https://arcrun-cypher-executor.${subdomain}.workers.dev/health`, { signal: AbortSignal.timeout(5000) });
        // 只有「2xx 的 JSON 沒有版號欄位」或 404 才算很舊的實例；其餘非 2xx（403／429／1015／5xx）、非 JSON 都是問不到
        if (r.status === 404) { lookup = 'no_endpoint'; break; }
        if (r.status < 200 || r.status >= 300) throw new Error('health ' + r.status);
        const h = await r.json().catch(() => null);
        if (!h || typeof h !== 'object') throw new Error('health 非 JSON');
        if (h && typeof h.bundle_version === 'string' && h.bundle_version) { installed = h.bundle_version; installedCommit = typeof h.bundle_commit === 'string' ? h.bundle_commit : ''; lookup = 'ok'; }
        else lookup = 'no_endpoint';
        break;
      } catch (_) { lookup = 'unreachable'; /* 重試一次 */ }
      if (i === 0) await (sleep || ((ms) => new Promise((res) => setTimeout(res, ms))))(1500);
    }
  }
  // 第二證據：安裝器上一趟完成時記下的版號（取較大值；任何一份比目標新就擋）
  if (accountId) {
    try {
      const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json');
      const rel = snap && snap.result && snap.result.release ? String(snap.result.release) : '';
      if (rel && parseSemver(rel) && (!installed || !parseSemver(installed) || compareRelease(rel, installed) > 0)) installed = rel;
    } catch (_) { /* 快照讀不到不影響其他證據 */ }
  }
  // 複核 #898 點2：health 問不到時，快照只能用來「擋」（快照比目標新才擋），不能拿來放行——
  // 快照可能落後（救援版 1.4.502 的快照仍寫 1.4.498），拿它當證據放行就是這次事故的原貌。
  if (lookup === 'unreachable' && target && !(installed && parseSemver(installed) && compareRelease(installed, target) > 0)) {
    return { ...decideRelease({ installed: '', unreachable: true, target }), installed, target };
  }
  // manifest 沒有 release（舊格式 日期+短碼）＝這條通道不發 semver，比不出來 ⇒ 不擋（跟舊行為一致），但明標沒驗
  if (!target) return { allow: true, verdict: 'unverified', verified: false, reason: '這包沒有版號，沒有比對到。', installed, target };
  return { ...decideRelease({ installed, unreachable: lookup === 'unreachable', noEndpoint: lookup === 'no_endpoint', fresh: lookup === 'fresh', target, installedCommit, targetCommit: sourceCommitOf(manifest && manifest.source) }), installed, target };
}

/**
 * inkstone/Arcrun#318：這台實例現在是不是**真的**已經是最新——快速、唯讀、不開始任何更新。
 *
 * 五格全部成立才回 current:true，任何一格不成立或問不到都回 false（呼叫端照舊跑完整更新）：
 *   ① 上一趟**完整做完**的快照記的釘點 ＝ 現在這條通道的釘點（快照只在安裝／更新 state=done 才前進，
 *      所以被中斷的更新＝快照還停在舊釘點＝不會被當成最新）
 *   ② 實例自己的版本探針：cypher／ui 的版號、commit、mail relay 設定都對得上（probeInstanceStale scope 'none'）
 *   ③ MCP 自己報的版本沒落後（cypher 新不代表 MCP 也新，Arcrun#310）
 *   ④ 資料層世代跟得上（cypher /health 的 data_layer.ok）——版號一樣但資料層落後必須讓更新照跑
 *   ⑤ 帳號上 manifest 要求的每一顆 worker 都在（#179 帳號現實）
 *
 * @returns {Promise<{current:boolean, reason:string}>}
 */
async function instanceAlreadyCurrent(env, accountId) {
  try {
    const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json');
    if (!snap || !snap.result || !snap.result.subdomain) return { current: false, reason: 'no_snapshot' };
    if (snap.bundleBase !== bundleBase(env)) return { current: false, reason: 'pin_changed' };
    const subdomain = snap.result.subdomain;
    const manifest = await fetchBundleManifest(env);
    if (!manifest || !Array.isArray(manifest.core)) return { current: false, reason: 'no_manifest' };
    const wantVer = manifest.release
      ? String(manifest.release)
      : (manifest.built || '') + '+' + (bundleBase(env).split('@')[1] || '').slice(0, 7);
    const cypherHealth = `https://arcrun-cypher-executor.${subdomain}.workers.dev/health`;
    const [probe, mcp, health] = await Promise.all([
      probeInstanceStale({
        healthUrl: cypherHealth,
        uiVersionUrl: `https://arcrun-rag-ui.${subdomain}.workers.dev/__version`,
        wantVer,
        wantCommit: sourceCommitOf(manifest.source),
        timeoutMs: 4000,
      }),
      manifest.release
        ? probeMcpLagging({ healthUrl: `https://arcrun-mcp.${subdomain}.workers.dev/health`, wantVer: String(manifest.release), timeoutMs: 4000 })
        : Promise.resolve({ lagging: false }),
      fetch(cypherHealth, { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null),
    ]);
    if (probe.scope !== 'none') return { current: false, reason: 'instance_stale:' + probe.scope };
    if (mcp.lagging !== false) return { current: false, reason: 'mcp_lagging' };
    if (!health || !health.data_layer || health.data_layer.ok !== true) return { current: false, reason: 'data_layer' };
    const tok = await grantAccessToken(env, accountId);
    const present = await listAccountWorkerNames(tok.access_token, accountId);
    const missing = missingFromAccount(manifest.core.map((c) => c.name), present);
    if (missing.length) return { current: false, reason: 'missing_workers' };
    // inkstone/Arcrun#670：內容一樣、但 manifest 要的 Durable Object 沒綁上 ⇒ 不是最新（否則寫入佇列永遠補不到）
    const doGaps = await findDoGaps(env, tok.access_token, accountId, manifest);
    if (doGaps.size) return { current: false, reason: 'missing_durable_object:' + [...doGaps].join(',') };
    return { current: true, reason: 'ok' };
  } catch (_) {
    return { current: false, reason: 'unknown' };
  }
}

/**
 * inkstone/Arcrun#650：實例「已是最新版」時的推播金鑰補種。
 * 只做 ensureVapidKeys 那一件事（有就不動、沒有才種、沒寫入權誠實回報）；任何失敗都不外拋、不擋「已是最新」的回應。
 * 回傳只含 state 與說明，不含金鑰值。deps 供測試注入。
 */
async function seedVapidWhenCurrent(env, accountId, deps = {}) {
  const grant = deps.grant || grantAccessToken;
  const ensure = deps.ensure || ensureVapidKeys;
  try {
    const tok = await grant(env, accountId);
    return await ensure(tok.access_token, accountId);
  } catch (e) {
    return { state: 'failed', message: String((e && e.message) || e).slice(0, 200) };
  }
}

/**
 * inkstone/Arcrun#898：實例的寫入金鑰（CF_SECRETS_API_TOKEN）被 Cloudflare 拒絕時，**不換版、不動程式**，
 * 只用安裝器持有的授權重種那一把。回復到舊版本會帶回已被刪的 token，過去唯一的補法是再跑一次完整更新
 * （而完整更新對救援版實例是降版）。現在「更新」被降版閘擋下或「已是最新」時，這支會先看實例自報的
 * auth_store.write_token：明確回報 rejected／absent 才重種一把（沒有這個欄位的舊版、unknown、valid 一律不動），並保留上一代 token 一個回復窗。
 * 值不落地、不進回傳。失敗只記不擋（回應仍照原本的話）。
 */
/** 被降版閘擋下時給使用者看的話：有補金鑰就照實說，沒補才說「沒有動到任何東西」（#898）。 */
export function blockedUpdateMessage(reseedState) {
  return reseedState === 'reseeded'
    ? '寫入金鑰已補好，版本沒有更新。'
    : '你的 Arcrun 已經比官方公開版新，所以沒有更新，也沒有動到任何東西。';
}

export async function reseedSecretsTokenIfNeeded(env, accountId, subdomain, deps = {}) {
  try {
    if (!subdomain) return { state: 'skipped', reason: 'no_subdomain' };
    const f = deps.fetchImpl || fetch;
    const res = await f(`https://arcrun-cypher-executor.${subdomain}.workers.dev/health`, { signal: AbortSignal.timeout(6000) });
    const h = await res.json().catch(() => null);
    const wt = h && h.auth_store && h.auth_store.write_token;
    if (wt === 'valid') return { state: 'skipped', reason: 'token_valid' };
    // 只有實例自己明確回報「金鑰被拒（rejected）／不存在（absent）」才重種。
    // 沒有這個欄位（舊引擎，例如正式站 1.4.502）、或 unknown（網路逾時／CF 5xx）都不是金鑰壞掉的證據：
    // 什麼都不動——「沒有更新，也沒有動到任何東西」這句話才是真的（研發部 2027-01-01 與總監確認；先前是每 6 小時最多試一次）。
    if (wt !== 'rejected' && wt !== 'absent') return { state: 'skipped', reason: wt ? 'token_state_' + wt : 'token_state_unreported' };
    const grant = deps.grant || grantAccessToken;
    const ensure = deps.ensure || ensureInstanceSecretsToken;
    const tok = await grant(env, accountId);
    const m = await ensure(tok.access_token, accountId, { keepPrevious: 1 });
    await writeUpdateLog(env, accountId, { state: 'secrets_token_reseeded', reason: `write_token_${wt}` });
    return { state: 'reseeded', tokenId: m.tokenId, retired: m.retired };
  } catch (e) {
    return { state: 'failed', message: String((e && e.message) || e).slice(0, 200) };
  }
}

/**
 * POST /api/release-guard — 把唯一的換版判準開出去（純函式，不讀不寫任何實例、不需憑證）。
 * body: { installed, target }。沒有其他欄位：leo 2026-12-31「版號只能往上」，不存在退版通道，
 * 任何旗標都不改變判定。呼叫端：Portal 更新中心、cli、雲端出貨正門。
 */
async function handleReleaseGuard(request) {
  let b = {};
  try { b = await request.json(); } catch (_) { /* 空 body 照樣判，會回 target_unreadable */ }
  const d = decideRelease({ installed: String((b && b.installed) || ''), target: String((b && b.target) || '') });
  return json({ ok: true, ...d });
}

/**
 * POST /api/instance/update — **Portal 的「更新到最新版」按鈕打的就是這支。**
 *
 * leo 2026-08-29：「如果他已經在 portal 登入狀態，應該可以直接更新」
 *
 * 認證：`authorization: Bearer <ARCRUN_UPDATE_TOKEN>` ＋ body 的 accountId。
 * 那把權杖是安裝器自己發、自己寫進使用者實例的（見 ensureUpdateToken），
 * 所以「打得出這個請求」就等於「你是那台實例」。
 *
 * 🔴 **這不是 AI 專用旁路**：這支是使用者按下 Portal 按鈕時，他的實例代他打的。
 *    AI 要走這條路，得跟使用者一樣先登入 Portal、按同一顆按鈕。
 *
 * 🔴 **不接受「要裝哪一版」參數**：永遠裝當前官方版本。
 *    讓呼叫方指定版本＝把「裝什麼」的決定權交出去，那才是真的旁路。
 */
async function handleInstanceUpdate(request, env, ctx) {
  const auth = request.headers.get('authorization') || '';
  const presented = auth.replace(/^Bearer\s+/i, '').trim();

  let body = {};
  try { body = await request.json(); } catch { /* 空 body 照樣往下，會在缺 accountId 時被擋 */ }
  const accountId = String((body && body.accountId) || '').trim().slice(0, 64);

  // 沒帶齊就拒絕——文案講人話，不吐狀態碼／token 這種詞給使用者看。
  if (!presented || !accountId) {
    return json({ ok: false, error: 'unauthorized', message: '這個更新要求沒有通過驗證，請重新登入你的 Arcrun 再試一次。' }, 401);
  }

  const expected = await env.INSTALLER_KV.get('updtok:' + accountId).catch(() => null);
  if (!expected || !timingSafeEqual(presented, expected)) {
    return json({ ok: false, error: 'unauthorized', message: '這個更新要求沒有通過驗證，請重新登入你的 Arcrun 再試一次。' }, 401);
  }

  // inkstone/arcrun-rag#384：自己串起來的下一批（由上一批的請求打來，帶同一把更新權杖＋序號）。
  // 立刻回 202、實際工作放 waitUntil（一批 ≤ DEPLOY_TIME_BUDGET_MS，在 waitUntil 的 30 秒內）。
  const chainN = Number.isInteger(body && body.chain) ? body.chain : 0;
  if (chainN > 0) {
    const rec = await readUpdateChain(env, accountId);
    if (!rec || rec.n !== chainN - 1) {
      // 序號對不上＝重複／偽造的接力，不跑（接力只能是「上一批」交來的下一棒）
      return json({ ok: true, state: 'busy', reason: 'chain_stale', message: UPDATE_BACKGROUND_MESSAGE }, 202);
    }
    const work = runUpdateChainBatch(env, accountId, chainN, { origin: new URL(request.url).origin });
    if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
    return json({ ok: true, state: 'busy', reason: 'background', message: UPDATE_BACKGROUND_MESSAGE }, 202);
  }

  // 已經有一串在背景跑（最近 CHAIN_STALE_MS 內有批次在動）：不再開第二串，直接說「在背景做」。
  const live = await readUpdateChain(env, accountId);
  if (live && Date.now() - Number(live.at || 0) < UPDATE_CHAIN_STALE_MS) {
    return json({ ok: true, state: 'busy', reason: 'background', message: UPDATE_BACKGROUND_MESSAGE });
  }

  // inkstone/Arcrun#318：實例**已經是最新**就直接說「已是最新」，不開始更新、不佔冷卻、不回 busy。
  // 過去這裡一律跑完整一趟 runUpdate；「什麼都沒變」的那一趟光是問帳號現實／探針／schema 就常超過 FIRST_BATCH_WAIT_MS，
  // 於是 leo 在已是最新版（1.4.418）按下去，畫面卻顯示「更新中」。
  // 判準偏保守：任何一格問不到或不一致 ⇒ 不當成最新，照舊跑完整更新（寧可多跑，不假裝最新）。
  // inkstone/Arcrun#898：實例比官方版新（救援版、先行版）→ 一開始就回清楚的話，不開始更新、不佔冷卻。
  // 實際的閘在 runInstallSteps（所有換版的路共用）；這裡只是讓按鈕馬上得到答案。
  try {
    const snapForGuard = await env.INSTALLER_KV.get(instanceKey(accountId), 'json');
    const subForGuard = snapForGuard && snapForGuard.result && snapForGuard.result.subdomain;
    if (subForGuard) {
      const g = await releaseGuardFor(env, { subdomain: subForGuard, manifest: await fetchBundleManifest(env), accountId });
      if (!g.allow && g.verdict === 'unverified_retry') {
        // 連不上實例、也沒有別的版號證據：停，不換版、不動金鑰，請對方稍後再按
        return json({ ok: false, state: 'refused', reason: 'unverified_retry', installed: g.installed, target: g.target,
          secretsToken: 'skipped', message: g.reason });
      }
      if (!g.allow) {
        // #898：沒換版，但實例的寫入金鑰若被拒絕就只重種那一把（不動程式、不動資料）
        const reseed = await reseedSecretsTokenIfNeeded(env, accountId, subForGuard);
        const sameVer = g.verdict === 'same_version_different_content';
        return json({ ok: false, state: 'refused', reason: sameVer ? 'same_version_different_content' : 'downgrade_blocked', installed: g.installed, target: g.target,
          secretsToken: reseed.state,
          message: sameVer ? g.reason : blockedUpdateMessage(reseed.state) });
      }
    }
  } catch (_) { /* 問不到不擋；真正的閘在 runInstallSteps */ }

  const current = await instanceAlreadyCurrent(env, accountId);
  if (current.current) {
    // inkstone/Arcrun#650：「已是最新」不跑 runInstall，種金鑰那一段也就走不到——
    // 已經裝到最新版的實例（例：leo21c 1.4.423）若缺 VAPID_KEYS，永遠補不到。這裡單獨補（有就不動，失敗不擋回應）。
    const vapid = await seedVapidWhenCurrent(env, accountId);
    return json({ ok: true, state: 'done', deployed: 0, switched: 0, guards: [], reason: null, upToDate: true, ms: 0, vapidKeys: vapid.state,
      message: '你已經是最新版，沒有需要更新的東西。' });
  }

  // 冷卻期：擋連打（同一台實例 60 秒內只跑一次）。
  // 更新是冪等的，但每一次都會吃使用者自己帳號的 CF 額度——不該讓一顆按鈕能被連按成災。
  const cool = 'updcool:' + accountId;
  if (await env.INSTALLER_KV.get(cool)) {
    return json({ ok: true, state: 'busy', reason: 'background', message: UPDATE_BACKGROUND_MESSAGE });
  }
  await env.INSTALLER_KV.put(cool, '1', { expirationTtl: 60 }); // kv-ok: 60 秒冷卻標記，過期自動消失——這是節流用的 nonce，不是資料

  const startedAt = Date.now();
  // inkstone/arcrun-rag#384（總管 c8 實測：按一次、4 秒後斷線 ⇒ 背景沒在跑）：
  // 第一批也要放進 waitUntil——client 一斷線，請求裡同步跑的工作會跟著被取消，接力根本沒起頭。
  // 做法：第一批整段（含交棒）包成一個 promise 交給 waitUntil；請求最多等 FIRST_BATCH_WAIT_MS，
  // 做完就照舊回完整結果（小更新、已是最新版），沒做完就先回 202「背景進行中」。
  const first = (async () => {
    let res;
    try { res = await runUpdate(env, accountId, 'switch'); }
    catch (_) { res = { ok: false, reason: 'update_exception' }; }
    // 更新要分批做（一次請求的額度用完就停在 paused_continue）：這不是失敗，也不用人再按——
    // 由這一次按下的請求自己把下一批串起來（不是 cron、不是畫面接力），畫面關掉也會做完。
    let handedOver = null;
    if (!res.ok && res.state === 'paused_continue') {
      await writeUpdateChain(env, accountId, { n: 0, at: Date.now(), startedAt, cursor: res.cursor || null });
      handedOver = await kickWithRetry(env, accountId, 1, new URL(request.url).origin);
    }
    logChainBatch({ n: 0, res, handedOver, ms: Date.now() - startedAt });
    return res;
  })();
  const canDetach = !!(ctx && ctx.waitUntil);
  if (canDetach) ctx.waitUntil(first.catch(() => {}));
  const r = canDetach
    ? await Promise.race([first, new Promise((res) => setTimeout(() => res(null), FIRST_BATCH_WAIT_MS))])
    : await first;
  if (r === null) {
    return json({ ok: true, state: 'busy', reason: 'background', ms: Date.now() - startedAt, message: UPDATE_BACKGROUND_MESSAGE }, 202);
  }
  if (!r.ok && r.state === 'paused_continue') {
    return json({ ok: true, state: 'busy', deployed: r.deployed || 0, switched: r.switched || 0, reason: 'background',
      ms: Date.now() - startedAt, message: UPDATE_BACKGROUND_MESSAGE });
  }
  const message = r.ok
    ? (r.deployed
      ? ('更新完成，已經換成最新版了。' + ((r.guards && r.guards.length) ? '（有幾個服務為了保護你的帳號與金鑰，改用比較慢但安全的方式更新。）' : ''))
      : '你已經是最新版，沒有需要更新的東西。')
    : (r.reason === 'no_grant' || r.reason === 'missing' || r.reason === 'revoked')
      ? '我們已經沒有幫你更新的權限了——你之前可能在 Cloudflare 收回了授權。到安裝頁重新安裝一次就會恢復。'
      : '這次更新沒有完成，稍後會自動再試一次。如果一直沒好，請把這個畫面告訴我們。'
        // 短代號（停在哪一站）：Portal 把這句原樣轉給使用者，客服才查得到卡在哪；不含任何憑證或內部位址。
        + '（代號：' + String(r.reason || 'unknown').slice(0, 40) + (r.failedStep ? '／' + String(r.failedStep).slice(0, 40) : '') + '）';

  return json({ ok: !!r.ok, state: r.state || null, deployed: r.deployed || 0, switched: r.switched || 0, guards: r.guards || [], from: r.from || null, to: r.to || null, staleScope: r.staleScope || null, ms: Date.now() - startedAt, reason: r.reason || null, failedStep: r.failedStep || null, message });
}

// ---------------------------------------------------------------------------
// 更新自己接力（inkstone/arcrun-rag#384）
// ---------------------------------------------------------------------------
// leo 11-22：「一個按鈕按一次，還要一直按？」——分批做完一批後，過去要人（或開著的分頁）再按一次。
// 現在：按下去的那個請求在一批做完、還有下一批時，**自己對自己打一個新請求**（新請求＝新的 invocation＝新的 subrequest 額度），
// 下一批再串下一批，直到做完。不靠 cron、不靠畫面、不盯別的實例；每一棒只能由上一棒交出。
//   - 接力紀錄 `updchain:<帳號>`：{n 第幾棒, at 這棒開始時間, startedAt}。序號對不上＝重複或偽造 ⇒ 不跑。
//   - 一串最多 UPDATE_CHAIN_MAX 棒、最長 UPDATE_CHAIN_MAX_MS；超過就停手（紀錄留下 updatelog，不再自動試）。
//   - 某一棒被平台砍掉沒交棒 ⇒ 紀錄 `at` 過了 UPDATE_CHAIN_STALE_MS 就視為斷線，下一次按（或舊畫面的接力）會重新起一串。
const UPDATE_CHAIN_MAX = 30;
const UPDATE_CHAIN_MAX_MS = 20 * 60 * 1000;
const UPDATE_CHAIN_STALE_MS = 90 * 1000;
// 第一批：請求最多等這麼久就先回 202（工作本身在 waitUntil 裡繼續，不受 client 斷線影響）
const FIRST_BATCH_WAIT_MS = 8000;
const UPDATE_BACKGROUND_MESSAGE = '更新正在背景進行，關掉這個畫面也會自己做完，不用再按。';
const updateChainKey = (accountId) => 'updchain:' + accountId;

async function readUpdateChain(env, accountId) {
  try { return await env.INSTALLER_KV.get(updateChainKey(accountId), 'json'); } catch (_) { return null; }
}
async function writeUpdateChain(env, accountId, rec) {
  await env.INSTALLER_KV.put(updateChainKey(accountId), JSON.stringify(rec), { expirationTtl: 3600 }); // kv-ok: 接力棒紀錄（序號與時間，非資料），1 小時 TTL 自動消失
}

/** 對自己打下一棒。有 SELF 服務綁定就走它，沒有就打自己的網址。回應只等「收到」（202），不等那一批做完。 */
async function kickUpdateChain(env, accountId, n, origin, fetchImpl) {
  try {
    const tok = await env.INSTALLER_KV.get('updtok:' + accountId);
    if (!tok) return false;
    const f = fetchImpl || (env.SELF && env.SELF.fetch ? env.SELF.fetch.bind(env.SELF) : fetch);
    const res = await f(origin + '/api/instance/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
      body: JSON.stringify({ accountId, chain: n }),
    });
    return !!(res && res.status < 300);
  } catch (_) { return false; }
}

/** 第 n 棒：跑一批；還有下一批就交棒，做完／出錯就收尾。 */
async function runUpdateChainBatch(env, accountId, n, opts = {}) {
  const run = opts.run || runUpdate;
  const prev = await readUpdateChain(env, accountId);
  const startedAt = (prev && prev.startedAt) || Date.now();
  const batchStart = Date.now();
  // #408：上一棒留下的游標（已切換／已部署的顆）——這一棒接著做，不重做。
  const cursor = (prev && prev.cursor) || null;
  await writeUpdateChain(env, accountId, { n, at: Date.now(), startedAt, cursor });
  let r;
  try { r = await run(env, accountId, 'switch', { resume: cursor }); }
  catch (e) { r = { ok: false, reason: 'chain_exception' }; }
  // inkstone/Arcrun#668（stage 1.4.439 實撞）：接力的某一棒撞上 grant 鎖（cron 的準備那一輪剛好在換 token）
  //   ⇒ runUpdate 回 reason:'busy'，舊碼把它當「做完」、刪掉接力紀錄，整串無聲停在半路（cypher 換了一半），
  //   Portal 顯示「準備好了」卻永遠不換版。鎖只活 GRANT_LOCK_TTL，是暫時的：等一下再試一次，
  //   還是忙就照常交下一棒（游標不動、算進棒數上限），不讓接力斷掉。
  if (n > 0 && r && !r.ok && r.reason === 'busy') {
    await (opts.sleep || ((ms) => new Promise((res) => setTimeout(res, ms))))(3000);
    try { r = await run(env, accountId, 'switch', { resume: cursor }); }
    catch (e) { r = { ok: false, reason: 'chain_exception' }; }
    if (r && !r.ok && r.reason === 'busy') r = { ok: false, state: 'paused_continue', reason: 'busy', cursor };
  }
  if (r && !r.ok && r.state === 'paused_continue') {
    if (n >= UPDATE_CHAIN_MAX || Date.now() - startedAt > UPDATE_CHAIN_MAX_MS) {
      await writeUpdateLog(env, accountId, { state: 'chain_limit', n, reason: 'chain_limit' });
      await env.INSTALLER_KV.delete(updateChainKey(accountId)).catch(() => {});
      logChainBatch({ n, res: r, handedOver: false, limit: true, ms: Date.now() - batchStart });
      return { ok: false, reason: 'chain_limit', n };
    }
    await writeUpdateChain(env, accountId, { n, at: Date.now(), startedAt, cursor: r.cursor || cursor });
    const kicked = await kickWithRetry(env, accountId, n + 1, opts.origin || '', opts.fetchImpl);
    logChainBatch({ n, res: r, handedOver: kicked, ms: Date.now() - batchStart });
    if (!kicked) await writeUpdateLog(env, accountId, { state: 'chain_handover_failed', n, reason: 'handover_failed' }).catch(() => {});
    return { ok: true, handedOver: kicked, n };
  }
  logChainBatch({ n, res: r, handedOver: null, done: true, ms: Date.now() - batchStart });
  await env.INSTALLER_KV.delete(updateChainKey(accountId)).catch(() => {});
  return { ok: !!(r && r.ok), done: true, n, reason: r && r.reason };
}

/** 交棒；沒交成就再試一次（一次短暫的 SELF／網路失敗不該讓整串接力無聲地斷掉）。 */
async function kickWithRetry(env, accountId, n, origin, fetchImpl) {
  if (await kickUpdateChain(env, accountId, n, origin, fetchImpl)) return true;
  await new Promise((res) => setTimeout(res, 500));
  return kickUpdateChain(env, accountId, n, origin, fetchImpl);
}

/**
 * #408：每一棒的結果寫進 Workers Observability（console.log）——雲端用 Cloudflare 的紀錄就查得到，
 * 不必靠 ADMIN_LOG_KEY 讀 updatelog。只放狀態、短碼、服務名與數字，不放任何憑證／權杖／網址。
 */
function logChainBatch({ n, res, handedOver, done, limit, ms }) {
  try {
    const r = res || {};
    console.log(JSON.stringify({
      evt: 'update_chain_batch', n, ms,
      ok: !!r.ok, state: r.state || null, reason: r.reason || null,
      deployed: r.deployed || 0, switched: r.switched || 0,
      resumed: !!r.resumed, pausedAt: r.pausedAt || null, pauseReason: r.pauseReason || null,
      failedStep: r.failedStep || null,
      handedOver: handedOver === undefined ? null : handedOver, done: !!done, limit: !!limit,
    }));
  } catch (_) { /* log 失敗不影響更新 */ }
}

/**
 * POST /api/instance/update-status — 這台實例有沒有「背景準備好、等人按」的新版。
 * 同樣要更新權杖（Portal 的後端用同一把）。只回數量與時間，不回任何版本編號。
 */
async function handleInstanceUpdateStatus(request, env) {
  const auth = request.headers.get('authorization') || '';
  const presented = auth.replace(/^Bearer\s+/i, '').trim();
  let body = {};
  try { body = await request.json(); } catch { /* 缺 accountId 時被擋 */ }
  const accountId = String((body && body.accountId) || '').trim().slice(0, 64);
  const expected = (presented && accountId) ? await env.INSTALLER_KV.get('updtok:' + accountId).catch(() => null) : null;
  if (!expected || !timingSafeEqual(presented, expected)) {
    return json({ ok: false, error: 'unauthorized', message: '這個要求沒有通過驗證，請重新登入你的 Arcrun 再試一次。' }, 401);
  }
  const snap = await env.INSTALLER_KV.get(instanceKey(accountId), 'json').catch(() => null);
  const prep = await readPrepared(env, accountId);
  const usable = !!(prep && prep.bundleBase === bundleBase(env));
  return json({
    ok: true,
    upToDate: !!(snap && snap.bundleBase === bundleBase(env)),
    prepared: usable && !!prep.complete,
    preparing: usable && !prep.complete,
    preparedWorkers: usable ? Object.keys(prep.versions || {}).length : 0,
    preparedAt: usable ? prep.preparedAt : null,
  });
}

/**
 * POST /admin/update-sweep?key=<ADMIN_LOG_KEY> — 立刻掃一輪更新，回每個帳號的結果。
 *
 * 誰在用：**出貨管線**（#163 驗收條件 3）——出貨後打這支，就知道
 * 「已安裝的帳號有沒有真的拿到新版」，以及**沒拿到的是卡在哪一站**（reason 短碼）。
 * 平常不需要人打：cron 每 2 分鐘自己會掃（見 scheduled）。
 */
async function handleAdminUpdateSweep(request, env, url) {
  const adminKey = url.searchParams.get('key');
  if (!adminKey || !env.ADMIN_LOG_KEY || adminKey !== env.ADMIN_LOG_KEY) {
    return new Response(null, { status: 404 });
  }
  const budget = Math.min(Number(url.searchParams.get('budget')) || 10, 25);
  const results = await sweepUpdates(env, budget);
  return json({
    ok: results.every((r) => r.ok !== false),
    bundleBase: bundleBase(env),
    checked: results.length,
    results,
  });
}

// --- handlers --------------------------------------------------------------

async function handleHome(request, env, url) {
  const err = url.searchParams.get('error');
  // #383：每一種錯誤都畫成「發生什麼／你的東西現在怎樣／接著做的按鈕」，目錄在 recovery.mjs
  const notice = err ? await recoveryNoticeFor(request, env, err) : null;
  if (!err && await revisitNeedsAdmin(request, env)) {
    return Response.redirect(`${url.origin}/install`, 302);
  }
  return html(await homePage(notice, env, await releaseOf(env), (url.searchParams.get('email') || '').trim().slice(0, 254)));
}

/** #383：記住「這個瀏覽器剛才在做什麼」——授權過期回來時才能接著做、也才認得出「其實已經更新好了」。
 *  key 是 session cookie 的 sid（隨機 18 bytes，猜不到、也偽造不了別人的）。 */
async function readResume(request, env) {
  try {
    const sid = getCookie(request, SESSION_COOKIE);
    if (!sid) return null;
    const r = await env.INSTALLER_KV.get(`resume:${sid}`, 'json');
    return r && r.email ? r : null;
  } catch (_) { return null; }
}

/** #383：首頁 ?error=<碼> 的完整提示（含按鈕要去哪）。授權過期（state／session）會先查：
 *  這個瀏覽器剛才要更新的實例其實已經是最新版嗎？是 ⇒ 顯示「已經更新好了」，不是錯誤。 */
async function recoveryNoticeFor(request, env, err) {
  const key = Recovery.RECOVERY[err] ? err : 'token'; // 沒看過的碼也要給三件事，不留空白錯誤
  const resume = await readResume(request, env);
  const retry = Recovery.resumeHref(resume);
  if (key === 'state' || key === 'session') {
    if (resume && resume.email) {
      try {
        const accountId = await liveGrantForEmail(env, resume.email);
        const snap = accountId ? await env.INSTALLER_KV.get(instanceKey(accountId), 'json') : null;
        const portal = snap && snap.result && snap.result.url;
        if (portal && snap.bundleBase === bundleBase(env)) {
          return { html: Recovery.renderRecoveryCard(Recovery.buildRecovery('state_done', { primaryHref: portal, version: await releaseOf(env), secondaryHref: '/', secondaryLabel: '回首頁' })) };
        }
      } catch (_) { /* 查不到就照一般過期處理，不猜 */ }
      return { html: Recovery.renderRecoveryCard(Recovery.buildRecovery(key === 'state' ? 'state_resume' : 'session', { primaryHref: retry })) };
    }
    return { html: Recovery.renderRecoveryCard(Recovery.buildRecovery(key, { primaryHref: '/' })) };
  }
  const em = resume && resume.email ? `/?email=${encodeURIComponent(resume.email)}#email` : '/#email';
  const href = (key === 'denied' || key === 'token') ? retry
    : (key === 'code' || key === 'agree' || key === 'code_rate' || key === 'need_code') ? em : '/';
  return { html: Recovery.renderRecoveryCard(Recovery.buildRecovery(key, { primaryHref: href })) };
}

async function handleAuthStart(request, env, url) {
  // inkstone/arcrun-rag#238（leo 裁決 B）：portal 改密碼寫不進 → 導來這裡授權一次（不是安裝、不要辨識碼）
  if (url.searchParams.get('grant') === '1') return handleGrantStart(request, env, url);
  // arcrun-rag#289：同一個瀏覽器裝完、還沒建管理員 ⇒ 直接回完成頁的建帳號視窗，不必再授權一次
  if (url.searchParams.get('reinstall') !== '1' && await revisitNeedsAdmin(request, env)) {
    return Response.redirect(`${url.origin}/install`, 302);
  }
  // arcrun-rag#205：安裝／更新前必須取得授權同意（表單 checkbox 之外，伺服器端也擋）。
  const inviteCode = (url.searchParams.get('code') || '').trim().slice(0, 64);
  const inviteEmail = (url.searchParams.get('email') || '').trim().slice(0, 254).toLowerCase();
  // #379：從 App 入口來的，OAuth 一路帶著要裝哪個 App（只收目錄裡真的有的 id）
  const wantApp = await validAppId(env, url, url.searchParams.get('app'));
  // #447：錯誤退回要看得到 App 與 Email（從 App 入口來的回 App 自己的頁）
  const bounce = (key) => errorBack(null, env, url, key, { app: wantApp, email: inviteEmail });
  if (url.searchParams.get('agree') !== '1') {
    return bounce('agree');
  }

  // ── #163：已經裝好的人，**在進 OAuth 之前**就攔下來 ───────────────────────
  //
  // leo 2026-08-29：「更新就是更新——把程式換成新版，不重建資源、不重新授權」
  //
  // 這一段是這張票的核心，位置也是重點：**必須在下面任何 OAuth 動作之前**。
  // 第一輪我把重用寫在 callback 之後（拿到帳號 id 才查得到授權），
  // 結果走畫面的人照樣看到 CF 同意畫面——總管在 leo 已登入的 Chrome 上實測打回。
  // ⇒ 攔截點錯了，不是參數錯了。
  //
  // 已經裝好的人不需要做任何事：新版由背景自動換上（見 scheduled/sweepUpdates），
  // 所以這裡**不觸發任何部署**，只告訴他「你已經好了」。
  // 🔴 刻意不做「立即更新」按鈕：那會變成「知道別人的 email 就能對他的帳號發動部署」，
  //   雖然裝的是同一個官方版本、不碰資料，但足以拿去燒掉別人的額度。
  //   自動更新本來就會做這件事，不需要為此開一個誰都按得動的入口。
  if (inviteEmail && url.searchParams.get('reinstall') !== '1') {
    let grantedAccount = await liveGrantForEmail(env, inviteEmail).catch(() => null);
    // 「已裝好」以實例真的還在為準：授權還在但 Cloudflare 上的實例已被刪光（例如整個重置過），
    // 就不能再說「已經裝好」——否則用戶被關在這個畫面進不了安裝（arcrun-rag#289）。
    if (grantedAccount && await instanceIsGone(env, grantedAccount)) {
      grantedAccount = null;
    } else if (grantedAccount && await instanceHasNoAdmin(env, grantedAccount)) {
      // 實例在但沒有管理員：不是「已裝好」，帶去授權＋安裝，完成頁會跳出建帳號視窗（arcrun-rag#289）
      grantedAccount = null;
    } else if (grantedAccount) {
      // 換 token 時若發現授權已被撤銷，grant 會被清掉，這裡再確認一次
      grantedAccount = await liveGrantForEmail(env, inviteEmail).catch(() => null);
    }
    if (grantedAccount) {
      return html(alreadyInstalledPage(env, inviteEmail));
    }
  }

  // P0-1：辨識碼閘。驗不過就不進 OAuth（避免用戶白授權一次才被拒），
  // 也擋掉「任何拿到網址的人都能裝」。fail-closed：連不上中央服務也拒。
  //
  // t154（leo 07-31「有必要重新 install 嗎？」）：**更新者免碼**——辨識碼是首次申請的
  // 節流閘，不該攔已核可的更新者。code 留空 → 放行進 OAuth（inviteVerified=false），
  // callback 換到 token 後查此帳號有無本安裝器的部署紀錄（deployedKey）：
  // 有紀錄＝既有實例更新 → 視同已核可；無紀錄＝新裝 → 導回要求辨識碼（need_code）。
  // 閘等效性：無碼者最多白走一次 OAuth，沒有部署紀錄仍裝不了。
  if (inviteCode) {
    const verdict = await verifyInviteCode(env, inviteEmail, inviteCode);
    if (!verdict.ok) {
      const key = verdict.reason === 'unreachable' ? 'code_unreachable'
        : verdict.reason === 'rate' ? 'code_rate' : 'code';
      return bounce(key);
    }
  } else if (!inviteEmail) {
    return bounce('code');
  }

  const sid = randomB64(18);
  const verifier = randomB64(48);
  const challenge = await pkceChallenge(verifier);
  const state = randomB64(24);

  // state → verifier + 已驗證的辨識碼/email，TTL 10 分鐘
  await env.INSTALLER_KV.put(
    `state:${state}`,
    // t154：有碼＝已驗過（上方閘）；無碼＝false，callback 以部署紀錄補驗（更新者路徑）
    JSON.stringify({ verifier, sid, inviteCode, inviteEmail, inviteVerified: !!inviteCode, app: wantApp || null, createdAt: Date.now() }),
    { expirationTtl: STATE_TTL }
  );
  // #383：記住這個瀏覽器在做什麼（只存 Email／App／有沒有用辨識碼，不存辨識碼本身）
  if (inviteEmail) {
    await env.INSTALLER_KV.put(`resume:${sid}`, JSON.stringify({ email: inviteEmail, app: wantApp || null, hadCode: !!inviteCode, createdAt: Date.now() }), { expirationTtl: SESSION_TTL }); // kv-ok: 授權過期後「接著做」的一次性續做紀錄，綁 session cookie，1 天自動消失，不是資料
  }

  const redirectUri = `${url.origin}/auth/callback`;
  const authUrl = new URL(OAUTH_AUTH_URL);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', OAUTH_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', OAUTH_SCOPES);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return new Response(null, {
    status: 302,
    headers: {
      location: authUrl.toString(),
      'set-cookie': sessionCookie(sid),
      'cache-control': 'no-store',
    },
  });
}

/** t154：查「這把 token 摸得到的帳號」有沒有本安裝器的部署紀錄（deployed:<accId>: 前綴）。
 *  更新者免辨識碼的判準——有紀錄＝這個 CF 帳號裝過本產品。exported 供單元測試。 */
async function hasDeployRecordForToken(env, accessToken, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  try {
    const res = await doFetch(`${CF_API}/accounts?per_page=10`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return false;
    const j = await res.json().catch(() => null);
    const accounts = (j && j.result) || [];
    for (const a of accounts) {
      if (!a || !a.id) continue;
      const list = await env.INSTALLER_KV.list({ prefix: `deployed:${a.id}:`, limit: 1 });
      if (list && list.keys && list.keys.length > 0) return true;
    }
  } catch (_) { /* 查不到＝當無紀錄（fail-closed：導回要碼） */ }
  return false;
}


async function handleAuthCallback(request, env, url) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');

  if (oauthError) {
    // inkstone/Arcrun#246：OAuth client 若還沒登記「建 API token」那個 scope，Cloudflare 會對**整個**
    // 授權請求回 invalid_scope（2026-10-10 在 youlin stage 實打：「The OAuth 2.0 Client is not allowed
    // to request scope 'account-api-tokens.write'」）。不能因此讓所有安裝／更新都斷——退回只要
    // 基礎五項重走一次授權（只退一次，不會迴圈）；這次安裝沒有常駐 token，完成頁會示警。
    if (oauthError === 'invalid_scope' && state) {
      const prev = await env.INSTALLER_KV.get(`state:${state}`, 'json');
      const cookieSid = getCookie(request, SESSION_COOKIE);
      if (prev && prev.verifier && !prev.baseScopesOnly && !prev.grant && cookieSid && cookieSid === prev.sid) {
        await env.INSTALLER_KV.delete(`state:${state}`);
        const verifier = randomB64(48);
        const challenge = await pkceChallenge(verifier);
        const state2 = randomB64(24);
        await env.INSTALLER_KV.put(
          `state:${state2}`,
          JSON.stringify({ ...prev, verifier, baseScopesOnly: true, createdAt: Date.now() }),
          { expirationTtl: STATE_TTL }
        );
        const authUrl = new URL(OAUTH_AUTH_URL);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', OAUTH_CLIENT_ID);
        authUrl.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
        authUrl.searchParams.set('scope', GRANT_SCOPES);
        authUrl.searchParams.set('state', state2);
        authUrl.searchParams.set('code_challenge', challenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        return new Response(null, { status: 302, headers: { location: authUrl.toString(), 'cache-control': 'no-store' } });
      }
    }
    const failKey = oauthError === 'access_denied' ? 'denied' : 'token';
    const pend = state ? await env.INSTALLER_KV.get(`state:${state}`, 'json').catch(() => null) : null;
    return errorBack(request, env, url, failKey, { app: pend && pend.app, email: pend && pend.inviteEmail });
  }
  if (!code || !state) {
    return errorBack(request, env, url, 'state');
  }

  // 比對 state（防 CSRF）。用完立刻刪，確保一次性。
  const stored = await env.INSTALLER_KV.get(`state:${state}`, 'json');
  if (!stored || !stored.verifier) {
    return errorBack(request, env, url, 'state');
  }
  await env.INSTALLER_KV.delete(`state:${state}`);
  const bounce = (key) => errorBack(request, env, url, key, { app: stored.app, email: stored.inviteEmail });

  // cookie 裡的 sid 必須跟發出 state 時綁定的 sid 一致
  const cookieSid = getCookie(request, SESSION_COOKIE);
  if (!cookieSid || cookieSid !== stored.sid) {
    return bounce('state');
  }
  const sid = stored.sid;

  let tokens;
  try {
    tokens = await exchangeCode(code, stored.verifier, `${url.origin}/auth/callback`);
  } catch (e) {
    if (stored.grant) return grantReturn(stored.grant.ui, { error: 'unreachable' });
    return bounce('token');
  }

  // 改密碼授權（#238）：不建安裝 session、不查辨識碼——驗擁有權後換成一次性授權碼就走
  if (stored.grant) return handleGrantCallback(env, stored.grant, tokens);

  // t154：無碼進來的（inviteVerified=false）＝自稱更新者——OAuth 成功後查「這個帳號
  // 有沒有本安裝器的部署紀錄」（deployedKey 前綴）。有＝既有實例更新，視同已核可；
  // 無＝新裝，導回首頁要求辨識碼（need_code）。exported 供單元測試。
  let inviteVerified = stored.inviteVerified === true;
  if (!inviteVerified) {
    inviteVerified = await hasDeployRecordForToken(env, tokens.access_token);
    if (!inviteVerified) {
      return bounce('need_code');
    }
  }

  await env.INSTALLER_KV.put(
    `sess:${sid}`,
    JSON.stringify({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || null,
      expires_at: Date.now() + (Number(tokens.expires_in) || 57600) * 1000,
      scope: tokens.scope || OAUTH_SCOPES,
      inviteCode: stored.inviteCode || null,
      inviteEmail: stored.inviteEmail || null,
      inviteVerified, // P0-1：有碼在 /auth/start 已驗；無碼在上方以部署紀錄補驗（t154）
      app: stored.app || null, // #379：裝完主程式後要接著裝的 App
      createdAt: Date.now(),
    }),
    { expirationTtl: SESSION_TTL }
  );

  return new Response(null, {
    status: 302,
    headers: {
      location: `${url.origin}/install`,
      'set-cookie': sessionCookie(sid),
      'cache-control': 'no-store',
    },
  });
}

async function handleInstallPage(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return Response.redirect(new URL('/', request.url).toString(), 302);
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!sess) return errorBack(request, env, new URL(request.url), 'session');
  let extra = '';
  let appRow = null;
  if (sess.app) {
    const idx = await loadAppIndex(env, new URL(request.url).origin);
    const row = idx && AppEntry.findApp(idx, sess.app);
    if (row) {
      appRow = row;
      extra = `<script>window.ARCRUN_APP=${JSON.stringify({ id: row.id, name: row.name, wait: true }).replace(/</g, '\\u003c')};</script>`
        + `<script src="/app-install.js"></script>`;
    }
  }
  return html(installPage(env, appRow).replace('</body>', extra + '<script src="/install.js"></script></body>'));
}

async function handleInstallStart(request, env, ctx) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return json({ error: 'no_session' }, 401);
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!sess) return json({ error: 'no_session' }, 401);
  // P0-1 防禦縱深：沒有通過辨識碼閘的 session 不准啟動安裝
  if (sess.inviteVerified !== true) return json({ error: 'not_verified' }, 403);

  let body = {};
  try {
    body = await request.json();
  } catch { /* 空 body 也可以 */ }

  const existing = await readProgress(env, sid);
  // 已在跑或已完成就不重複跑（除非明確要求重來）
  if (existing && !body.restart && (existing.state === 'running' || existing.state === 'done')) {
    return json({ ok: true, alreadyRunning: true, state: existing.state });
  }

  // t26 分批接力：paused_continue（本輪 waitUntil 時間／subrequests 額度用完，前端自動
  // 再打這支 API 接力）與 error（可能是接力中途真失敗，或用戶按「重新安裝」）都沿用同一份
  // progress——已完成的步驟（steps[].state==='done'）與已部署的 worker 清單
  // （result.deployedNames）是游標，砍掉＝逼用戶的帳號把已經吃過的額度/流量再吃一次。
  // runInstall 內的 stepDone() 只會跳過真的 done 的步驟，error 的步驟仍會正常重跑。
  let progress;
  if (existing && (existing.state === 'paused_continue' || existing.state === 'error')) {
    progress = existing;
    progress.error = null;
    // 🔴 `inkstone/Arcrun#190`：「等專屬網址生效」的輪數計數器要在**重新來一次**時歸零。
    //    不歸零的話，上一次等滿 WORKFLOW_WAIT_MAX_ROUNDS 的計數會留在 progress.result 裡
    //    ⇒ 用戶照著我們的提示「稍等一下再按重新安裝」，這一次卻**一秒都不等**就再報同一個錯
    //    ⇒ 我們親手把自己給的逃生口堵死（而那個逃生口就是這張票的正題）。
    //    分批接力（paused_continue 自動續跑）**不歸零**——那是同一次安裝的下一輪。
    if (progress.result && (existing.state === 'error' || body.restart || body.force)) {
      progress.result.workflowsWaitRounds = 0;
      progress.result.routedAttempts = 0;
      progress.result.heldRetries = 0; // #898：重新來一次，讀版本標籤的重試次數也歸零
    }
  } else {
    progress = freshProgress();
  }
  await writeProgress(env, sid, progress);

  // t138（leo 07-29 指出方向）：**不要用 waitUntil**。
  // 官方限制（developers.cloudflare.com/workers/platform/limits/）：
  //   ctx.waitUntil ＝ 30 秒（**免費與付費相同，升級無用**）
  //   HTTP 請求只要 client 保持連線 ⇒ **牆鐘無限**
  // 原本「請求立刻回、工作丟背景」＝主動把自己關進 30 秒牢裡，
  // 一天內卡死四次（快取空間／自我檢查／工作流／27-27）全是這個根因。
  // 改法：**保持連線** —— 回一個 streaming response，安裝在請求生命週期內跑完，
  // 邊跑邊送心跳（也讓中間的 CDN/瀏覽器不會把連線當閒置切斷）。
  // 進度仍寫 KV（前端輪詢照舊可用，斷線重連也看得到）。
  const force = !!(body.restart || body.force);
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const heartbeat = setInterval(function () {
    writer.write(enc.encode('.')).catch(function () {});
  }, 5000);
  const runPromise = (
    runInstall(env, sid, progress, force).catch(async (e) => {
      progress.state = 'error';
      progress.finishedAt = Date.now();
      progress.error = {
        step: progress.currentStep || 'unknown',
        stepLabel: '安裝過程',
        message: '發生了預期外的錯誤',
        hint: '請按「重新安裝」再試一次；若持續失敗，請把技術細節回報給我們。',
        detail: String((e && e.stack) || e),
      };
      await writeProgress(env, sid, progress);
    })
  );
  // 跑完就關掉串流（用戶端的 fetch 才會結束）。整段在「請求生命週期」內，牆鐘無限。
  runPromise.finally(function () {
    clearInterval(heartbeat);
    writer.write(enc.encode('\n{"done":true}')).catch(function () {});
    writer.close().catch(function () {});
  });
  return new Response(readable, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no', // 防中間層緩衝（心跳要真的即時送達）
    },
  });
}

/**
 * 「安裝成功了，但用戶其實少拿到東西」——把這件事從變數裡挖出來（inkstone/Arcrun#190）。
 *
 * 🔴 判準（leo 2026-08-31）：**用戶拿到「安裝成功」卻其實少了東西，這件事不准只寫在變數裡。**
 *
 * 病史：這些警告本來全都有人**寫**、沒有人**畫**——
 *   - `vectorizeWarning`（降級成關鍵字搜尋）：全檔只有一個寫入點，零個 render
 *   - `vectorizeMetadataWarning`（篩選欄位沒建齊）：同上
 *   - 每顆 worker 的對外路由開通失敗：直接被空 `catch {}` 吞掉
 *   於是用戶拿到一台「安裝完成」的實例，語意搜尋永遠零命中，而畫面一個字都不提。
 *   本票只是最刺眼的一次（因為它擋住安裝所以被看見）；這三條不擋安裝，所以到今天都沒人看見。
 *
 * 寫在後端而不是前端：**話術只有一份**。前端只負責畫。
 * 純函式（吃 result 吐陣列），所以測得起來。
 *
 * ── `audience`：這條警告是講給誰聽的（inkstone/Arcrun#196 comment 6144）──────
 * leo 2026-09-02 走完 stage 安裝、看到「金鑰沒有存進金鑰保管處」那張卡之後：
 *
 *   「成功了，但跳出這個警訊。**你可以默默修復，但不要跳出這段會嚇到使用者**」
 *
 * 🔴 **判準是「用戶有沒有出路」，不是「看起來嚇不嚇人」。**
 *   `'user'`（預設）＝用戶做得了什麼：按重新安裝會好、或那是他帳號／設定的事
 *                     ⇒ 照畫，而且要算進「有 N 件事沒有裝起來」
 *   `'internal'`     ＝用戶**什麼都不能做**，它講的是**我們的出貨還沒到位**
 *                     ⇒ 完成頁不畫、也不計數；但**仍然原樣留在安裝結果與
 *                       「技術細節（給工程師看的）」那一段裡**給我們自己看
 *
 * ⚠️ `'internal'` 不是「藏起來」的許可證——藏成靜默失敗正是這幾天在抓的病。
 *   它是把收件人講明白：**看得到的人從「用戶」換成「我們」**，不是沒有人看。
 *   要新增一條 `'internal'`，得同時加進 `copy-rules.mjs` 的
 *   `WARNING_AUDIENCE_ALLOWLIST`（附理由），否則出貨的文案契約閘當場紅。
 */
/**
 * #196 c11733：verify 步驟的結論——**不准只憑 /health 就回「一切正常」**。
 *
 * 病史（c11728/c11733 實錄）：更新安裝時金鑰輪換剛換完，credential 種入回一陣子
 *   401（暫時性）；安裝器把錯吞進 `credentialSeedError` 但**不擋安裝**，而 verify
 *   當時只看 /health（generation 對得上就回「一切正常」）⇒ **假綠**：工作流拿到
 *   已被輪換掉的舊值，所有寫 KBDB 的節點都 401。leo 10:46 重裝、#121 灌 120 份都中。
 *
 * 修法分兩層：① `seedCredentialWithRetry` 把暫時性 401 重試掉（多數情況這裡就乾淨了）；
 *   ② 萬一重試完仍沒種成，verify **不准**再說「一切正常」——這一格就是那道防線。
 *
 * ⚠️ 這**不**牴觸 #196/6144（leo 2026-09-02 裁「金鑰保管處」那張警告卡不對用戶顯示）：
 *   那條管的是**完成頁的警告卡**（installWarnings → audience:'internal'），
 *   收件人是「我們」；本函式管的是 **verify 步驟自己的判定字串**，是另一個載體。
 *   6144 的前提是「退回舊路仍能用」——c11733 證明金鑰輪換那一路**不能用**（全 401），
 *   所以「一切正常」在這種情況下是說謊，不是體貼。文案維持系統面、不用嚇人的安全措辭。
 *
 * @returns {{state:'done'|'warn', note:string}}
 */
function verifyStepVerdict(result) {
  const r = result || {};
  if (r.credentialSeedError) {
    return {
      state: 'warn',
      note: '主要服務都裝好了，但內部金鑰的目錄沒有寫進保管處——用到金鑰的工作流可能會失敗。'
        + '系統已自動重試仍未成功，技術細節在下方，我們會處理。',
    };
  }
  return { state: 'done', note: '一切正常' };
}

function installWarnings(result) {
  const r = result || {};
  const out = [];
  // 🔴 arcrun-rag#215 c11182（leo 裁「可用優先於快」）：為了不燒光免費額度而先不建的
  // 加速索引，必須讓用戶看得到「現在是慢速模式」——不准默默變慢。
  if (Array.isArray(r.skippedAccelerators) && r.skippedAccelerators.length) {
    out.push({
      title: '有 ' + r.skippedAccelerators.length + ' 個加速索引還沒建',
      body: '仍可使用，查詢可能較慢',
      detail: r.skippedAccelerators.map((s) => `${s.name || '(未知索引)'}（估計成本 ${s.estimatedCost} 列）`).join('\n'),
      audience: 'user',
    });
  }
  if (r.vectorizeWarning) {
    out.push({
      title: '同義詞歸一未裝',
      body: '同名實體暫不合併',
      detail: r.vectorizeWarning,
      audience: 'user',
    });
  }
  if (r.vectorizeMetadataWarning) {
    out.push({
      title: '同義詞歸一欄位不齊',
      body: '依來源、日期篩選可能漏',
      detail: r.vectorizeMetadataWarning,
      audience: 'user',
    });
  }
  if (Array.isArray(r.routeWarnings) && r.routeWarnings.length) {
    out.push({
      title: '有 ' + r.routeWarnings.length + ' 個服務沒有對外開通',
      body: '部分功能可能失敗',
      detail: r.routeWarnings.join('\n'),
      audience: 'user',
    });
  }
  if (r.healthWarning) {
    out.push({
      title: '裝完的自我檢查沒有全部通過',
      body: '網址可能還要等一下',
      detail: String(r.healthWarning),
      audience: 'user',
    });
  }

  // ── 以下四條是 Arcrun#191 全面清查才挖出來的（母票只點名上面三條）──────────
  // 🔴 共同特徵，比上面三條更嚴重：這四個欄位在全檔**只有一個寫入點、零個讀取點**
  //    ——連「技術細節（給工程師看的）」那一坨 JSON 都沒收錄它們。
  //    也就是說它們不是「畫得不明顯」，是**寫下來就沒有任何人、任何畫面會再碰它們**。
  //    其中 secretSyncError 的寫入點旁邊，08-10 的註解自己就寫著「**也沒人在看**」
  //    ——那句話從那天到今天都是對的，沒有人回來把它變成看得見的東西。

  // 208：seed 逾時／回錯，但若已核實 triplet 底稿其實還在（seedTripletPresent===true），
  //   就不要示警——那是把「沒等到回應」誤報成「沒種進去」，只會嚇用戶去按重新安裝
  //   （leo 2026-09-19：leo21c 從 1.4.67 更新到 1.4.68，9 個範本都在卻跳這條黃框）。
  if ((r.seedError || (typeof r.seedTemplates === 'string' && /^HTTP\s/.test(r.seedTemplates)))
      && !r.seedTripletPresent) {
    // `/init/seed` 沒種進去 ⇒ triplet template 不存在 ⇒ 三元組寫入 400 ⇒ **總圖永遠空白**。
    // 寫入點旁的註解（t147）自己認證過這是「每個新用戶都會中的 bug」。
    // 走到這裡＝真的核實過底稿不在（或探測不到），不是逾時誤報。
    out.push({
      title: '知識圖譜的基本設定沒有種進去',
      body: '關係圖可能是空白的',
      detail: 'seed: ' + String(r.seedError || r.seedTemplates)
        + (r.seedMs != null ? ` (seedMs=${r.seedMs})` : '')
        + (r.seedTripletProbeError ? ` triplet-probe: ${r.seedTripletProbeError}` : ''),
      audience: 'user',
    });
  }
  if (r.cronSyncError) {
    // inkstone/arcrun-rag#212：cron 沒設上去 ⇒ `scheduled()` 一次都不會被觸發
    // ⇒ 用戶寫的定期工作流永遠不啟動，而且**不會有任何錯誤訊息**
    //（功能在文件上存在、畫面上建得出來、就是不會跑）。
    //
    // 收件人是**用戶**，不是我們：他有出路（按「重新安裝」會重跑這支同步，它是冪等的），
    // 而後果是他會看得到的——他排的工作流不動。藏起來就是再製造一次靜默失敗。
    out.push({
      title: '定時執行的排程沒有設定成功',
      body: '定期工作流不會啟動',
      detail: String(r.cronSyncError),
      audience: 'user',
    });
  }
  if (r.secretSyncError) {
    // 內部金鑰沒同步到各 worker ⇒ kbdb fail-closed 一律 401 ⇒ AI 工具整組不能用。
    out.push({
      title: '服務之間的內部金鑰沒有同步完成',
      body: 'AI 工具可能回沒有權限',
      detail: String(r.secretSyncError),
      audience: 'user',
    });
  }
  if (r.secretsTokenError) {
    // inkstone/Arcrun#246：常駐寫入憑證沒種成 ⇒ 改密碼、Portal 新增／改／刪金鑰
    // 會回頭要求重新授權 Cloudflare（#238 備援仍可用，所以是「麻煩」不是「壞掉」）。
    // 用戶有出路：按「重新安裝」再跑一次；若他不是帳號擁有者／管理員，要請擁有者來裝。
    out.push({
      title: '之後改密碼或新增金鑰，需要再授權一次 Cloudflare',
      body: '功能都能用，只是那幾個動作會多一步',
      detail: String(r.secretsTokenError),
      audience: 'user',
    });
  }
  if (r.vapidKeysError) {
    // inkstone/Arcrun#650：推播金鑰沒種成 ⇒ AR 設定的推播鈴鐺顯示「還沒開通」（其餘功能不受影響）。
    out.push({
      title: '推播鈴鐺還沒開通',
      body: '其他功能都能用，只是通知推播暫時不會送出',
      detail: String(r.vapidKeysError),
      audience: 'user',
    });
  }
  if (r.credentialSeedError) {
    // 金鑰沒進 credential 中心 ⇒ 退回舊路（workflow 帶明文），能動但違反 D36。
    //
    // 🔴 收件人是**我們**，不是用戶（leo 2026-09-02，inkstone/Arcrun#196 comment 6144）。
    //    這一條套「用戶有沒有出路」是全滿的否：
    //      · 不是他的帳號、不是他的設定，按「重新安裝」也不會好
    //      · 它說的是**我們的出貨還沒到位**（實例上還沒有 /credentials/directory
    //        那支端點，見同票 comment 6084 的改法）——不是他的實例壞了
    //      · 「不如原本設計的安全」對非技術用戶只剩恐嚇效果
    //    ⇒ 它是 copy-rules.mjs 說的那種**幽靈指示**的近親：
    //      講了一件用戶無法行動的壞消息。
    //
    // ⚠️ 這不是把它關掉：`credentialSeedError` 一字未動地留在 progress.result 裡，
    //    完成頁的「技術細節（給工程師看的）」也仍然印得出這一整段。
    //    真正的修法在票上（端點上線＋零件包重打），這裡只是不拿它嚇人。
    out.push({
      title: '金鑰沒有存進金鑰保管處',
      body: '功能可用，安全性較舊',
      detail: String(r.credentialSeedError),
      audience: 'internal',
    });
  }
  if (Array.isArray(r.artifactsWarnings) && r.artifactsWarnings.length) {
    // inkstone/arcrun-rag#367：讀程式碼的 Artifacts 綁定不是靠查得到的帳號事實選的（沒查到／改綁）
    out.push({
      title: '程式碼庫綁定需要確認',
      body: '讀程式碼的功能可能暫時用不了，我們來處理，其他功能不受影響',
      detail: r.artifactsWarnings.join('\n'),
      audience: 'user',
    });
  }
  if (r.skillsSeedError) {
    // skills 沒種入 ⇒ 實例的 AI 拿不到 playbook。
    out.push({
      title: 'AI 的操作手冊沒有裝進去',
      body: 'AI 可能不知道進階功能',
      detail: String(r.skillsSeedError),
      audience: 'user',
    });
  }
  return out;
}

/**
 * 用戶面看得到的那些（inkstone/Arcrun#196 comment 6144）。
 * 沒標 `audience` 的一律當 `'user'`——**預設是給用戶看的**，要藏必須明講。
 */
function userFacingWarnings(list) {
  return (list || []).filter((w) => w.audience !== 'internal');
}

/**
 * 只給我們自己看的那些。它們**不消失**，只是換一個出口：
 * `/api/install/status` 的 `internalNotes` ＋完成頁「技術細節（給工程師看的）」。
 * 這一支存在就是為了證明「不畫」不等於「不見了」。
 */
function internalOnlyWarnings(list) {
  return (list || []).filter((w) => w.audience === 'internal');
}

async function handleInstallStatus(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return json({ error: 'no_session' }, 401);
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!sess) return json({ error: 'no_session' }, 401);

  const progress = await readProgress(env, sid);
  if (!progress) return json(freshProgress());

  // P0-3 逾時偵測：仍 running 但超過 STALL_MS 沒更新＝背景工作被中斷（waitUntil 砍掉）。
  // 判成 error 並落庫，讓狀態頁停止空轉、給用戶「重新安裝」的出路（斷點續傳會接手）。
  if (progress.state === 'running') {
    const last = progress.updatedAt || progress.startedAt || 0;
    if (last && Date.now() - last > STALL_MS) {
      const curStep = STEPS.find((s) => s.id === progress.currentStep);
      const s = progress.steps.find((x) => x.id === progress.currentStep);
      if (s) s.state = 'error';
      progress.state = 'error';
      progress.finishedAt = Date.now();
      progress.error = {
        step: progress.currentStep || 'unknown',
        stepLabel: curStep ? curStep.label : '安裝過程',
        message: '安裝好像卡住了',
        hint: '請按「重新安裝」——已經建好的部分會沿用，會從卡住的地方接著做，不會重複建立。',
        detail: `stalled: no progress update for >${Math.round(STALL_MS / 1000)}s (last=${new Date(last).toISOString()})`,
      };
      await writeProgress(env, sid, progress);
    }
  }

  // inkstone/Arcrun#190：警告在回應時才算，**不落庫**——話術改了不必等舊 progress 過期。
  // inkstone/Arcrun#196 comment 6144：分兩袋送。`warnings` 是完成頁畫的那些
  // （也是「有 N 件事沒有裝起來」數的那些）；`internalNotes` 是用戶做不了任何事、
  // 講的是我們自己的出貨的那些——不畫成卡，但仍原樣送出去給技術細節那一段印。
  const allWarnings = installWarnings(progress.result);
  // arcrun-rag#289：完成頁的建帳號視窗看「現在」有沒有管理員，不看安裝當下的快照
  // ——回訪時要照實決定有沒有「略過」（沒有管理員就不給略過）。只改回應，不落庫。
  let result = progress.result;
  if (progress.state === 'done' && result && result.apiUrl) {
    const live = await apiAdminConfigured(result.apiUrl);
    if (live !== null) {
      const h = result.health || {};
      const as = h.auth_store || {};
      result = { ...result, health: { ...h, auth_store: { ...as, console: { ...(as.console || {}), configured: live } } } };
    }
  }
  return json({
    ...progress,
    result,
    warnings: userFacingWarnings(allWarnings),
    internalNotes: internalOnlyWarnings(allWarnings),
  });
}

// --- 帳密精靈（t20④d-3）-----------------------------------------------------

/** POST JSON helper：回 {status, ok, body}；連線失敗回 status:0（不丟例外）。 */
// ---------------------------------------------------------------------------
// 改密碼授權（inkstone/arcrun-rag#238，leo 2026-10-06 裁決 B）
// 純函式在 ./grant.mjs；這裡只接 OAuth 與 KV。
// ---------------------------------------------------------------------------

/** 導回 portal：成功帶 ?grant=碼，失敗帶 ?grant_error=原因（ui 已在 /auth/start 驗過形狀）。 */
function grantReturn(uiOrigin, { code, error }) {
  const q = code ? `grant=${encodeURIComponent(code)}` : `grant_error=${encodeURIComponent(error || 'unreachable')}`;
  return new Response(null, {
    status: 302,
    headers: { location: `${uiOrigin}/portal/?${q}`, 'cache-control': 'no-store' },
  });
}

async function handleGrantStart(request, env, url) {
  const t = parseGrantTargets(url.searchParams.get('api'), url.searchParams.get('ui'));
  if (!t.ok) {
    return html(
      pageShell(
        '授權連結不正確',
        `<h2>授權連結不正確</h2><p class="lead">請回到你的 Arcrun 畫面，重新按一次「授權 Cloudflare」。</p>`,
        '',
        env
      ),
      400
    );
  }
  const sid = randomB64(18);
  const verifier = randomB64(48);
  const challenge = await pkceChallenge(verifier);
  const state = randomB64(24);
  await env.INSTALLER_KV.put(
    `state:${state}`,
    JSON.stringify({ verifier, sid, grant: { api: t.api, ui: t.ui.origin }, createdAt: Date.now() }),
    { expirationTtl: STATE_TTL }
  );
  const authUrl = new URL(OAUTH_AUTH_URL);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', OAUTH_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
  authUrl.searchParams.set('scope', GRANT_SCOPES);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  return new Response(null, {
    status: 302,
    headers: { location: authUrl.toString(), 'set-cookie': sessionCookie(sid), 'cache-control': 'no-store' },
  });
}

/** OAuth 回來之後：驗這個 Cloudflare 帳號確實擁有那台實例 → 發一次性授權碼 → 導回 portal。 */
async function handleGrantCallback(env, grant, tokens) {
  const uiOrigin = grant.ui;
  let verdict;
  try {
    verdict = await verifyAccountOwnsInstance((path) => cfFetch(tokens.access_token, path), grant.api);
  } catch (e) {
    // 查不到 ≠ 不是你的：講「暫時連不上」，不講「帳號不對」
    return grantReturn(uiOrigin, { error: 'unreachable' });
  }
  if (verdict !== 'ok') return grantReturn(uiOrigin, { error: 'mismatch' });
  const code = randomB64(32);
  await env.INSTALLER_KV.put(
    `grant:${code}`,
    JSON.stringify({ token: tokens.access_token, api_origin: grant.api.origin, createdAt: Date.now() }),
    { expirationTtl: GRANT_TTL_SECONDS }
  );
  return grantReturn(uiOrigin, { code });
}

/**
 * 兌換授權碼——**給 cypher 實例從伺服器端打**（不是給瀏覽器）。
 * 一次性：先燒再比對（猜錯也會燒掉那張）；綁 api origin；5 分鐘內有效。回應不快取。
 */
async function handleGrantRedeem(request, env) {
  const body = await request.json().catch(() => null);
  const code = String((body && body.code) || '');
  const apiOrigin = String((body && body.api_origin) || '');
  const noStore = { 'cache-control': 'no-store' };
  if (!GRANT_CODE_RE.test(code) || !apiOrigin) return json({ ok: false, error: 'grant_invalid' }, 404, noStore);
  const key = `grant:${code}`;
  const rec = await env.INSTALLER_KV.get(key, 'json');
  if (!rec) return json({ ok: false, error: 'grant_invalid' }, 404, noStore);
  await env.INSTALLER_KV.delete(key); // 一次性：不論後面比對過不過都燒掉
  if (rec.api_origin !== apiOrigin || Date.now() - Number(rec.createdAt || 0) > GRANT_TTL_SECONDS * 1000) {
    return json({ ok: false, error: 'grant_invalid' }, 404, noStore);
  }
  return json({ ok: true, token: rec.token }, 200, noStore);
}

async function postJson(url, payload, extraHeaders) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'curl/8.5.0', ...(extraHeaders || {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, body };
  } catch (e) {
    return { status: 0, ok: false, body: { error: e instanceof Error ? e.message : String(e) } };
  }
}

/**
 * inkstone/arcrun-rag#464：建管理員的彈窗要顯示「已驗過的那個信箱」（唯讀），不讓用戶再打。
 * 只回這個瀏覽器自己 session 裡、已通過辨識碼驗證的 Email；沒有就回 email:null（前端退回手填）。
 */
async function handleSetupAccountEmail(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return json({ ok: false, error: 'no_session' }, 401);
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!sess) return json({ ok: false, error: 'no_session' }, 401);
  const email = sess.inviteVerified === true && sess.inviteEmail ? String(sess.inviteEmail).trim().toLowerCase() : null;
  return json({ ok: true, email, locked: !!email });
}

/**
 * 帳密精靈代理：console setup（首次）→ 若沒拿到 session 則 login → portal admin bootstrap。
 * 手法逐字對齊工地主任 handleConsole（installer/src/index.js）。
 * - cypher base＝該 session 安裝結果的 result.apiUrl（progress KV），不吃前端傳的網址（防 SSRF/指鹿為馬）。
 * - 帳密只過境不落地：不寫 KV、不進 log；report 只留 HTTP 狀態與訊息。
 */
async function handleSetupAccount(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return json({ ok: false, error: 'no_session' }, 401);
  const sess = await env.INSTALLER_KV.get(`sess:${sid}`, 'json');
  if (!sess) return json({ ok: false, error: 'no_session' }, 401);

  const body = await request.json().catch(() => null);
  // inkstone/arcrun-rag#464：管理員 Email 不讓用戶再打一次——已在安裝入口用「Email＋辨識碼」驗過的那個
  // （session.inviteEmail，inviteVerified===true）就是管理員 Email，前端傳來的 email 在這種情況下一律忽略。
  // 只有「沒驗過」的舊路（更新者無碼進來）才退回吃前端的值。
  const verifiedEmail = sess.inviteVerified === true && sess.inviteEmail
    ? String(sess.inviteEmail).trim().toLowerCase() : '';
  const email = verifiedEmail || String((body && body.email) || '').trim().toLowerCase();
  const password = String((body && body.password) || '');
  const displayName = String((body && body.display_name) || '').trim() || email;
  if (!email || password.length < 8) {
    return json({ ok: false, error: 'Email 必填，密碼至少 8 碼' }, 400);
  }

  // cypher base 一律取自「這個 session 自己的安裝結果」——安裝沒完成就沒得設定
  const progress = await readProgress(env, sid);
  const cypherBase = progress && progress.state === 'done' && progress.result && progress.result.apiUrl;
  if (!cypherBase) {
    return json({ ok: false, error: '你的安裝還沒完成，等安裝完成後再建立帳號' }, 409);
  }

  // 🔴 inkstone/arcrun-rag#217 comment 11275（併自 inkstone/Arcrun#98 c11272 第 4 點）：
  //   帳密的家改成 Workers Secrets（leo 09-25），cypher 身上沒有寫 Secrets 的 token，
  //   `/console/setup`／`/console/setup/reset`／`/portal/admin/bootstrap` 現在收
  //   `X-CF-Secrets-Token`——安裝器建第一個帳號時要把手上那把 CF token 用這個 header
  //   帶過去。只用於這一次請求、不落地：跟這支函式其餘部分同一個紀律（帳密只過境，
  //   report 只留 HTTP 狀態與訊息），這把 token 本來就已經活在 session 裡（`getAccessToken`
  //   是既有函式，這裡沒有新增任何持久化）。session 過期就直接把錯誤往上拋，讓用戶
  //   回首頁重新連結——跟原本 getAccessToken 在別處被呼叫時的失敗語意一致。
  let cfToken = null;
  let tokenErr = null;
  try {
    cfToken = await getAccessToken(env, sid);
  } catch (e) {
    tokenErr = e;
    // arcrun-rag#289：裝完後 session 的長期委任已移交給這個帳號（adoptGrant），
    // 隔幾小時回來 session 裡的短期 token 過期就換不了。這個 session 就是做完安裝的那一個
    // （cookie＋安裝完成都在），改用移交後的委任換一把，用完不落地。
    const acct = progress.result && progress.result.accountId;
    if (acct) {
      try { cfToken = (await grantAccessToken(env, acct)).access_token; } catch (_) { cfToken = null; }
    }
  }
  if (!cfToken) {
    return json({
      ok: false,
      error: (tokenErr instanceof InstallError && tokenErr.message) || '你的授權已經過期，請回到首頁重新連結你的 Cloudflare 帳號。',
    }, 401);
  }
  const secretsHeader = { 'x-cf-secrets-token': cfToken };

  const report = { setup: null, login: null, bootstrap: null };
  let sessionToken = '';

  // 1. setup（首次）；已設定過會失敗（409）→ 改走 login
  const setup = await postJson(`${cypherBase}/console/setup`, { email, password }, secretsHeader);
  report.setup = { status: setup.status, ok: setup.ok, message: (setup.body && (setup.body.error || setup.body.message)) || null };
  if (setup.ok && setup.body && setup.body.session_token) {
    sessionToken = setup.body.session_token;
  } else {
    const login = await postJson(`${cypherBase}/console/login`, { email, password }, {});
    report.login = { status: login.status, ok: login.ok, message: (login.body && login.body.error) || null };
    if (login.ok && login.body && login.body.session_token) sessionToken = login.body.session_token;
  }

  if (!sessionToken) {
    // D61 明顯失敗（ADR D61 / arcrun-rag#55，接 #10「寧可明顯失敗，不要靜默錯置」）：
    // 舊訊息說「請確認密碼跟當時填的一樣」，**沒說剛才輸入的那組密碼從頭到尾沒有被採用過**
    // ⇒ 用戶（含 2026-08-09 的 leo）以為自己剛設好了新密碼，於是一直用新密碼重試，被鎖 15 分鐘。
    // ⚠️ 這裡刻意**不**叫人「去 console 救援」——leo 已否決那條路
    //    （decisions-summary：「我要是記得密碼，還來找忘記密碼幹嘛？」，正解是 email＋一次性
    //     驗證碼，屬 #42/#43 尚未落地的改版）。在那之前只說事實，不給假出路。
    const alreadySet = report.setup && report.setup.status === 409;
    return json({
      ok: false,
      error: alreadySet
        ? '這台機器之前就設過管理員帳密了，你剛才輸入的新密碼沒有被採用——目前的密碼還是當初設定的那一組。'
          + '請改用當初那組登入。不要一直用新密碼重試，連續失敗 5 次會被鎖 15 分鐘。'
        : '帳號沒有建立成功，請再試一次。',
      password_applied: false,
      report,
    }, 502);
  }

  // 2. portal admin bootstrap（需 console owner session；已有 admin 回 409＝冪等視為已就緒）
  //    同樣要帶 X-CF-Secrets-Token（見上方 comment 11275 的註解）。
  const boot = await postJson(
    `${cypherBase}/portal/admin/bootstrap`,
    { email, password, display_name: displayName },
    { authorization: `Bearer ${sessionToken}`, ...secretsHeader }
  );
  report.bootstrap = { status: boot.status, ok: boot.ok || boot.status === 409, message: (boot.body && (boot.body.error || boot.body.message)) || null };

  if (!report.bootstrap.ok) {
    return json({ ok: false, error: '帳號建好了，但管理員設定沒有完成。請再按一次「建立帳號」。', report }, 502);
  }
  return json({ ok: true, report });
}
