package collector

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// inkstone/arcrun-rag#428：改檔、新增、刪除都要讓指紋變；隱藏資料夾（.wiki）的變動不算。
func TestFolderFingerprintDetectsChanges(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "a.txt")
	os.WriteFile(f, []byte("one"), 0o644)
	os.MkdirAll(filepath.Join(dir, ".wiki"), 0o755)

	fp0, ok := folderFingerprint([]string{dir})
	if !ok {
		t.Fatal("不該放棄探針")
	}
	if fp1, _ := folderFingerprint([]string{dir}); fp1 != fp0 {
		t.Fatal("沒動的資料夾指紋不該變")
	}

	os.WriteFile(filepath.Join(dir, ".wiki", "x.md"), []byte("gen"), 0o644)
	if fp, _ := folderFingerprint([]string{dir}); fp != fp0 {
		t.Fatal(".wiki 是小幫手自己寫的，不該叫醒引擎")
	}

	os.WriteFile(f, []byte("changed content"), 0o644)
	fp2, _ := folderFingerprint([]string{dir})
	if fp2 == fp0 {
		t.Fatal("改內容（大小變）指紋要變")
	}
	os.WriteFile(filepath.Join(dir, "b.txt"), []byte("n"), 0o644)
	fp3, _ := folderFingerprint([]string{dir})
	if fp3 == fp2 {
		t.Fatal("新增檔指紋要變")
	}
	os.Remove(f)
	if fp4, _ := folderFingerprint([]string{dir}); fp4 == fp3 {
		t.Fatal("刪檔指紋要變")
	}
}

func TestChangeProbeCheck(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "a.txt")
	os.WriteFile(f, []byte("one"), 0o644)
	p := &changeProbe{roots: func() []string { return []string{dir} }}
	now := time.Now()
	p.Rebase(now)

	if p.Check(now.Add(time.Second)) {
		t.Fatal("探針時間未到不該走訪")
	}
	later := now.Add(probeMinInterval + time.Second)
	if p.Check(later) {
		t.Fatal("沒變更不該回報")
	}
	os.WriteFile(f, []byte("two two"), 0o644)
	if !p.Check(later.Add(probeMinInterval + time.Second)) {
		t.Fatal("改了檔，探針要回報變更")
	}
	if p.Check(later.Add(3 * (probeMinInterval + time.Second))) {
		t.Fatal("回報過一次後，同一個變更不該重複回報")
	}
}

func TestProbeIntervalScalesWithCost(t *testing.T) {
	if probeInterval(time.Millisecond) != probeMinInterval {
		t.Fatal("很快的探針用下限")
	}
	if got := probeInterval(time.Second); got != probeDutyFactor*time.Second {
		t.Fatalf("耗時 1s 的探針間隔要拉到 %v，得 %v", probeDutyFactor*time.Second, got)
	}
}
