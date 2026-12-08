package main

// shell.go — 視窗外殼的狀態與動作（inkstone/arcrun-rag#418）。
//
// 視窗只有兩種內容：
//   ① 該帳號的 Portal（遠端網頁，直接載入，沒有 iframe）
//   ② 本機連線畫面（還沒連過任何知識庫、或憑證失效要重新連線時）——Portal 在那種情況下進不去，
//      所以這是 Portal 的**前門**，不是第二套 Portal 畫面：只有三個欄位，沒有帳號列、頁簽、統計。

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type shellState struct {
	mu          sync.Mutex
	curIdx      int  // 視窗目前載入的 Portal 屬於哪個帳號（0＝第一個）
	localScreen bool // true＝視窗停在本機連線畫面（此時才接受 loader:* 訊息）
	connectIdx  int  // 連線畫面要重新連線的帳號（-1＝新增）
	bindOrigins string // 啟動時交給 Wails 的 BindingsAllowedOrigins（見 bindingOrigins）
	lastSent    string
	lastSentAt  time.Time
}

func (a *App) currentAccount() int {
	a.shell.mu.Lock()
	defer a.shell.mu.Unlock()
	return a.shell.curIdx
}

// ── bridgeHost 的實作 ──

func (a *App) embedToken(accIdx int) UIEmbedToken { return a.GetEmbedToken(accIdx) }
func (a *App) status() UIState                    { return a.GetState() }
func (a *App) syncNow() error                     { return a.SyncNow() }
func (a *App) openFolder(path string) error       { return openInFileManager(path) }

func (a *App) pickAndAddFolder(accIdx int) error {
	p, err := a.PickFolder()
	if err != nil || strings.TrimSpace(p) == "" {
		return err
	}
	return a.AddFolder(accIdx, p)
}

// showConnect 把視窗帶回本機連線畫面（accIdx<0＝新增帳號）。
func (a *App) showConnect(accIdx int) {
	a.shell.mu.Lock()
	a.shell.localScreen, a.shell.connectIdx = true, accIdx
	a.shell.mu.Unlock()
	if a.ctx != nil {
		runtime.WindowReloadApp(a.ctx) // 回到內嵌的 index.html（連線畫面）
		a.ShowWindow()
	}
}

// send 把一則訊息交給 Portal（__arcrunHelper._recv）。
func (a *App) send(msg any) {
	if a.ctx == nil {
		return
	}
	runtime.WindowExecJS(a.ctx, recvJS(msg))
}

// ── 載入 Portal ──

// startTarget 決定視窗該去哪：沒有帳號→連線畫面；有→目前帳號的 Portal。
type startTarget struct {
	Screen      string `json:"screen,omitempty"` // "connect"
	URL         string `json:"url,omitempty"`
	ReconnectTo string `json:"reconnectTo,omitempty"` // 重新連線時預填的網址
	Email       string `json:"email,omitempty"`
	Name        string `json:"name,omitempty"`
	Default     string `json:"default,omitempty"` // 首次連線預填（Stage 版是 youlin 實例網址）
	Idx         int    `json:"idx"`
	// NeedRestart＝剛連上的知識庫網頁網址不在啟動時放行的名單裡，要重開小幫手一次狀態列才接得上。
	NeedRestart bool `json:"needRestart,omitempty"`
}

func (a *App) resolveStartTarget() startTarget {
	cfg, _ := loadCfg()
	a.shell.mu.Lock()
	local, cidx, cur := a.shell.localScreen, a.shell.connectIdx, a.shell.curIdx
	a.shell.mu.Unlock()
	return computeStartTarget(cfg, local, cidx, cur, a.GetChannel().DefaultConnect)
}

// computeStartTarget 是純函式（可測）：
//   - 沒有任何帳號 → 連線畫面（新增）
//   - 要求停在連線畫面 → 連線畫面（重新連線預填該帳號，或新增）
//   - 否則 → 目前帳號的 Portal
func computeStartTarget(cfg *directConfig, local bool, connectIdx, cur int, defaultConnect string) startTarget {
	if cfg == nil || len(cfg.Accounts) == 0 {
		return startTarget{Screen: "connect", Default: defaultConnect, Idx: -1}
	}
	if local {
		t := startTarget{Screen: "connect", Default: defaultConnect, Idx: connectIdx}
		if connectIdx >= 0 && connectIdx < len(cfg.Accounts) {
			acc := cfg.Accounts[connectIdx]
			t.ReconnectTo = portalBaseURL(shortHost(acc.CypherURL), acc.PortalURL)
			t.Email, t.Name = acc.Email, accountName(acc)
		}
		return t
	}
	if cur < 0 || cur >= len(cfg.Accounts) {
		cur = 0
	}
	acc := cfg.Accounts[cur]
	return startTarget{URL: portalStartURL(shortHost(acc.CypherURL), acc.PortalURL), Idx: cur}
}

// handleLoaderMessage 處理本機連線畫面（內嵌的 index.html）送來的訊息。
// 🔴 只在 localScreen＝true 時接受：視窗載入遠端 Portal 時，Portal 送來的 loader:* 一律忽略，
//
//	所以連線（會碰密碼）這條路遠端網頁走不到。
func (a *App) handleLoaderMessage(raw string) bool {
	var m struct {
		Type     string `json:"type"`
		URL      string `json:"url"`
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if json.Unmarshal([]byte(raw), &m) != nil || !strings.HasPrefix(m.Type, "loader:") {
		return false
	}
	a.shell.mu.Lock()
	local := a.shell.localScreen
	a.shell.mu.Unlock()
	if !local && len(m.Type) > 0 {
		// 第一次啟動：視窗還沒被標成本機畫面，但內嵌頁一定先 hello；hello 不需要權限，只回「該去哪」。
		if m.Type != "loader:hello" {
			return true
		}
	}
	switch m.Type {
	case "loader:hello":
		t := a.resolveStartTarget()
		if t.Screen == "" && t.URL != "" {
			// #418 第 8 則：目前帳號連不上就換下一個連得上的；全都連不上 ⇒ 離線畫面（自動重試）。
			if cfg, _ := loadCfg(); cfg != nil {
				switch i := pickReachableAccount(cfg, t.Idx, portalReachable); {
				case i < 0:
					appLog("所有知識庫都連不上，顯示離線畫面並自動重試")
					a.sendLoader(startTarget{Screen: "offline", Idx: t.Idx})
					return true
				case i != t.Idx:
					appLog("帳號 %d 連不上，改開帳號 %d", t.Idx, i)
					acc := cfg.Accounts[i]
					t = startTarget{URL: portalStartURL(shortHost(acc.CypherURL), acc.PortalURL), Idx: i}
				}
			}
		}
		if t.Screen == "connect" {
			a.shell.mu.Lock()
			a.shell.localScreen = true
			a.shell.mu.Unlock()
		} else {
			a.shell.mu.Lock()
			a.shell.localScreen = false
			a.shell.curIdx = t.Idx
			a.shell.mu.Unlock()
		}
		a.sendLoader(t)
	case "loader:connect":
		if err := a.Connect(strings.TrimSpace(m.URL), strings.TrimSpace(m.Email), m.Password); err != nil {
			a.sendLoader(map[string]any{"error": err.Error()})
			return true
		}
		restartWatch()
		// 連好了：回到 Portal。新增帳號就載入最後一個，重新連線就載入原帳號。
		cfg, _ := loadCfg()
		a.shell.mu.Lock()
		idx := a.shell.connectIdx
		if idx < 0 && cfg != nil {
			idx = len(cfg.Accounts) - 1
		}
		a.shell.localScreen, a.shell.curIdx = false, maxInt(idx, 0)
		covered := true
		if cfg != nil && idx >= 0 && idx < len(cfg.Accounts) {
			acc := cfg.Accounts[idx]
			covered = originCoveredAtStartup(a.shell.bindOrigins, portalOrigin(shortHost(acc.CypherURL), acc.PortalURL))
		}
		a.shell.mu.Unlock()
		t := a.resolveStartTarget()
		if !covered {
			// 這個知識庫的網頁網址不在啟動時放行的名單裡（自訂網址的私有雲）：
			// 照常載入 Portal，但上傳狀態列要重開小幫手一次才接得上——老實講，不假裝已經好了。
			t.NeedRestart = true
		}
		a.sendLoader(t)
	}
	return true
}

func (a *App) sendLoader(v any) {
	if a.ctx == nil {
		return
	}
	runtime.WindowExecJS(a.ctx, "window.__loaderRecv&&window.__loaderRecv("+jsExpr(v)+");")
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// onDomReady 每次頁面載入完成（含 Portal）都呼叫：注入橋，並立刻補一份快照。
func (a *App) onDomReady() {
	cfg, _ := loadCfg()
	if cfg == nil || len(cfg.Accounts) == 0 || a.ctx == nil {
		return
	}
	// #418 第 10 則：頂層 Portal 讀 localStorage 的登入票 ⇒ 先寫入這個帳號的同步憑證（dk1），開出來就是已登入。
	// leo 12-05 22:02「現在也沒有跨帳號殼」：Portal 的頭像列切到小幫手連著的另一個帳號時，視窗會換到那個帳號的
	// Portal origin——那邊也要開出來就是已登入。所以每個已連帳號都送一份（腳本自己比對 origin，只有符合的那份會寫）。
	a.shell.mu.Lock()
	local := a.shell.localScreen
	a.shell.mu.Unlock()
	if !local {
		for _, js := range portalSeedScripts(cfg.Accounts) {
			runtime.WindowExecJS(a.ctx, js)
		}
	}
	runtime.WindowExecJS(a.ctx, helperInjectJS(allowedPortalOrigins(cfg.Accounts), bridgeSecret))
	a.pushStatus(true)
}

// pushStatus 把最新快照交給 Portal；內容沒變就不送，且最多 1 秒 1 則（約定 v1）。
func (a *App) pushStatus(force bool) {
	msg := buildHelperStatus(a.GetState())
	enc := msg.encode()
	a.shell.mu.Lock()
	same := enc == a.shell.lastSent
	tooSoon := time.Since(a.shell.lastSentAt) < time.Second
	if !force && (same || tooSoon) {
		a.shell.mu.Unlock()
		return
	}
	a.shell.lastSent, a.shell.lastSentAt = enc, time.Now()
	a.shell.mu.Unlock()
	a.send(msg)
}

// startStatusLoop 背景每 2 秒算一次快照：交給 Portal（視窗開著時）並更新托盤面板。
// 🔴 不輪詢雲端——只讀本機 status.json 與已快取的雲端數字（與以前畫面每秒 GetState 同一個來源）。
func (a *App) startStatusLoop() {
	go func() {
		for {
			time.Sleep(2 * time.Second)
			if beginQuitStarted() {
				return
			}
			func() {
				defer func() { _ = recover() }()
				st := a.GetState()
				updateTrayStatus(trayLinesFor(st, updateReady()))
				a.pushStatus(false)
			}()
		}
	}()
}

func beginQuitStarted() bool { return quitting.Load() }

// helperErr 讓測試與日誌好看。
func helperErr(format string, args ...any) error { return fmt.Errorf(format, args...) }
