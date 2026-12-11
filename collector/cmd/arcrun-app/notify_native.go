package main

// notify_native.go — 把 notify.go 排好的那一則送進 Mac／Windows 的系統通知中心，並處理「點了通知」
// （inkstone/arcrun-rag#436）。
//
// 為什麼用 Wails 內建的通知（v2.13 `runtime.SendNotification`）而不是自己寫兩套：
//   · Mac＝UNUserNotificationCenter、Windows＝Windows Runtime toast，兩邊都是系統原生的通知中心，
//     點通知的回呼（OnNotificationResponse）兩邊同一個形狀；
//   · 不新增依賴（go-toast 本來就在 go.mod，Wails 自己用）。
//
// 🔴 這支碰作業系統的部分，雲端只能驗到「Windows 交叉編得過、Mac 的邏輯測得過」；
//
//	Mac 的授權彈窗／簽名後能不能出通知／點了帶到最前面，以及 Windows 實機出現與點擊，
//	都要實機驗——驗收清單在 inkstone/arcrun-rag#434 的地端工單。

import (
	"context"
	"sync/atomic"
	"time"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

// nativeNotifier 是「送一則系統通知」的縫：正式版用 Wails，測試換成假的。
type nativeNotifier interface {
	Send(m notifyMessage) error
}

type wailsNotifier struct{ ctx context.Context }

func (w wailsNotifier) Send(m notifyMessage) error {
	// macOS 第一次會跳出「要不要允許通知」。這裡才問（有東西要推的那一刻），不在開 App 時就問。
	if ok, err := wruntime.CheckNotificationAuthorization(w.ctx); err == nil && !ok {
		if ok2, _ := wruntime.RequestNotificationAuthorization(w.ctx); !ok2 {
			return errNotifyDenied
		}
	}
	return wruntime.SendNotification(w.ctx, wruntime.NotificationOptions{
		ID:    m.ID,
		Title: m.Title,
		Body:  m.Body,
		Data: map[string]interface{}{
			"kind": m.First.Kind,
			"key":  m.First.Key,
			"host": m.First.Host,
		},
	})
}

type notifyErr string

func (e notifyErr) Error() string { return string(e) }

const errNotifyDenied = notifyErr("系統設定裡沒有允許這個 App 發通知")

// notifyHub 綁住 planner 與送出端；App 只有一個。
type notifyHub struct {
	planner *notifyPlanner
	out     atomic.Value // nativeNotifier；還沒備妥（或這個平台不支援）＝沒有值
	active  atomic.Bool  // 通知功能真的可用（給快照 helper.notify.native）
}

var theNotifyHub = &notifyHub{}

func (h *notifyHub) ensurePlanner() *notifyPlanner {
	if h.planner == nil {
		h.planner = newNotifyPlanner(notifyLedgerPath())
	}
	return h.planner
}

// notifyTick 掛在既有的狀態迴圈（shell.go startStatusLoop）：吃它剛算好的 UIState。
// 沒有新事時只做一次記憶體內的比對，不寫檔、不碰系統、不開 goroutine。
func (a *App) notifyTick(st UIState) {
	h := theNotifyHub
	if !h.active.Load() {
		return
	}
	out, _ := h.out.Load().(nativeNotifier)
	if out == nil {
		return
	}
	staged := ""
	ready := updateReady()
	if ready {
		staged = currentStaged.Version
	}
	msg := h.ensurePlanner().plan(time.Now(), notifyCandidates(st, ready, staged))
	if msg == nil {
		return
	}
	go func() {
		defer func() { _ = recover() }()
		if err := out.Send(*msg); err != nil {
			appLog("系統通知沒推出去（%s）：%v", msg.First.Key, err)
			return
		}
		appLog("系統通知已推：%s（共 %d 件）", msg.First.Key, msg.Total)
	}()
}

// initNativeNotify 在 OnStartup 之後呼叫一次。失敗不影響小幫手本身：只是沒有系統通知，記一行 log。
func (a *App) initNativeNotify() {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				appLog("系統通知初始化出錯：%v", r)
			}
		}()
		if a.ctx == nil {
			return
		}
		h := theNotifyHub
		if !wruntime.IsNotificationAvailable(a.ctx) {
			appLog("這台電腦不支援系統通知，略過")
			return
		}
		if err := wruntime.InitializeNotifications(a.ctx); err != nil {
			appLog("系統通知初始化失敗：%v", err)
			return
		}
		wruntime.OnNotificationResponse(a.ctx, a.onNotificationResponse)
		h.ensurePlanner()
		h.out.Store(nativeNotifier(wailsNotifier{ctx: a.ctx}))
		h.active.Store(true)
		appLog("系統通知已備妥")
	}()
}

// onNotificationResponse：用戶點了通知。把視窗帶到最前面，並開到那件事。
func (a *App) onNotificationResponse(r wruntime.NotificationResult) {
	if r.Error != nil {
		appLog("點系統通知的回應出錯：%v", r.Error)
		return
	}
	info := r.Response.UserInfo
	kind, _ := info["kind"].(string)
	key, _ := info["key"].(string)
	host, _ := info["host"].(string)
	a.openFromNotification(kind, key, host)
}

// openFromNotification 是「點通知之後要去哪」的唯一處理（純邏輯＋ App 動作，測試直接叫它）。
//   - 重新登入：開本機連線畫面，指到那個帳號（Portal 在沒憑證時進不去）。
//   - 其他：帶視窗到最前面，並請 Portal 開到那件事（arcrun:helper-open，Portal 不認得就停在原處）。
func (a *App) openFromNotification(kind, key, host string) {
	if kind == notifyLogin {
		cfg, _ := loadCfg()
		if cfg != nil {
			if idx := notifyClickRoute(cfg.Accounts, kind, host); idx >= 0 {
				a.showConnect(idx)
				return
			}
		}
	}
	a.ShowWindow()
	a.send(helperOpenMessage(kind, key, host))
}

// notifyClickRoute：點了「要重新登入」的通知，該對哪個帳號開連線畫面（找不到＝-1，照一般情況只開視窗）。
func notifyClickRoute(accs []accountCfg, kind, host string) int {
	if kind != notifyLogin {
		return -1
	}
	for i, acc := range accs {
		if shortHost(acc.CypherURL) == host {
			return i
		}
	}
	return -1
}

// helperOpenMessage＝請 Portal 開到某件事的訊息（約定 v1 之外新增、Portal 不認得就忽略）。
// target.kind 與 notify.go 的事件種類同一組；key 是穩定鍵（Portal 可拿它對自己的通知去重）。
func helperOpenMessage(kind, key, host string) map[string]any {
	return map[string]any{
		"type": "arcrun:helper-open", "v": helperProtoV,
		"target": map[string]any{"kind": kind, "key": key, "account_host": host},
	}
}

// notifyForSnapshot 給快照：helper.notify。沒啟用就回 nil（欄位不出現）。
func notifyForSnapshot() *helperNotify {
	h := theNotifyHub
	if !h.active.Load() {
		return nil
	}
	n := &helperNotify{Native: true}
	if h.planner != nil {
		n.Keys = h.planner.recentKeys()
	}
	return n
}
