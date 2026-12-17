// progress_test.go — t210 統計層。守的是 leo 08-08 定的兩條驗法：
//
//	① 四個數字相加要等於總數（「不准有對不起來的組合」——這整批的起因就是數字對不起來）
//	② 分類收斂：認不出來的一律進「其他」，不准為新錯誤一直長文案
package collector

import (
	"testing"
	"time"
)

func mkEntry(content, ingested string, failCount int) *ManifestEntry {
	return &ManifestEntry{ContentHash: content, IngestedHash: ingested, FailCount: failCount}
}

// 🔴 leo 08-08 驗法①：相加必須等於總數。
func TestProgress_SumEqualsTotal(t *testing.T) {
	m := &Manifest{Entries: map[string]*ManifestEntry{
		"done1.md":    mkEntry("h1", "h1", 0),               // 已完成
		"done2.md":    mkEntry("h2", "h2", 0),               // 已完成
		"changed.md":  mkEntry("h3new", "h3old", 0),         // 改過了，要重送 → 待處理
		"fresh.md":    mkEntry("h4", "", 0),                 // 從沒送過 → 待處理
		"retrying.md": mkEntry("h5", "", 3),                 // 退避中，但還沒放棄 → 待處理
		"givenup.md":  mkEntry("h6", "", MaxFailBeforeSkip), // 已放棄自動重試 → 卡住
	}}
	p := m.Progress()

	if p.Total != 6 {
		t.Fatalf("總數應為 6，got %d", p.Total)
	}
	if p.Done != 2 || p.Pending != 3 || p.Stuck != 1 {
		t.Fatalf("分佈錯：Done=%d Pending=%d Stuck=%d（want 2/3/1）", p.Done, p.Pending, p.Stuck)
	}
	if sum := p.Done + p.Pending + p.Stuck + p.Unreadable; sum != p.Total {
		t.Fatalf("🔴 數字對不起來：%d+%d+%d+%d=%d ≠ 總數 %d\n"+
			"（這正是 Evan 2026-08-08 回報的病，不准再發生）",
			p.Done, p.Pending, p.Stuck, p.Unreadable, sum, p.Total)
	}
}

// 已放棄重試的不可以混進「待處理」——否則使用者會一直等一件永遠不會發生的事。
func TestProgress_GivenUpIsNotPending(t *testing.T) {
	m := &Manifest{Entries: map[string]*ManifestEntry{
		"givenup.md": mkEntry("h", "", MaxFailBeforeSkip),
	}}
	p := m.Progress()
	if p.Pending != 0 || p.Stuck != 1 {
		t.Fatalf("放棄重試的該算 Stuck 不是 Pending：Pending=%d Stuck=%d", p.Pending, p.Stuck)
	}
}

// 多資料夾／多帳號時首頁講的是總量。
func TestProgress_Add(t *testing.T) {
	a := SyncProgress{Total: 9000, Done: 101, Pending: 8879, Stuck: 20}
	b := SyncProgress{Total: 10, Done: 10}
	got := a.Add(b)
	if got.Total != 9010 || got.Done != 111 || got.Pending != 8879 || got.Stuck != 20 {
		t.Fatalf("累加錯：%+v", got)
	}
}

// 分類用的是實撞過的錯誤原文，不是猜的。
func TestClassifyFailure_RealWorldMessages(t *testing.T) {
	cases := []struct{ raw, want string }{
		{"4006: you have used up your daily free allocation of 10,000 neurons", FailQuotaExhausted},
		{"轉檔失敗（a.pdf）：檔案裡沒有可抽取的文字", FailNoTextInFile},
		{"尚未支援的檔案格式：.pages", FailUnsupportedFormat},
		{"上次失敗（第 5 次），5h38m38s 後重試｜原因：4006 neurons", FailQuotaExhausted},
		{"connection reset by peer", FailOther},
		{"", FailOther},
	}
	for _, c := range cases {
		if got := ClassifyFailure(c.raw); got != c.want {
			t.Errorf("ClassifyFailure(%q) = %q, want %q", c.raw, got, c.want)
		}
	}
}

// 統計只出分類與份數；份數 0 的分類不佔畫面。
func TestBuildFailureBreakdown(t *testing.T) {
	b := BuildFailureBreakdown([]string{
		"4006 neurons", "4006 neurons",
		"尚未支援的檔案格式：.pages",
		"something we have never seen",
	})
	if b.Total != 4 {
		t.Fatalf("總數應為 4，got %d", b.Total)
	}
	if len(b.Groups) != 3 {
		t.Fatalf("應有 3 個非零分類（0 的不出現），got %d：%+v", len(b.Groups), b.Groups)
	}
	// 順序固定，畫面才不會每次重排
	want := []FailureGroup{
		{FailUnsupportedFormat, 1},
		{FailQuotaExhausted, 2},
		{FailOther, 1},
	}
	for i, w := range want {
		if b.Groups[i] != w {
			t.Fatalf("第 %d 組 = %+v, want %+v（順序須照 FailCategories）", i, b.Groups[i], w)
		}
	}
	// 分組份數加起來要等於總數（同「數字對得起來」的不變式）
	sum := 0
	for _, g := range b.Groups {
		sum += g.Count
	}
	if sum != b.Total {
		t.Fatalf("分組加總 %d ≠ 總數 %d", sum, b.Total)
	}
}

// #240 c18620：同目錄同名不同格式的副本不算獨立一份原文件；無法處理的不躺在排隊。
func TestProgressFormatDupAndUnprocessable(t *testing.T) {
	m := &Manifest{Entries: map[string]*ManifestEntry{
		"d/a.docx":  {ContentHash: "h1", IngestedHash: "h1"},                  // 完成
		"d/a.md":    {ContentHash: "h2", FormatDupOf: "d/a.docx"},             // 副本：不計
		"d/big.pdf": {ContentHash: "h3", FailCount: 1, LastError: "轉檔失敗"},  // 第一次撞就是 !N
		"d/new.md":  {ContentHash: "h4"},                                      // 真排隊
		"e/new.md":  {ContentHash: "h5", FailCount: 2, LastError: "HTTP 500"}, // 暫時性失敗：仍排隊
	}}
	p := m.Progress()
	if p.Total != 4 || p.Done != 1 || p.Stuck != 1 || p.Pending != 2 {
		t.Fatalf("got %+v", p)
	}
	if p.Total != p.Done+p.Pending+p.Stuck+p.Unreadable {
		t.Fatalf("不變式破了 %+v", p)
	}
}

// #246 c18745：舊版「檔太大、沒收」的病歷不是用戶的錯——排隊重來（走分次續讀），不算 !N、不算停工。
func TestLegacyTooBigIsRequeuedNotStuck(t *testing.T) {
	old := "這份檔太大了…所以這次沒有收它。把它拆成幾份小一點的檔"
	e := &ManifestEntry{ContentHash: "h", FailCount: MaxFailBeforeSkip, LastError: old, NextRetry: 1 << 40}
	m := &Manifest{Entries: map[string]*ManifestEntry{"KB/assets/nri.pdf": e}}
	p := m.Progress()
	if p.Stuck != 0 || p.Errors() != 0 || p.Pending != 1 || p.Total != p.Done+p.Pending+p.Stuck+p.Unreadable {
		t.Fatalf("舊版太大病歷不該算出錯：%+v", p)
	}
	if FixableKind(old) != "" {
		t.Fatalf("太大了不再是用戶要修的事")
	}
	if !m.ShouldRetry("KB/assets/nri.pdf", 100, false) {
		t.Fatalf("舊版太大病歷該立刻重排")
	}
	if stalledEntry(e) {
		t.Fatalf("不該算停工")
	}
}

// #246 c18750：掃描檔（沒有文字層）歸不支援：不進分母、不進 !N、樹上算進「不收」。
func TestNoTextScanIsUnsupportedNotError(t *testing.T) {
	m := &Manifest{Entries: map[string]*ManifestEntry{
		"KB/assets/scan.pdf": {ContentHash: "h", FailCount: MaxFailBeforeSkip, LastError: "本地萃取失敗：轉檔失敗（x）：檔案裡沒有可抽取的文字"},
		"KB/a.md":            {ContentHash: "a", IngestedHash: "a"},
	}}
	p := m.Progress()
	if p.Total != 1 || p.Errors() != 0 || p.NoText != 1 {
		t.Fatalf("%+v", p)
	}
	if stalledEntry(m.Entries["KB/assets/scan.pdf"]) {
		t.Fatal("不算停工")
	}
}

// inkstone/arcrun-rag#458：大前地端（AI＝Lemonade，不用 Workers AI、剎車已關）17 份裡 15 份
// 被講成「今天的 AI 額度用完了」。真因是地端 AI 回得太慢等到逾時——那幾句逾時話結尾是
// 「稍後會自動恢復」，被舊的寬鬆識別字誤認成額度。原文照 stallguard.go／cloudcallerr.go 的格式。
func TestClassifyFailure_SlowIsNotQuota(t *testing.T) {
	host := "arcrunrag.kencnc.com:8443"
	slow := []string{
		"本地萃取失敗：「請雲端讀一份文件」等了 241 秒，知識庫「" + host + "」回得太慢；這一輪先跳過，其他資料夾照常同步，稍後會自動恢復。",
		"本地萃取失敗：「請雲端讀一份文件」等了 300 秒，知識庫「" + host + "」沒有回應；這一輪先跳過，其他資料夾照常同步，稍後會自動恢復。",
		"本地萃取失敗：「請雲端讀一份文件」等了 90 秒，知識庫「" + host + "」沒有回應；稍後會自動恢復。",
		"知識庫「" + host + "」現在回得太慢（連續 2 件事都等不到回覆），這一輪先跳過它；其他資料夾照常同步，稍後會自動恢復。",
		"本地萃取失敗：整理第 3／9 段時：知識庫回得太慢，等不到回應（context deadline exceeded (Client.Timeout exceeded while awaiting headers)）",
		"本地萃取失敗：整理第 1／2 段時：連線在中途被切斷（unexpected EOF）",
	}
	for _, raw := range slow {
		if got := ClassifyFailure(raw); got != FailCloudSlow {
			t.Errorf("ClassifyFailure(%q) = %q, want %q", raw, got, FailCloudSlow)
		}
	}
	// 路由暫停句裡有「雲端額度用光」四個字，但它講的是「這條路連續失敗」，不准猜成 AI 額度。
	route := "知識庫「" + host + "」的「請雲端讀一份文件」這條路連續失敗 5 次（HTTP 502），先停 15m0s 再試，避免一直重撞把雲端額度用光；稍後會自動恢復。"
	if got := ClassifyFailure(route); got == FailQuotaExhausted {
		t.Errorf("路由暫停句被歸成 AI 額度：%q", route)
	}
	// 真的額度用完照舊歸額度：上游原文、QuotaNotice 三句話（兩個分支）。
	now := time.Date(2026, 12, 14, 5, 0, 0, 0, time.UTC)
	reset := nextQuotaResetTaiwan(now)
	quota := []string{
		"本地萃取失敗：Workers AI 執行失敗：4006: you have used up your daily free allocation of 10,000 neurons",
		buildQuotaNotice(now, 3, reset).Combined(),
		buildQuotaNotice(now, 0, reset).Combined(),
	}
	for _, raw := range quota {
		if got := ClassifyFailure(raw); got != FailQuotaExhausted {
			t.Errorf("真的額度用完應歸 %q，ClassifyFailure(%q) = %q", FailQuotaExhausted, raw, got)
		}
	}
	// 兩個面板同一句話：StallReason 也要說「知識庫回應太慢」。
	if _, label := StallReason(slow[0]); label != FailCloudSlow {
		t.Errorf("StallReason 與 ClassifyFailure 措辭不一致：%q vs %q", label, FailCloudSlow)
	}
}
