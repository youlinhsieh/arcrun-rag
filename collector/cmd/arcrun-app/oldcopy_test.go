package main

// oldcopy_test.go — inkstone/arcrun-collector#4：舊下載版 exe 的提示泡泡與讓位；最新版本號。

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStoreVersionFromCatalog(t *testing.T) {
	body := `{"Product":{"DisplaySkuAvailabilities":[{"Sku":{"Properties":{"Packages":[
		{"PackageFullName":"Uncle6.Arcrun_0.18.9.0_x64__x8r1vgsb5ndhr"},
		{"PackageFullName":"Uncle6.Arcrun_0.18.126.0_x64__x8r1vgsb5ndhr"}]}}}]}}`
	v, err := storeVersionFromCatalog([]byte(body))
	if err != nil || v != "0.18.126" {
		t.Fatalf("got %q %v", v, err)
	}
	if _, err := storeVersionFromCatalog([]byte(`{}`)); err == nil {
		t.Fatal("沒有套件應回錯誤，不猜版號")
	}
}

func TestHelperStatus_AlwaysCarriesLatest(t *testing.T) {
	stubStoreVersion(t, "0")
	resetFlow(t)
	setKnownLatest("v0.18.150")
	u := buildHelperStatus(UIState{Version: "0.18.141"}).Helper.Update
	if u == nil || u.Latest != "0.18.150" || u.Phase != "" {
		t.Fatalf("沒按更新時也要帶最新版本號：%+v", u)
	}
}

const oldLog = `2026-12-01T10:00:00+08:00  ──── 啟動 Arcrun v0.18.126（windows/amd64，go go1.25）
2026-12-01T10:00:00+08:00  執行檔：C:\Users\a\Desktop\Arcrun.exe；Microsoft Store 套件內＝false；pid 1
2026-12-02T10:00:00+08:00  執行檔：C:\Users\a\Downloads\arcrun-app.exe；Microsoft Store 套件內＝true；pid 2
2026-12-03T10:00:00+08:00  執行檔：C:\Program Files\WindowsApps\Uncle6.Arcrun_0.18.150.0_x64__x\Arcrun.exe；Microsoft Store 套件內＝true；pid 3
2026-12-03T10:00:00+08:00  執行檔：C:\Windows\notepad.exe；Microsoft Store 套件內＝false；pid 4
`

func TestOldExePathsFromLog(t *testing.T) {
	f := filepath.Join(t.TempDir(), "app.log")
	if err := os.WriteFile(f, []byte(oldLog), 0o644); err != nil {
		t.Fatal(err)
	}
	got := oldExePathsFromLog(f, "")
	want := []string{`C:\Users\a\Downloads\arcrun-app.exe`, `C:\Users\a\Desktop\Arcrun.exe`}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("got %q", got)
	}
}

// 正在跑的舊 exe（含它的同步子行程，同一個路徑）要被結束；別的行程不准碰。
func TestTakeOverFromOldExe_EndsOnlyOldCopies(t *testing.T) {
	asPackage(t, true)
	dir := t.TempDir()
	old := filepath.Join(dir, "Arcrun.exe")
	if err := os.WriteFile(old, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	appLog("執行檔：%s；Microsoft Store 套件內＝false；pid 1", old)

	oa, ol, oe := oldCopyApplies, listProcesses, endProcess
	t.Cleanup(func() { oldCopyApplies, listProcesses, endProcess = oa, ol, oe; oldCopyPaths = nil })
	oldCopyApplies = func() bool { return true }
	self := uint32(os.Getpid())
	listProcesses = func() []runningProc {
		return []runningProc{{PID: self, Path: old}, {PID: 11, Path: old}, {PID: 12, Path: old},
			{PID: 13, Path: `C:\Program Files\WindowsApps\x\Arcrun.exe`}, {PID: 14, Path: `C:\other.exe`}}
	}
	var killed []uint32
	endProcess = func(pid uint32, _ time.Duration) error { killed = append(killed, pid); return nil }

	takeOverFromOldExe()
	if len(killed) != 2 || killed[0] != 11 || killed[1] != 12 {
		t.Fatalf("只該結束舊 exe：%v", killed)
	}
	if _, err := os.Stat(old); err != nil {
		t.Fatal("不准刪使用者的檔案")
	}

	// 泡泡：檔案還在就亮；按 × 之後不再出現。
	st := buildHelperStatus(UIState{})
	if st.Helper.OldCopy == nil || st.Helper.OldCopy.Path != old {
		t.Fatalf("舊 exe 還在應帶 old_copy：%+v", st.Helper.OldCopy)
	}
	h := newFakeHost()
	handleHelperAction(h, &directConfig{}, -1, incoming{Action: "dismiss-old-copy"})
	if len(h.dismissed) != 1 {
		t.Fatalf("× 應記下關閉：%v", h.dismissed)
	}
	if buildHelperStatus(UIState{}).Helper.OldCopy != nil {
		t.Fatal("按過 × 不該再出現")
	}
}

func TestOldCopy_GoneFileNoBubble(t *testing.T) {
	asPackage(t, true)
	t.Cleanup(func() { oldCopyPaths = nil })
	oldCopyPaths = []string{filepath.Join(t.TempDir(), "Arcrun.exe")}
	if p, _ := currentOldCopy(); p != "" {
		t.Fatalf("檔案刪掉了就不該再提示：%s", p)
	}
}

func TestOldCopy_OnlyStorePackageOnWindows(t *testing.T) {
	asPackage(t, false)
	if oldCopyApplies() {
		t.Fatal("非 Store 套件（含下載版 exe 自己）不該結束任何行程、也不該提示")
	}
}
