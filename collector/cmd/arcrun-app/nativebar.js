/* nativebar.js — 小幫手自己畫的底部列（inkstone/arcrun-rag#508 第一刀）。
 *
 * 由小幫手在每一頁載入完成時注入（nativebar.go 的 nativeBarScript），畫在 Shadow DOM 裡，
 * 不靠 Portal 的畫面或資料：資料與動作全走既有的橋 window.__arcrunHelper（helperbridge.go）。
 * 版面照 InkStoneCo system-dev/design/20261217-小幫手下方分頁面板-Stitch（leo 在 #459 第 5 則同意）：
 * 細列＝帳號・三個數字・版本・立即同步／暫停／展開；展開＝儀表／資料夾／最近三欄。只用圖示加數字。
 *
 * 「待 leo 畫位置」（設計稿沒有這兩格，第一刀先放面板標題列右側同一排圖示，不是定稿）：
 *   帳號重新連線、匯出診斷檔。
 *
 * 🔴 只有橋存在時才畫（橋只交給已連帳號的 Portal 與小幫手自己的前門頁），瀏覽器直接開 Portal 沒有橋＝沒有這條。
 * 🔴 數字一律用快照裡既有的（files／upload／folders），不自己重算；顯示的字全用 textContent，不拼 HTML。
 */
(function () {
  'use strict';
  var H = window.__arcrunHelper;
  if (!H || typeof H.onMessage !== 'function') return;
  if (window.__arcrunNativeBar) { try { window.dispatchEvent(new CustomEvent('arcrun:native-bar')); } catch (e) {} return; }
  window.__arcrunNativeBar = { v: 1 };

  // 舊 Portal 自己畫的那一條（#459）：新小幫手在就只留小幫手這條。
  try {
    var st = document.createElement('style');
    st.id = 'arcrun-native-bar-hide';
    st.textContent = '#hbar,#hpanel{display:none!important}';
    (document.head || document.documentElement).appendChild(st);
  } catch (e) {}

  var STRIP_H = 28;
  var ICONS = {
    cloud: '<path d="M7 18a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17 8.5a4.5 4.5 0 0 1 .5 9.5H7z"/><path d="M12 16v-5m0 0-2 2m2-2 2 2"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    warn: '<path d="M12 4 3 20h18L12 4z"/><path d="M12 10v5M12 17.5v.5"/>',
    sync: '<path d="M20 11a8 8 0 0 0-14-4M4 4v4h4M4 13a8 8 0 0 0 14 4M20 20v-4h-4"/>',
    pause: '<path d="M9 6v12M15 6v12"/>',
    play: '<path d="M8 5v14l11-7z"/>',
    up: '<path d="M6 15l6-6 6 6"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    open: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
    trash: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    save: '<path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/>',
    ok: '<path d="M5 12l5 5 9-10"/>',
    spin: '<path d="M12 4a8 8 0 1 0 8 8"/>'
  };
  function icon(name, size, color) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', size || 16);
    s.setAttribute('height', size || 16);
    s.setAttribute('fill', name === 'play' ? 'currentColor' : 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    if (color) s.style.color = color;
    s.innerHTML = ICONS[name] || ''; // 只放上面寫死的圖形，不放任何資料
    return s;
  }
  function el(tag, cls, kids) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    (kids || []).forEach(function (k) { if (k != null) e.appendChild(typeof k === 'string' ? document.createTextNode(k) : k); });
    return e;
  }
  function btn(name, title, onclick, cls) {
    var b = el('button', cls || 'ib');
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.appendChild(icon(name, 15));
    b.addEventListener('click', function (ev) { ev.stopPropagation(); onclick(ev); });
    return b;
  }
  function num(n) { return (typeof n === 'number' ? n : 0).toLocaleString('en-US'); }
  function base(p) { var s = String(p || '').replace(/[\\/]+$/, ''); var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return i >= 0 ? s.slice(i + 1) : s; }
  function hhmm(at) {
    if (!at) return '';
    var d = new Date(at > 1e12 ? at : at * 1000);
    if (isNaN(d.getTime())) return '';
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box}',
    '.root{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;font:12px/16px Inter,system-ui,-apple-system,"Segoe UI","Microsoft JhengHei",sans-serif;color:#0d1c2e}',
    '.strip{height:' + STRIP_H + 'px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 10px;background:#7f1d1d;color:#fff;cursor:pointer;user-select:none}',
    '.l,.r{display:flex;align-items:center;gap:10px;min-width:0}',
    '.dot{width:7px;height:7px;border-radius:50%;background:#4ade80;flex:none}',
    '.dot.paused{background:#fbbf24}.dot.error,.dot.offline{background:#f87171}',
    '.nm{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:22vw}',
    '.cnt{display:inline-flex;align-items:center;gap:3px;font:500 12px/16px ui-monospace,"JetBrains Mono",Menlo,Consolas,monospace}',
    '.cnt.w{color:#fde68a}',
    '.msg{font-size:12px;opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:36vw}',
    '.ver{font:500 11px/16px ui-monospace,Menlo,Consolas,monospace;opacity:.85;white-space:nowrap}',
    '.ib{all:unset;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:4px;cursor:pointer;color:inherit}',
    '.ib:hover{background:rgba(255,255,255,.18)}.ib[disabled]{opacity:.4;cursor:default}',
    '.panel .ib:hover{background:#e6eeff}',
    '.panel{height:min(45vh,320px);background:#fff;border-top:1px solid #c3c6d7;display:flex;flex-direction:column;color:#0d1c2e}',
    '.hd{height:32px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 8px;background:#eff4ff;border-bottom:1px solid #c3c6d7}',
    '.tabs{display:flex;height:100%;gap:2px;overflow:auto}',
    '.tab{all:unset;display:inline-flex;align-items:center;gap:6px;padding:0 10px;height:100%;border-bottom:2px solid transparent;color:#434655;cursor:pointer;font-weight:500;white-space:nowrap}',
    '.tab.on{border-bottom-color:#2563eb;color:#0d1c2e}',
    '.tab .dot{width:6px;height:6px}',
    '.acts{display:flex;align-items:center;gap:6px;color:#434655}',
    '.cols{flex:1;display:grid;grid-template-columns:3fr 5fr 4fr;min-height:0}',
    '.col{padding:10px 12px;overflow:auto;min-width:0;border-left:1px solid #c3c6d7}',
    '.col:first-child{border-left:0}',
    '.col h2{margin:0 0 8px;font-size:15px;line-height:22px;font-weight:600;display:flex;align-items:center;justify-content:space-between}',
    '.big{font:600 24px/28px ui-monospace,Menlo,Consolas,monospace}',
    '.sm{font:500 12px/16px ui-monospace,Menlo,Consolas,monospace;color:#434655}',
    '.row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 4px;border-bottom:1px solid rgba(195,198,215,.5)}',
    '.row .n{display:flex;align-items:center;gap:6px;min-width:0}',
    '.row .n span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.row .acts2{display:flex;align-items:center;gap:6px;flex:none}',
    '.row .cnt.w{color:#824500}',
    '.row .ib{color:#434655}.row .ib:hover{background:#e6eeff}',
    '.bar{height:4px;border-radius:2px;background:#e6eeff;overflow:hidden;margin:6px 0}',
    '.bar>i{display:block;height:100%;background:#2563eb}',
    '.stats{display:flex;justify-content:space-between;padding-top:6px;margin-top:6px;border-top:1px solid rgba(195,198,215,.6)}',
    '.stats .cnt{color:#0d1c2e}.stats .cnt.w{color:#824500}',
    '.go{all:unset;background:#2563eb;color:#fff;border-radius:4px;padding:3px 10px;cursor:pointer;font-weight:500}',
    '.ok{color:#006e2d}.err{color:#ba1a1a}',
    '@keyframes sp{to{transform:rotate(360deg)}}.spin{animation:sp 1.2s linear infinite;display:inline-flex}',
    '@media (max-width:600px){.cols{grid-template-columns:1fr;overflow:auto}.col{border-left:0;border-top:1px solid #c3c6d7}.msg,.ver{display:none}.nm{max-width:34vw}}'
  ].join('');

  var host = document.createElement('div');
  host.id = 'arcrun-native-bar';
  var root = host.attachShadow({ mode: 'closed' });
  var style = document.createElement('style');
  style.textContent = CSS;
  var wrap = el('div', 'root');
  root.appendChild(style);
  root.appendChild(wrap);

  var state = { status: null, open: false, sel: '', msg: '', msgTimer: 0 };

  function post(action, extra) {
    var m = { type: 'arcrun:helper-action', v: 1, action: action };
    for (var k in (extra || {})) m[k] = extra[k];
    return H.post(m);
  }
  function curAccount() {
    var s = state.status;
    if (!s || !s.accounts || !s.accounts.length) return null;
    var pick = null;
    s.accounts.forEach(function (a) { if (a.origin === state.sel) pick = a; });
    if (!pick) s.accounts.forEach(function (a) { if (!pick && a.origin === location.origin) pick = a; });
    return pick || s.accounts[0];
  }
  function say(text) {
    state.msg = String(text || '');
    clearTimeout(state.msgTimer);
    if (state.msg) state.msgTimer = setTimeout(function () { state.msg = ''; render(); }, 6000);
    render();
  }
  function setVar() {
    try { document.documentElement.style.setProperty('--arcrun-native-bar-h', (state.open ? STRIP_H + Math.min(window.innerHeight * 0.45, 320) : STRIP_H) + 'px'); } catch (e) {}
  }

  function counts(a) {
    var f = a && a.files, u = (a && a.upload) || {};
    return {
      done: f ? f.done : (u.done || 0),
      wait: f ? f.waiting : (u.queued || 0),
      err: f ? f.errors : (u.failed || 0)
    };
  }
  function cnt(name, n, warn, title) {
    var c = el('span', 'cnt' + (warn ? ' w' : ''), [icon(name, 13), num(n)]);
    c.title = title;
    return c;
  }

  function renderStrip(s, a) {
    var h = (s && s.helper) || {};
    var paused = h.state === 'paused';
    var c = counts(a);
    var left = el('div', 'l', [
      el('span', 'dot ' + (h.state || '')),
      el('span', 'nm', [a ? a.label : ''])
    ]);
    if (a) {
      left.appendChild(cnt('cloud', c.done, false, '已上傳'));
      left.appendChild(cnt('clock', c.wait, false, '待上傳'));
      if (c.err > 0) left.appendChild(cnt('warn', c.err, true, '出錯'));
    }
    var right = el('div', 'r');
    if (state.msg) right.appendChild(el('span', 'msg', [state.msg]));
    if (h.version) right.appendChild(el('span', 'ver', [h.version]));
    var hasStatus = !!s;
    var b1 = btn('sync', '立即同步', function () { post('retry'); });
    var b2 = btn(paused ? 'play' : 'pause', paused ? '繼續' : '暫停', function () { post(paused ? 'resume' : 'pause'); });
    b1.disabled = b2.disabled = !hasStatus;
    right.appendChild(b1);
    right.appendChild(b2);
    if (!state.open) right.appendChild(btn('up', '展開', toggle)); // 展開後收合鈕在面板標題列，同一個動作只留一顆
    var strip = el('div', 'strip', [left, right]);
    strip.addEventListener('click', toggle);
    return strip;
  }

  function renderPanel(s, a) {
    var panel = el('div', 'panel');
    var tabs = el('div', 'tabs');
    ((s && s.accounts) || []).forEach(function (acc) {
      var t = el('button', 'tab' + (a && acc.origin === a.origin ? ' on' : ''), [
        el('span', 'dot ' + (acc.state === 'ok' ? '' : acc.state === 'paused' ? 'paused' : 'error')),
        acc.label
      ]);
      t.type = 'button';
      t.addEventListener('click', function () { state.sel = acc.origin; render(); });
      tabs.appendChild(t);
    });
    var acts = el('div', 'acts');
    // 設計稿沒畫的兩格，位置待 leo 定：帳號重新連線、匯出診斷檔
    acts.appendChild(btn('link', '重新連線', function () { H.post({ type: 'arcrun:embed-reconnect', v: 1, account_origin: a ? a.origin : '' }); }));
    acts.appendChild(btn('save', '匯出診斷檔', function () { post('export-diagnostics'); }));
    acts.appendChild(btn('down', '收合', toggle));
    panel.appendChild(el('div', 'hd', [tabs, acts]));

    var cols = el('div', 'cols');
    var c = counts(a);
    var total = c.done + c.wait + c.err; // 恆等式：可讀檔＝已上傳＋待上傳＋出錯，數字用快照裡既有的
    var pct = total > 0 ? Math.round(c.done * 100 / total) : 0;

    // 儀表
    var m = el('div', 'col', [el('h2', null, ['儀表'])]);
    m.appendChild(el('div', null, [el('span', 'big', [a && a.sent_hour != null ? num(a.sent_hour) : '0']), ' ', el('span', 'sm', ['份/時'])]));
    var bar = el('div', 'bar'); var fill = document.createElement('i'); fill.style.width = pct + '%'; bar.appendChild(fill);
    m.appendChild(bar);
    m.appendChild(el('div', 'sm', [num(c.done) + ' / ' + num(total)]));
    if (a && a.meter && a.meter.line) m.appendChild(el('div', 'sm', [a.meter.line]));
    m.appendChild(el('div', 'stats', [cnt('cloud', c.done, false, '已上傳'), cnt('clock', c.wait, false, '待上傳'), cnt('warn', c.err, true, '出錯')]));
    cols.appendChild(m);

    // 資料夾
    var fHead = el('h2', null, ['資料夾']);
    fHead.appendChild(btn('plus', '新增資料夾', function () { post('pick-folder', { account_origin: a ? a.origin : '' }); }));
    var f = el('div', 'col', [fHead]);
    ((a && a.folders) || []).forEach(function (fo) {
      var stIcon = fo.state === 'error' ? el('span', 'err', [icon('warn', 14)])
        : fo.state === 'syncing' ? el('span', 'spin', [icon('spin', 14, '#2563eb')])
        : el('span', 'ok', [icon('ok', 14)]);
      var tot = typeof fo.total === 'number' ? fo.total : (fo.done || 0) + (fo.pending || 0);
      var nm = el('span', null, [base(fo.path)]);
      nm.title = fo.path;
      f.appendChild(el('div', 'row', [
        el('div', 'n', [icon('open', 14), nm]),
        el('div', 'acts2', [
          btn('open', '打開', function () { post('open-folder', { account_origin: a.origin, folder_id: fo.id }); }),
          btn('trash', '移除', function () { post('remove-folder', { account_origin: a.origin, folder_id: fo.id }); }),
          el('span', 'sm', [num(fo.done || 0) + ' / ' + num(tot)]),
          fo.failed > 0 ? el('span', 'cnt w', [icon('warn', 13), num(fo.failed)]) : null,
          stIcon
        ])
      ]));
    });
    cols.appendChild(f);

    // 最近
    var rHead = el('h2', null, ['最近']);
    if (c.err > 0) {
      var g = el('button', 'go', ['通報']);
      g.type = 'button';
      g.title = '通報';
      g.addEventListener('click', function () { post('report-errors', { account_origin: a.origin }); });
      rHead.appendChild(g);
    }
    var rc = el('div', 'col', [rHead]);
    ((a && a.recent) || []).slice(0, 12).forEach(function (it) {
      rc.appendChild(el('div', 'row', [
        el('div', 'n', [el('span', 'sm', [hhmm(it.at)]), icon('ok', 13, '#006e2d'), el('span', null, [it.name])]),
        el('span', 'sm', [it.took_sec ? it.took_sec + ' 秒' : ''])
      ]));
    });
    cols.appendChild(rc);
    panel.appendChild(cols);
    return panel;
  }

  function render() {
    var s = state.status, a = curAccount();
    while (wrap.firstChild) wrap.removeChild(wrap.firstChild);
    if (state.open) wrap.appendChild(renderPanel(s, a));
    wrap.appendChild(renderStrip(s, a));
    setVar();
  }
  function toggle() { state.open = !state.open; render(); }

  H.onMessage(function (m) {
    if (!m) return;
    if (m.type === 'arcrun:helper-status') { state.status = m; render(); }
    else if (m.type === 'arcrun:helper-result') { if (m.msg) say(m.msg); }
  });

  window.addEventListener('resize', setVar);
  (document.body || document.documentElement).appendChild(host);
  render();
  try { window.dispatchEvent(new CustomEvent('arcrun:native-bar')); } catch (e) {}
})();
