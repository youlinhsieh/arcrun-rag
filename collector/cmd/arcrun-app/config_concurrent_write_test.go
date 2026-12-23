// config_concurrent_write_test.go — arcrun-rag#487：設定檔「整份讀→改→整份寫」沒有鎖，
// 兩條路交錯時後寫的那份會把先寫的那份整個蓋掉。
//
// 現場（leo 2026-12-23，0.18.143／0.18.145）：移除舊資料夾 A（雲端也收回）後立刻加新資料夾 B，
// 引擎重啟時「看守 0 個資料夾」。畫面每秒呼叫一次 GetState，它會讀設定、清掉「收乾淨了」的收回資料夾、
// 再把**它剛讀到的那份**寫回去；AddFolder 在它讀完、寫回之前把 B 存進去 ⇒ B 被 GetState 的舊快照蓋掉。
//
// 本檔把那個交錯重複跑很多輪：不管誰先誰後，B 都必須留在看守清單裡、A 必須被清掉。
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func writeRetiringDone(t *testing.T, path string) {
	t.Helper()
	b, _ := json.Marshal(map[string]any{
		"retiring": map[string]any{path: map[string]any{"done": true, "remaining": 0}},
	})
	if err := os.WriteFile(statusPath(), b, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestAddFolderSurvivesConcurrentGetStatePrune(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("LOCALAPPDATA", home)
	_ = os.MkdirAll(appDir(), 0o755)

	const rounds = 400
	lost := 0
	for i := 0; i < rounds; i++ {
		newTestCfgWithFolder(t, "/kb/A")
		a := &App{}
		if err := a.RemoveFolder(0, "/kb/A", true, false); err != nil {
			t.Fatal(err)
		}
		writeRetiringDone(t, "/kb/A")

		var wg sync.WaitGroup
		wg.Add(3)
		go func() { defer wg.Done(); _ = a.GetState() }()
		go func() { defer wg.Done(); _ = a.GetState() }()
		go func() { defer wg.Done(); _ = a.AddFolder(0, "/kb/B") }()
		wg.Wait()
		_ = a.GetState() // 收尾：確保「收乾淨了」那一筆一定清掉

		cfg, err := loadCfg()
		if err != nil {
			t.Fatal(err)
		}
		got := strings.Join(cfg.Accounts[0].WatchFolders, ",")
		if !strings.Contains(got, "/kb/B") {
			lost++
		}
		if len(cfg.Accounts[0].RetiringFolders) != 0 {
			t.Fatalf("第 %d 輪：收乾淨的 /kb/A 還留在 retiring_folders：%v", i, cfg.Accounts[0].RetiringFolders)
		}
	}
	if lost > 0 {
		t.Fatalf("🔴 #487：%d／%d 輪新加的 /kb/B 被同時跑的 GetState 用舊快照蓋掉（引擎因此看守 0 個資料夾）", lost, rounds)
	}
}

// 兩個 AddFolder 同時進來（連按、畫面清單還沒更新就再按一次）：兩個都要在。
func TestConcurrentAddFoldersBothKept(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("LOCALAPPDATA", home)
	_ = os.MkdirAll(appDir(), 0o755)

	for i := 0; i < 200; i++ {
		newTestCfgWithFolder(t, "/kb/A")
		a := &App{}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); _ = a.AddFolder(0, "/kb/B") }()
		go func() { defer wg.Done(); _ = a.AddFolder(0, "/kb/C") }()
		wg.Wait()
		cfg, _ := loadCfg()
		got := strings.Join(cfg.Accounts[0].WatchFolders, ",")
		if !strings.Contains(got, "/kb/B") || !strings.Contains(got, "/kb/C") {
			t.Fatalf("第 %d 輪：同時加兩個資料夾，少了一個：%s", i, got)
		}
	}
}

// leo 的那次操作原樣走一遍（arcrun-rag#487）：移除 A 並選「雲端也收回」，接著加 B，畫面每秒 GetState。
// 驗：B 在看守、A 在收回中、app.log 每次寫設定都有一行（動作＋看守幾個＋收回中幾個）。
// 把 app.log 全文印出來，Windows 上跑時貼回票上。
func TestRemoveTakedownThenAddKeepsBAndLogs(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("LOCALAPPDATA", home)
	_ = os.MkdirAll(appDir(), 0o755)
	newTestCfgWithFolder(t, "/kb/A")
	a := &App{}
	if err := a.RemoveFolder(0, "/kb/A", true, false); err != nil {
		t.Fatal(err)
	}
	_ = a.GetState()
	if err := a.AddFolder(0, "/kb/B"); err != nil {
		t.Fatal(err)
	}
	_ = a.GetState()
	cfg, err := loadCfg()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(cfg.Accounts[0].WatchFolders, ","), "/kb/B") {
		t.Fatalf("B 不在看守清單：%v", cfg.Accounts[0].WatchFolders)
	}
	logb, _ := os.ReadFile(filepath.Join(appDir(), "app.log"))
	t.Logf("app.log 全文：\n%s", logb)
	if strings.Count(string(logb), "設定檔已寫入") < 2 {
		t.Fatalf("每次寫設定都該留一行，實際不到 2 行")
	}
	if strings.Contains(string(logb), "dk1.") || strings.Contains(string(logb), "abc123") {
		t.Fatalf("app.log 不該含金鑰")
	}
}
