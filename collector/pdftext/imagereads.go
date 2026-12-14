package pdftext

import "regexp"

// ImagePageRead＝一頁讀圖結果。
type ImagePageRead struct {
	Page    int
	Text    string
	Flagged bool     // 兩次讀到的數字不一致
	Diff    []string // 不一致的數字（最多 8 個）
	Caption string
}

// ImageReadResult＝一個檔的讀圖總結。
type ImageReadResult struct {
	Reads   []ImagePageRead
	Skipped []int         // 超過上限沒讀的頁
	Failed  map[int]error // 讀失敗的頁
}

func (r *ImageReadResult) ReadPages() map[int]bool {
	m := map[int]bool{}
	if r != nil {
		for _, p := range r.Reads {
			m[p.Page] = true
		}
	}
	return m
}

var h2HeadingRe = regexp.MustCompile(`^##\s+(.+?)\s*$`)
