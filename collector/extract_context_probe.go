package collector

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

// 每個雲端網址只問一次「萃取 AI 一次讀得下多長」（GET /portal/daemon/extract-context，inkstone/Arcrun#526）。
// 問不到（舊雲端 404、連不上、沒回數字）就什麼都不記，維持保守段長，之後靠切小重送補。
// arcrun-rag#495：段長照模型實際 context 算，不是固定 6000 字。
var extractContextProbed sync.Map // url → struct{}

func extractContextURL(extractURL string) string {
	u := strings.TrimRight(extractURL, "/")
	if !strings.HasSuffix(u, "/extract") {
		return ""
	}
	return strings.TrimSuffix(u, "/extract") + "/extract-context"
}

func probeExtractContext(extractURL, apiKey string) {
	if _, loaded := extractContextProbed.LoadOrStore(extractURL, struct{}{}); loaded {
		return
	}
	target := extractContextURL(extractURL)
	if target == "" {
		return
	}
	req, err := http.NewRequest(http.MethodGet, target, nil)
	if err != nil {
		return
	}
	SetCypherAuth(req, apiKey)
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return
	}
	var out struct {
		ContextTokens *int `json:"context_tokens"`
	}
	if json.NewDecoder(resp.Body).Decode(&out) != nil || out.ContextTokens == nil {
		return
	}
	rememberExtractContext(extractURL, *out.ContextTokens)
}
