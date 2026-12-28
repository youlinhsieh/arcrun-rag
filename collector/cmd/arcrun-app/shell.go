package main

// shell.go — 視窗外殼的狀態與動作（inkstone/arcrun-rag#418）。
//
// 視窗只有兩種內容：
//   ① 該帳號的 Portal（遠端網頁，直接載入，沒有 iframe）
//   ② 本機連線畫面（還沒連過任何知識庫、或憑證失效要重新連線時）——Portal 在那種情況下進不去，
//      所以這是 Portal 的**前門**，不是第二套 Portal 畫面：只有三個欄位，沒有帳號列、頁簽、統計。

import (
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	collector "arcrun-rag/collector"
)

type shellState struct {
	mu          sync.Mutex
	curIdx      int    // 視窗目前載入的 Portal 屬於哪個帳號（0＝第一個）
	localScreen bool   // true＝視窗停在本機連線畫面（此時才接受 loader:* 訊息）
	connectIdx  int    // 連線畫面要重新連線的帳號（-1＝新增）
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
	// Notice＝連線畫面上方的一句人話（為什麼要重新連線）。
	Notice string `json:"notice,omitempty"`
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
		Idx      int    `json:"idx"`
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
			// #402（正式版 0.18.137 緊急）：同時先把舊的租戶金鑰背景換成 dk1，並優先開「登入票備妥」的帳號；
			// 沒有可用憑證的帳號不再丟用戶到 Portal 登入頁（打密碼只會被拒），改開預填好網址與 email 的連線畫面。
			healPortalURLs() // #507：存的網頁位址打不開（404）就自動找回正確的，帳號與資料夾不動
			if cfg, _ := loadCfg(); cfg != nil {
				i, rank, ranks := pickLoginAccount(cfg, t.Idx, portalReachable, func(i int) bool {
					inactive, transient := prepareKey(cfg, i)
					name := accountName(cfg.Accounts[i])
					switch {
					case inactive:
						appLog("帳號 %d（%s）：雲端說這個帳號已停用或被移出，需要重新連線", i, name)
					case transient != "":
						appLog("帳號 %d（%s）：舊憑證暫時換不到 dk1（%s）", i, name, transient)
					case collector.IsBoundKey(cfg.Accounts[i].KbdbKey):
						appLog("帳號 %d（%s）：舊憑證已換成綁本人的 dk1", i, name)
					default:
						appLog("帳號 %d（%s）：這台雲端沒有換發功能（版本較舊），維持舊憑證", i, name)
					}
					return inactive
				}, func(i int) int { return linkedMainScore(cfg, i) })
				switch {
				case i < 0:
					appLog("所有知識庫都連不上，顯示離線畫面並自動重試")
					a.shell.mu.Lock()
					a.shell.localScreen = true // 離線畫面是本機畫面：「重新連線」才收得到
					a.shell.mu.Unlock()
					a.sendLoader(startTarget{Screen: "offline", Idx: t.Idx})
					return true
				case ranks[i] >= rankNoKey:
					acc := cfg.Accounts[i]
					appLog("開啟帳號 %d（%s，%s）：沒有可用的同步憑證（%s），顯示重新連線畫面（不開 Portal 登入頁）", i, accountName(acc), shortHost(acc.CypherURL), rankName(ranks[i]))
					t = computeStartTarget(cfg, true, i, i, a.GetChannel().DefaultConnect)
					t.Notice = reconnectNotice(acc, ranks[i])
					a.shell.mu.Lock()
					a.shell.connectIdx = i
					a.shell.mu.Unlock()
				default:
					acc := cfg.Accounts[i]
					if i != t.Idx {
						appLog("預設帳號 %d 不能直接登入或連不上，改開帳號 %d", t.Idx, i)
					}
					t = startTarget{URL: portalStartURL(shortHost(acc.CypherURL), acc.PortalURL), Idx: i}
					appLog("開啟帳號 %d（%s）Portal：%s（登入票：%s；開的是整合頁所在的主帳號，沒有主帳號時才照順序）", i, accountName(acc), t.URL, rankName(rank))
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
	case "loader:reconnect":
		// #507：打不開 Portal 時，小幫手自己的畫面也能重新連線（不必重裝、資料夾不動）。
		cfg, _ := loadCfg()
		idx := m.Idx
		if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) {
			idx = 0
		}
		t := computeStartTarget(cfg, true, idx, idx, a.GetChannel().DefaultConnect)
		t.Notice = "打不開這個知識庫的網頁。請填瀏覽器網址列裡的那個網址。"
		a.shell.mu.Lock()
		a.shell.localScreen, a.shell.connectIdx = true, idx
		a.shell.mu.Unlock()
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
		if t.URL != "" && !portalReachable(strings.SplitN(t.URL, "?", 2)[0]) {
			// #507：連上雲端了，但這個網頁位址打不開：在連線畫面講清楚，不丟用戶去看 404。
			a.shell.mu.Lock()
			a.shell.localScreen, a.shell.connectIdx = true, maxInt(idx, 0)
			a.shell.mu.Unlock()
			t = computeStartTarget(cfg, true, maxInt(idx, 0), maxInt(idx, 0), a.GetChannel().DefaultConnect)
			t.Notice = "已連上，但打不開這個知識庫的網頁。請填瀏覽器網址列裡的那個網址。"
			a.sendLoader(t)
			return true
		}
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
		for _, js := range portalSeedScripts(cfg.Accounts, nil) {
			runtime.WindowExecJS(a.ctx, js)
		}
		// #402 第 29 則：只靠舊 api_key 連上的帳號沒有 dk1——借「連著它的帳號」換登入票（要打網路，放背景，換到再補種）。
		var noKey []int
		for i, acc := range cfg.Accounts {
			if !collector.IsBoundKey(syncKey(acc)) {
				noKey = append(noKey, i)
			}
		}
		if len(noKey) == 0 {
			appLog("登入票：%s", seedSummary(cfg.Accounts, nil))
		} else {
			go func(cfg *directConfig) {
				extra := map[int]string{}
				srcs := map[int]string{}
				for _, i := range noKey {
					if t, src, why := accountTicket(cfg, i); t != "" {
						extra[i], srcs[i] = t, src
					} else {
						srcs[i] = "沒寫（" + why + "）"
					}
				}
				if len(extra) > 0 && a.ctx != nil {
					for _, js := range portalSeedScripts(cfg.Accounts, extra) {
						runtime.WindowExecJS(a.ctx, js)
					}
				}
				appLog("登入票：%s", seedSummary(cfg.Accounts, srcs))
			}(cfg)
		}
	}
	// #508：橋＋底部列（Shadow DOM）。前門頁（視窗一開、Portal 還沒載入）與 Portal 404 頁都會被注入。
	runtime.WindowExecJS(a.ctx, helperInjectJSWithFront(allowedPortalOrigins(cfg.Accounts), frontDoorOrigins, bridgeSecret)+nativeBarScript)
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
				updateTrayStatus(trayLinesFor(st))
				a.notifyTick(st) // #436：要用戶動手的事 ⇒ 系統通知（沒有新事＝只做記憶體內比對）
				a.pushStatus(false)
			}()
		}
	}()
}

func beginQuitStarted() bool { return quitting.Load() }
