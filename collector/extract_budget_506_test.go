package collector

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// inkstone/arcrun-rag#506＋#495：模型把輸出額度（或 context）用光時，小幫手要自己切小再送，
// 不能原樣重送同一段、也不能因為一段永遠過不去就整份停住。
//
// 假主機＝依字數算「思考＋回答是否超過輸出額度」的引擎；數字是假主機加讀程式推的，
// 不是真 Lemonade 的實測（票上維持這樣寫）。

type fakeBudget506 struct {
	mu       sync.Mutex
	lens     []int
	badHits  int // 含 badMark 的請求次數
	thinkPer float64 // 每個位元組要花多少 token 想，思考＋回答超過 budget 就想光
	budget   int
	badMark  string // 文字裡有這個記號的那一段永遠想光
	// mode：legacy＝舊引擎只會回 502「AI 沒有回傳內容」；code＝新引擎帶 code=output_length
	mode string
	ctx  int // >0：主機的 context（token），請求估算超過就回 400「超過 context」
	// 大前真機 04-long.md：模型有回、HTTP 200，但 JSON 陣列元素間漏逗號。
	// brokenAbove>0：請求超過這麼多位元組就回壞 JSON；brokenMark：含此記號的段永遠回壞 JSON。
	brokenAbove int
	brokenMark  string
}

func (f *fakeBudget506) server(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/health") {
			_, _ = w.Write([]byte(healthyNew))
			return
		}
		if isWorkersAIProbeBody(r) {
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": "{}"})
			return
		}
		b, _ := io.ReadAll(r.Body)
		var rq struct {
			Text string `json:"text"`
		}
		_ = json.Unmarshal(b, &rq)
		f.mu.Lock()
		f.lens = append(f.lens, len(rq.Text))
		if f.badMark != "" && strings.Contains(rq.Text, f.badMark) {
			f.badHits++
		}
		f.mu.Unlock()

		if f.ctx > 0 && len(rq.Text)/2+1200+1024 > f.ctx { // 原文＋指示約 1200＋回答要留 1024 token
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": "request exceeds the available context size (" + strconv.Itoa(f.ctx) + " tokens), try increasing it",
			})
			return
		}
		if (f.brokenAbove > 0 && len(rq.Text) > f.brokenAbove) || (f.brokenMark != "" && strings.Contains(rq.Text, f.brokenMark)) {
			bad := strings.Replace(cardFixture("報銷規則", "財務部"), `"tags":["測試"],"summary"`, `"tags":["測試" "第二個"],"summary"`, 1)
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": bad})
			return
		}
		exhausted := (f.badMark != "" && strings.Contains(rq.Text, f.badMark)) ||
			int(float64(len(rq.Text))*f.thinkPer) > f.budget
		if exhausted {
			w.WriteHeader(http.StatusBadGateway)
			if f.mode == "code" {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "AI 輸出額度用完，答案被截斷", "code": "output_length"})
			} else {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "AI 沒有回傳內容"})
			}
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": cardFixture("報銷規則", "財務部")})
	}))
}

func doc506(sizeBytes int, badAtLine int) string {
	var sb strings.Builder
	i := 0
	for sb.Len() < sizeBytes {
		i++
		if i == badAtLine {
			sb.WriteString("<<永遠想太久>>")
		}
		sb.WriteString("報銷規則第一條：員工出差需先申請，核准後才可報銷交通與住宿費用，逾期不受理。\n")
	}
	return sb.String()
}

func run506(t *testing.T, f *fakeBudget506, text string) (string, []string, error) {
	t.Helper()
	prep487(t)
	resetExtractSizeForTest()
	t.Cleanup(resetExtractSizeForTest)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "手冊.md"), []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := f.server(t)
	t.Cleanup(srv.Close)
	cards, err := extractWithWorkersAI(workersAIExtractURL(srv.URL), "k", root, "手冊.md", testOrigin(), false)
	return root, cards, err
}

func finishedOrInProgress506(err error) bool {
	if err == nil {
		return true
	}
	_, partial := asExtractInProgress(err)
	return partial
}

// 假主機每次思考吃掉輸出額度：200 KB 的文件要做得完；舊引擎只回 502「AI 沒有回傳內容」也一樣。
func TestExtractBudget506_思考想光額度自動切小(t *testing.T) {
	for _, mode := range []string{"legacy", "code"} {
		mode := mode
		t.Run(mode, func(t *testing.T) {
			// 6000 位元組一段 ×3 ＝ 18000 > 8192 想光；要切到約 2700 位元組以下才過。
			f := &fakeBudget506{thinkPer: 3, budget: 8192, mode: mode}
			_, cards, err := run506(t, f, doc506(200_000, 0))
			if !finishedOrInProgress506(err) {
				t.Fatalf("應做得完，實際失敗：%v", err)
			}
			if len(cards) == 0 {
				t.Fatalf("應該有卡")
			}
			// 想光的請求只會出現在「摸索長度」那幾發：後面的段用學到的長度，不會一段一段重蹈覆轍。
			failed := 0
			for _, n := range f.lens {
				if int(float64(n)*f.thinkPer) > f.budget {
					failed++
				}
			}
			if failed > 4 {
				t.Errorf("想光的請求送了 %d 次（共 %d 發），學到長度後不該再重蹈覆轍", failed, len(f.lens))
			}
		})
	}
}

// 第 N 段永遠想太久：其餘段都要有卡，缺的那段要標明。
func TestExtractBudget506_一段永遠過不去其餘照做並標明缺段(t *testing.T) {
	for _, mode := range []string{"legacy", "code"} {
		mode := mode
		t.Run(mode, func(t *testing.T) {
			f := &fakeBudget506{thinkPer: 0.1, budget: 8192, badMark: "<<永遠想太久>>", mode: mode}
			root, cards, err := run506(t, f, doc506(120_000, 700))
			if !finishedOrInProgress506(err) {
				t.Fatalf("其餘段做完就該交卡，缺的只標明：%v", err)
			}
			if len(cards) == 0 {
				t.Fatalf("其餘段應該有卡")
			}
			hub, rerr := os.ReadFile(filepath.Join(root, filepath.FromSlash(cards[0])))
			if rerr != nil {
				t.Fatalf("讀不到文件卡：%v", rerr)
			}
			if !strings.Contains(string(hub), "沒讀到") {
				t.Errorf("文件卡要標明哪一段沒讀到：\n%s", hub)
			}
			// 必壞的那一段只在「切小摸索」時被試幾次（6000→3000→1500），不是每一輪都重打
			if f.badHits > 6 {
				t.Errorf("必壞的那一段被送了 %d 次", f.badHits)
			}
		})
	}
}

// 小 context 的主機（#495）：回「超過 context」不是原樣重送，而是切到裝得下；4096／8192／32768 都做得完。
func TestExtractBudget506_小context切到裝得下(t *testing.T) {
	for _, ctx := range []int{4096, 8192, 32768} {
		ctx := ctx
		t.Run(strconv.Itoa(ctx), func(t *testing.T) {
			f := &fakeBudget506{ctx: ctx, budget: 1 << 30}
			_, cards, err := run506(t, f, doc506(200_000, 0))
			if !finishedOrInProgress506(err) {
				t.Fatalf("context %d 應做得完：%v", ctx, err)
			}
			if len(cards) == 0 {
				t.Fatalf("context %d 應有卡", ctx)
			}
			over := 0
			for _, n := range f.lens {
				if n/2+1200+1024 > ctx {
					over++
				}
			}
			if over > 3 {
				t.Errorf("超過 context 的請求送了 %d 次，應該最多試出一兩次就記住", over)
			}
		})
	}
}

// 大前真機 04-long.md：模型回的 JSON 壞掉（HTTP 200）不能整份停在第 1 段——切小重送做完。
func TestExtractBudget506_JSON壞掉切小重送(t *testing.T) {
	f := &fakeBudget506{budget: 1 << 30, brokenAbove: 4000}
	_, cards, err := run506(t, f, doc506(60_000, 0))
	if !finishedOrInProgress506(err) {
		t.Fatalf("JSON 壞掉應切小做完，實際失敗：%v", err)
	}
	if len(cards) == 0 {
		t.Fatalf("應該有卡")
	}
}

// 某一段永遠回壞 JSON：其餘段都有卡，缺的那段標明，不整份停住。
func TestExtractBudget506_某段永遠壞JSON其餘照做(t *testing.T) {
	f := &fakeBudget506{budget: 1 << 30, brokenMark: "<<永遠想太久>>"}
	root, cards, err := run506(t, f, doc506(60_000, 300))
	if !finishedOrInProgress506(err) {
		t.Fatalf("其餘段做完就該交卡：%v", err)
	}
	if len(cards) == 0 {
		t.Fatalf("其餘段應該有卡")
	}
	hub, rerr := os.ReadFile(filepath.Join(root, filepath.FromSlash(cards[0])))
	if rerr != nil {
		t.Fatalf("讀不到文件卡：%v", rerr)
	}
	if !strings.Contains(string(hub), "沒讀到") {
		t.Errorf("文件卡要標明哪一段沒讀到：\n%s", hub)
	}
}
