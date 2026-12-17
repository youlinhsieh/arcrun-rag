package main

import (
	"strings"
	"testing"
)

// inkstone/arcrun-rag#463：小幫手視窗是 webview，Portal 裡 target="_blank" 的連結按了沒反應
// （求救頁「常見問題／使用說明／這一版改了什麼」）。橋加 open-url，交給系統瀏覽器開。

func TestOpenURL463CapListed(t *testing.T) {
	caps := "," + strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",") + ","
	if !strings.Contains(caps, ",open-url,") {
		t.Fatal("caps 缺 open-url（Portal 看不到就不會把連結交給小幫手）")
	}
}

func TestOpenURL463BridgeOpensHTTPOnly(t *testing.T) {
	h := newFakeHost()
	for _, u := range []string{
		"https://rag.arcrun.dev/docs/help/faq/",
		"https://rag.arcrun.dev/docs/",
		"http://example.com/x?y=1",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"https:///nohost",
		"",
	} {
		handleHelperMessage(h, twoAccounts(), 0, act("open-url", `,"url":"`+u+`"`))
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	want := []string{"https://rag.arcrun.dev/docs/help/faq/", "https://rag.arcrun.dev/docs/", "http://example.com/x?y=1"}
	if strings.Join(h.openedURLs, "|") != strings.Join(want, "|") {
		t.Fatalf("只該開 http(s)：got %q want %q", h.openedURLs, want)
	}
}
