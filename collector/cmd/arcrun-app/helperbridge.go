package main

// helperbridge.go — Portal 與小幫手之間的橋（約定 v1，inkstone/Arcrun#619 第 3 則，載體 B＝頂層 webview）。
//
// 形狀：
//   小幫手→Portal  arcrun:embed-token ／ arcrun:helper-status      （helperbridge 的 send）
//   Portal→小幫手  arcrun:embed-ready ／ arcrun:embed-reconnect ／ arcrun:helper-action
//   別的帳號的抽屜（#402）：Portal→小幫手 arcrun:account-token-request{account_origin} ⇒ 小幫手→Portal arcrun:account-token{account_origin,token|needs_reconnect}
//
// 通道：Portal 呼叫頁面上的 window.__arcrunHelper.post(msg)（見 helperInjectJS，在頁面載入完成後注入），
//   它走 WebView 原生訊息（Windows chrome.webview／macOS webkit.messageHandlers）呼叫唯一被綁定的物件
//   HelperBridge.Post；回頭靠 WindowExecJS 呼叫 __arcrunHelper._recv。
//
// 🔴 安全：
//   ① Wails 只綁定 HelperBridge 一個物件、一個方法（Post），**不綁 App**——Portal 呼叫不到 RemoveAccount 之類。
//   ② Wails 的來源檢查（BindingsAllowedOrigins，見 main.go）只是第一道；第二道是**每次啟動隨機產生的暗號**
//      （bridgeSecret）：只在載入完成後注入給「origin 完全等於某個已連帳號 Portal」或小幫手自己內嵌前門頁（#508）的頁面，
//      訊息沒帶對暗號一律丟掉——所以視窗被帶去別的 workers.dev 網站也呼叫不動橋、拿不到憑證。
//   ③ 動作白名單：pick-folder／open-folder／retry／connect-account，以及 v1.1（#418 第 17 則）
//      open-logs／open-errors／report-stall／remove-folder／restart-update／folder-tree，
//      以及 #418 第 19 則 include-node／exclude-node／report-file；未知的 type／action 一律忽略。
//      remove-folder 一定再開**小幫手自己的確認視窗**（confirmwin.go，另一個行程，Portal 碰不到；Portal 的按鈕不算同意，刪雲端資料不可逆）。
//   ④ 憑證（embed-token）只回給「注入腳本確認 location.origin 在白名單」的頁面，不進網址、不落檔。
//   ⑤ open-folder 只開「已在看守清單裡」的資料夾，Portal 給的任意路徑不會被打開。

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	collector "arcrun-rag/collector"
)

// bridgeHost 是橋需要的本機能力；抽成介面是為了不開視窗也能測行為。
type bridgeHost interface {
	embedToken(accIdx int) UIEmbedToken
	status() UIState
	pickAndAddFolder(accIdx int) error
	openFolder(path string) error
	syncNow() error
	showConnect(reconnectIdx int) // 把視窗帶到本機連線畫面（accIdx<0＝新增帳號）
	send(msg any)                 // 小幫手→Portal
	// v1.1（#418 第 17 則）
	openLogs() error
	reveal(path string) error                                  // 在 Finder／檔案總管裡選取這個檔
	confirmRemoveFolder(accIdx int, path string) (bool, error) // 確認視窗按了「移除」才移除；雲端要不要一起刪只認視窗裡的勾選。bool＝真的移除了
	applyUpdate() error
	dismiss(key string) error // arcrun-collector#4：舊 exe 泡泡的 ×
	checkUpdate()             // #424：查→下載→換版（結果走下一份快照的 helper.update.phase）
	folderTree(path string) (*collector.FolderTree, error)
	// #418 第 19 則（Arcrun#619 第 23 則）：資料夾樹的「收進來／取消」與出錯檔「回報」
	setNodeInclude(root, rel string, include bool) error // 寫逃生口清單並立刻觸發一次同步
	forcedIncludes(root string) []string                 // 這個監看根目前手動收進來的層
	reportFile(accIdx int, root, rel string) error       // 使用者按「回報」＝同意寄出
	reportedFiles(accIdx int) []string                   // 這個帳號已回報過的出錯檔（root|rel）
	// #430：舊原生面板有、改成 Portal 後少掉的動作。只接到既有入口後面，Portal 不多長按鈕
	// （規格：InkStoneCo system-dev/design/20261210-小幫手功能清單與落點/spec.md）。
	confirmErrors(accIdx int) (bool, error)            // bool＝真的寄出了； #446：問題卡「同意通報」＝全部出錯收在一個框給看、同意就一次寄
	confirmStalls(fingerprints []string) (bool, error) // bool＝真的寄出了； 「同意通報」後：一個確認視窗先給看全部內容，再選通報／不通報
	refreshUsage(accIdx int)                           // 重新問雲端用量（accIdx<0＝全部）
	confirmRemoveAccount(accIdx int) (bool, error)     // 確認視窗後停掉這個帳號的同步；false＝取消
	connectLogin(url, email, password string) error    // Portal 已驗過的帳密交給小幫手背景連線
	// #435：設計稿上傳面板的「暫停／繼續」
	pauseSync() error
	resumeSync() error
	// #430：求救頁「匯出診斷檔」標題（小幫手視窗裡才可按）→ 系統存檔框；回傳存檔路徑，取消回空字串
	exportDiagnostics() (string, error)
	// #463：Portal 在小幫手 webview 裡按「開新分頁」的連結不會有反應，交給小幫手用系統瀏覽器開
	openURL(u string)
}

type incoming struct {
	Type          string `json:"type"`
	V             int    `json:"v"`
	Action        string `json:"action"`
	AccountOrigin string `json:"account_origin"`
	Origin        string `json:"origin"`
	FolderID      string `json:"folder_id"`
	Stall         string `json:"stall"`    // report-stall：只通報這個 label（不給＝這個帳號所有待同意的）
	Node          string `json:"node"`     // include-node／exclude-node：該層 path（相對監看根，同 nodes[].path）
	Rel           string `json:"rel"`      // report-file：error_items[].rel
	URL           string `json:"url"`      // connect-login／open-url
	Email         string `json:"email"`    // connect-login
	Password      string `json:"password"` // connect-login（只在這一刻換設定，不落檔）
}

// helperResultMsg：只有「結果要讓人知道、下一份快照又看不出來」的動作才回（移除帳號被拒、背景連線失敗的原因）。
type helperResultMsg struct {
	Type   string `json:"type"` // arcrun:helper-result
	V      int    `json:"v"`
	Action string `json:"action"`
	OK     bool   `json:"ok"`
	Msg    string `json:"msg,omitempty"`
}

func sendResult(h bridgeHost, action string, ok bool, msg string) {
	h.send(helperResultMsg{Type: "arcrun:helper-result", V: helperProtoV, Action: action, OK: ok, Msg: msg})
}

// doneResult：要在確認視窗點頭的動作（移除資料夾、通報）跑完一定回一次結果（#430，leo 12-22：按下去以後一直轉、不知道成功沒）。
// 失敗講原因；做了講一句；按取消／選不做回空字串（Portal 收掉「處理中」、不跳字）。
func doneResult(h bridgeHost, action string, done bool, err error, okMsg, failMsg string) {
	switch {
	case err != nil:
		sendResult(h, action, false, errLine(err, failMsg))
	case done:
		sendResult(h, action, true, okMsg)
	default:
		sendResult(h, action, true, "")
	}
}

// errLine：錯誤原因給畫面一行（最多 60 字）。
func errLine(err error, fallback string) string {
	if err == nil {
		return fallback
	}
	r := []rune(strings.TrimSpace(err.Error()))
	if len(r) == 0 {
		return fallback
	}
	if len(r) > 60 {
		r = r[:60]
	}
	return string(r)
}

// accountIdxForOrigin 找出 origin 對應的帳號；沒給 origin 用 fallback。找不到回 -1。
func accountIdxForOrigin(cfg *directConfig, origin string, fallback int) int {
	if cfg == nil {
		return -1
	}
	origin = strings.TrimRight(strings.TrimSpace(origin), "/")
	if origin == "" {
		if fallback >= 0 && fallback < len(cfg.Accounts) {
			return fallback
		}
		return -1
	}
	for i, a := range cfg.Accounts {
		if portalOrigin(shortHost(a.CypherURL), a.PortalURL) == origin {
			return i
		}
	}
	return -1
}

// handleHelperMessage 處理 Portal 送來的一則訊息。currentIdx＝視窗目前載入的是哪個帳號的 Portal。
func handleHelperMessage(h bridgeHost, cfg *directConfig, currentIdx int, raw string) {
	var m incoming
	if json.Unmarshal([]byte(raw), &m) != nil {
		return
	}
	switch m.Type {
	case "arcrun:embed-ready":
		idx := accountIdxForOrigin(cfg, firstNonEmpty(m.AccountOrigin, m.Origin), currentIdx)
		t := h.embedToken(idx)
		if t.Token != "" {
			h.send(map[string]any{"type": "arcrun:embed-token", "token": t.Token})
		}
		// 憑證拿不到時不回 token：Portal 會自己送 embed-reconnect（或顯示它的錯誤），不留壞掉的登入頁。
		h.send(buildHelperStatus(h.status()))
	case "arcrun:account-token-request":
		// inkstone/arcrun-rag#402（leo 12-08）：Portal 裡打開「別的已連帳號」的抽屜時，那個帳號的 Portal 在內嵌框裡，
		// 不該又要登入一次。頂層 Portal 向小幫手要那個帳號的同步憑證，再轉給內嵌框。
		// 🔴 與 embed-token 分開成另一種訊息：回覆帶 account_origin，頂層 Portal 不會把別人的憑證當成自己的。
		// 🔴 只認「小幫手自己連著的帳號」：origin 必須完全等於某個已連帳號的 Portal origin，不給 origin 不回退成目前帳號。
		origin := strings.TrimRight(strings.TrimSpace(firstNonEmpty(m.AccountOrigin, m.Origin)), "/")
		if origin == "" {
			return
		}
		idx := accountIdxForOrigin(cfg, origin, -1)
		if idx < 0 {
			return
		}
		t := h.embedToken(idx)
		msg := map[string]any{"type": "arcrun:account-token", "v": helperProtoV, "account_origin": origin}
		if t.Token != "" {
			msg["token"] = t.Token
		} else {
			msg["needs_reconnect"] = true // 沒有憑證就老實說，不叫內嵌框去打密碼
		}
		h.send(msg)
	case "arcrun:embed-reconnect":
		h.showConnect(accountIdxForOrigin(cfg, firstNonEmpty(m.AccountOrigin, m.Origin), currentIdx))
	case "arcrun:helper-action":
		handleHelperAction(h, cfg, currentIdx, m)
	}
}

func handleHelperAction(h bridgeHost, cfg *directConfig, currentIdx int, m incoming) {
	idx := accountIdxForOrigin(cfg, m.AccountOrigin, currentIdx)
	switch m.Action {
	case "pick-folder":
		if idx < 0 {
			return
		}
		go func() {
			_ = h.pickAndAddFolder(idx)
			h.send(buildHelperStatus(h.status())) // 約定：Portal 不等回應值，看下一份快照
		}()
	case "open-folder":
		if idx < 0 {
			return
		}
		for _, f := range cfg.Accounts[idx].WatchFolders {
			if folderID(f) == m.FolderID {
				_ = h.openFolder(f)
				return
			}
		}
	case "retry":
		_ = h.syncNow()
	case "connect-account":
		h.showConnect(-1)
	case "open-logs":
		_ = h.openLogs()
	case "restart-update":
		if helperUpdateReady() {
			_ = h.applyUpdate()
		}
	case "dismiss-old-copy":
		// 關閉鍵在本機算，不收網頁送來的。
		if _, key := currentOldCopy(); key != "" {
			_ = h.dismiss(key)
		}
	case "check-update":
		go h.checkUpdate()
	case "open-errors":
		if idx >= 0 {
			openFirstError(h, cfg.Accounts[idx].WatchFolders, m.FolderID)
		}
	case "folder-tree":
		if idx < 0 {
			return
		}
		if p := watchedPath(cfg, idx, m.FolderID); p != "" {
			sendFolderTree(h, idx, p, m)
		}
	case "include-node", "exclude-node":
		if idx < 0 {
			return
		}
		p := watchedPath(cfg, idx, m.FolderID)
		if p == "" || !validNodeRel(m.Node) {
			return
		}
		include := m.Action == "include-node"
		go func() {
			if h.setNodeInclude(p, m.Node, include) != nil {
				sendFolderTree(h, idx, p, m) // 沒寫成：照實回原狀，Portal 的按鈕翻回來
				return
			}
			before := sendFolderTree(h, idx, p, m)
			// 同步跑完 collector 才會重出樹（數字、skipped 會變）；等到新的那棵再送一次，最多等 folderTreeFollowMax。
			for waited := time.Duration(0); waited < folderTreeFollowMax; waited += folderTreeFollowEvery {
				time.Sleep(folderTreeFollowEvery)
				if t, _ := h.folderTree(p); t != nil && t.GeneratedAt != before {
					sendFolderTree(h, idx, p, m)
					return
				}
			}
		}()
	case "report-file":
		if idx < 0 || strings.TrimSpace(m.Rel) == "" || !validNodeRel(m.Rel) {
			return
		}
		p := watchedPath(cfg, idx, m.FolderID)
		if p == "" {
			return
		}
		go func() {
			_ = h.reportFile(idx, p, m.Rel)
			sendFolderTree(h, idx, p, m) // 回報成功的那筆帶 reported:true；失敗就照舊，Portal 可再按
		}()
	case "remove-folder":
		if idx < 0 {
			return
		}
		if p := watchedPath(cfg, idx, m.FolderID); p != "" {
			go func() {
				done, err := h.confirmRemoveFolder(idx, p)
				h.send(buildHelperStatus(h.status()))
				doneResult(h, m.Action, done, err, "已移除", "沒移除")
			}()
		}
	case "report-stall":
		name := accountNameForOrigin(h.status(), cfg, idx)
		if name == "" {
			return
		}
		go func() {
			var fps []string
			for _, s := range h.status().Stalls {
				if s.Account != name || (s.State != "" && s.State != stallAsk) {
					continue
				}
				if m.Stall != "" && s.Label != m.Stall {
					continue
				}
				fps = append(fps, s.Fingerprint)
			}
			done, err := h.confirmStalls(fps) // #430：先給看內容，再選通報／不通報（直接 ReportStall 會因沒看過預覽被拒）
			h.send(buildHelperStatus(h.status()))
			doneResult(h, m.Action, done, err, "已通報", "沒通報出去")
		}()
	case "report-errors":
		if idx < 0 {
			return
		}
		go func() {
			done, err := h.confirmErrors(idx)
			h.send(buildHelperStatus(h.status()))
			doneResult(h, m.Action, done, err, "已通報", "沒通報出去")
		}()
	case "pause", "resume":
		act := m.Action
		go func() {
			if act == "pause" {
				_ = h.pauseSync()
			} else {
				_ = h.resumeSync()
			}
			h.send(buildHelperStatus(h.status()))
		}()
	case "refresh-usage":
		go func() {
			h.refreshUsage(idx)
			h.send(buildHelperStatus(h.status()))
		}()
	case "remove-account":
		i := accountIdxForOrigin(cfg, m.AccountOrigin, -1) // 一定要指名帳號，不回退成目前這個
		if i < 0 {
			return
		}
		go func() {
			done, err := h.confirmRemoveAccount(i)
			if err != nil {
				sendResult(h, m.Action, false, errLine(err, "小幫手沒停掉這個帳號"))
				return
			}
			if done {
				h.send(buildHelperStatus(h.status()))
			}
		}()
	case "export-diagnostics":
		go func() {
			p, err := h.exportDiagnostics()
			switch {
			case err != nil:
				sendResult(h, m.Action, false, errLine(err, "小幫手沒匯出"))
			case p != "":
				sendResult(h, m.Action, true, "已存到 "+p)
			} // 取消存檔框＝什麼都不說
		}()
	case "open-url":
		// #463：只放行 http／https，別的 scheme（file:、javascript: 等）一律不開
		if u := externalURL(m.URL); u != "" {
			h.openURL(u)
		}
	case "connect-login":
		if strings.TrimSpace(m.URL) == "" || strings.TrimSpace(m.Email) == "" || m.Password == "" {
			return
		}
		go func() {
			err := h.connectLogin(m.URL, m.Email, m.Password)
			h.send(buildHelperStatus(h.status()))
			if err != nil {
				sendResult(h, m.Action, false, errLine(err, "小幫手沒連上"))
			}
		}()
	}
}

// include／exclude 之後等 collector 重出樹的節奏（測試會調短）。
var (
	folderTreeFollowEvery = 3 * time.Second
	folderTreeFollowMax   = 90 * time.Second
)

// validNodeRel：Portal 給的相對路徑不准跳出監看根（不收絕對路徑、不收 ..）。
func validNodeRel(rel string) bool {
	rel = strings.TrimSpace(rel)
	if rel == "" || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, "\\") || filepath.IsAbs(rel) {
		return false
	}
	for _, seg := range strings.FieldsFunc(rel, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return false
		}
	}
	return true
}

// sendFolderTree 讀這個監看根的樹，疊上「手動收進來」與「已回報」兩格後交給 Portal。回傳樹的 GeneratedAt。
// 兩格都以小幫手自己的紀錄為準：收進來寫下去的當下就該翻面，不等下一輪掃描。
func sendFolderTree(h bridgeHost, idx int, root string, m incoming) int64 {
	t, _ := h.folderTree(root)
	var gen int64
	if t != nil {
		gen = t.GeneratedAt
		cp := *t
		cp.Nodes = make([]collector.FolderNode, len(t.Nodes))
		forced := map[string]bool{}
		for _, r := range h.forcedIncludes(root) {
			forced[strings.Trim(filepath.ToSlash(r), "/")] = true
		}
		reported := map[string]bool{}
		for _, k := range h.reportedFiles(idx) {
			reported[k] = true
		}
		for i, n := range t.Nodes {
			n.Included = n.Path != "" && forced[n.Path]
			if len(n.ErrorItems) > 0 {
				items := make([]collector.FolderErrorItem, len(n.ErrorItems))
				for j, it := range n.ErrorItems {
					it.Reported = it.Reported || reported[root+"|"+it.Rel]
					items[j] = it
				}
				n.ErrorItems = items
			}
			cp.Nodes[i] = n
		}
		t = &cp
	}
	h.send(helperFolderTreeMsg{Type: "arcrun:helper-folder-tree", V: helperProtoV,
		AccountOrigin: strings.TrimRight(m.AccountOrigin, "/"), FolderID: m.FolderID, Tree: t})
	return gen
}

// helperFolderTreeMsg 是 folder-tree 的回覆（v1.1）。Tree＝nil 代表「這個資料夾還沒掃完第一輪」，不是空樹。
type helperFolderTreeMsg struct {
	Type          string                `json:"type"`
	V             int                   `json:"v"`
	AccountOrigin string                `json:"account_origin"`
	FolderID      string                `json:"folder_id"`
	Tree          *collector.FolderTree `json:"tree"`
}

// watchedPath 由 folder_id 找回看守中的資料夾路徑；Portal 給不出看守清單外的路徑。
func watchedPath(cfg *directConfig, idx int, id string) string {
	if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) || id == "" {
		return ""
	}
	for _, f := range cfg.Accounts[idx].WatchFolders {
		if folderID(f) == id {
			return f
		}
	}
	return ""
}

// accountNameForOrigin 找出帳號在 UIState 裡的名稱（停工卡以名稱歸帳號）。
func accountNameForOrigin(st UIState, cfg *directConfig, idx int) string {
	if cfg == nil || idx < 0 || idx >= len(cfg.Accounts) {
		return ""
	}
	a := cfg.Accounts[idx]
	want := portalOrigin(shortHost(a.CypherURL), a.PortalURL)
	for _, ua := range st.Accounts {
		if portalOrigin(ua.Host, ua.PortalURL) == want {
			return ua.Name
		}
	}
	return ""
}

// openFirstError＝舊畫面「!N 帶到出錯的位置」：在 Finder／檔案總管裡選取第一份出錯的檔。
// 指定 folderID 就只看那個資料夾；樹還沒掃到或找不到出錯檔，退回打開那個（第一個有錯的）資料夾。
func openFirstError(h bridgeHost, folders []string, onlyID string) {
	first, withErr := "", ""
	for _, f := range folders {
		if onlyID != "" && folderID(f) != onlyID {
			continue
		}
		if first == "" {
			first = f
		}
		t, err := h.folderTree(f)
		if err != nil || t == nil {
			continue
		}
		for _, n := range t.Nodes {
			if n.ErrorFiles > 0 && withErr == "" {
				withErr = f
			}
			for _, it := range n.ErrorItems {
				if it.Rel != "" {
					_ = h.reveal(filepath.Join(t.Root, filepath.FromSlash(it.Rel)))
					return
				}
			}
		}
	}
	if withErr != "" {
		_ = h.openFolder(withErr)
	} else if first != "" {
		_ = h.openFolder(first)
	}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

// openInFileManager 用系統的檔案總管／Finder 打開資料夾。
func openInFileManager(path string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", path)
	case "windows":
		cmd = exec.Command("explorer", path)
	default:
		cmd = exec.Command("xdg-open", path)
	}
	return cmd.Start()
}

// helperInjectJS 產生「頁面載入完成後注入」的腳本，建立 window.__arcrunHelper = { post, onMessage }。
//
// 為什麼是載入完成後：Wails 沒有開放「文件建立前注入」，所以 Portal 要容許晚到——
// 注入完成會在 window 上發 `arcrun:helper-ready` 事件，Portal 也可以輪詢 window.__arcrunHelper。
// onMessage 註冊時會立刻補送最近一份 helper-status，所以晚註冊也不會漏掉快照。
// allowed＝已連帳號的 Portal origin；視窗被帶去別的網站時什麼都不注入。
func helperInjectJS(allowed []string, secret string) string {
	return helperInjectJSWithFront(allowed, []string{}, secret)
}

// helperInjectJSWithFront 與 helperInjectJS 相同，另外放行 front（小幫手自己內嵌的前門頁的 origin，見 frontDoorOrigins）。
// 🔴 #508：底部列要在 Portal 還沒載入、Portal 回 404 時也畫得出來，所以前門頁也要有橋；
//
//	視窗若被帶去別的網站（不在 allowed 也不在 front），照舊什麼都不注入。
func helperInjectJSWithFront(allowed, front []string, secret string) string {
	ao, _ := json.Marshal(allowed)
	fo, _ := json.Marshal(front)
	so, _ := json.Marshal(secret)
	return `(function(){
var ALLOWED=` + string(ao) + `,FRONT=` + string(fo) + `,SECRET=` + string(so) + `;
if(ALLOWED.indexOf(location.origin)<0&&FRONT.indexOf(location.origin)<0)return;
if(window.__arcrunHelper&&window.__arcrunHelper._v===1){window.dispatchEvent(new CustomEvent('arcrun:helper-ready'));return;}
var native=null;
if(window.chrome&&window.chrome.webview&&window.chrome.webview.postMessage){native=function(m){window.chrome.webview.postMessage(m);};}
else if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.external){native=function(m){window.webkit.messageHandlers.external.postMessage(m);};}
var cbs=[],last=null,n=0;
window.__arcrunHelper={
_v:1,
post:function(msg){if(!native)return false;n++;native('C'+JSON.stringify({name:'main.HelperBridge.Post',args:[JSON.stringify({s:SECRET,m:msg})],callbackID:'ah-'+n}));return true;},
onMessage:function(cb){if(typeof cb!=='function')return;cbs.push(cb);if(last){try{cb(last);}catch(e){}}},
_recv:function(m){if(m&&m.type==='arcrun:helper-status')last=m;for(var i=0;i<cbs.length;i++){try{cbs[i](m);}catch(e){}}}
};
if(!window.wails)window.wails={Callback:function(){},EventsNotify:function(){}};
window.dispatchEvent(new CustomEvent('arcrun:helper-ready'));
})();`
}

// jsExpr 把 JSON 變成可安全放進 JS 原始碼的運算式（U+2028／2029 在舊引擎是換行）。
func jsExpr(v any) string {
	b, _ := json.Marshal(v)
	s := string(b)
	s = strings.ReplaceAll(s, " ", ` `)
	s = strings.ReplaceAll(s, " ", ` `)
	return s
}

// recvJS 產生「把一則訊息交給 Portal」的腳本。
func recvJS(msg any) string {
	return "window.__arcrunHelper&&window.__arcrunHelper._recv(" + jsExpr(msg) + ");"
}

// HelperBridge 是**唯一**綁給 Wails 的物件（見 main.go 的 Bind）。
type HelperBridge struct{ app *App }

// bridgeSecret 是這次啟動的暗號（隨機，不落檔）。
var bridgeSecret = newBridgeSecret()

func newBridgeSecret() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		// 讀不到亂數就用一個永遠對不上的值：寧可橋不通，也不要橋沒鎖。
		return ""
	}
	return hex.EncodeToString(b)
}

// Post 接兩種訊息（JSON 字串）：
//
//	① Portal 經 window.__arcrunHelper.post 送來的 {s:暗號, m:訊息}——暗號不對丟掉。
//	② 本機連線畫面的 loader:* 訊息（沒有暗號；只有視窗停在本機畫面時才處理，見 shell.go）。
func (b *HelperBridge) Post(raw string) {
	if b == nil || b.app == nil {
		return
	}
	var env struct {
		S string          `json:"s"`
		M json.RawMessage `json:"m"`
	}
	if json.Unmarshal([]byte(raw), &env) == nil && len(env.M) > 0 {
		if bridgeSecret == "" || subtle.ConstantTimeCompare([]byte(env.S), []byte(bridgeSecret)) != 1 {
			return
		}
		cfg, _ := loadCfg()
		handleHelperMessage(b.app, cfg, b.app.currentAccount(), string(env.M))
		return
	}
	b.app.handleLoaderMessage(raw)
}

// externalURL 回傳可以交給系統瀏覽器開的網址（只收 http／https、要有主機）；不合格回空字串（#463）。
func externalURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return ""
	}
	return u.String()
}
