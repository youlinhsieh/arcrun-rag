package main

// helperstatus.go — 小幫手→Portal 的狀態快照（約定 v1，inkstone/Arcrun#619 第 3 則）。
//
// 🔴 只搬資料、不重新判斷：數字與狀態全部取自 GetState 已經算好的 UIState，
//    與以前小幫手自己畫的畫面同一個來源，所以 Portal 底部列看到的與托盤看到的不會各說各話。
// 🔴 不放任何憑證／token；路徑只是顯示用的本機字串。

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"path/filepath"
)

const helperProtoV = 1

type helperUploadCurrent struct {
	Name string `json:"name"`
	Pct  int    `json:"pct"`
}

type helperUpload struct {
	State        string               `json:"state"` // idle|uploading|paused|error
	Queued       int                  `json:"queued"`
	Done         int                  `json:"done"`
	Failed       int                  `json:"failed"`
	BytesPending int64                `json:"bytes_pending"`
	Current      *helperUploadCurrent `json:"current"`
}

type helperFolder struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Library string `json:"library"`
	State   string `json:"state"` // ok|syncing|error
	Pending int    `json:"pending"`
	Failed  int    `json:"failed"`
	// #418 第 13 則（舊畫面的資料夾列：同步環 done/all、收回中）：
	Done     int  `json:"done"`
	Total    int  `json:"total"`
	Retiring bool `json:"retiring,omitempty"`
}

// ── #418 第 13 則：舊小幫手畫面上的指標，一個都不准少（v1 以外加的欄位，Portal 不認得就忽略）──

// helperFiles＝「你的檔案」卡＋帳號狀態列：可讀的檔案／已送上／待上傳／出錯＋送不上去的原因分類。
type helperFiles struct {
	Total   int               `json:"total"`
	Done    int               `json:"done"`
	Waiting int               `json:"waiting"`
	Errors  int               `json:"errors"`
	Groups  []helperFailGroup `json:"groups,omitempty"`
}

type helperFailGroup struct {
	Category string `json:"category"`
	Count    int    `json:"count"`
}

// helperProblem＝帳號問題卡（fixable＝看 FAQ 能自己修、unsolvable＝要回報）。
type helperProblem struct {
	State    string `json:"state"` // fixable|unsolvable|done|running
	Why      string `json:"why,omitempty"`
	N        int    `json:"n,omitempty"`
	Reported bool   `json:"reported,omitempty"`
}

// helperCloud＝帳號狀態列的雲端版本＋「有新版」。
type helperCloud struct {
	Mine   string `json:"mine,omitempty"`
	Latest string `json:"latest,omitempty"`
	Stale  bool   `json:"stale,omitempty"`
}

// helperRetry＝狀態列灰色 ↻N（自動重試中，使用者做不了什麼）。
type helperRetry struct {
	Count int    `json:"count"`
	Title string `json:"title,omitempty"`
}

// helperBatch＝「這批約 N 天送完，今天第 M 天」。
type helperBatch struct {
	Day   int `json:"day"`
	Total int `json:"total"`
}

// helperQuota＝額度用完卡：「⏸ 額度用完 · 08:00 恢復 · 排隊 N」。
type helperQuota struct {
	Kind     string `json:"kind,omitempty"`
	Headline string `json:"headline"`
	ResumeAt string `json:"resume_at,omitempty"`
	Usage    string `json:"usage,omitempty"`
	Queued   int    `json:"queued"`
}

// helperStall＝停工卡（ask＝修不了、要不要通報／reported＝已通報處理中／fixed＝已修好）。
type helperStall struct {
	Label  string `json:"label"`
	Count  int    `json:"count"`
	State  string `json:"state"`
	Ticket string `json:"ticket,omitempty"`
}

// helperSkipped＝狀態列 ⊘（現在還讀不了的檔，之後會自動補上）。
type helperSkipped struct {
	Title string `json:"title"`
	Count int    `json:"count"`
}

// helperUpdate＝小幫手有新版、重新啟動就套用。
// Latest：最新版本號，知道就一直帶（arcrun-collector#4）。
// Phase／Err：使用者按「檢查更新」之後的進度（#424 第 10 則）；
// phase＝checking|downloading|latest|applying|error|store，沒在跑就不帶。
type helperUpdate struct {
	Ready  bool   `json:"ready"`
	Phase  string `json:"phase,omitempty"`
	Latest string `json:"latest,omitempty"`
	Err    string `json:"err,omitempty"`
}

// helperOldCopy＝舊的下載版 exe 還在（只有商店版會回）；Portal 跳可按 × 的提示泡泡（arcrun-collector#4）。
type helperOldCopy struct {
	Path string `json:"path"`
}

// helperRecent＝最近送上的一份檔（#428）。
type helperRecent struct {
	Name    string `json:"name"`
	At      int64  `json:"at"`
	TookSec int    `json:"took_sec,omitempty"`
}

type helperMeter struct {
	Percent  float64 `json:"percent"`
	PctKnown bool    `json:"pct_known"`
	Paid     bool    `json:"paid"`
	Level    string  `json:"level"` // ok|warn|crit
	Line     string  `json:"line"`
}

type helperAccount struct {
	Origin  string         `json:"origin"`
	Label   string         `json:"label"`
	State   string         `json:"state"` // ok|paused|error|auth
	Upload  helperUpload   `json:"upload"`
	Folders []helperFolder `json:"folders"`
	// 約定 v1 以外加的欄位（Portal 不認得就忽略）：用量碼表那一行。
	Meter *helperMeter `json:"meter,omitempty"`
	// #418 第 13 則：舊畫面的其餘指標。
	Files    *helperFiles   `json:"files,omitempty"`
	SentHour *int           `json:"sent_hour,omitempty"` // 近一小時送上幾份
	Recent   []helperRecent `json:"recent,omitempty"`    // #428：最近送上的檔（新的在前），面板「最近」欄不用展開資料夾樹也看得到
	Problem  *helperProblem `json:"problem,omitempty"`
	Cloud    *helperCloud   `json:"cloud,omitempty"`
	Retry    *helperRetry   `json:"retry,omitempty"`
	Batch    *helperBatch   `json:"batch,omitempty"`
	Quota    *helperQuota   `json:"quota,omitempty"`
	Stalls   []helperStall  `json:"stalls,omitempty"`
	Usage    *UIUsage       `json:"usage,omitempty"` // 用量儀表（碼表）整份：各計費項、已用／上限、重置、每分鐘增量、方案
}

// helperNotify＝這台電腦的小幫手有沒有在推系統通知、最近推過哪些事（#436）。
// Portal（Web Push，Arcrun#646）看它避免對同一件事再推一次；key 與 notify.go 的 notifyItem.Key 同一套。
type helperNotify struct {
	Native bool     `json:"native"`
	Keys   []string `json:"keys,omitempty"`
}

type helperInfo struct {
	Version string   `json:"version"`
	State   string   `json:"state"` // ok|paused|offline|error
	Caps    []string `json:"caps"`
	// #418 第 13 則：
	EngineTrouble bool           `json:"engine_trouble,omitempty"` // 狀態列「!」：同步引擎需要處理
	Skipped       *helperSkipped `json:"skipped,omitempty"`
	Update        *helperUpdate  `json:"update,omitempty"`
	Notify        *helperNotify  `json:"notify,omitempty"` // #436
	OldCopy       *helperOldCopy `json:"old_copy,omitempty"`
}

// helperUpdateReady 讓測試換掉「有沒有新版備妥」的來源。
var helperUpdateReady = updateReady

type helperStatusMsg struct {
	Type     string          `json:"type"`
	V        int             `json:"v"`
	Helper   helperInfo      `json:"helper"`
	Accounts []helperAccount `json:"accounts"`
}

// helperCaps 是小幫手真的做得到的本機動作。沒列的動作 Portal 會把按鈕灰掉。
//
// pause／resume（#435）：暫停＝停掉同步引擎並記住，繼續＝照常拉起（pause.go）。
// connect-account：約定 v1 以外加的動作（沒有帳號／憑證失效時由小幫手開連線畫面）。
// local-app：小幫手在、橋通，本機才能用的雲地 App 才有人接（沒開小幫手時 Portal 自己灰掉並說明）。
// v1.1（#418 第 17 則）：open-logs／open-errors／report-stall／remove-folder／restart-update／folder-tree，
// 每一個都在 helperbridge.go 接好才列。
// open-url（#463）：Portal 裡開新分頁的連結交給系統瀏覽器（webview 本身開不了新視窗）。
var helperCaps = []string{"pick-folder", "open-folder", "retry", "connect-account", "local-app",
	"open-logs", "open-errors", "report-stall", "remove-folder", "restart-update", "folder-tree",
	"include-node", "exclude-node", "report-file", "check-update", "account-login",
	"refresh-usage", "remove-account", "connect-login", "pause", "resume", "export-diagnostics", "report-errors", "open-url", "dismiss-old-copy", "action-done"} // #430（action-done＝要按原生框的動作做完一定回 helper-result；export-diagnostics＝求救頁既有「匯出診斷檔」標題，#430 第 18 則）

// folderID 由資料夾路徑得到穩定 id（id 只在本機對回路徑）。
func folderID(path string) string {
	h := sha1.Sum([]byte(path))
	return "f" + hex.EncodeToString(h[:4])
}

func helperFolderState(f UIFolder) string {
	if f.Retiring {
		return "syncing"
	}
	switch f.Sync {
	case "trouble":
		return "error"
	case "working":
		return "syncing"
	}
	return "ok"
}

// buildHelperStatus 把 UIState 轉成約定 v1 的快照。
func buildHelperStatus(st UIState) helperStatusMsg {
	msg := helperStatusMsg{Type: "arcrun:helper-status", V: helperProtoV}
	msg.Helper = helperInfo{Version: st.Version, State: "ok", Caps: append([]string{}, helperCaps...)}
	if st.EngineTrouble {
		msg.Helper.State = "error"
		msg.Helper.EngineTrouble = true
	}
	if st.Paused {
		msg.Helper.State = "paused"
	}
	if sk := st.Skipped; sk != nil {
		msg.Helper.Skipped = &helperSkipped{Title: sk.Title, Count: len(sk.Files) + sk.More}
	}
	msg.Helper.Notify = notifyForSnapshot()
	if helperUpdateReady() {
		msg.Helper.Update = &helperUpdate{Ready: true}
	}
	if l := knownLatest(); l != "" {
		if msg.Helper.Update == nil {
			msg.Helper.Update = &helperUpdate{}
		}
		msg.Helper.Update.Latest = l
	}
	if p := currentUpdateProgress(); p.Phase != "" {
		if msg.Helper.Update == nil {
			msg.Helper.Update = &helperUpdate{}
		}
		msg.Helper.Update.Phase, msg.Helper.Update.Err = p.Phase, p.Err
		if p.Latest != "" {
			msg.Helper.Update.Latest = p.Latest
		}
	}
	if path, _ := currentOldCopy(); path != "" {
		msg.Helper.OldCopy = &helperOldCopy{Path: path}
	}
	for _, a := range st.Accounts {
		ha := helperAccount{
			Origin:  portalOrigin(a.Host, a.PortalURL),
			Label:   a.Name,
			State:   "ok",
			Folders: []helperFolder{},
		}
		// #428：a.Trouble＝「自動重試中」的份數，會自己好，不算帳號出錯（以前算，面板就先紅字再自己變好）。
		if a.State == "fixable" || a.State == "unsolvable" {
			ha.State = "error"
		}
		up := helperUpload{State: "idle"}
		if a.Progress != nil {
			up.Done = a.Progress.Done
			up.Queued = a.Progress.Waiting
			up.Failed = a.Progress.Errors
		}
		switch {
		case a.Status.Syncing:
			up.State = "uploading"
		case up.Failed > 0:
			up.State = "error"
		}
		if st.Paused {
			up.State = "paused"
		}
		ha.Upload = up
		for _, f := range a.Folders {
			pending := f.Total - f.Done
			if pending < 0 {
				pending = 0
			}
			ha.Folders = append(ha.Folders, helperFolder{
				ID: folderID(f.Path), Path: f.Path, Library: a.Name,
				State: helperFolderState(f), Pending: pending, Failed: f.Errors,
				Done: f.Done, Total: f.Total, Retiring: f.Retiring,
			})
		}
		addLegacyMetrics(&ha, a, st, len(st.Accounts))
		if b := a.Battery; b != nil {
			ha.Meter = &helperMeter{Percent: b.Percent, PctKnown: b.PctKnown, Paid: b.Paid, Level: b.Level, Line: b.Line}
		}
		msg.Accounts = append(msg.Accounts, ha)
	}
	if msg.Accounts == nil {
		msg.Accounts = []helperAccount{}
	}
	return msg
}

// addLegacyMetrics 把舊畫面（7282e46c 拿掉的 main.js／usage.js）上的指標原樣搬進快照。
// 🔴 一個判準都不在這裡發明：數字全是 UIState 已經算好的，與舊畫面讀同一個來源。
func addLegacyMetrics(ha *helperAccount, a UIAccount, st UIState, nAcc int) {
	if p := a.Progress; p != nil {
		ha.Files = &helperFiles{Total: p.Total, Done: p.Done, Waiting: p.Waiting, Errors: p.Errors}
	}
	// 「送不上去」的原因分類沒有帳號維度：與舊畫面同一規則，只有一個帳號時才掛上。
	if nAcc == 1 && len(st.Progress.Groups) > 0 {
		if ha.Files == nil {
			ha.Files = &helperFiles{}
		}
		for _, g := range st.Progress.Groups {
			ha.Files.Groups = append(ha.Files.Groups, helperFailGroup{Category: g.Category, Count: g.Count})
		}
	}
	ha.SentHour = a.SentHour
	for _, r := range a.Recent {
		ha.Recent = append(ha.Recent, helperRecent{Name: filepath.Base(r.Path), At: r.At, TookSec: r.TookSec})
	}
	if a.State != "" {
		ha.Problem = &helperProblem{State: a.State, Why: a.Why, N: a.N, Reported: a.Reported}
	}
	if a.CloudVerMine != "" {
		ha.Cloud = &helperCloud{Mine: a.CloudVerMine, Latest: a.CloudVerLatest, Stale: a.CloudVerStale}
	}
	if t := a.Trouble; t != nil && t.Count > 0 {
		ha.Retry = &helperRetry{Count: t.Count, Title: t.Title}
	}
	if m := st.QuotaMeter; m != nil && m.BatchKnown && m.BatchTotalDays >= 2 && (m.Account == "" || a.Host == "" || m.Account == a.Host) {
		ha.Batch = &helperBatch{Day: m.BatchDayNo, Total: m.BatchTotalDays}
	}
	if q := st.Quota; q != nil && (q.Account == a.Name || (q.Account == "" && nAcc == 1)) {
		hq := &helperQuota{Kind: q.Kind, Headline: q.Headline, ResumeAt: q.ResumeAt, Usage: q.Usage}
		if a.Progress != nil {
			hq.Queued = a.Progress.Waiting
		}
		ha.Quota = hq
	}
	for _, s := range st.Stalls {
		if s.Account != a.Name {
			continue
		}
		state := s.State
		if state == "" {
			state = "ask"
		}
		ha.Stalls = append(ha.Stalls, helperStall{Label: s.Label, Count: s.Count, State: state, Ticket: s.Ticket})
	}
	ha.Usage = a.Usage
}

// encode 序列化成 JSON；同一份內容永遠序列化成同一串，推送端拿它判斷「有沒有變」。
func (m helperStatusMsg) encode() string {
	b, _ := json.Marshal(m)
	return string(b)
}
