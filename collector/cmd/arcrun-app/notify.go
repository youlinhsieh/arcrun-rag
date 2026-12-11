package main

// notify.go — 小幫手有「要用戶動手的事」時，推一則到系統通知中心（inkstone/arcrun-rag#436，
// 意圖 inkstone/InkStoneCo#386：「Mac、Win 推到系統訊息中心」）。
//
// 這支只放**純邏輯**（不碰任何作業系統）：
//   ① 從 GetState 已經算好的 UIState 挑出「現在要用戶動手」的事（不重新判斷，與托盤、Portal 底部列同一個來源）
//   ② 去重／節流：同一件事只推一次；同時多件只推一則（先做這一件＋總數，Arcrun#484 的版面）
//   ③ 把「推過什麼」記在本機檔，重開 App 不會把還沒解決的事再推一遍
// 真正送出去（Mac／Windows 系統通知）與點通知的回應在 notify_native.go。
//
// 🔴 不增加閒置耗用（#350）：沒有任何自己的計時器，掛在既有每 2 秒一次的狀態迴圈上，
//
//	只讀記憶體裡剛算好的 UIState；沒有新事就不寫檔、不呼叫系統。
//
// 🔴 不改畫面：不動任何版面。UIAccount 只多一個 needLogin 欄位（omitempty，沒用到就不出現）。
//
// 去重（與 Portal 的 Web Push，inkstone/Arcrun#646）：
//
//	每件事都有穩定的 key（見 notifyItem.Key）。小幫手開著時由小幫手推；Portal 要知道「這台電腦小幫手
//	推過哪些」，看快照 helper.notify（helperstatus.go）。雲端若之後定出共用的「推過沒」介面，
//	接在 notifyPlanner.seenElsewhere 這一個縫上，不必動其餘邏輯。

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	collector "arcrun-rag/collector"
)

// 事件種類（也是優先順序：數字小的先做）。
const (
	notifyLogin   = "login"   // 這個知識庫要重新登入（沒有同步憑證）
	notifyNetwork = "network" // 這個網路要先登入（公眾 Wi-Fi 的登入頁）
	notifyEngine  = "engine"  // 同步引擎沒有在跑
	notifyProblem = "problem" // 這個知識庫的小幫手沒在動、而且沒回報過
	notifyStall   = "stall"   // 同一個原因讓多份檔案停工、等用戶決定要不要通報
	notifyUpdate  = "update"  // 小幫手有新版，重新啟動就套用
)

var notifyPriority = map[string]int{
	notifyLogin: 0, notifyNetwork: 1, notifyEngine: 2, notifyProblem: 3, notifyStall: 4, notifyUpdate: 5,
}

// notifyDwell＝一件事要「連續存在」多久才推。擋掉啟動當下與暫時性的閃動
// （例：App 剛開、collector 還沒回報，EngineTrouble 會短暫為真）。
var notifyDwell = map[string]time.Duration{
	notifyLogin: 6 * time.Second, notifyNetwork: 30 * time.Second, notifyEngine: 90 * time.Second,
	notifyProblem: 6 * time.Second, notifyStall: 6 * time.Second, notifyUpdate: 0,
}

// notifyRenotifyAfter＝同一件事解決後又出現，隔多久才再推一次（避免一直閃的事一直吵）。
const notifyRenotifyAfter = time.Hour

// notifyForgetAfter＝已解決的紀錄留多久（之後整筆刪掉，檔案不會一直長大）。
const notifyForgetAfter = 30 * 24 * time.Hour

// notifyItem＝一件「要用戶動手」的事。
type notifyItem struct {
	Kind   string // notifyLogin…
	Key    string // 穩定鍵，去重用
	Host   string // 屬於哪個知識庫（沒有就空）；點通知時用來找帳號
	Title  string // 通知標題（一句白話：發生什麼）
	Body   string // 通知內文（一句白話：要做什麼）
	Dwell  time.Duration
	Weight int
}

// notifyMessage＝這一輪要推的那一則。
type notifyMessage struct {
	ID    string
	Title string
	Body  string
	First notifyItem // 「先做這一件」：點通知就開到它
	Total int        // 現在要用戶動手的事共幾件（含這一件）
	Keys  []string   // 這一輪一併記為「推過」的事
}

// notifyCandidates 從 UIState 挑出現在要用戶動手的事。
//
// 規則（對 leo 的意思）：
//   - 「已回報、處理中」「已修好」「自動重試中」「額度用完等重置」不推——用戶做不了什麼，推了只是吵。
//   - 只推「用戶動手才會好」的事：重新登入、網路登入、引擎沒在跑、要不要通報、有新版。
func notifyCandidates(st UIState, updateIsReady bool, stagedVersion string) []notifyItem {
	var items []notifyItem
	add := func(it notifyItem) {
		it.Weight = notifyPriority[it.Kind]
		it.Dwell = notifyDwell[it.Kind]
		items = append(items, it)
	}
	networkSeen := false
	for _, a := range st.Accounts {
		name := strings.TrimSpace(a.Name)
		if name == "" {
			name = a.Host
		}
		if a.NeedLogin {
			add(notifyItem{Kind: notifyLogin, Key: "login:" + a.Host, Host: a.Host,
				Title: fmt.Sprintf("「%s」要重新登入", name),
				Body:  "點一下，小幫手會帶你重新連線。"})
			continue // 沒憑證時的其他症狀都是同一件事的影子，不重複講
		}
		if t := a.Trouble; t != nil && collector.IsCaptivePortalText(t.Detail) {
			networkSeen = true
		}
		// 已回報（處理中）的不推；沒回報、而且小幫手沒在動才請用戶看一眼。
		if a.State == actUnsolvable && !a.Reported && !st.EngineTrouble {
			add(notifyItem{Kind: notifyProblem, Key: "problem:" + a.Host, Host: a.Host,
				Title: fmt.Sprintf("「%s」現在沒有在同步", name),
				Body:  "點開看一下，需要的話可以通報給我們。"})
		}
	}
	if networkSeen {
		add(notifyItem{Kind: notifyNetwork, Key: "network",
			Title: "這個網路要先登入",
			Body:  "像公眾 Wi-Fi 的登入頁。打開瀏覽器登入後，小幫手會自動接續。"})
	}
	if st.EngineTrouble && len(st.Accounts) > 0 {
		add(notifyItem{Kind: notifyEngine, Key: "engine",
			Title: "小幫手的同步引擎沒有在跑",
			Body:  "點開看一下，可以匯出診斷檔通報給我們。"})
	}
	for _, s := range st.Stalls {
		if s.State != stallAsk || s.Count <= 0 {
			continue
		}
		key := s.Fingerprint
		if key == "" {
			key = s.Label
		}
		add(notifyItem{Kind: notifyStall, Key: "stall:" + key,
			Title: fmt.Sprintf("有 %d 份檔案卡住了", s.Count),
			Body:  "「" + strings.TrimSpace(s.Label) + "」：要不要通報給我們？點開看一下。"})
	}
	if updateIsReady {
		add(notifyItem{Kind: notifyUpdate, Key: "update:" + stagedVersion,
			Title: "小幫手有新版",
			Body:  "重新啟動就會套用。"})
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i].Weight < items[j].Weight })
	return items
}

// ── 去重／節流 ──

type notifyRecord struct {
	At      time.Time `json:"at"`      // 最後一次推的時間
	Cleared bool      `json:"cleared"` // 推過之後這件事已經不見了（解決了）
	Gone    time.Time `json:"gone,omitempty"`
}

type notifyLedger struct {
	Sent map[string]notifyRecord `json:"sent"`
}

type notifyPlanner struct {
	mu        sync.Mutex
	path      string
	ledger    notifyLedger
	firstSeen map[string]time.Time
	recent    []string // 最近推過的 key（新的在後），給快照用
	// seenElsewhere：雲端／別處已經讓用戶知道這件事了嗎（Portal Web Push 的去重縫，#646）。
	// nil＝沒有別處（現在的狀態）。
	seenElsewhere func(key string) bool
}

func notifyLedgerPath() string { return filepath.Join(appDir(), "notified.json") }

func newNotifyPlanner(path string) *notifyPlanner {
	p := &notifyPlanner{path: path, firstSeen: map[string]time.Time{}}
	p.ledger.Sent = map[string]notifyRecord{}
	if path != "" {
		if b, err := os.ReadFile(path); err == nil {
			var l notifyLedger
			if json.Unmarshal(b, &l) == nil && l.Sent != nil {
				p.ledger = l
			}
		}
	}
	return p
}

// plan 吃目前要動手的事、回這一輪要推的那一則（沒有就 nil）。可從任何 goroutine 呼叫。
func (p *notifyPlanner) plan(now time.Time, items []notifyItem) *notifyMessage {
	p.mu.Lock()
	defer p.mu.Unlock()
	dirty := false

	present := map[string]bool{}
	for _, it := range items {
		present[it.Key] = true
		if _, ok := p.firstSeen[it.Key]; !ok {
			p.firstSeen[it.Key] = now
		}
	}
	for k := range p.firstSeen {
		if !present[k] {
			delete(p.firstSeen, k)
		}
	}

	// 已解決的事標成 cleared；很久以前解決的整筆忘掉。
	for k, r := range p.ledger.Sent {
		if present[k] {
			continue
		}
		if !r.Cleared {
			r.Cleared, r.Gone = true, now
			p.ledger.Sent[k] = r
			dirty = true
		} else if !r.Gone.IsZero() && now.Sub(r.Gone) > notifyForgetAfter {
			delete(p.ledger.Sent, k)
			dirty = true
		}
	}

	var active, fresh []notifyItem
	for _, it := range items {
		if now.Sub(p.firstSeen[it.Key]) < it.Dwell {
			continue // 還沒穩定存在，先不算
		}
		active = append(active, it)
		r, known := p.ledger.Sent[it.Key]
		switch {
		case !known:
			fresh = append(fresh, it)
		case r.Cleared && now.Sub(r.At) >= notifyRenotifyAfter:
			fresh = append(fresh, it) // 解決過又冒出來，而且隔夠久了
		case r.Cleared:
			r.Cleared, r.Gone = false, time.Time{} // 一直閃的事：同一回事，不重推
			p.ledger.Sent[it.Key] = r
			dirty = true
		}
	}
	if p.seenElsewhere != nil {
		kept := fresh[:0]
		for _, it := range fresh {
			if !p.seenElsewhere(it.Key) {
				kept = append(kept, it)
			}
		}
		fresh = kept
	}
	if len(fresh) == 0 {
		if dirty {
			p.saveLocked()
		}
		return nil
	}

	first := fresh[0] // items 已依優先順序排好
	msg := &notifyMessage{
		ID:    "arcrun-notify-" + first.Key,
		Title: first.Title,
		Body:  first.Body,
		First: first,
		Total: len(active),
	}
	if msg.Total > 1 {
		msg.Body = first.Body + fmt.Sprintf("\n共 %d 件要處理，先做這一件。", msg.Total)
	}
	// 這一輪只推一則：所有現在穩定存在的事都記成「已知會」，下一輪不會再各推一次。
	for _, it := range active {
		p.ledger.Sent[it.Key] = notifyRecord{At: now}
		msg.Keys = append(msg.Keys, it.Key)
		p.recent = append(p.recent, it.Key)
	}
	if len(p.recent) > 20 {
		p.recent = p.recent[len(p.recent)-20:]
	}
	p.saveLocked()
	return msg
}

// recentKeys 給快照用：最近知會過的事（新的在後）。
func (p *notifyPlanner) recentKeys() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.recent...)
}

func (p *notifyPlanner) saveLocked() {
	if p.path == "" {
		return
	}
	b, err := json.Marshal(p.ledger)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p.path), 0o755)
	tmp := p.path + ".tmp"
	if os.WriteFile(tmp, b, 0o600) == nil {
		_ = os.Rename(tmp, p.path)
	}
}
