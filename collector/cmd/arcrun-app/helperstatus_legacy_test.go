package main

import (
	"strings"
	"testing"

	"arcrun-rag/collector"
)

// #418 第 13 則（leo 12-05：「小幫手那些指標都是有意義的，是經過迭代產生的，不能直接拿掉」）：
// 舊畫面上的每個指標都要出現在交給 Portal 底部列的快照裡。
func TestHelperStatusCarriesLegacyMetrics(t *testing.T) {
	old := helperUpdateReady
	helperUpdateReady = func() bool { return true }
	defer func() { helperUpdateReady = old }()
	stubStoreVersion(t, "0") // 清掉別的測試留下的最新版號

	sent := 7
	st := UIState{
		Version:       "0.18.132",
		EngineTrouble: true,
		Skipped:       &UISkipped{Title: "有 3 個檔案現在還讀不了", Files: []string{"a.doc", "b.doc"}, More: 1},
		Progress:      UIProgress{Groups: []UIFailGroup{{Category: "掃描檔", Count: 2}}},
		Quota:         &collector.QuotaNotice{Kind: "d1_write", Headline: "雲端資料庫寫入額度用完", ResumeAt: "2026-12-06T08:00:00+08:00", Account: "公司"},
		QuotaMeter:    &collector.QuotaMeter{Account: "a.workers.dev", BatchKnown: true, BatchTotalDays: 3, BatchDayNo: 2},
		Stalls:        []UIStall{{Account: "公司", Label: "PDF 轉不出字", Count: 4, State: "reported", Ticket: "inkstone/arcrun-rag#1"}},
		Accounts: []UIAccount{{
			Name: "公司", Host: "a.workers.dev",
			Folders:      []UIFolder{{Path: "/x", Done: 5, Total: 9, Errors: 1, Sync: "working"}},
			Progress:     &UIProgress{Total: 10, Done: 5, Waiting: 4, Errors: 1},
			SentHour:     &sent,
			State:        "unsolvable", Why: "轉不出字", N: 1, Reported: true,
			CloudVerMine: "1.4.383", CloudVerLatest: "1.4.384", CloudVerStale: true,
			Trouble:      &UITrouble{Count: 2, Title: "自動重試中"},
			Usage:        &UIUsage{Plan: "free", Level: "warn"},
		}},
	}
	enc := buildHelperStatus(st).encode()
	for _, want := range []string{
		`"engine_trouble":true`, `"skipped":{"title":"有 3 個檔案現在還讀不了","count":3}`, `"update":{"ready":true}`,
		`"files":{"total":10,"done":5,"waiting":4,"errors":1,"groups":[{"category":"掃描檔","count":2}]}`,
		`"sent_hour":7`, `"problem":{"state":"unsolvable","why":"轉不出字","n":1,"reported":true}`,
		`"cloud":{"mine":"1.4.383","latest":"1.4.384","stale":true}`, `"retry":{"count":2,"title":"自動重試中"}`,
		`"batch":{"day":2,"total":3}`, `"headline":"雲端資料庫寫入額度用完"`, `"queued":4`,
		`"stalls":[{"label":"PDF 轉不出字","count":4,"state":"reported","ticket":"inkstone/arcrun-rag#1"}]`,
		`"usage":{"plan":"free"`, `"done":5,"total":9`,
	} {
		if !strings.Contains(enc, want) {
			t.Errorf("快照少了舊畫面的指標 %s\n快照：%s", want, enc)
		}
	}
}
