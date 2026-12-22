package collector

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func okExtractBody() string {
	b, _ := json.Marshal(map[string]any{"success": true, "output": "{}"})
	return string(b)
}

// 一發送出去就等到有答案：伺服器拖得比舊版 90 秒逾時的縮小版還久，也只被叫一次。
func TestSyncWait_慢伺服器只被叫一次且等到答案(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		time.Sleep(1500 * time.Millisecond)
		w.Write([]byte(okExtractBody()))
	}))
	defer srv.Close()
	if workersAIHTTP.Timeout != 0 {
		t.Fatalf("workersAIHTTP 不該有整體逾時：%v", workersAIHTTP.Timeout)
	}
	out, _, err := postWorkersAIExtract(newSyncWaitClient(), srv.URL, "k", false, map[string]any{"text": "x"})
	if err != nil || out != "{}" {
		t.Fatalf("out=%q err=%v", out, err)
	}
	if n := atomic.LoadInt32(&hits); n != 1 {
		t.Fatalf("模型被叫了 %d 次，要 1 次", n)
	}
}

// 保險上限到了才放手，且認得是「等到逾時」（走慢路徑，不是失敗）。
func TestSyncWait_保險上限到了是等到逾時(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	}))
	defer srv.Close()
	old := syncWaitCap
	syncWaitCap = 300 * time.Millisecond
	defer func() { syncWaitCap = old }()
	_, _, err := postWorkersAIExtract(newSyncWaitClient(), srv.URL, "k", false, map[string]any{"text": "x"})
	if err == nil || !isStallError(err) {
		t.Fatalf("要是等到逾時：%v", err)
	}
}

// 連線真的被對面砍掉（容器重啟）⇒ 立刻回錯誤，不是等到保險上限。
func TestSyncWait_連線被砍立刻回錯誤(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	go func() {
		c, _ := ln.Accept()
		time.Sleep(200 * time.Millisecond)
		c.Close()
	}()
	defer ln.Close()
	start := time.Now()
	_, _, err := postWorkersAIExtract(newSyncWaitClient(), "http://"+ln.Addr().String(), "k", false, map[string]any{"text": "x"})
	if err == nil || time.Since(start) > 5*time.Second {
		t.Fatalf("err=%v after %v", err, time.Since(start))
	}
	if isStallError(err) {
		t.Fatalf("斷線不是逾時：%v", err)
	}
}

// 雲端同步入口上限：等很久之後被閘道切斷 ⇒ 講「回得太慢」、歸 cloud_slow、不是額度、不走慢路徑重送。
func TestSyncWait_雲端300秒被切講回得太慢(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
		w.WriteHeader(524)
	}))
	defer srv.Close()
	old := cloudCutMinWait
	cloudCutMinWait = 300 * time.Millisecond
	defer func() { cloudCutMinWait = old }()
	_, _, err := postWorkersAIExtract(newSyncWaitClient(), srv.URL, "k", false, map[string]any{"text": "x"})
	if err == nil || !asCloudCut(err) {
		t.Fatalf("要是 cloudCutErr：%v", err)
	}
	if isStallError(err) {
		t.Fatalf("不該當成等到逾時（會無限重送）：%v", err)
	}
	if got := ClassifyFailure(err.Error()); got != FailCloudSlow {
		t.Errorf("要歸 FailCloudSlow（知識庫回應太慢），got %q（%s）", got, err)
	}
}

// 前一發還在途就不送下一發。
func TestSyncWait_前一發在途不重送(t *testing.T) {
	end, ok := tryBeginExtract("u", "a.pdf")
	if !ok {
		t.Fatal("第一次要放行")
	}
	if _, ok2 := tryBeginExtract("u", "a.pdf"); ok2 {
		t.Fatal("前一發還在途，不該放行")
	}
	if _, ok3 := tryBeginExtract("u", "b.pdf"); !ok3 {
		t.Fatal("別份檔不受影響")
	}
	end()
	if e2, ok4 := tryBeginExtract("u", "a.pdf"); !ok4 {
		t.Fatal("結束後要能再送")
	} else {
		e2()
	}
}

// 模型慢 ⇒ 並行降成 1 並固定；有一份快速回來才放開。
func TestFileLane_慢就一次一份(t *testing.T) {
	l := newFileLane(4, 4)
	l.slow()
	if l.current() != 1 || !l.isFrozen() {
		t.Fatalf("cur=%d frozen=%v", l.current(), l.isFrozen())
	}
	for i := 0; i < 10; i++ {
		l.good()
	}
	if l.current() != 1 {
		t.Fatalf("固定時 good 不該加路：%d", l.current())
	}
	l.fast()
	if l.isFrozen() {
		t.Fatal("快速回來要解開")
	}
}

// MarkSlow：保險上限到了之後暫不重送（前一發可能還佔著模型），過了保留期才送；按「立刻同步」不受限。
func TestMarkSlow_暫不重送(t *testing.T) {
	m := newRetryTestManifest("a.pdf")
	m.MarkSlow("a.pdf", 1000, 3600)
	if m.ShouldRetry("a.pdf", 1001, false) {
		t.Error("保留期內不該重送")
	}
	if !m.ShouldRetry("a.pdf", 1000+int64(slowRetryHold.Seconds()), false) {
		t.Error("保留期後要重送")
	}
	if !m.ShouldRetry("a.pdf", 1001, true) {
		t.Error("立刻同步要送")
	}
}
