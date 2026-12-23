package collector

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// 按了「立即同步」：排隊等並行名額的檔直接放行；叫模型的份數仍受上限管（#487）。
func TestLane_SyncNowReleasesQueuedButGatesModel(t *testing.T) {
	l := newFileLane(4, 1)
	registerLane(l)
	defer unregisterLane(l)

	l.enter()      // 第一份：佔住唯一名額
	l.modelEnter() // 它正在等模型（平常不擋）

	entered := make(chan struct{})
	go func() { l.enter(); close(entered); l.leave() }()
	select {
	case <-entered:
		t.Fatal("沒按立即同步時，第二份不該越過名額")
	case <-time.After(200 * time.Millisecond):
	}

	syncNowGen.Add(1)
	wakeAllLanes()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("按了立即同步後，排隊的檔應馬上放行")
	}

	// 放行後要叫模型的檔仍排在已經在等的那一發後面（不超過 1 份同時叫模型）
	modelGot := make(chan struct{})
	go func() { l.modelEnter(); close(modelGot); l.modelLeave() }()
	select {
	case <-modelGot:
		t.Fatal("同時叫模型的份數不該超過上限")
	case <-time.After(200 * time.Millisecond):
	}
	l.modelLeave() // 第一份等到答案
	select {
	case <-modelGot:
	case <-time.After(2 * time.Second):
		t.Fatal("前一發回來後，下一份才叫模型")
	}
	l.leave()
}

// 看門 goroutine：訊號檔寫入後 ≤ 3 秒被收到並刪檔，通知通道有訊號、世代號 +1。
func TestSyncNowWatcher_ReceivesQuicklyWhileBusy(t *testing.T) {
	dir := t.TempDir()
	sig := filepath.Join(dir, "sync-now")
	before := syncNowGen.Load()
	ch, stop := startSyncNowWatcher(sig)
	defer stop()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); time.Sleep(10 * time.Second) }() // 假裝主迴圈正忙，不讀訊號
	if err := os.WriteFile(sig, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatal("3 秒內應收到訊號")
	}
	if _, err := os.Stat(sig); err == nil {
		t.Error("訊號檔應已刪")
	}
	if syncNowGen.Load() != before+1 {
		t.Error("世代號應 +1")
	}
}
