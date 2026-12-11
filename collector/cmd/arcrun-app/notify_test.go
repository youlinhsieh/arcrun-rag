package main

// notify_test.go — 系統通知的純邏輯（inkstone/arcrun-rag#436）。
// 對應驗收：①要用戶動手的事才推 ②同一件事只推一次（含重開 App）③同時多件只推一則＋總數
// ④閒置不增加動作（沒新事不寫檔、不呼叫系統）⑤點通知的去向。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var notifyT0 = time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)

func nacct(host string, mut func(*UIAccount)) UIAccount {
	a := UIAccount{Name: host + "-庫", Host: host}
	if mut != nil {
		mut(&a)
	}
	return a
}

func keysOf(items []notifyItem) []string {
	var k []string
	for _, it := range items {
		k = append(k, it.Key)
	}
	return k
}

func TestNotifyCandidates_只挑用戶動手才會好的事(t *testing.T) {
	st := UIState{Accounts: []UIAccount{
		nacct("a.example", func(a *UIAccount) { a.State, a.Reported = actUnsolvable, true }), // 已回報處理中：不推
		nacct("b.example", func(a *UIAccount) { a.State = actFixable }),                      // 額度用完等重置：不推
		nacct("c.example", func(a *UIAccount) { a.Trouble = &UITrouble{Count: 2, Detail: "自動重試中"} }),
	}, Stalls: []UIStall{
		{Fingerprint: "f1", Label: "PDF 讀不了", Count: 3, State: stallReported}, // 已回報：不推
		{Fingerprint: "f2", Label: "權限不足", Count: 1, State: stallFixed},       // 已修好：不推
	}}
	if got := notifyCandidates(st, false, ""); len(got) != 0 {
		t.Fatalf("這些都不是要用戶動手的事，卻挑出 %v", keysOf(got))
	}
}

func TestNotifyCandidates_每一種要動手的事都認得且依優先順序(t *testing.T) {
	st := UIState{
		EngineTrouble: true,
		Accounts: []UIAccount{
			nacct("x.example", func(a *UIAccount) { a.NeedLogin = true }),
			nacct("y.example", func(a *UIAccount) {
				a.Trouble = &UITrouble{Count: 1, Detail: "這個網路需要先登入（像公眾 Wi-Fi 的登入頁）：請打開瀏覽器完成登入，登入後小幫手會自動接續，稍後重試｜302"}
			}),
		},
		Stalls: []UIStall{{Fingerprint: "f9", Label: "檔案被鎖住", Count: 4, State: stallAsk}},
	}
	got := keysOf(notifyCandidates(st, true, "0.18.200"))
	want := []string{"login:x.example", "network", "engine", "stall:f9", "update:0.18.200"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("事件與順序不對\n got  %v\n want %v", got, want)
	}
}

func TestNotifyCandidates_引擎沒在跑時不再重複講每個帳號沒在動(t *testing.T) {
	st := UIState{EngineTrouble: true, Accounts: []UIAccount{
		nacct("a.example", func(a *UIAccount) { a.State = actUnsolvable }),
	}}
	got := keysOf(notifyCandidates(st, false, ""))
	if len(got) != 1 || got[0] != "engine" {
		t.Fatalf("引擎沒在跑應該只講一件，got %v", got)
	}
}

func TestNotifyCandidates_沒有帳號時引擎沒跑不推(t *testing.T) {
	// 還沒連任何知識庫＝畫面本來就在連線畫面，不必再推。
	if got := notifyCandidates(UIState{EngineTrouble: true}, false, ""); len(got) != 0 {
		t.Fatalf("got %v", keysOf(got))
	}
}

func TestPlanner_要連續存在夠久才推_擋掉啟動閃動(t *testing.T) {
	p := newNotifyPlanner("")
	st := UIState{EngineTrouble: true, Accounts: []UIAccount{nacct("a.example", nil)}}
	items := notifyCandidates(st, false, "")
	if m := p.plan(notifyT0, items); m != nil {
		t.Fatalf("剛出現就推了")
	}
	if m := p.plan(notifyT0.Add(60*time.Second), items); m != nil {
		t.Fatalf("引擎沒跑要連續 90 秒才推，60 秒就推了")
	}
	// 中途好了又壞：計時重來
	p.plan(notifyT0.Add(61*time.Second), nil)
	if m := p.plan(notifyT0.Add(100*time.Second), items); m != nil {
		t.Fatalf("閃一下又出現，計時沒重來")
	}
	if m := p.plan(notifyT0.Add(200*time.Second), items); m == nil {
		t.Fatalf("連續存在夠久了卻沒推")
	}
}

func TestPlanner_同一件事只推一次(t *testing.T) {
	p := newNotifyPlanner("")
	items := notifyCandidates(UIState{Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })}}, false, "")
	p.plan(notifyT0, items)
	m := p.plan(notifyT0.Add(10*time.Second), items)
	if m == nil || m.First.Key != "login:a.example" {
		t.Fatalf("第一次該推 login，got %+v", m)
	}
	for i := 1; i <= 50; i++ {
		if again := p.plan(notifyT0.Add(10*time.Second+time.Duration(i)*2*time.Second), items); again != nil {
			t.Fatalf("第 %d 輪又推了同一件事", i)
		}
	}
}

func TestPlanner_同時多件只推一則_先做這一件加總數(t *testing.T) {
	p := newNotifyPlanner("")
	st := UIState{
		Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })},
		Stalls:   []UIStall{{Fingerprint: "f1", Label: "檔案被鎖住", Count: 2, State: stallAsk}},
	}
	items := notifyCandidates(st, true, "9.9.9")
	p.plan(notifyT0, items)
	m := p.plan(notifyT0.Add(10*time.Second), items)
	if m == nil {
		t.Fatal("該推一則")
	}
	if m.First.Key != "login:a.example" {
		t.Fatalf("先做這一件應該是重新登入，got %s", m.First.Key)
	}
	if m.Total != 3 || !strings.Contains(m.Body, "共 3 件要處理，先做這一件") {
		t.Fatalf("要附總數，got total=%d body=%q", m.Total, m.Body)
	}
	if len(m.Keys) != 3 {
		t.Fatalf("三件都要記成已知會，got %v", m.Keys)
	}
	// 下一輪不會把剩下兩件各推一次
	if again := p.plan(notifyT0.Add(12*time.Second), items); again != nil {
		t.Fatalf("多件只該推一則，下一輪又推了 %s", again.First.Key)
	}
}

func TestPlanner_後來才出現的新事會再推一則_總數含舊的(t *testing.T) {
	p := newNotifyPlanner("")
	login := nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })
	items := notifyCandidates(UIState{Accounts: []UIAccount{login}}, false, "")
	p.plan(notifyT0, items)
	if p.plan(notifyT0.Add(10*time.Second), items) == nil {
		t.Fatal("第一則該推")
	}
	items2 := notifyCandidates(UIState{Accounts: []UIAccount{login}, Stalls: []UIStall{{Fingerprint: "f1", Label: "L", Count: 2, State: stallAsk}}}, false, "")
	p.plan(notifyT0.Add(20*time.Second), items2)
	m := p.plan(notifyT0.Add(30*time.Second), items2)
	if m == nil || m.First.Key != "stall:f1" || m.Total != 2 {
		t.Fatalf("新事該推，且總數是 2，got %+v", m)
	}
}

func TestPlanner_重開App不會把還沒解決的事再推一遍(t *testing.T) {
	path := filepath.Join(t.TempDir(), "notified.json")
	items := notifyCandidates(UIState{Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })}}, false, "")
	p1 := newNotifyPlanner(path)
	p1.plan(notifyT0, items)
	if p1.plan(notifyT0.Add(10*time.Second), items) == nil {
		t.Fatal("第一次該推")
	}
	p2 := newNotifyPlanner(path) // 重開
	p2.plan(notifyT0.Add(time.Hour), items)
	if m := p2.plan(notifyT0.Add(time.Hour+10*time.Second), items); m != nil {
		t.Fatalf("重開後把同一件事又推了：%s", m.First.Key)
	}
}

func TestPlanner_解決後又出現_隔夠久才再推_一直閃的不吵(t *testing.T) {
	p := newNotifyPlanner("")
	items := notifyCandidates(UIState{Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })}}, false, "")
	p.plan(notifyT0, items)
	if p.plan(notifyT0.Add(10*time.Second), items) == nil {
		t.Fatal("第一次該推")
	}
	// 5 分鐘後解決、又馬上壞：不推
	p.plan(notifyT0.Add(5*time.Minute), nil)
	p.plan(notifyT0.Add(6*time.Minute), items)
	if m := p.plan(notifyT0.Add(7*time.Minute), items); m != nil {
		t.Fatalf("一小時內又出現的是同一回事，不該再推")
	}
	// 解決、隔了兩小時又出現：算新的一回
	p.plan(notifyT0.Add(30*time.Minute), nil)
	p.plan(notifyT0.Add(3*time.Hour), items)
	if m := p.plan(notifyT0.Add(3*time.Hour+10*time.Second), items); m == nil {
		t.Fatalf("隔夠久又出現的，該再推一次")
	}
}

func TestPlanner_別處已經讓用戶知道就不推(t *testing.T) {
	p := newNotifyPlanner("")
	p.seenElsewhere = func(key string) bool { return key == "login:a.example" }
	items := notifyCandidates(UIState{Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })}}, false, "")
	p.plan(notifyT0, items)
	if m := p.plan(notifyT0.Add(10*time.Second), items); m != nil {
		t.Fatalf("別處推過了還推")
	}
}

func TestPlanner_閒置時不寫檔不產生訊息(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "notified.json")
	p := newNotifyPlanner(path)
	for i := 0; i < 1000; i++ { // 一千輪「沒事」
		if m := p.plan(notifyT0.Add(time.Duration(i)*2*time.Second), nil); m != nil {
			t.Fatal("沒事卻有訊息")
		}
	}
	if _, err := os.Stat(path); err == nil {
		t.Fatalf("沒有任何事卻寫了檔")
	}
	if len(p.recentKeys()) != 0 {
		t.Fatalf("recentKeys 該是空的")
	}
}

func TestPlanner_已解決的舊紀錄久了會被忘掉_檔案不會一直長(t *testing.T) {
	path := filepath.Join(t.TempDir(), "notified.json")
	p := newNotifyPlanner(path)
	items := notifyCandidates(UIState{Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })}}, false, "")
	p.plan(notifyT0, items)
	p.plan(notifyT0.Add(10*time.Second), items)
	p.plan(notifyT0.Add(time.Minute), nil) // 解決
	p.plan(notifyT0.Add(notifyForgetAfter+2*time.Minute), nil)
	if len(p.ledger.Sent) != 0 {
		t.Fatalf("過了保存期限還留著：%v", p.ledger.Sent)
	}
}

func TestNotifyClickRoute_重新登入開到那個帳號的連線畫面(t *testing.T) {
	accs := []accountCfg{{CypherURL: "https://one.example/"}, {CypherURL: "https://two.example"}}
	if got := notifyClickRoute(accs, notifyLogin, "two.example"); got != 1 {
		t.Fatalf("got %d", got)
	}
	if got := notifyClickRoute(accs, notifyLogin, "gone.example"); got != -1 {
		t.Fatalf("找不到帳號該回 -1，got %d", got)
	}
	if got := notifyClickRoute(accs, notifyStall, "two.example"); got != -1 {
		t.Fatalf("非登入的通知不開連線畫面，got %d", got)
	}
}

func TestHelperOpenMessage_形狀(t *testing.T) {
	m := helperOpenMessage(notifyStall, "stall:f1", "a.example")
	tg := m["target"].(map[string]any)
	if m["type"] != "arcrun:helper-open" || m["v"] != helperProtoV || tg["kind"] != notifyStall || tg["key"] != "stall:f1" || tg["account_host"] != "a.example" {
		t.Fatalf("%v", m)
	}
}

func TestAccountNeedsLogin(t *testing.T) {
	if !accountNeedsLogin(accountCfg{}) {
		t.Fatal("沒有任何金鑰＝要登入")
	}
	if accountNeedsLogin(accountCfg{KbdbKey: "dk1_x"}) || accountNeedsLogin(accountCfg{APIKey: "old"}) {
		t.Fatal("有任一種金鑰就不算")
	}
	if !accountNeedsLogin(accountCfg{KbdbKey: "  ", APIKey: " "}) {
		t.Fatal("空白不算金鑰")
	}
}

func TestSnapshot_helperNotify欄位_沒啟用時不出現_啟用後帶最近推過的事(t *testing.T) {
	h := theNotifyHub
	oldPlanner := h.planner
	defer func() { h.planner = oldPlanner; h.active.Store(false) }()

	h.active.Store(false)
	msg := buildHelperStatus(UIState{Version: "x"})
	if msg.Helper.Notify != nil || strings.Contains(msg.encode(), `"notify"`) {
		t.Fatalf("沒啟用時快照不該出現 notify")
	}

	h.planner = newNotifyPlanner("")
	h.active.Store(true)
	items := notifyCandidates(UIState{Accounts: []UIAccount{nacct("a.example", func(a *UIAccount) { a.NeedLogin = true })}}, false, "")
	h.planner.plan(notifyT0, items)
	h.planner.plan(notifyT0.Add(10*time.Second), items)
	msg = buildHelperStatus(UIState{Version: "x"})
	if msg.Helper.Notify == nil || !msg.Helper.Notify.Native || len(msg.Helper.Notify.Keys) != 1 || msg.Helper.Notify.Keys[0] != "login:a.example" {
		t.Fatalf("快照 helper.notify 不對：%+v", msg.Helper.Notify)
	}
}

// 假的送出端：驗 notifyTick 在沒新事時完全不碰系統。
type fakeNotifier struct{ sent chan notifyMessage }

func (f fakeNotifier) Send(m notifyMessage) error { f.sent <- m; return nil }

func TestNotifyTick_沒新事不呼叫系統_有新事只呼叫一次(t *testing.T) {
	h := theNotifyHub
	oldPlanner := h.planner
	defer func() { h.planner = oldPlanner; h.active.Store(false) }()
	h.planner = newNotifyPlanner("")
	f := fakeNotifier{sent: make(chan notifyMessage, 10)}
	h.out.Store(nativeNotifier(f))
	h.active.Store(true)

	a := &App{}
	quiet := UIState{Accounts: []UIAccount{nacct("a.example", nil)}}
	for i := 0; i < 100; i++ {
		a.notifyTick(quiet)
	}
	select {
	case m := <-f.sent:
		t.Fatalf("沒事卻推了：%+v", m)
	case <-time.After(50 * time.Millisecond):
	}

	loud := UIState{Accounts: []UIAccount{nacct("a.example", func(x *UIAccount) { x.NeedLogin = true })}}
	// 用 planner 直接把 dwell 跳過（notifyTick 用真實時間；這裡先讓 firstSeen 成為 10 秒前）
	h.planner.firstSeen["login:a.example"] = time.Now().Add(-10 * time.Second)
	a.notifyTick(loud)
	select {
	case m := <-f.sent:
		if m.First.Key != "login:a.example" {
			t.Fatalf("推錯事：%+v", m)
		}
	case <-time.After(time.Second):
		t.Fatal("該推卻沒推")
	}
	for i := 0; i < 20; i++ {
		a.notifyTick(loud)
	}
	select {
	case m := <-f.sent:
		t.Fatalf("同一件事又推了：%+v", m)
	case <-time.After(50 * time.Millisecond):
	}
}
