package collector

// syncnow_watch.go — 按「立即同步」要馬上被收到，不用等模型那一輪結束（inkstone/arcrun-rag#487 第 7 則，接 #458）。
//
// 來由：主迴圈單線——RunDirectOnce 在等慢模型（40 秒～數分鐘）時，沒人去讀 sync-now 訊號檔，
// 訊號寫入後 37 秒才被讀到（#487 第 6 則 log：18:26:56 寫入、18:27:34 才記「收到」）。
//
// 現在：
//  1. 一條獨立的看門 goroutine 每秒讀一次訊號檔，讀到就刪檔、立刻在 app.log 記「收到」，
//     並把世代號 +1、叫醒所有在排隊的並行閘、通知主迴圈「這一輪結束後立刻補一輪強制同步」。
//  2. 正在跑的那一輪看到世代號變了：排隊等並行名額的檔直接放行（不用再等前面那份等模型的檔），
//     所以「不用模型的檔」（雙胞胎、略過、不支援的格式）馬上處理；還在退避的檔視同按了立即同步。
//  3. 要叫模型的檔仍受「同時叫模型」的上限管（fileLane.modelEnter）：已經在等模型的那一發
//     **不重送、不中斷**，後面要叫模型的檔仍排在它後面。這是 #458「一份檔只送一次」的核心。
//
// 限制（沒做）：途中新出現的檔不在這一輪的佇列裡，等這一輪結束後補的那一輪才會看到。

import (
	"sync"
	"sync/atomic"
	"time"
)

// syncNowGen＝收到幾次「立即同步」訊號（行程內累計）。各輪開頭記下自己看到的值，變了就是「這輪途中被按了」。
var syncNowGen atomic.Int64

// extractsInFlight＝此刻有幾發模型請求在等回應（只給 app.log 的「收到」那行說明用）。
var extractsInFlight atomic.Int32

// 登記中的並行閘：看門 goroutine 收到訊號時要叫醒它們（它們可能正睡在 cond.Wait）。
var laneRegistry = struct {
	sync.Mutex
	lanes map[*fileLane]struct{}
}{lanes: map[*fileLane]struct{}{}}

func registerLane(l *fileLane) {
	laneRegistry.Lock()
	laneRegistry.lanes[l] = struct{}{}
	laneRegistry.Unlock()
}

func unregisterLane(l *fileLane) {
	laneRegistry.Lock()
	delete(laneRegistry.lanes, l)
	laneRegistry.Unlock()
}

func wakeAllLanes() {
	laneRegistry.Lock()
	ls := make([]*fileLane, 0, len(laneRegistry.lanes))
	for l := range laneRegistry.lanes {
		ls = append(ls, l)
	}
	laneRegistry.Unlock()
	for _, l := range ls {
		l.mu.Lock()
		l.cond.Broadcast()
		l.mu.Unlock()
	}
}

// syncNowWatchInterval＝看門 goroutine 多久讀一次訊號檔。
const syncNowWatchInterval = time.Second

// startSyncNowWatcher 啟動看門 goroutine，回傳「收到訊號」的通知通道（容量 1、不阻塞寫入：連按只算一次待辦）
// 與停止函式。訊號檔由這裡刪除並記 app.log，主迴圈不再自己讀檔。
func startSyncNowWatcher(signalPath string) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	stop := make(chan struct{})
	var once sync.Once
	go func() {
		t := time.NewTicker(syncNowWatchInterval)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
			}
			if !consumeSyncNowSignal(signalPath) {
				continue
			}
			n := extractsInFlight.Load()
			if n > 0 {
				evLog("收到「立即同步」訊號（訊號檔已刪）：現在有 %d 份文件正在等模型回答，不重送、不中斷；不用等模型的檔案馬上處理，這一輪結束後立刻再補一輪", n)
			} else {
				evLog("收到「立即同步」訊號，現在開始處理（訊號檔已刪）")
			}
			syncNowGen.Add(1)
			wakeAllLanes()
			select {
			case ch <- struct{}{}:
			default:
			}
		}
	}()
	return ch, func() { once.Do(func() { close(stop) }) }
}
