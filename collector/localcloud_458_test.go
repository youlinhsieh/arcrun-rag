package collector

import (
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

// inkstone/arcrun-rag#458（leo 2026-12-24）：連到地端，不套雲端的時間限制。

func healthServer(t *testing.T, bundle string, h http.HandlerFunc) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"bundle_version":"` + bundle + `"}`))
	})
	if h != nil {
		mux.HandleFunc("/", h)
	}
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	t.Cleanup(func() { cloudLocality.Delete(localityKey(srv.URL)) })
	noteCloudLocality(srv.URL, bundle) // 小幫手每輪讀 /health 時就是這樣記下的（cloudVersionThrottled）
	return srv
}

func TestIsOnPremBundleVersion(t *testing.T) {
	for v, want := range map[string]bool{
		"1.4.394-onprem.1": true, "1.4.295-onprem.7": true, "1.4.481": false, "2026-07-31+8e83589": false, "": false,
	} {
		if got := isOnPremBundleVersion(v); got != want {
			t.Errorf("%q: got %v want %v", v, got, want)
		}
	}
}

func TestCloudIsLocal_由health的版本號判斷(t *testing.T) {
	// 走真的讀法：cloudVersionThrottled 讀 /health，讀到就記。
	resetCloudChecks()
	oldFetch := fetchCloudVersion
	fetchCloudVersion = fetchBundleVersion // 其他測試把它換成 stub；這條要走真的 /health 讀法
	t.Cleanup(func() { fetchCloudVersion = oldFetch })
	mux := func(bundle string) *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Write([]byte(`{"bundle_version":"` + bundle + `"}`))
		}))
		t.Cleanup(srv.Close)
		t.Cleanup(func() { cloudLocality.Delete(localityKey(srv.URL)) })
		return srv
	}
	local, cloud := mux("1.4.394-onprem.1"), mux("1.4.481")
	if cloudIsLocal(local.URL) {
		t.Fatal("還沒讀過 /health 之前，判斷不出來要走雲端那邊")
	}
	if _, ok := cloudVersionThrottled(local.URL, true); !ok {
		t.Fatal("讀 /health 失敗")
	}
	if _, ok := cloudVersionThrottled(cloud.URL, true); !ok {
		t.Fatal("讀 /health 失敗")
	}
	if !cloudIsLocal(local.URL) || !cloudIsLocal(local.URL+"/portal/daemon/extract") {
		t.Fatal("地端版本號要判成地端（含底下任何路徑）")
	}
	if cloudIsLocal(cloud.URL) {
		t.Fatal("雲端版本號不能判成地端")
	}
}

func TestCloudIsLocal_沒讀到過就是雲端(t *testing.T) {
	if cloudIsLocal("http://127.0.0.1:1") {
		t.Fatal("判斷不出來要走雲端（照舊套時限）")
	}
	noteCloudLocality("http://127.0.0.1:1", "") // 讀不到版本號：不動記錄
	if cloudIsLocal("http://127.0.0.1:1") {
		t.Fatal("空版本號不能把它記成地端")
	}
}

func TestCloudIsLocal_版本號變了跟著變(t *testing.T) {
	defer cloudLocality.Delete(localityKey("http://127.0.0.1:2"))
	noteCloudLocality("http://127.0.0.1:2", "1.4.394-onprem.1")
	if !cloudIsLocal("http://127.0.0.1:2") {
		t.Fatal("地端")
	}
	noteCloudLocality("http://127.0.0.1:2", "1.4.481")
	if cloudIsLocal("http://127.0.0.1:2") {
		t.Fatal("換成雲端版本號後要跟著變")
	}
}

// 地端：一發比保險上限（syncWaitCap）更久也等到答案，不被切、不報逾時。
func TestLocal_萃取不套保險上限(t *testing.T) {
	var hits int32
	srv := healthServer(t, "1.4.394-onprem.1", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		time.Sleep(700 * time.Millisecond)
		w.Write([]byte(okExtractBody()))
	})
	old := syncWaitCap
	syncWaitCap = 150 * time.Millisecond
	defer func() { syncWaitCap = old }()
	out, _, err := postWorkersAIExtract(newSyncWaitClient(), srv.URL+"/portal/daemon/extract", "k", false, map[string]any{"text": "x"})
	if err != nil || out != "{}" {
		t.Fatalf("地端不該被保險上限切：out=%q err=%v", out, err)
	}
	if atomic.LoadInt32(&hits) != 1 {
		t.Fatalf("模型被叫了 %d 次", hits)
	}
}

// 雲端：同樣的慢，照舊被保險上限切（對照組，證明上面不是測試本身寬鬆）。
func TestCloud_萃取仍套保險上限(t *testing.T) {
	srv := healthServer(t, "1.4.481", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	})
	old := syncWaitCap
	syncWaitCap = 150 * time.Millisecond
	defer func() { syncWaitCap = old }()
	_, _, err := postWorkersAIExtract(newSyncWaitClient(), srv.URL+"/portal/daemon/extract", "k", false, map[string]any{"text": "x"})
	if err == nil || !isStallError(err) {
		t.Fatalf("雲端要照舊被切：%v", err)
	}
}

// 地端：被代理在 240 秒以上回 524／502，不能被當成「雲端 300 秒上限」。
func TestLocal_閘道逾時碼不當成雲端被切(t *testing.T) {
	srv := healthServer(t, "1.4.394-onprem.1", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
		w.WriteHeader(524)
	})
	old := cloudCutMinWait
	cloudCutMinWait = 300 * time.Millisecond
	defer func() { cloudCutMinWait = old }()
	_, _, err := postWorkersAIExtract(newSyncWaitClient(), srv.URL+"/portal/daemon/extract", "k", false, map[string]any{"text": "x"})
	if err == nil || asCloudCut(err) {
		t.Fatalf("地端不該被標成雲端被切：%v", err)
	}
}

// 地端：寫入類呼叫沒有 callStep 時限，client 也沒有 300 秒整體逾時。
func TestLocal_寫入呼叫沒有時限(t *testing.T) {
	stallTestTimings(t, 150*time.Millisecond, 50*time.Millisecond)
	srv := healthServer(t, "1.4.394-onprem.1", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(600 * time.Millisecond)
		w.Write([]byte(`{"ok":true}`))
	})
	cfg := &DirectConfig{CypherURL: srv.URL, Namespace: "n", APIKey: "k"}
	gate := cfg.openGate(stepIngestCard)
	defer gate.release()
	if _, has := gate.ctx.Deadline(); has {
		t.Fatal("地端的寫入閘不該有 deadline")
	}
	if directHTTPFor(srv.URL).Timeout != 0 {
		t.Fatal("地端的 direct client 不該有整體逾時")
	}
	code, _, err := cfg.postJSON(stepIngestCard, srv.URL+"/x", map[string]any{})
	if err != nil || code != 200 {
		t.Fatalf("地端慢回也要成功：code=%d err=%v", code, err)
	}
}

func TestCloud_寫入呼叫仍有時限(t *testing.T) {
	srv := healthServer(t, "1.4.481", nil)
	cfg := &DirectConfig{CypherURL: srv.URL, Namespace: "n", APIKey: "k"}
	gate := cfg.openGate(stepIngestCard)
	defer gate.release()
	if _, has := gate.ctx.Deadline(); !has {
		t.Fatal("雲端的寫入閘要有 deadline")
	}
	if directHTTPFor(srv.URL).Timeout != 300*time.Second {
		t.Fatal("雲端 direct client 要保留 300 秒")
	}
}

// 探活用的短逾時地端也保留（問的是還活著嗎，不是等模型）。
func TestLocal_探活逾時照舊(t *testing.T) {
	srv := healthServer(t, "1.4.394-onprem.1", nil)
	cfg := &DirectConfig{CypherURL: srv.URL, Namespace: "n", APIKey: "k"}
	gate := cfg.openGate(stepProbeAI)
	defer gate.release()
	if _, has := gate.ctx.Deadline(); !has {
		t.Fatal("探活要保留短逾時")
	}
}

// 讀圖：地端不設總時限、cilent 沒有 120 秒；雲端照舊。
func TestLocal_讀圖不設總時限(t *testing.T) {
	data, err := os.ReadFile("pdftext/testdata/chrome.pdf")
	if err != nil {
		t.Skip("無測資")
	}
	rep := &PDFReadReport{Pages: 2, ImagePageNums: []int{1}}
	called := 0
	rd := func(r ImageReadRequest) (string, error) { called++; return "x", nil }
	res, err := readPDFImagesOpts(data, rep, "t", rd, imageReadOpts{Deadline: time.Nanosecond, NoDeadline: true})
	if err != nil {
		t.Fatal(err)
	}
	if called == 0 || len(res.Skipped) != 0 {
		t.Fatalf("地端不該因總時限略過：called=%d skipped=%v", called, res.Skipped)
	}
	srv := healthServer(t, "1.4.394-onprem.1", nil)
	if imageReadClientFor(srv.URL).Timeout != 0 {
		t.Fatal("地端讀圖 client 不該有逾時")
	}
	cloud := healthServer(t, "1.4.481", nil)
	if imageReadClientFor(cloud.URL).Timeout != 120*time.Second {
		t.Fatal("雲端讀圖 client 要保留 120 秒")
	}
}
