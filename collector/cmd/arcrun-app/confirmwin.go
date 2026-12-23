package main

// confirmwin.go — 小幫手唯一的確認視窗（inkstone/arcrun-rag#491）。
//
// leo 12-23：「我在 Windows 裡刪除一個子庫，問我 3 次，這個太糟糕了」。
// 以前每個問題都是一個系統「是／否」框（Windows 不吃自訂按鈕，也放不了勾選格），所以只能一題一題連著問。
// 現在一次問完：名稱、一個勾選、兩顆寫著動作名的按鈕。Windows 與 Mac 同一套畫面（confirmui/index.html）。
//
// 🔴 答案怎麼收：同一支執行檔帶 --confirm 再起一次，開一個**只載入內嵌頁面**的小視窗，答案走 stdout 回來。
//
//	為什麼不畫在主視窗裡：主視窗載入的是遠端 Portal，頁面上的程式碰得到同一頁裡的任何按鈕
//	（可以替人按、也可以改掉畫面上的字），那樣收到的「移除」不能算用戶同意——刪雲端資料不可逆。
//	另一個行程的視窗 Portal 看不到、按不到、送不了訊息；名稱與內容也由小幫手自己的設定給，不收網頁送來的字。
//
// 🔴 倒向安全的一邊：視窗打不開、沒等到答案、用戶按 Esc 或關掉，一律當成沒答，呼叫端什麼都不准動。
//
// 磁碟上仍然只有一個 exe（與 --collector 同一個做法，見 main.go collectorModeFlag）。

import (
	"bufio"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"arcrun-rag/collector/channel"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/mac"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

//go:embed confirmui
var confirmAssets embed.FS

const (
	// confirmModeFlag 是「把自己當確認視窗跑」的第一個參數（內部用）。
	confirmModeFlag = "--confirm"
	// confirmReplyPrefix：stdout 上可能混著系統元件自己印的字，只認這個開頭的那一行。
	confirmReplyPrefix = "ARCRUN-CONFIRM "
	// confirmReadyMax：這麼久畫面還沒出來就當成打不開。
	confirmReadyMax = 30 * time.Second
)

// confirmQuestion 是一個確認視窗要顯示的東西。字越少越好：標題就是「對什麼做」，按鈕就是「做什麼」。
type confirmQuestion struct {
	Icon  string `json:"icon"`            // folder／account／report
	Title string `json:"title"`           // 資料夾名、帳號名
	Tip   string `json:"tip,omitempty"`   // 滑過標題才出現（完整路徑）
	Note  string `json:"note,omitempty"`  // 一行短字
	Body  string `json:"body,omitempty"`  // 要先給人看過的內容（通報會寄出什麼），太長可捲
	Check string `json:"check,omitempty"` // 勾選格的字；空＝沒有勾選格。一律從不勾開始
	Yes   string `json:"yes"`
	No    string `json:"no"`
	Over  []int  `json:"over,omitempty"` // 主視窗的位置（左、上、右、下）；給得出來才蓋在它正中間
}

// confirmChoice：沒答（關掉、Esc）與按了「不做」是兩回事——「不通報」7 天內不再問，關掉則下次照問。
type confirmChoice string

const (
	confirmYes    confirmChoice = "yes"
	confirmNo     confirmChoice = "no"
	confirmClosed confirmChoice = "closed"
)

type confirmAnswer struct {
	Choice  confirmChoice `json:"choice"`
	Checked bool          `json:"checked"`
}

// ── 主程式這一邊 ──

var errConfirmWindow = errors.New("確認視窗打不開，什麼都沒動")

// confirmOpen：同一時間只開一個。
var confirmOpen sync.Mutex

// askInstead 只給測試用：替用戶回答，不開視窗。
var askInstead func(confirmQuestion) (confirmAnswer, error)

// confirm 開確認視窗並等答案。所有「要不要」都走這一支。
func (a *App) confirm(q confirmQuestion) (confirmAnswer, error) {
	closed := confirmAnswer{Choice: confirmClosed}
	if askInstead != nil {
		return askInstead(q)
	}
	if a.ctx == nil {
		return closed, fmt.Errorf("視窗還沒準備好")
	}
	if !confirmOpen.TryLock() {
		return closed, nil // 已經有一個在等答案，不疊第二個
	}
	defer confirmOpen.Unlock()
	a.ShowWindow()
	q.Over = mainWindowRect()
	exe := collectorBinPath()
	if exe == "" {
		return closed, errConfirmWindow
	}
	start := time.Now()
	ans, err := runConfirmProcess(exec.Command(exe, confirmModeFlag), q)
	if err != nil {
		appLog("確認視窗（%s）失敗：%v", q.Yes, err)
		return closed, errConfirmWindow
	}
	appLog("確認視窗（%s）：%s，勾選＝%v，%.1f 秒", q.Yes, ans.Choice, ans.Checked, time.Since(start).Seconds())
	return ans, nil
}

// runConfirmProcess 把問題寫進子行程的 stdin、從 stdout 讀一行答案。
// stdin 一直開到拿到答案為止：主程式結束時管子斷掉，確認視窗會自己關，不留孤兒。
func runConfirmProcess(cmd *exec.Cmd, q confirmQuestion) (confirmAnswer, error) {
	closed := confirmAnswer{Choice: confirmClosed}
	in, err := cmd.StdinPipe()
	if err != nil {
		return closed, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return closed, err
	}
	if err := cmd.Start(); err != nil {
		return closed, err
	}
	b, _ := json.Marshal(q)
	_, werr := in.Write(append(b, '\n'))
	ans, rerr := readConfirmReply(out)
	_ = in.Close()
	if rerr != nil {
		_ = cmd.Process.Kill()
	}
	go func() { _, _ = io.Copy(io.Discard, out); _ = cmd.Wait() }()
	if werr != nil {
		return closed, werr
	}
	return ans, rerr
}

// readConfirmReply 只認帶記號、內容完整的那一行；其他一律不算答案。
func readConfirmReply(r io.Reader) (confirmAnswer, error) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		s, ok := strings.CutPrefix(strings.TrimSpace(sc.Text()), confirmReplyPrefix)
		if !ok {
			continue
		}
		var ans confirmAnswer
		if err := json.Unmarshal([]byte(s), &ans); err != nil {
			return confirmAnswer{Choice: confirmClosed}, err
		}
		switch ans.Choice {
		case confirmYes, confirmNo, confirmClosed:
			return ans, nil
		}
		return confirmAnswer{Choice: confirmClosed}, fmt.Errorf("看不懂的答案 %q", ans.Choice)
	}
	if err := sc.Err(); err != nil {
		return confirmAnswer{Choice: confirmClosed}, err
	}
	return confirmAnswer{Choice: confirmClosed}, errors.New("沒有收到答案")
}

// ── 確認視窗這一邊（--confirm）──

// ConfirmWindow 是確認視窗唯一綁給頁面的物件。
type ConfirmWindow struct {
	q    confirmQuestion
	out  io.Writer
	once sync.Once
	quit func()
}

// Question 給頁面要畫的東西。
func (w *ConfirmWindow) Question() confirmQuestion { return w.q }

// Answer 收頁面的答案；只有第一次算數。
func (w *ConfirmWindow) Answer(choice string, checked bool) {
	c := confirmChoice(choice)
	if c != confirmYes && c != confirmNo {
		c = confirmClosed
	}
	w.reply(confirmAnswer{Choice: c, Checked: checked && c == confirmYes && w.q.Check != ""})
	if w.quit != nil {
		w.quit()
	}
}

func (w *ConfirmWindow) reply(ans confirmAnswer) {
	w.once.Do(func() {
		b, _ := json.Marshal(ans)
		fmt.Fprintf(w.out, "%s%s\n", confirmReplyPrefix, b)
	})
}

// confirmSize：尺寸照稿（360×160）；沒有中間那一列就矮一截，有內容要看才放大。
func confirmSize(q confirmQuestion) (int, int) {
	w, h := 360, 120
	if q.Check != "" || q.Note != "" {
		h += 40
	}
	if q.Body != "" {
		w, h = 480, h+260
	}
	return w, h
}

// runConfirmWindow 是 --confirm 的進入點：讀一行問題、開視窗、寫一行答案。回傳行程結束碼。
func runConfirmWindow(in io.Reader, out io.Writer) int {
	rd := bufio.NewReader(in)
	line, err := rd.ReadBytes('\n')
	if err != nil {
		return 2
	}
	win := &ConfirmWindow{out: out}
	if json.Unmarshal(line, &win.q) != nil || win.q.Yes == "" || win.q.No == "" {
		return 2
	}
	go func() { // 主程式不在了 ⇒ 沒有人等答案，關掉
		_, _ = io.Copy(io.Discard, rd)
		os.Exit(0)
	}()
	ready := time.AfterFunc(confirmReadyMax, func() { os.Exit(3) })
	ui, err := fs.Sub(confirmAssets, "confirmui")
	if err != nil {
		return 3
	}
	w, h := confirmSize(win.q)
	err = wails.Run(&options.App{
		Title: channel.Current().AppName,
		Width: w, Height: h,
		DisableResize: true, Frameless: true, AlwaysOnTop: true,
		StartHidden:      true, // 擺到主視窗正中間、畫好了才出現
		BackgroundColour: options.NewRGB(255, 255, 255),
		AssetServer:      &assetserver.Options{Assets: ui},
		Mac:              &mac.Options{},
		// 自己一個資料夾：與主視窗共用時兩邊的 WebView2 設定必須一字不差，差一項就整個打不開。
		Windows: &windows.Options{WebviewUserDataPath: confirmDataDir(), Theme: windows.Light},
		OnStartup: func(ctx wailsCtx) {
			win.quit = func() { wruntime.Quit(ctx) }
		},
		OnDomReady: func(ctx wailsCtx) {
			ready.Stop()
			wruntime.WindowCenter(ctx)
			placeConfirmWindow(win.q.Over)
			wruntime.WindowShow(ctx)
		},
		Bind: []interface{}{win},
	})
	if err != nil {
		return 3
	}
	win.reply(confirmAnswer{Choice: confirmClosed}) // Alt+F4 之類直接關掉；已經答過就不會再寫
	return 0
}

func confirmDataDir() string {
	d, err := os.UserCacheDir()
	if err != nil {
		return ""
	}
	return filepath.Join(d, channel.Current().AppName+"-confirm")
}

// centerIn 算出 w×h 的視窗要擺在哪裡，才會在 over（左、上、右、下）正中間。
func centerIn(over []int, w, h int) (x, y int) {
	return (over[0] + over[2] - w) / 2, (over[1] + over[3] - h) / 2
}
