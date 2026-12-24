package collector

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

// cardupload_489_test.go — arcrun-rag#489 補測：
//   ① 一份文件拆出多張卡，中間一張送出失敗 ⇒ 該檔不算完成，等退避時間到自己重送（不必按立即同步），雲端不重複；
//   ② app.log 逐張記下第幾張、卡名、HTTP 狀態與結果（一般送出、舊檔補送都要有）。

// cardCloud489：假雲端，以 page_name 覆寫；可指定某張卡要失敗幾次、用什麼樣子失敗。
type cardCloud489 struct {
	mu       sync.Mutex
	order    []string          // 收到的順序（含失敗的）
	pages    map[string]string // 真的寫進去的頁
	failLeft map[string]int    // page_name → 還要失敗幾次
	downFail int               // 下架還要失敗幾次
	softFail bool              // true＝回 HTTP 200 但 success:false
}

func (c *cardCloud489) take() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.order
	c.order = nil
	return out
}

func fixture489(names ...string) string {
	var cs []string
	for _, n := range names {
		cs = append(cs, fmt.Sprintf(`{"name":%q,"gloss":"一句話說明這個概念","tags":["測試"],`+
			`"summary":"概念層的摘要，說明它離開原稿也能獨立成立。","points":["第一個判斷句含具體條件"],`+
			`"entities":[{"name":%q,"type":"概念","desc":"測試主體"},{"name":"財務","type":"組織","desc":"測試客體"}],`+
			`"facts":[[%q,"屬於","財務"]],"relations":[]}`, n, n, n))
	}
	return `{"gloss":"員工手冊的測試用一句話","tags":["測試"],"summary":"這是測試用的文件摘要，交代員工手冊的三個主題。",` +
		`"points":["本文的核心判斷落在 [[` + names[0] + `]] 上，其餘是背景"],"no_concept":false,"reason":"",` +
		`"concepts":[` + strings.Join(cs, ",") + `]}`
}

type env489 struct {
	cfg   *DirectConfig
	cl    *cardCloud489
	root  string // 絕對路徑
	mp    string
	logFn func() string // 讀 app.log 並清空
}

const file489 = "員工手冊.md"

func newEnv489(t *testing.T) *env489 {
	t.Helper()
	logPath := useEvLog(t)
	root := t.TempDir()
	writeSameContent(t, filepath.Join(root, file489), "# 員工手冊\n\n內容")
	cl := &cardCloud489{pages: map[string]string{}, failLeft: map[string]int{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/rag_ingest_card/trigger") {
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			pn, _ := m["page_name"].(string)
			if !strings.HasPrefix(pn, "資料夾") && !strings.HasPrefix(pn, "00-INDEX") {
				cl.mu.Lock()
				defer cl.mu.Unlock()
				cl.order = append(cl.order, pn)
				if cl.failLeft[pn] > 0 {
					cl.failLeft[pn]--
					if !cl.softFail {
						w.WriteHeader(http.StatusInternalServerError)
					}
					_, _ = w.Write([]byte(`{"success":false,"error":"boom"}`))
					return
				}
				cl.pages[pn], _ = m["card_content"].(string)
			}
		}
		if strings.HasSuffix(r.URL.Path, "/rag_takedown_direct/trigger") {
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			_ = json.Unmarshal(b, &m)
			cl.mu.Lock()
			defer cl.mu.Unlock()
			if cl.downFail > 0 {
				cl.downFail--
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"success":false,"error":"boom"}`))
				return
			}
			pn, _ := m["page_name"].(string)
			delete(cl.pages, pn)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
	}))
	t.Cleanup(srv.Close)
	cfg := &DirectConfig{
		WatchFolders: []string{root},
		Manifest:     filepath.Join(t.TempDir(), "m.json"),
		CypherURL:    srv.URL, Namespace: "demo", APIKey: "demo",
		Library: "kb", NarrativeRoute: "cards", Extractor: "workers-ai", ExtractorExplicit: true,
		CardIngestWF: "rag_ingest_card", RemovedWF: "rag_takedown_direct", MaxRemoved: DefaultMaxRemovedRatio,
	}
	abs, _ := filepath.Abs(root)
	return &env489{cfg: cfg, cl: cl, root: abs, mp: cfg.manifestPathFor(abs), logFn: func() string {
		b, _ := os.ReadFile(logPath)
		_ = os.Remove(logPath)
		return string(b)
	}}
}

func (e *env489) entry(t *testing.T) *ManifestEntry {
	t.Helper()
	m, err := LoadManifest(e.mp, e.root)
	if err != nil || m.Entries[file489] == nil {
		t.Fatalf("讀不到帳本：%v", err)
	}
	return m.Entries[file489]
}

func (e *env489) edit(t *testing.T, fn func(*ManifestEntry)) {
	t.Helper()
	m, err := LoadManifest(e.mp, e.root)
	if err != nil {
		t.Fatal(err)
	}
	fn(m.Entries[file489])
	if err := m.Save(e.mp); err != nil {
		t.Fatal(err)
	}
}

// cardLines：把 app.log 裡逐張送出的行濃縮成「第幾張 卡名 HTTP 狀態」。
var cardLineRe = regexp.MustCompile(`第 (\d+) 張卡（(.+?)）第 \d+/\d+ 段(送上知識庫|補送上知識庫)，等了 [\d.]+ 秒，HTTP (\d+)，結果：(.*)`)

func cardLines(log string) (out []string, results []string) {
	for _, l := range strings.Split(log, "\n") {
		if m := cardLineRe.FindStringSubmatch(l); m != nil {
			out = append(out, m[1]+" "+m[2]+" "+m[4])
			results = append(results, m[5])
		}
	}
	return
}

func same489(t *testing.T, what string, got, want []string) {
	t.Helper()
	if strings.Join(got, "｜") != strings.Join(want, "｜") {
		t.Fatalf("%s\n  得到 %v\n  應為 %v", what, got, want)
	}
}

var (
	all489   = []string{"員工手冊", "差旅報銷", "資訊安全", "新人報到"}
	allOK489 = []string{"1 員工手冊 200", "2 差旅報銷 200", "3 資訊安全 200", "4 新人報到 200"}
)

// 中間一張（第 3 張）沒送成：HTTP 500 與「HTTP 200 但雲端說沒寫進去」兩種都要算失敗、都會自己重送。
func TestCards489_MiddleCardFails_ResendsByItself_LogsEveryCard(t *testing.T) {
	for _, tc := range []struct {
		name string
		soft bool
		code string
	}{{"雲端回500", false, "500"}, {"雲端回200但沒寫進去", true, "200"}} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv489(t)
			defer extractCardStub(t, fixture489(all489[1:]...))()
			e.cl.softFail = tc.soft
			e.cl.failLeft["資訊安全"] = 1

			// 第一輪：第 3 張失敗
			results, exit, _ := RunDirectOnce(e.cfg, false)
			_, files := splitInventory(results)
			if exit == 0 || len(files) != 1 || files[0].Status != "failed" || files[0].Error == "" {
				t.Fatalf("有一張沒送成，該檔要標失敗並寫原因：exit=%d %+v", exit, files)
			}
			if en := e.entry(t); en.IngestedHash != "" || en.FailCount != 1 || en.NextRetry == 0 {
				t.Fatalf("不能蓋章，而且要排好下次重送：%+v", en)
			}
			same489(t, "第一輪送出順序", e.cl.take(), all489[:3])
			log := e.logFn()
			t.Log("第一輪 app.log\n" + log)
			lines, res := cardLines(log)
			same489(t, "第一輪逐張紀錄", lines, []string{"1 員工手冊 200", "2 差旅報銷 200", "3 資訊安全 " + tc.code})
			if res[0] != "無" || res[1] != "無" || res[2] == "無" {
				t.Fatalf("成功的寫「無」、失敗的要寫原因：%v", res)
			}

			// 退避時間還沒到：不重送（不連續撞雲端）
			RunDirectOnce(e.cfg, false)
			same489(t, "退避中不該送", e.cl.take(), nil)
			e.logFn()

			// 退避時間到了：沒有人按立即同步，自己重送全部四張
			e.edit(t, func(en *ManifestEntry) { en.NextRetry = 1 })
			if results, exit, _ = RunDirectOnce(e.cfg, false); exit != 0 {
				t.Fatalf("重送應成功：%+v", results)
			}
			same489(t, "重送順序", e.cl.take(), all489)
			log = e.logFn()
			t.Log("重送那輪 app.log\n" + log)
			lines, _ = cardLines(log)
			same489(t, "重送逐張紀錄", lines, allOK489)
			if en := e.entry(t); en.IngestedHash == "" || en.FailCount != 0 || en.ConceptRev != conceptRevision {
				t.Fatalf("四張都到了才蓋章：%+v", en)
			}
			if len(e.cl.pages) != 4 {
				t.Fatalf("雲端應恰好四頁，沒有重複：%v", e.cl.pages)
			}

			// 完成後再一輪：什麼都不送
			RunDirectOnce(e.cfg, false)
			same489(t, "完成後不該再送", e.cl.take(), nil)
		})
	}
}
