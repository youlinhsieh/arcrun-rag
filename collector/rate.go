package collector

import (
	"os"
	"path/filepath"
	"sort"
	"time"
)

// IngestedSince 數一個帳號底下各監看資料夾的 manifest 裡，「送上雲端的時間」晚於 since 的份數。
// 給畫面的「近一小時送了幾份」用（inkstone/arcrun-rag#240 c18413）：要量得出「變快了沒」，
// 數字就得來自每份檔實際送上去的時間（manifest.IngestedAt），不是另記一份會漂的計數。
func IngestedSince(manifestBase, cypherURL string, roots []string, since time.Time) int {
	n, _ := IngestedRecent(manifestBase, cypherURL, roots, since, 0)
	return n
}

// RecentSent＝最近送上雲端的一份檔（#428）。
type RecentSent struct {
	Path    string `json:"path"`     // 絕對路徑
	At      int64  `json:"at"`       // 送上的時間（unix 秒）
	TookSec int    `json:"took_sec"` // 那一次花了多久（不知道＝0）
}

// IngestedRecent：同一次讀帳本，同時數「since 之後送上幾份」並列出最近送上的 max 份（新的在前）。
// #428（leo 12-22 實機）：改了已同步的檔，送得快、面板「最近」欄又只在展開資料夾樹時才有東西
// ⇒ 看起來完全沒反應。最近送上的檔就是帳本裡的 IngestedAt，不另記一份。
func IngestedRecent(manifestBase, cypherURL string, roots []string, since time.Time, max int) (int, []RecentSent) {
	n := 0
	cut := since.Unix()
	var recent []RecentSent
	for _, r := range roots {
		abs, err := filepath.Abs(r)
		if err != nil {
			continue
		}
		p := ManifestPathFor(manifestBase, cypherURL, abs)
		if _, err := os.Stat(p); err != nil {
			continue
		}
		m, err := LoadManifest(p, abs)
		if err != nil {
			continue
		}
		for rel, e := range m.Entries {
			if e == nil || e.IngestedHash == "" {
				continue
			}
			if e.IngestedAt >= cut {
				n++
			}
			if max > 0 && e.IngestedAt > 0 && e.IngestedHash == e.ContentHash {
				path := rel
				if !filepath.IsAbs(path) {
					path = filepath.Join(abs, rel)
				}
				recent = append(recent, RecentSent{Path: path, At: e.IngestedAt, TookSec: e.LastTookSec})
			}
		}
	}
	sort.SliceStable(recent, func(i, j int) bool {
		if recent[i].At != recent[j].At {
			return recent[i].At > recent[j].At
		}
		return recent[i].Path < recent[j].Path
	})
	if max > 0 && len(recent) > max {
		recent = recent[:max]
	}
	return n, recent
}
