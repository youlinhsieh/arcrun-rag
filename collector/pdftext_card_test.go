package collector

// PDF 轉文字搬到 pdftext 後，需要文件卡（DocExtract／renderDocCard…）的整合測試留在 collector。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"encoding/json"
	"net/http"
	"sync"
)

func TestRenderDocCard_條列段與表格段並存且lint排除(t *testing.T) {
	rep := &PDFReadReport{
		TextTables: []PDFTextTable{{Page: 4, Rows: [][]string{{"X-axis", "mm", "2,000"}, {"Y-axis", "mm", "3,000"}, {"Z-axis", "mm", "1,250"}}}},
		TextLists:  []PDFTextList{{Page: 6, Heading: fixtureP6Head, Items: []string{"a1", "HEIDENHAIN Handwheel –HR-520", "a3"}}},
	}
	ex := &DocExtract{Gloss: "g", Summary: "s", Verbatim: rep.VerbatimSections()}
	card := renderDocCard(&wikiDoc{Node: "(根)", Path: "x.pdf", DocID: "d1", Card: "x"}, ex, nil, SourceOrigin{}, nil)
	for _, want := range []string{"## 原文表格", "第 1 列｜X-axis｜mm｜2,000", "## 原文條列", "第 2 項｜HEIDENHAIN Handwheel –HR-520"} {
		if !strings.Contains(card, want) {
			t.Errorf("卡上缺 %q", want)
		}
	}
	if strings.Index(card, "## 原文表格") > strings.Index(card, "## 原文條列") {
		t.Errorf("表格段在前")
	}
	if strings.Contains(card, "第 1 項｜X-axis") || strings.Contains(card, "第 1 列｜a1") {
		t.Errorf("兩組不可混放")
	}
	plain := stripVerbatimSection(card)
	if strings.Contains(plain, "HR-520") || strings.Contains(plain, "2,000") {
		t.Errorf("lint 前兩段都要拿掉")
	}
}


func TestRenderDocCard_段落段與其他三段並存且lint排除(t *testing.T) {
	rep := &PDFReadReport{
		TextLists:      []PDFTextList{{Page: 6, Heading: "1.4.1 Standard", Items: []string{"a1", "HEIDENHAIN Handwheel –HR-520", "a3"}}},
		TextParagraphs: []PDFTextParagraph{{Page: 18, Heading: "2.9 DCM", Text: "Dynamic Compensation Module keeps accuracy."}},
	}
	ex := &DocExtract{Gloss: "g", Summary: "s", Verbatim: rep.VerbatimSections()}
	card := renderDocCard(&wikiDoc{Node: "(根)", Path: "x.pdf", DocID: "d1", Card: "x"}, ex, nil, SourceOrigin{}, nil)
	for _, want := range []string{"## 原文條列", "## 原文段落", "Dynamic Compensation Module keeps accuracy."} {
		if !strings.Contains(card, want) {
			t.Errorf("卡上缺 %q", want)
		}
	}
	if strings.Contains(stripVerbatimSection(card), "Dynamic Compensation") {
		t.Errorf("lint 要把原文段落整段拿掉")
	}
}


func TestExtractWithWorkersAI_規格表逐字進文件卡且讀圖只送圖片頁(t *testing.T) {
	root := t.TempDir()
	data, err := os.ReadFile(compactBFixture)
	if err != nil {
		t.Skip("無大前 CompactB-3020 樣本")
	}
	const rel = "CompactB-3020 Machine Features.pdf"
	if err := os.WriteFile(filepath.Join(root, rel), data, 0o644); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var readPages []int
	url, closeFn := workersAIStub(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/read-image") {
			var body struct {
				Page int `json:"page"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			readPages = append(readPages, body.Page)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": "機器照片"})
			return
		}
		out, _ := json.Marshal(map[string]any{
			"gloss": "龍門五軸加工機規格", "summary": "CompactB-3020 的機台規格。", "points": []string{"行程 [[行程規格]]"},
			"concepts": []map[string]any{{"name": "行程規格", "gloss": "三軸行程", "summary": "X/Y/Z 行程。", "points": []string{"X 軸行程"}}},
		})
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "output": string(out)})
	})
	defer closeFn()

	cards, err := extractWithWorkersAI(url, "k", root, rel, testOrigin(), false)
	if err != nil {
		t.Fatal(err)
	}
	hub, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(cards[0])))
	if err != nil {
		t.Fatal(err)
	}
	card := string(hub)
	for _, want := range []string{"## 原文表格", "第 3 列｜X-axis｜mm｜2,000", "Spindle speed｜rpm｜24,000", "### PDF 第 3 頁的表格"} {
		if !strings.Contains(card, want) {
			t.Errorf("文件卡缺 %q", want)
		}
	}
	if i, j, k := strings.Index(card, "## 重點"), strings.Index(card, "## 原文表格"), strings.Index(card, "## 關聯"); !(i < j && j < k) {
		t.Errorf("原文表格段應在重點之後、關聯之前")
	}
	// 品質檢查：用同一份轉檔文字當原稿，逐字表格不能讓卡變 quality:low
	src, _, _ := ConvertToTextReport(rel, data)
	if lr := LintCard(card, LintOptions{Source: src}); len(lr.SoftMessages()) > 0 || len(lr.HardMessages()) > 0 {
		t.Errorf("逐字表格不該觸發品質警告：硬=%v 軟=%v", lr.HardMessages(), lr.SoftMessages())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(readPages) == 0 {
		t.Errorf("真的圖頁還是要送讀圖，實得 %v", readPages)
	}
	for _, p := range readPages {
		if p == 3 || p == 4 {
			t.Errorf("1.2 規格表所在的第 3、4 頁不該送讀圖，實得 %v", readPages)
		}
	}
}

// inkstone/arcrun-rag#279：型錄排版下，字元間隙被拉寬或數字字型窄，舊邏輯把空白補進字中間。


func TestRenderDocCard_讀不到的內容段(t *testing.T) {
	d := &wikiDoc{Card: "某報告", Gloss: "g", Created: "2026-10-10", Updated: "2026-10-10"}
	ex := &DocExtract{Summary: "s", Unreadable: []string{"本檔有 2 張表是以圖片貼入"}}
	out := renderDocCard(d, ex, []string{"概念甲"}, testOrigin(), nil)
	i, j, k := strings.Index(out, "## 重點"), strings.Index(out, "## 讀不到的內容"), strings.Index(out, "## 關聯")
	if !(i >= 0 && j > i && k > j) || !strings.Contains(out, "- 本檔有 2 張表是以圖片貼入") {
		t.Errorf("「讀不到的內容」段應在重點之後、關聯之前：\n%s", out)
	}
	if strings.Contains(renderDocCard(d, &DocExtract{Summary: "s"}, []string{"概念甲"}, testOrigin(), nil), "讀不到的內容") {
		t.Error("沒有讀不到的東西就不該有這一段")
	}
}

// ── 真樣本（檔不在就跳過；不用自己造的）──


const (
	fixtureP6Head  = "1.4.1 Standard Configuration"
	fixtureP19Head = "3 Optional Configuration"
)

const compactBFixture = "/Users/youlinhsieh/Documents/tech_projects/ken_cnc/業務單位產品方案/CompactB-3020(Z1250)+K2 (A63)24K-Machine Features.pdf"
