package collector

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestProbeExtractContext_問一次並記下段長(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/portal/daemon/extract-context" {
			w.WriteHeader(404)
			return
		}
		atomic.AddInt32(&hits, 1)
		w.Write([]byte(`{"context_tokens":4096}`))
	}))
	defer srv.Close()
	url := srv.URL + "/portal/daemon/extract"
	probeExtractContext(url, "k")
	probeExtractContext(url, "k")
	if atomic.LoadInt32(&hits) != 1 {
		t.Fatalf("每個網址只該問一次，實際 %d", hits)
	}
	if got, want := extractStartBytes(url), bytesForContext(4096); got != want {
		t.Fatalf("段長 got %d want %d", got, want)
	}
}

func TestProbeExtractContext_舊雲端404不影響(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	url := srv.URL + "/portal/daemon/extract"
	probeExtractContext(url, "k")
	if got := extractStartBytes(url); got != extractDefaultStartBytes {
		t.Fatalf("問不到應維持預設，got %d", got)
	}
}
