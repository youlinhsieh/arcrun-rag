package main

// senthour.go — 每個帳號近一小時送出幾份（inkstone/arcrun-rag#240 c18413）＋最近送上的檔（#428）
//
// 帳本上萬筆，GetState 又頻繁被畫面叫 ⇒ 每個帳號的結果快取。
// 快取只在帳本檔沒動過時沿用（看檔案的修改時間，便宜）；帳本一寫入就重讀，
// 剛送上的那份才會立刻出現在面板「最近」欄（#428，leo 12-22 實機：改了檔看起來完全沒反應）。
// 帳本沒動也最多沿用 30 秒（近一小時的份數會隨時間過期）。

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"arcrun-rag/collector"
)

const recentSentMax = 5

type sentCache struct {
	at     time.Time
	stamp  string
	n      int
	recent []collector.RecentSent
}

var (
	sentMu      sync.Mutex
	sentCache30 = map[string]sentCache{}
)

// manifestStamp＝這個帳號各監看資料夾帳本檔的修改時間＋大小（只 stat，不讀內容）。
func manifestStamp(cfg *directConfig, acc accountCfg) string {
	var b strings.Builder
	for _, r := range acc.WatchFolders {
		abs, err := filepath.Abs(r)
		if err != nil {
			continue
		}
		if fi, err := os.Stat(collector.ManifestPathFor(cfg.Manifest, acc.CypherURL, abs)); err == nil {
			b.WriteString(fi.ModTime().Format(time.RFC3339Nano))
			b.WriteByte('/')
			b.WriteString(strconv.FormatInt(fi.Size(), 10))
			b.WriteByte(';')
		}
	}
	return b.String()
}

func sentInfo(cfg *directConfig, acc accountCfg) (sentCache, bool) {
	if cfg == nil || cfg.Manifest == "" || acc.CypherURL == "" {
		return sentCache{}, false
	}
	key := acc.CypherURL
	stamp := manifestStamp(cfg, acc)
	sentMu.Lock()
	c, ok := sentCache30[key]
	sentMu.Unlock()
	if ok && c.stamp == stamp && time.Since(c.at) < 30*time.Second {
		return c, true
	}
	n, recent := collector.IngestedRecent(cfg.Manifest, acc.CypherURL, acc.WatchFolders, time.Now().Add(-time.Hour), recentSentMax)
	c = sentCache{at: time.Now(), stamp: stamp, n: n, recent: recent}
	sentMu.Lock()
	sentCache30[key] = c
	sentMu.Unlock()
	return c, true
}

func sentLastHour(cfg *directConfig, acc accountCfg) *int {
	c, ok := sentInfo(cfg, acc)
	if !ok {
		return nil
	}
	n := c.n
	return &n
}

// recentSent＝這個帳號最近送上的檔（新的在前，最多 5 份）。
func recentSent(cfg *directConfig, acc accountCfg) []collector.RecentSent {
	c, _ := sentInfo(cfg, acc)
	return c.recent
}
