package main

import (
	"testing"
	"time"

	collector "arcrun-rag/collector"
)

// #446：停工卡「同意通報」過、或檔案旁回報過，帳號卡就是已回報，不准再叫用戶回報。
func TestScopeReported_446(t *testing.T) {
	now := time.Now()
	host := "arcrun-cypher-executor.leo21c.workers.dev"
	empty := map[string]stallReport{}
	if scopeReported(empty, &collector.HelpStore{Items: map[string]collector.HelpEntry{}}, host, "", now) {
		t.Fatal("什麼都沒回報過，不該算已回報")
	}
	st := &collector.HelpStore{Items: map[string]collector.HelpEntry{}}
	st.Set(host, "cloud_slow", collector.HelpEntry{State: collector.HelpStateReported, At: now.Format(time.RFC3339), Ticket: "inkstone/arcrun-rag#442"})
	if !scopeReported(empty, st, host, "", now) || !scopeReported(empty, st, host, "/Users/x/KB", now) {
		t.Fatal("停工卡已通報（#442）卻沒算已回報")
	}
	if scopeReported(empty, st, "other.host", "", now) {
		t.Fatal("別的知識庫的通報不該算進來")
	}
	old := &collector.HelpStore{Items: map[string]collector.HelpEntry{}}
	old.Set(host, "cloud_slow", collector.HelpEntry{State: collector.HelpStateDeclined, At: now.Format(time.RFC3339)})
	if scopeReported(empty, old, host, "", now) {
		t.Fatal("說「不用了」不是回報")
	}
	files := map[string]stallReport{problemKey(host, "/Users/x/KB") + "|a/b.pdf": {}}
	if !scopeReported(files, nil, host, "", now) || !scopeReported(files, nil, host, "/Users/x/KB", now) {
		t.Fatal("檔案旁回報過卻沒算已回報")
	}
	if scopeReported(files, nil, host, "/Users/x/Other", now) {
		t.Fatal("別的資料夾的檔案回報不該算進這個資料夾")
	}
}

// #446：要回報的件數不算「讀不了」（格式不支援，例：舊版 .doc）。
func TestActivity_unsolvableExcludesUnreadable_446(t *testing.T) {
	out := activityOf(activityIn{P: collector.SyncProgress{Total: 10, Done: 1, Pending: 2, Stuck: 2, Unreadable: 5}, Known: true, Alive: true, SentHour: 0})
	if out.State != actUnsolvable || out.N != 2 {
		t.Fatalf("要 unsolvable／2 件，拿到 %s／%d", out.State, out.N)
	}
}
