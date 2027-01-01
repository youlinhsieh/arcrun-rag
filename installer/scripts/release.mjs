/**
 * release.mjs — 版本號的單一真相源＋自動計算（leo 2026-08-02：「做成自動化，不依賴你記得去更新」）
 *
 * ── 為什麼有這支 ──────────────────────────────────────────────────────────
 * 舊機制壞在兩件事（2026-08-02 實測，見 wiki/install-update-chain.md §五）：
 *   ① `manifest.built`／`source` 只有全量重建的 build-bundles.mjs 會寫，
 *      而 portal 出貨走 build-ui-bundle.mjs（完全不碰 manifest）
 *      ⇒ 四代釘點 ui sha 都變了、日期卻永遠凍在 2026-07-31。
 *   ② 版本字串另外被手抄進 landing/wrangler.toml，換釘子時沒人記得改 ⇒ 落後兩代。
 * 結論：**靠「記得改 N 個地方」的機制一定會漏**。所以這支的設計原則是——
 *   版本號**由內容算出來**，不是由人（或 AI）宣告。呼叫者只要 build，版本自己會對。
 *
 * ── 版本語意（leo 2026-08-02 選定 semver）──────────────────────────────
 *   MAJOR.MINOR ← 人決定（`RELEASE_LINE` 檔，大改版才動，平常不碰）
 *   PATCH       ← **機器決定**：內容指紋一變就 +1，沒變就不動（重跑不會虛增）
 * ⇒ 出貨幾次、patch 就是幾，`1.4.7` 讀作「1.4 線的第 7 次內容變更」。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────
 *   import { syncManifest } from './release.mjs';
 *   syncManifest(bundlesDir);   // 重算全部 sha + built + release，回傳 { release, changed }
 * 任何產 bundle 的腳本結尾呼叫它即可；漏呼叫由 verify-manifest.mjs（機械閘）擋下。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { notesFromChangelog, checkNotes, changelogRelFor } from './daemon-notes.mjs';

/** MAJOR.MINOR 放這裡——唯一需要人動的一行，且只在大改版時動。 */
export const RELEASE_LINE_FILE = 'RELEASE_LINE';
const DEFAULT_LINE = '1.4';

export function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** 讀 MAJOR.MINOR。檔案不存在就用預設值（不擋出貨，缺檔不是致命錯）。 */
export function readLine(repoRoot) {
  const p = join(repoRoot, RELEASE_LINE_FILE);
  if (!existsSync(p)) return DEFAULT_LINE;
  const v = readFileSync(p, 'utf8').trim();
  if (!/^\d+\.\d+$/.test(v)) throw new Error(`${RELEASE_LINE_FILE} 必須是 MAJOR.MINOR（例 1.4），現在是 ${JSON.stringify(v)}`);
  return v;
}

/**
 * 實例酬載＝**安裝器會種進使用者實例、但不是 worker 的那些東西**。
 * 現在是兩份：`workflows.json`（4 支 AI 工作流的預編圖）與 `skills.json`（實例 AI 的 playbook）。
 *
 * 🔴 為什麼要有這個（inkstone/InkStoneCo#141，2026-09-20）：
 *   `1.4.x` 的定義是「**使用者實例上跑的是哪一版**」，而 portal 的「立即更新」鈕
 *   唯一的觸發條件就是「我的 `bundle_version` < `/api/latest` 的 release」。
 *   但舊的指紋**只認 `manifest.core[]`**（那 23 顆 worker）⇒ 工作流是 workflow YAML 改的，
 *   一顆 worker 的 bytes 都沒動 ⇒ **號碼一動也不動** ⇒ portal 對既有用戶說「已是最新版」、
 *   按鈕根本不出現 ⇒ 那個修法**到不了他手上**，而且沒有任何畫面會顯示異常。
 *   2026-09-20 一天內三筆工作流層的省額度修法就是這樣靜默失效的。
 *
 *   而工作流**確確實實跑在使用者自己的 Cloudflare 帳號上**（`/webhooks/named` 的紀錄），
 *   跟那 23 顆 worker 是同一種東西：都是「他那台實例上有什麼」。
 *   ⇒ 它本來就該在 `1.4.x` 的定義域裡。
 *
 * ⚠️ 與「不准兩條同時是真相」（`installer-line.mjs` 檔頭）不衝突：那條禁的是
 *   **安裝器的行為碼**（worker.js 怎麼跑）去動 `1.4.x`——那不會改變任何既有實例，
 *   讓它跳號就是把人騙去重裝一模一樣的東西。工作流相反：它一變，既有實例身上的東西
 *   就真的不一樣了，**不跳號才是說謊**。
 *   這兩份檔同時也在安裝器那條線的指紋裡（`1.0.x`），那是對的且必要的——
 *   不讓 `1.0.x` 動，出貨線就不會重部安裝器，新的 `workflows.json` 連 install.arcrun.dev
 *   都上不去。兩個號碼答的是不同問題：`1.0.x` 答「發給你的那台機器是哪一版」，
 *   `1.4.x` 答「你手上那台實例裡有什麼」。同一次改動讓兩個答案都變，兩個都是真的。
 */
export const INSTANCE_PAYLOAD_FILES = [
  join('installer', 'oauth-prototype', 'workflows.json'),
  join('installer', 'oauth-prototype', 'skills.json'),
];

/**
 * 算實例酬載的指紋。檔案不存在就**跳過那一份**（不是致命錯）——
 * 由 `verifyManifest` 負責在「manifest 宣告過但這次算不出來」時當場紅，
 * 而不是在這裡靜默換成另一個數字（那會讓版本號無聲漂移，正是本檔一直在治的病）。
 * 一份都沒有 ⇒ 回空字串 ⇒ 指紋退回舊演算法（本機臨時目標／測試用的假 repoRoot）。
 */
export function instancePayloadFingerprint(repoRoot) {
  const parts = [];
  for (const rel of INSTANCE_PAYLOAD_FILES) {
    const p = join(repoRoot, rel);
    if (existsSync(p)) parts.push(`${rel}:${sha256(p)}`);
  }
  if (!parts.length) return '';
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/**
 * 🔴 inkstone/Arcrun#968（2026-01-01）：worker 的「執行期宣告」——Durable Object 綁定（requires.durable_objects）
 * 與 DO migration（requires.do_migrations）——也是「送到用戶實例上的東西」。
 * 事故：ASSET_CACHE 的 migration 由 new_classes 改成 new_sqlite_classes，worker.mjs 位元組完全沒變，
 * 只有 manifest 多了 do_migrations ⇒ 舊指紋不變 ⇒ 版號不動（1.4.508）⇒ 公庫與實例「同版號不同內容」，
 * 安裝器依 Arcrun#464 拒絕更新，這個修正永遠出不去。
 * 沒宣告（空／沒有）的 worker ⇒ 後綴是空字串 ⇒ 與舊指紋逐位元相同（不會讓既有版本虛增）。
 */
export function runtimeDeclSuffix(c) {
  const r = (c && c.requires) || {};
  const dos = Array.isArray(r.durable_objects) ? r.durable_objects : [];
  const mig = r.do_migrations && typeof r.do_migrations === 'object' ? r.do_migrations : null;
  const migHas = mig && Object.values(mig).some((v) => (Array.isArray(v) ? v.length : v));
  if (!dos.length && !migHas) return '';
  const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
  const list = dos.map((d) => JSON.stringify(canon(d))).sort();
  return `#do:${list.join(',')}#mig:${migHas ? JSON.stringify(canon(mig)) : ''}`;
}

/**
 * 內容指紋＝manifest.core[] 每顆的 name+sha256 串起來再 hash，
 * **再串上實例酬載的指紋**（見 `instancePayloadFingerprint`）。
 * 只認「真正會送到用戶機器上的東西」，不含 built/release/source 自己
 * （否則指紋會因為自己變動而變動，永遠停不下來）。
 */
export function contentFingerprint(core, payloadFingerprint = '', daemonVersion = '', appsFingerprint = '', supersedes = []) {
  const flat = [...core]
    .map((c) => `${c.name}:${c.sha256}${runtimeDeclSuffix(c)}`)
    .sort()
    .join('|');
  // 空字串 ⇒ 完全不加後綴 ⇒ 與 2026-09-20 之前算出來的指紋逐位元相同
  // （讀不到酬載的呼叫端不會因為本次改動被迫虛增一版）。
  let material = payloadFingerprint ? `${flat}#payload:${payloadFingerprint}` : flat;
  // 🔴 inkstone/arcrun-rag#353（2026-11-21）：桌面小幫手（daemon）版本也是「送到用戶機器上的東西」。
  //   只換 daemon、雲端零件沒動時，舊指紋不變 ⇒ release 號不動 ⇒ 同一個 1.4.255 換了包
  //   （違反 inkstone/Arcrun#464「同版號不換包」）。空字串 ⇒ 不加後綴 ⇒ 與舊指紋逐位元相同。
  if (daemonVersion) material += `#daemon:${daemonVersion}`;
  // 🔴 inkstone/Arcrun#471（2026-11-21）：App 市集目錄（AHub／報社／迴圈…的版本與包內容）也是「用戶實例能裝到什麼」。
  //   只換 App、core 與 daemon 沒動時，舊指紋不變 ⇒ AHub 0.50→0.53 出了貨 release 卻不動。空字串 ⇒ 不加後綴 ⇒ 與舊指紋逐位元相同。
  if (appsFingerprint) material += `#apps:${appsFingerprint}`;
  // manifest.supersedes（官方版宣告已涵蓋的救援標籤）＝安裝器對線上 worker 的處置變了，也是「送到用戶實例上的東西」。
  // 空陣列 ⇒ 不加後綴 ⇒ 與舊指紋逐位元相同（沒宣告就不會讓既有版本虛增）。
  if (Array.isArray(supersedes) && supersedes.length) material += `#supersedes:${[...supersedes].map((x) => String(x).toLowerCase()).sort().join(',')}`;
  return createHash('sha256').update(material).digest('hex');
}

/**
 * 掃 bundles 目錄，用磁碟實檔重算每顆的 sha256。
 * ⚠️ 這是修「build-ui-bundle 改了檔案卻沒更新 manifest」的關鍵：
 *    sha 一律以**磁碟為準**，不信任 manifest 裡的舊值。
 */
export function recomputeShas(bundlesDir, core) {
  const missing = [];
  const next = core.map((c) => {
    const f = join(bundlesDir, c.main_file);
    if (!existsSync(f)) { missing.push(c.main_file); return c; }
    const out = { ...c, sha256: sha256(f), bytes: statSync(f).size };
    if (Array.isArray(c.modules) && c.modules.length) {
      out.modules = c.modules.map((m) => {
        const mf = join(bundlesDir, m.file);
        return existsSync(mf) ? { ...m, sha256: sha256(mf) } : m;
      });
    }
    return out;
  });
  if (missing.length) {
    throw new Error(`manifest 宣告了磁碟上不存在的檔案（bundle 不完整，拒絕出貨）：\n  ${missing.join('\n  ')}`);
  }
  return next;
}

/** 比較新舊 patch。內容沒變就沿用舊 release（重跑 build 不會虛增版本）。 */
export function nextRelease(line, prevRelease, prevFingerprint, nextFingerprint) {
  const prevOk = typeof prevRelease === 'string' && /^\d+\.\d+\.\d+$/.test(prevRelease);
  const [pMajor, pMinor, pPatch] = prevOk ? prevRelease.split('.') : [];
  const sameLine = prevOk && `${pMajor}.${pMinor}` === line;

  if (sameLine && prevFingerprint === nextFingerprint) return prevRelease; // 內容沒變 ⇒ 不動
  if (!sameLine) return `${line}.0`;                                       // 人改了 MAJOR.MINOR ⇒ patch 歸零
  return `${line}.${Number(pPatch) + 1}`;                                  // 內容變了 ⇒ patch +1
}

// ── 跨目標共用版本狀態（2026-08-11，取代 promoteFrom 的版本繼承）───────────────
// 由來：D65 二次補述（arcrun-rag#73 缺③）leo 訂正「prod 應該跟 stage 一樣重打，
//   不是提升」（「10 次原始碼重建完全不是問題……你要改的只有內外不同的參數」）。
//   prod 不再從 stage **複製**已驗證內容來繼承版本號／建置日，而是自己重打
//   ——但 stage／prod 兩個 bundle repo 各自有獨立的 manifest.json 版本史，
//   若各自照自己的歷史算 patch，**同一份內容在兩邊會算出不同號碼**
//   （例：stage 這期間重跑了 5 次、prod 只出過 1 次，各自的「上一版」不一樣）。
//   而 D65 的出貨報告（ship-report.mjs）用**單一 release 字串**當 key 把兩欄
//   放進同一列——號碼對不上，報告機制整個垮掉。
// ⇒ 版本號與建置日的「前一次狀態」改讀**主 repo（不是任何一個 bundle repo）**
//   的這份小檔案：內容指紋才是唯一鍵，跟哪個目標、哪個 bundle repo 無關。
//   第一次呼叫（檔案還不存在）**从磁碟上那份 bundle 現有的 release/fingerprint
//   接手**，不是歸零成 `${line}.0`——這兩個 bundle repo 是真的已出貨、已有真實
//   版本史的東西，接手才不會讓版本號無故倒退。
export const RELEASE_STATE_FILE = join('installer', 'release-state.json');

/** 讀共用版本狀態；不存在或壞掉就當作「還沒有」（呼叫端負責用磁碟上的舊值接手）。 */
export function readReleaseState(repoRoot) {
  const p = join(repoRoot, RELEASE_STATE_FILE);
  if (!existsSync(p)) return null;
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

/**
 * 寫共用版本狀態。**先讀既有的再覆蓋自己那幾格，不整份重寫。**
 *
 * 🔴 2026-09-01（inkstone/arcrun-rag#169）：舊版是 `JSON.stringify(state)`，
 *   於是**任何不在呼叫端手上的欄位每寫一次就被靜默丟掉**。安裝器那條版本線
 *   （`installer: { fingerprint, version }`）就住在同一個檔裡 ⇒ 零件包每出一次貨
 *   就會把它抹掉 ⇒ 下一趟「上一版是什麼」讀成 null ⇒ 安裝器版本無聲倒退。
 *   這跟本檔下面記的「syncManifest 列舉六個欄位重建，吃掉 daemon 欄」是**同一個病**
 *   （列舉重建 vs 展開既有再覆蓋），所以照那次已經驗證過的解法辦。
 */
export function writeReleaseState(repoRoot, state) {
  const p = join(repoRoot, RELEASE_STATE_FILE);
  mkdirSync(dirname(p), { recursive: true });
  const prev = readReleaseState(repoRoot) || {};
  writeFileSync(p, JSON.stringify({ ...prev, ...state }, null, 1) + '\n');
}

/**
 * 主入口：重算 sha → 算指紋 → 決定 release → 寫回 manifest.json。
 * 冪等：同樣的磁碟內容重跑幾次，release 都不會變。
 *
 * `sharedState: true`（stage／prod 這類「會跟別的目標比對」的目標要打開）：
 * 版本號／建置日的「前一版」改讀 `RELEASE_STATE_FILE`，不讀這個 bundle 自己的
 * manifest.json——這樣不同 bundle repo、只要內容指紋相同，就會得到同一個號碼。
 * `sharedState: false`（預設，selftest 等本機臨時目標用）＝舊行為，只跟自己比。
 */
export function syncManifest(bundlesDir, { repoRoot = process.cwd(), quiet = false, sharedState = false, signed = null, appsFingerprint, isReserved } = {}) {
  const mPath = join(bundlesDir, 'manifest.json');
  if (!existsSync(mPath)) throw new Error(`找不到 ${mPath}`);
  const m = JSON.parse(readFileSync(mPath, 'utf8'));
  if (!Array.isArray(m.core)) throw new Error('manifest.core 不是陣列，schema 不對');

  const line = readLine(repoRoot);
  const state = sharedState ? readReleaseState(repoRoot) : null;
  // 有共用狀態就讀它；第一次呼叫（state 是 null）用這個 bundle 自己磁碟上的舊值接手，
  // 不憑空歸零——這兩份 bundle repo 都是已經真的出過貨的東西。
  const prevRelease = sharedState ? (state ? state.release : m.release) : m.release;
  const prevFingerprint = sharedState ? (state ? state.fingerprint : m.fingerprint) : m.fingerprint;

  const core = recomputeShas(bundlesDir, m.core);
  // #141：工作流／skill 也是「這台實例上有什麼」的一部分（見 instancePayloadFingerprint）。
  const payloadFingerprint = instancePayloadFingerprint(repoRoot);
  // #353：daemon 版本進指紋（manifest.daemon.version）。fingerprintDaemon 記下「指紋裡算了哪一版 daemon」，
  //   verifyManifest 才能用同一個式子重算；舊版（簽核帳上沒算 daemon 的）重出時為空字串＝舊式子。
  const daemonVersion = m.daemon && m.daemon.version ? String(m.daemon.version).trim() : '';
  let fingerprintDaemon = daemonVersion;
  // #471：App 市集目錄指紋。呼叫端沒給（undefined，例如單跑 build-bundles／build-ui-bundle）＝沿用 manifest 上次記的，
  //   不讓「沒帶」把它靜默丟掉而誤跳號；明確給空字串＝這次沒有目錄。
  let fingerprintApps = appsFingerprint === undefined ? (m.fingerprint_apps ? String(m.fingerprint_apps) : '') : String(appsFingerprint || '');
  let fingerprint = contentFingerprint(core, payloadFingerprint, fingerprintDaemon, fingerprintApps, m.supersedes);
  if (signed && fingerprint !== signed.fingerprint) {
    // 簽核帳上的舊版（#353／#471 之前出的）指紋沒算 daemon／App：退回舊式子比對，對得上才當作同一份內容。
    const noApps = contentFingerprint(core, payloadFingerprint, fingerprintDaemon, '');
    const legacy = contentFingerprint(core, payloadFingerprint, '', '');
    if (noApps === signed.fingerprint) { fingerprint = noApps; fingerprintApps = ''; }
    else if (legacy === signed.fingerprint) { fingerprint = legacy; fingerprintDaemon = ''; fingerprintApps = ''; }
  }
  // 🔴 inkstone/arcrun-rag#471（leo 2026-12-18：引擎和小幫手拆開各自出）：被簽的引擎版當初上 stage 時，指紋裡算的是
  //   stage 通道的小幫手（例 0.18.140）；prod 這一班帶的是 prod 通道還在用的那一版（例 0.18.139，正式版另出）。
  //   引擎內容（core＋酬載＋App）一樣、只有小幫手那一段不同 ⇒ 是同一份被簽的引擎，不擋。
  //   呼叫端給 signed.daemonCandidates（stage 通道當時的小幫手版號）；用它們代入 daemon 那一段重算，對得上才算。
  //   manifest 記的仍是**這一包真的內容**的指紋（含 prod 的小幫手版號），verifyManifest 照舊重算得出來。
  let signedDaemonSplit = null;
  if (signed && fingerprint !== signed.fingerprint && Array.isArray(signed.daemonCandidates)) {
    for (const cand of signed.daemonCandidates) {
      if (!cand || cand === fingerprintDaemon) continue;
      // supersedes 也要帶進去：主指紋（上面 249 行）算了它，stage 那班的帳上指紋也算了它；這裡漏帶就永遠對不上。
      const withApps = contentFingerprint(core, payloadFingerprint, cand, fingerprintApps, m.supersedes);
      const noApps = contentFingerprint(core, payloadFingerprint, cand, '', m.supersedes);
      if (withApps === signed.fingerprint || noApps === signed.fingerprint) {
        signedDaemonSplit = { signedDaemon: cand, shippedDaemon: fingerprintDaemon, signedFingerprint: signed.fingerprint };
        break;
      }
    }
  }
  // 🔴 inkstone/arcrun-rag#302：重出「已經簽核的舊版」（signed＝{release, fingerprint, built}，取自 release-ledger）。
  //   這一趟的版號**不由共用狀態推算**（共用狀態已經走到比較新的版，照算會變成新的 patch、對不上簽核），
  //   而是：內容指紋必須等於帳上那一版 ⇒ 版號就是那一版；對不上就丟錯（不出沒被簽的內容）。
  //   而且**不寫回共用狀態**——它記的是「最新一版」，倒寫回去會讓下一次 stage 重用別人的號碼。
  if (signed) {
    if (fingerprint !== signed.fingerprint && !signedDaemonSplit) {
      throw new Error(
        `重打出來的內容指紋（${fingerprint.slice(0, 12)}…）不是被簽的 ${signed.release}（${String(signed.fingerprint).slice(0, 12)}…）：不出沒被簽的內容。`);
    }
  }
  let release = signed ? signed.release : nextRelease(line, prevRelease, prevFingerprint, fingerprint);
  // 孤兒版號（出貨中途斷掉）：bundle repo 已經有 `ship <release>` 的 commit、但共用狀態沒記帳（落帳在最後一站才寫），
  //   而且那一包的內容指紋跟這次不同 ⇒ 這個號已經被另一包用掉。出貨線自己認出來、取下一號，不要人手補共用狀態。
  //   內容指紋相同的預留＝同一包的重跑，不算用掉（isReserved 自己判斷）。簽核舊版（signed）的號碼由出貨紀錄決定，不走這裡。
  const skipped = [];
  if (!signed && typeof isReserved === 'function') {
    for (let i = 0; i < 200 && isReserved(release, fingerprint); i++) {
      skipped.push(release);
      const [maj, min, pat] = release.split('.');
      release = `${maj}.${min}.${Number(pat) + 1}`;
    }
  }
  const changed = signed ? false : release !== prevRelease;

  // built：非共用狀態＝舊行為（每次重算成今天，2026-08-02 就是這樣，不動它）。
  // 共用狀態＝跟 release 同一條規矩：內容沒變就沿用（不然「同一份內容兩個建置日」，
  // 正是 08-09 #27 修過的那個病，這裡是同一個病在新機制下的翻版）。
  const built = signed && signed.built ? signed.built : sharedState && state && state.fingerprint === fingerprint && state.built
    ? state.built
    : new Date().toISOString().slice(0, 10);

  // 🔴 2026-08-02 迴歸修復：原本這裡「列舉六個欄位重建 manifest」，
  // 於是**任何不在名單上的欄位每跑一次就被靜默丟掉**。
  // 實際受害：`daemon`（daemon 自更新讀它判斷有沒有新版，selfupdate.go:97）
  // 從 8e83589 存在 → 1.4.0（8be88c8）跑完就消失 ⇒ 所有人的「檢查更新」壞掉
  // 且錯誤訊息是「manifest 沒有 daemon 版本欄位」，沒人會聯想到是打包腳本吃掉的。
  // ⇒ 改成 **展開既有 m 再覆蓋我們負責的欄位**：我們只擁有 release/fingerprint/built/core，
  // 其餘（daemon、將來任何人加的欄位）一律原樣保留。
  const out = {
    ...m,                                           // ← 先保留既有一切（daemon 等）
    schema: m.schema || 'arcrun-rag-bundles/v1',
    release,                                        // ← 用戶看到的那個號碼（唯一真相源）
    fingerprint,                                    // ← 下次比對用，決定要不要 bump
    fingerprint_daemon: fingerprintDaemon || undefined, // ← #353：指紋裡算了哪一版 daemon（空＝舊式子）
    fingerprint_apps: fingerprintApps || undefined,     // ← #471：指紋裡算了哪一份 App 目錄（空＝舊式子）
    // #141：酬載那一半單獨留一格，`verifyManifest` 才有辦法分辨
    //   「這次真的沒有酬載」與「這次讀不到酬載（repoRoot 給錯）」。
    //   後者若靜默通過，版本號會無聲倒退成只認 core 的算法。
    payload_fingerprint: payloadFingerprint,
    built,
    source: m.source,
    core,
  };
  writeFileSync(mPath, JSON.stringify(out, null, 1) + '\n');
  if (sharedState && !signed) writeReleaseState(repoRoot, { fingerprint, release, built });

  if (!quiet) {
    console.log(changed
      ? `📦 版本 ${prevRelease || '(無)'} → ${release}（內容有變，patch +1${skipped.length ? `；${skipped.join('、')} 已被 bundle repo 上另一包用掉（孤兒版號），跳過` : ''}）`
      : `📦 版本 ${release}（內容未變，不動）`);
  }
  return { release, changed, fingerprint, previous: prevRelease, skipped, signedDaemonSplit };
}

/**
 * 機械閘：驗 manifest 與磁碟一致、且 release 有跟上內容。
 * 給 verify-manifest.mjs／pre-commit 用。回傳問題清單（空陣列＝通過）。
 */
export function verifyManifest(bundlesDir, { repoRoot = process.cwd() } = {}) {
  const problems = [];
  const mPath = join(bundlesDir, 'manifest.json');
  if (!existsSync(mPath)) return [`找不到 ${mPath}`];
  const m = JSON.parse(readFileSync(mPath, 'utf8'));

  if (!m.release) problems.push('manifest 沒有 release 欄——沒跑過 syncManifest？');
  let core;
  try { core = recomputeShas(bundlesDir, m.core || []); }
  catch (e) { return [String(e.message)]; }

  for (const [i, c] of core.entries()) {
    const declared = (m.core[i] || {}).sha256;
    if (declared !== c.sha256) {
      problems.push(`${c.name}：manifest 寫 ${String(declared).slice(0, 12)}…，磁碟實檔是 ${c.sha256.slice(0, 12)}…（漏跑 syncManifest）`);
    }
  }
  // 🔴 #141：酬載這一半要先單獨驗，不然「讀不到」會偽裝成「沒有」——
  //   `instancePayloadFingerprint` 對缺檔是回空字串（測試用的假 repoRoot 需要這樣），
  //   所以呼叫端 repoRoot 給錯時，指紋會安靜地退回舊算法、版本號跟著倒退，
  //   而整條出貨線全綠。那正是本檔一路在治的病，不可以在這裡開一個新的。
  const payloadFp = instancePayloadFingerprint(repoRoot);
  if (m.payload_fingerprint && !payloadFp) {
    problems.push(
      `manifest 宣告過 payload_fingerprint（${String(m.payload_fingerprint).slice(0, 12)}…），`
      + `但這次在 ${repoRoot} 底下一份實例酬載都讀不到`
      + `（${INSTANCE_PAYLOAD_FILES.join('／')}）——repoRoot 給錯了？`
      + '照這樣算出來的版本號會無聲倒退成只認 worker 的舊算法。');
  } else if (m.payload_fingerprint && m.payload_fingerprint !== payloadFp) {
    problems.push(
      '工作流／skill 變了但 release 沒 bump：'
      + `manifest 寫 ${String(m.payload_fingerprint).slice(0, 12)}…，磁碟實檔算出來是 ${payloadFp.slice(0, 12)}…`
      + '（漏跑 syncManifest）。這一格沒跳號 ⇒ portal 會對既有用戶說「已是最新版」⇒ 修法到不了他手上。');
  }
  // #353：daemon 版本在指紋裡。manifest 記了 fingerprint_daemon 就照它算；它必須等於現在宣告的 daemon 版本，
  //   否則＝只換了 daemon 卻沒跑 syncManifest ⇒ release 沒跳號（同版號換包）。
  const fpDaemon = m.fingerprint_daemon ? String(m.fingerprint_daemon) : '';
  const declaredDaemon = m.daemon && m.daemon.version ? String(m.daemon.version).trim() : '';
  if (fpDaemon && fpDaemon !== declaredDaemon) {
    problems.push(
      `daemon 版本變了但 release 沒 bump：指紋算的是 ${fpDaemon}，manifest.daemon.version 是 ${declaredDaemon || '(無)'}`
      + '（漏跑 syncManifest）。只換小幫手也要出新的 release 號（inkstone/arcrun-rag#353）。');
  }
  const fp = contentFingerprint(core, payloadFp, fpDaemon, m.fingerprint_apps ? String(m.fingerprint_apps) : '', m.supersedes);
  if (m.fingerprint && m.fingerprint !== fp) {
    problems.push(`指紋不符：內容變了但 release 沒 bump（manifest release=${m.release}）`);
  }

  // 🔴 2026-08-02 加閘：manifest 少了「用戶端會讀的欄位」也要紅。
  // 由來＝1.4.0 把 `daemon` 欄靜默吃掉，daemon 的「檢查更新」全體壞掉整整一天，
  // 而當時機械閘全綠——因為它只驗 sha 與指紋，不驗「該有的東西還在不在」。
  // 判準：只要 bundles repo 裡有 daemon/ 產物，manifest 就必須有對應的 daemon 版本欄。
  // 🔴 2026-08-06 加閘：UI 那顆**必須自報版本**（`/__version` 路由）才准出貨。
  // 由來＝這條路由在 1.4.2 實測有效，但它只活在 `fix/cis-round3-install` 分支上的
  // build-ui-bundle.mjs；那條分支被刪掉後路由整條蒸發，而 main 那份從來沒有過它。
  // 之後每一版打出來的 UI 都沒有版本端點，沒有任何閘發現——因為既有的閘只驗
  // 「sha 對不對」「版本有沒有 bump」，不驗「該有的能力還在不在」。
  // 少了它的後果：安裝器的 UI 探測永遠解析不到 JSON ⇒ 每次安裝都全量重推 24 顆；
  // 而只要哪天 UI 長回一條會回 JSON 卻不帶版本號的路由，就會反向誤判成「已是最新、
  // 永遠不重推」＝t168/t170 事故原形。
  const uiEntry = (m.core || []).find((c) => c && c.name === 'arcrun-rag-ui');
  if (uiEntry && uiEntry.main_file) {
    const uiPath = join(bundlesDir, uiEntry.main_file);
    if (existsSync(uiPath)) {
      const uiSrc = readFileSync(uiPath, 'utf8');
      if (!uiSrc.includes("p === '/__version'")) {
        problems.push('arcrun-rag-ui 產物沒有 /__version 路由——安裝器將無法判斷前端新舊（既有實例的 UI 會每次全量重推，或反向誤判成最新而永遠不更新）。用 installer/scripts/build-ui-bundle.mjs 重打包。');
      }
      if (!uiSrc.includes('ARCRUN_BUNDLE_VERSION')) {
        problems.push('arcrun-rag-ui 產物沒有讀 ARCRUN_BUNDLE_VERSION——/__version 會回空版本號，安裝器的版本比對形同虛設。');
      }
    }
  }

  if (existsSync(join(bundlesDir, 'daemon'))) {
    const d = m.daemon;
    if (!d || !String(d.version || '').trim()) {
      problems.push('有 daemon/ 產物卻沒有 manifest.daemon.version——daemon 的「檢查更新」會回「manifest 沒有 daemon 版本欄位」而全體失效');
    } else {
      // 🔴 2026-08-06 加第三條規則：**宣告的版本必須等於產物真正的版本**。
      // 由來（leo 08-06 封測）：manifest 宣告 daemon v0.18.5，但線上 Windows zip
      // 拆開，exe 內嵌版本是 **v0.18.4**——0.18.5／0.18.6 兩次只重打了 Mac DMG，
      // Windows 的產物一個字都沒重打，而 manifest 的版本號是**手寫**的。
      // 當時這道 verifyManifest **全綠放行**，因為它只驗兩件事：
      //   ① version 欄在不在（在，寫著 v0.18.5）
      //   ② file 指的檔存不存在（存在，`...-v0.18.4.zip` 真的在那）
      // ⇒ 那個病剛好從兩條規則中間的縫穿過去。缺的正是「兩者要一致」。
      const declared = String(d.version || '').trim();
      for (const os of ['mac', 'win']) {
        const f = d[os] && d[os].file;
        if (!f) continue;
        const p = join(bundlesDir, f);
        if (!existsSync(p)) {
          problems.push(`manifest.daemon.${os}.file 指向 ${f}，但檔案不存在`);
          continue;
        }
        // (a) 檔名要帶宣告的版本。**光這一條就足以擋下 08-06 那次**
        //     （宣告 v0.18.5、檔名卻是 -v0.18.4.zip）。
        // Windows 走 Store 的目標：這個舊 exe 只留給舊版小幫手自更，版號兩關（檔名、內嵌字串）都不套（inkstone/Arcrun#839）。
        if (os === 'win' && process.env.ARCRUN_WIN_VIA_STORE === '1') continue;
        if (!f.includes(declared)) {
          problems.push(
            `manifest.daemon.version 宣告 ${declared}，但 ${os} 的檔名是 ${f}` +
            `——版本與產物對不上（多半是只重打了另一個平台，這一邊沒重打）`);
          continue;
        }
        // (c) 🔴 2026-08-08 加第四條：**使用者會讀到的那一行**也要過閘。
        //     由來（leo 真機看 v0.18.24 更新畫面）：「不要這麼長的散文，簡短講改了什麼，
        //     細節去 docs 讀。」他看到一整面文字牆，`**粗體**` 還原樣露出來——
        //     因為那個欄位是純文字（main.js:215 `esc(u.notes)`，`.d` 不保留換行），
        //     而 notes 當時是出貨當下臨時手工折出來的，**沒有任何閘看過它**。
        //     ⇒ 這一行必須等於 changelog 的機械投影，手改一律擋下。
        //     （注意：這段只驗一次，放在平台迴圈外側——見迴圈後。）
        // (b) 未壓縮的執行檔再驗一層：版本字串要真的在二進位裡面。
        //     檔名可以手改，但內嵌版本是 build 時 -ldflags 打進去的，改不了。
        if (/\.exe$/i.test(f)) {
          if (!readFileSync(p).includes(Buffer.from(declared, 'utf8'))) {
            problems.push(
              `${f} 的二進位裡找不到版本字串 ${declared}` +
              `——檔名對了但內容是別版（重打包時漏了？）`);
          }
        }
      }
      // (c) 更新畫面那一行：必須存在、可讀、且**等於 changelog 的機械投影**。
      for (const p of checkNotes(d.notes)) problems.push(p);
      const expect = notesFromChangelog(repoRoot, declared);
      if (!expect) {
        problems.push(
          `changelog 沒有 ${declared} 這一版——使用者按「檢查更新」看不到這版改了什麼。` +
          // 🔴 2026-08-18（D95 第二輪）：這裡本來寫死 docs-site。桌面版那條線已經搬進
          //   collector/CHANGELOG.md（daemon-notes.mjs 的 DAEMON_CHANGELOG_REL），
          //   照舊指 docs-site 會叫人去改一份根本不管 daemon 的檔案。
          `先在 ${changelogRelFor(repoRoot, declared)} 補一段再出貨。`);
      } else if (String(d.notes || '').trim() !== expect) {
        problems.push(
          `manifest.daemon.notes 與 changelog 對不上（有人手改了投影）。\n` +
          `       現在是：${JSON.stringify(String(d.notes || '').slice(0, 70))}\n` +
          `       應該是：${JSON.stringify(expect)}\n` +
          `       → 跑 ship.mjs 的 notes 步驟會自動改對；要改內容請改 changelog，不要改這裡`);
      }
    }
  }
  return problems;
}
