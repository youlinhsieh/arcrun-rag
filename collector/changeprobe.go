// changeprobe.go — 閒置退避期間的「輕量變更探針」（inkstone/arcrun-rag#428）。
//
// 病：#350 把閒置輪詢退避到最長 60 秒（為了 CPU），副作用是用戶改了檔，最多要等約 60 秒
// 才有任何動靜，等的期間畫面沒有「發現變更」的回饋，看起來像沒反應。
//
// 解：退避期間每隔幾秒只做一件很輕的事——走一遍看守資料夾、只比對「檔案數＋大小＋修改時間」
// 的指紋（不讀檔、不比 .gitignore、不碰帳本 JSON）。指紋變了才提前開一輪；沒變就什麼都不做。
// 🔴 不把 #350 的 CPU 問題帶回來：探針間隔會隨它自己的耗時拉長（耗時 × probeDutyFactor），
// 檔再多，探針佔用也不超過約 2.5%；走訪量超過 probeMaxEntries 就放棄探針、退回原本的退避輪詢。
package collector

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	probeMinInterval = 5 * time.Second
	probeDutyFactor  = 40
	probeMaxEntries  = 200000
)

// probeSkipDir＝探針不下去走的資料夾：隱藏資料夾（含小幫手自己寫的 .wiki）與常見的大型依賴／建置目錄，
// 它們的變動不該把引擎叫醒（真的有改到會在下一個定時輪被看到）。
func probeSkipDir(name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	switch name {
	case "node_modules", "__pycache__", "$RECYCLE.BIN":
		return true
	}
	return false
}

// folderFingerprint＝看守資料夾們的指紋。ok=false 表示走訪量爆表、探針不適用。
// 指紋只看一般檔案的 大小＋修改時間（含檔數），改內容、新增、刪除、改名都會變。
func folderFingerprint(roots []string) (fp uint64, ok bool) {
	n := 0
	for _, root := range roots {
		stop := false
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil // 讀不到的就當不存在；真正的處理留給正式的一輪
			}
			if d.IsDir() {
				if p != root && probeSkipDir(d.Name()) {
					return filepath.SkipDir
				}
				return nil
			}
			n++
			if n > probeMaxEntries {
				stop = true
				return filepath.SkipAll
			}
			if !d.Type().IsRegular() {
				return nil
			}
			info, ierr := d.Info()
			if ierr != nil {
				return nil
			}
			fp += mixFingerprint(p, info)
			return nil
		})
		if stop {
			return 0, false
		}
	}
	return fp, true
}

// mixFingerprint：每個檔一個 64-bit 雜湊再相加（與走訪順序無關）。
func mixFingerprint(path string, info os.FileInfo) uint64 {
	h := uint64(14695981039346656037)
	for i := 0; i < len(path); i++ {
		h ^= uint64(path[i])
		h *= 1099511628211
	}
	h ^= uint64(info.Size())
	h *= 1099511628211
	h ^= uint64(info.ModTime().UnixNano())
	h *= 1099511628211
	return h
}

// changeProbe＝常駐迴圈用的探針狀態。
type changeProbe struct {
	roots    func() []string
	base     uint64
	baseOK   bool
	nextAt   time.Time
	disabled bool
}

// Rebase 在每一輪正式掃描「開始前」記下指紋：輪中途才改的檔，下一次探針就會看到差異。
func (c *changeProbe) Rebase(now time.Time) {
	if c.disabled {
		return
	}
	t0 := time.Now()
	c.base, c.baseOK = folderFingerprint(c.roots())
	if !c.baseOK {
		c.disabled = true
		return
	}
	c.nextAt = now.Add(probeInterval(time.Since(t0)))
}

// Check＝到了探針時間才走訪；回 true＝發現變更，呼叫端應立刻開一輪。
func (c *changeProbe) Check(now time.Time) bool {
	if c.disabled || !c.baseOK || now.Before(c.nextAt) {
		return false
	}
	t0 := time.Now()
	fp, ok := folderFingerprint(c.roots())
	if !ok {
		c.disabled = true
		return false
	}
	c.nextAt = now.Add(probeInterval(time.Since(t0)))
	if fp != c.base {
		c.base = fp
		return true
	}
	return false
}

func probeInterval(took time.Duration) time.Duration {
	d := took * probeDutyFactor
	if d < probeMinInterval {
		d = probeMinInterval
	}
	return d
}
