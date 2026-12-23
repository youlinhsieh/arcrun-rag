package collector

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"testing"
)

// cardtakedown_489_test.go — inkstone/arcrun-rag#493：雲端不留沒用的概念卡（#489 重送不產生重複卡的另一半）。

func (c *cardCloud489) pageNames() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := []string{}
	for p := range c.pages {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func sorted489(in ...string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

// 重新萃取時 AI 換了概念名：舊名字那張要從雲端收掉。失敗重送、文件改過兩種情況都會重新萃取。
func TestCards489_RenamedConcept_OldCardRemovedFromCloud(t *testing.T) {
	for _, mode := range []string{"失敗重送", "文件改過"} {
		t.Run(mode, func(t *testing.T) {
			e := newEnv489(t)
			n := 0
			defer extractStub(t, func(w http.ResponseWriter, r *http.Request) {
				n++
				out := fixture489("差旅報銷", "資訊安全", "新人報到")
				if n > 1 {
					out = fixture489("出差費用", "資訊安全", "新人報到")
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": out})
			})()
			if mode == "失敗重送" {
				e.cl.failLeft["資訊安全"] = 1
				RunDirectOnce(e.cfg, false)
				e.edit(t, func(en *ManifestEntry) { en.NextRetry = 1 })
			} else {
				RunDirectOnce(e.cfg, false)
				writeSameContent(t, filepath.Join(e.root, file489), "# 員工手冊\n\n內容改過了")
			}
			e.cl.downFail = 1 // 第一次收沒收成：要留著，下一輪再收
			RunDirectOnce(e.cfg, false)
			same489(t, "新版送完、舊卡還沒收成", e.cl.pageNames(), sorted489("員工手冊", "差旅報銷", "出差費用", "資訊安全", "新人報到"))
			RunDirectOnce(e.cfg, false)
			same489(t, "雲端只剩新版的四張", e.cl.pageNames(), sorted489("員工手冊", "出差費用", "資訊安全", "新人報到"))
		})
	}
}

// 移除資料夾並收回：文件卡與每一張概念卡都要收掉；中間有一次沒收成也會接著收完。
func TestCards489_RetireFolder_RemovesEveryCard(t *testing.T) {
	e := newEnv489(t)
	defer extractCardStub(t, fixture489(all489[1:]...))()
	RunDirectOnce(e.cfg, false)
	e.cl.downFail = 1
	if _, _, remaining, done := retireRootOnce(e.cfg, e.root, false); done || remaining != 1 {
		t.Fatalf("有一筆沒收成，不能說收完了：done=%v remaining=%d", done, remaining)
	}
	if _, _, _, done := retireRootOnce(e.cfg, e.root, false); !done {
		t.Fatal("第二輪應該收完")
	}
	same489(t, "雲端應全部清空", e.cl.pageNames(), nil)
}

// 檔案改名：舊檔名的文件卡與概念卡都要收掉，新檔名的四張留著。
func TestCards489_RenameFile_RemovesOldCards(t *testing.T) {
	e := newEnv489(t)
	defer extractCardStub(t, fixture489(all489[1:]...))()
	RunDirectOnce(e.cfg, false)
	if err := os.Rename(filepath.Join(e.root, file489), filepath.Join(e.root, "新手冊.md")); err != nil {
		t.Fatal(err)
	}
	RunDirectOnce(e.cfg, false)
	RunDirectOnce(e.cfg, false)
	got := e.cl.pageNames()
	if len(got) != 4 {
		t.Fatalf("雲端應只有新檔名的四張：%v", got)
	}
	for _, p := range got {
		if p == "員工手冊" || p == "差旅報銷" || p == "資訊安全" || p == "新人報到" {
			t.Fatalf("舊檔名的卡還在雲端：%v", got)
		}
	}
}
