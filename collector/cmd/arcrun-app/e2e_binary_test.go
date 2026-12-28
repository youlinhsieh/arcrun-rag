package main

import (
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

// buildTestBinary 編一份真的 arcrun-app 執行檔給 e2e 測試跑（#507）。
// Windows 上 go build -o 不會自動補 .exe，而 exec 用 PATHEXT 找執行檔，
// 沒副檔名就拉不起來——四支 e2e 在 Windows 全因此假紅（或假綠）。
func buildTestBinary(t *testing.T, name string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	bin := filepath.Join(t.TempDir(), name)
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("編不出執行檔：%v\n%s", err, out)
	}
	return bin
}
