// loader.js — 小幫手「前門」（inkstone/arcrun-rag#418）。
//
// 只做三件事：
//   ① 啟動時問後端「該去哪」（loader:hello）→ 有帳號就直接把視窗帶去該帳號的 Portal
//   ② 沒有帳號／憑證失效時顯示連線卡片（網址、Email、密碼）→ loader:connect
//   ③ 連好就再去 Portal
// 後端只綁一個物件 HelperBridge（一個方法 Post），回話靠 window.__loaderRecv。
// 🔴 不在這裡畫任何 Portal 已經有的東西（帳號列、頁簽、統計、聊天、知識卡）。

const $ = (id) => document.getElementById(id);
const post = (msg) => {
  try { return window.go.main.HelperBridge.Post(JSON.stringify(msg)); }
  catch (e) { return null; }
};

window.__loaderRecv = (t) => {
  if (!t) return;
  if (t.error) { showErr(t.error); $('go').disabled = false; return; }
  if (t.screen === 'connect') { showConnect(t); return; }
  if (t.screen === 'offline') {
    // #418 第 8 則：所有知識庫都連不上 ⇒ 說清楚、自動重試，不要卡在「正在打開…」。
    $('connect').hidden = true;
    $('msg').hidden = false;
    $('msg').textContent = '目前連不上知識庫，10 秒後自動重試。';
    $('re').hidden = false;
    $('re').onclick = () => post({ type: 'loader:reconnect', idx: t.idx });
    clearTimeout(window.__retry);
    window.__retry = setTimeout(() => post({ type: 'loader:hello' }), 10000);
    return;
  }
  if (t.url) {
    $('msg').hidden = false;
    $('msg').textContent = t.needRestart
      ? '已連上。這個知識庫的網址需要重開一次 Arcrun，上傳狀態列才會接上。'
      : '正在打開…';
    $('connect').hidden = true;
    $('re').hidden = true;
    location.replace(t.url);
  }
};

function showErr(m) { const e = $('err'); e.textContent = m; e.hidden = !m; }

function showConnect(t) {
  clearTimeout(window.__retry);
  $('re').hidden = true;
  $('msg').hidden = true;
  const re = t.idx >= 0 && t.reconnectTo;
  $('title').textContent = re ? '「' + (t.name || '這個知識庫') + '」需要重新連線一次' : '連線';
  $('u').value = re ? t.reconnectTo : (t.default || '');
  $('e').value = re ? (t.email || '') : '';
  $('p').value = '';
  showErr(t.notice || '');
  $('connect').hidden = false;
  (re ? $('p') : $('u')).focus();
}

$('connect').addEventListener('submit', (ev) => {
  ev.preventDefault();
  showErr('');
  $('go').disabled = true;
  post({ type: 'loader:connect', url: $('u').value.trim(), email: $('e').value.trim(), password: $('p').value });
});

// 後端還沒好時（Wails 綁定尚未注入）重試幾次，不留一張空白畫面。
let tries = 0;
(function hello() {
  if (window.go && window.go.main && window.go.main.HelperBridge) { post({ type: 'loader:hello' }); return; }
  if (++tries < 50) setTimeout(hello, 100);
  else $('msg').textContent = '打不開，請重新啟動 Arcrun。';
})();
