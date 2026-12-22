package main

// oldcopy.go — 商店版裝好後，舊的下載版 exe 還在（inkstone/arcrun-collector#4）
//
// leo 2026-12-19：「在裝好以後跳出一個泡泡告訴他可以刪了，他可以按叉叉關掉，但不刪除也沒事。」
//
// 兩件事：
//  ① 不刪也沒事：舊 exe 與商店版共用單一實例鎖，誰先開誰贏；舊 exe 若正在跑（收在系統匣），
//     開商店版只會叫醒舊視窗。所以商店版啟動時，先把正在跑的舊 exe（含它的同步子行程）結束掉。
//     反過來（商店版在跑、又點了舊 exe）舊 exe 自己就讓位，不必處理。
//  ② 提示泡泡：舊 exe 檔案還在就告訴使用者可以刪；按 × 之後不再出現；我們不替他刪檔。
//
// 舊 exe 在哪：它每次啟動都把自己的路徑寫進 ~/.arcrun-rag/app.log（bootlog.go，#387），
// 所以不掃磁碟，只認紀錄裡出現過、檔名帶 arcrun、不在 WindowsApps 裡的 exe。

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"arcrun-rag/collector/channel"
)

// bootLogMarker 與 bootTrace 寫出的那一行同形：「執行檔：<路徑>；Microsoft Store 套件內＝…」
const (
	bootLogMarker = "執行檔："
	bootLogEnd    = "；Microsoft Store 套件內"
)

// isOldExePath：是不是「下載版小幫手的 exe」——副檔名 .exe、檔名帶 arcrun、不在 Store 套件目錄。
func isOldExePath(p, self string) bool {
	low := strings.ToLower(p)
	base := low
	if i := strings.LastIndexAny(base, `\/`); i >= 0 {
		base = base[i+1:]
	}
	return strings.HasSuffix(base, ".exe") && strings.Contains(base, "arcrun") &&
		!pathInsidePackageStore(p) && !strings.EqualFold(p, self)
}

// oldExePathsFromLog 從啟動紀錄撈舊 exe 路徑，最近啟動的排前面、不重複。
func oldExePathsFromLog(logFile, self string) []string {
	f, err := os.Open(logFile)
	if err != nil {
		return nil
	}
	defer f.Close()
	var seen []string
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 4<<20)
	for sc.Scan() {
		line := sc.Text()
		i := strings.Index(line, bootLogMarker)
		if i < 0 {
			continue
		}
		rest := line[i+len(bootLogMarker):]
		j := strings.Index(rest, bootLogEnd)
		if j < 0 {
			continue
		}
		p := rest[:j]
		if !isOldExePath(p, self) {
			continue
		}
		for k, s := range seen {
			if strings.EqualFold(s, p) {
				seen = append(seen[:k], seen[k+1:]...)
				break
			}
		}
		seen = append(seen, p)
	}
	for i, j := 0, len(seen)-1; i < j; i, j = i+1, j-1 {
		seen[i], seen[j] = seen[j], seen[i]
	}
	return seen
}

// oldCopyApplies：只有「Windows 正式版的 Store 套件」需要管舊 exe。測試換掉它。
var oldCopyApplies = func() bool {
	return isWindows() && packageIdentity() && channel.Current().Name == "prod"
}

var (
	oldCopyMu    sync.Mutex
	oldCopyPaths []string
)

func findOldCopies() []string {
	if !oldCopyApplies() {
		return nil
	}
	self, _ := os.Executable()
	return oldExePathsFromLog(filepath.Join(appDir(), "app.log"), self)
}

// runningProc 是一個正在跑的行程。
type runningProc struct {
	PID  uint32
	Path string
}

// listProcesses／endProcess：Windows 實作在 oldcopy_windows.go，測試換掉。
var (
	listProcesses = platformProcesses
	endProcess    = platformEndProcess
)

// takeOverFromOldExe 在搶單一實例鎖之前呼叫：記下舊 exe 在哪，並結束正在跑的舊 exe。
func takeOverFromOldExe() {
	paths := findOldCopies()
	oldCopyMu.Lock()
	oldCopyPaths = paths
	oldCopyMu.Unlock()
	if len(paths) == 0 {
		return
	}
	self := uint32(os.Getpid())
	for _, p := range listProcesses() {
		if p.PID == self {
			continue
		}
		for _, old := range paths {
			if !strings.EqualFold(p.Path, old) {
				continue
			}
			if err := endProcess(p.PID, 5*time.Second); err != nil {
				appLog("舊版小幫手還在跑，結束失敗（pid %d）：%v", p.PID, err)
			} else {
				appLog("舊版小幫手還在跑，已結束（pid %d）", p.PID)
			}
			break
		}
	}
}

// currentOldCopy：要不要跳泡泡。檔案還在、且使用者沒按過 ×，回它的路徑與關閉鍵。
func currentOldCopy() (path, key string) {
	oldCopyMu.Lock()
	paths := oldCopyPaths
	oldCopyMu.Unlock()
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			continue // 使用者已經刪掉了
		}
		k := "oldcopy:" + strings.ToLower(p)
		if isDismissed(k) {
			continue
		}
		return p, k
	}
	return "", ""
}
