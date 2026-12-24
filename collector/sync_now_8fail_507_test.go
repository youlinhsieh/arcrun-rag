package collector

import "testing"

// inkstone/arcrun-rag#507 第 9 則：已經失敗滿 8 次、被暫停自動重試的檔，
// 按「立刻同步」（資料夾裡的 sync-now）要真的重跑；不按則仍照退避窗口，不會白燒額度。
func TestShouldRetry_SyncNowRerunsFilesStoppedAfterEightFailures(t *testing.T) {
	const msg = "本地萃取失敗：雲端萃取失敗（HTTP 502）：雲端萃取：AI 沒有回傳內容"
	m := newRetryTestManifest("a.pdf")
	e := m.Entries["a.pdf"]
	e.FailCount, e.NextRetry, e.LastError, e.FailLintRev = MaxFailBeforeSkip, 1<<40, msg, lintGateRevision
	if m.ShouldRetry("a.pdf", 1000, false) {
		t.Fatal("沒按「立刻同步」時，退避窗口內不該重試")
	}
	if !m.ShouldRetry("a.pdf", 1000, true) {
		t.Fatal("按了「立刻同步」，滿 8 次停下來的檔要重跑")
	}
}
