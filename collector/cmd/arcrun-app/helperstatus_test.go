package main

import (
	"encoding/json"
	"strings"
	"testing"

	collector "arcrun-rag/collector"
)

func sampleState() UIState {
	return UIState{
		Version: "0.18.130",
		Accounts: []UIAccount{{
			Name: "公司", Host: "arcrun-cypher-executor.a.workers.dev",
			Progress: &UIProgress{Total: 352, Done: 340, Waiting: 11, Errors: 1},
			Status:   UIAccountStatus{Syncing: true},
			Battery:  &UIBattery{Percent: 80, PctKnown: true, Level: "ok", Line: "今日剩餘用量 80%"},
			Folders: []UIFolder{
				{Path: "/Users/x/公司文件", Total: 100, Done: 97, Errors: 1, Sync: "working"},
				{Path: "/Users/x/報價", Total: 10, Done: 10, Sync: "ok"},
			},
		}},
	}
}

// 約定 v1（inkstone/Arcrun#619 第 3 則）的欄位形狀逐項核對。
func TestBuildHelperStatusMatchesContractV1(t *testing.T) {
	m := buildHelperStatus(sampleState())
	if m.Type != "arcrun:helper-status" || m.V != 1 {
		t.Fatalf("type/v 不對：%s %d", m.Type, m.V)
	}
	if m.Helper.Version != "0.18.130" || m.Helper.State != "ok" {
		t.Errorf("helper：%+v", m.Helper)
	}
	a := m.Accounts[0]
	if a.Origin != "https://arcrun-rag-ui.a.workers.dev" || a.Label != "公司" || a.State != "ok" {
		t.Errorf("account：%+v", a)
	}
	if a.Upload.State != "uploading" || a.Upload.Queued != 11 || a.Upload.Done != 340 || a.Upload.Failed != 1 {
		t.Errorf("upload：%+v", a.Upload)
	}
	if len(a.Folders) != 2 || a.Folders[0].State != "syncing" || a.Folders[0].Pending != 3 || a.Folders[0].Failed != 1 || a.Folders[1].State != "ok" {
		t.Errorf("folders：%+v", a.Folders)
	}
	if a.Folders[0].ID == a.Folders[1].ID || !strings.HasPrefix(a.Folders[0].ID, "f") {
		t.Errorf("folder id 要穩定且不同：%v", a.Folders)
	}
	if a.Meter == nil || a.Meter.Line == "" {
		t.Errorf("碼表那一行應帶上：%+v", a.Meter)
	}
}

// JSON 線上形狀：欄位名與約定一模一樣（snake_case 的 bytes_pending）、沒有任何憑證欄位。
func TestHelperStatusJSONShapeAndNoSecrets(t *testing.T) {
	raw := buildHelperStatus(sampleState()).encode()
	var generic map[string]any
	if err := json.Unmarshal([]byte(raw), &generic); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"type", "v", "helper", "accounts"} {
		if _, ok := generic[key]; !ok {
			t.Errorf("缺頂層欄位 %s", key)
		}
	}
	for _, must := range []string{`"bytes_pending"`, `"queued"`, `"current":null`, `"caps"`, `"folders"`} {
		if !strings.Contains(raw, must) {
			t.Errorf("JSON 缺 %s：%s", must, raw)
		}
	}
	for _, banned := range []string{"token", "api_key", "kbdb_key", "password", "dk1"} {
		if strings.Contains(strings.ToLower(raw), banned) {
			t.Errorf("快照不准帶憑證相關欄位：%s", banned)
		}
	}
}

func TestHelperCapsAreHonest(t *testing.T) {
	caps := strings.Join(buildHelperStatus(UIState{}).Helper.Caps, ",")
	for _, must := range []string{"pick-folder", "open-folder", "retry"} {
		if !strings.Contains(caps, must) {
			t.Errorf("caps 缺 %s", must)
		}
	}
	// 沒有實作的動作列了就是假的，Portal 會顯示一顆按了沒用的按鈕（暫停 #435 起已實作，見 pause435_test.go）。
	for _, banned := range []string{"export-diagnostics-unimplemented"} {
		if strings.Contains(caps, banned) {
			t.Errorf("沒有實作的動作不准列進 caps：%s", banned)
		}
	}
}

func TestHelperStatusStatesAndEmptyAccounts(t *testing.T) {
	m := buildHelperStatus(UIState{EngineTrouble: true})
	if m.Helper.State != "error" || m.Accounts == nil || len(m.Accounts) != 0 {
		t.Errorf("引擎壞掉要回 error，帳號要是空陣列不是 null：%+v", m)
	}
	if !strings.Contains(m.encode(), `"accounts":[]`) {
		t.Errorf("accounts 要序列化成 []：%s", m.encode())
	}
	st := sampleState()
	st.Accounts[0].Status.Syncing = false
	st.Accounts[0].Trouble = &UITrouble{Count: 2}
	st.Accounts[0].State = "unsolvable"
	m = buildHelperStatus(st)
	if m.Accounts[0].State != "error" || m.Accounts[0].Upload.State != "error" {
		t.Errorf("有放棄的失敗且沒在同步：upload.error／account.error：%+v", m.Accounts[0])
	}
}

// inkstone/arcrun-rag#428（leo 12-09「沒失敗顯示失敗」）：只有「自動重試中」的檔，
// 面板不准出現任何失敗／出錯：上傳不是 error、帳號不是 error、出錯數 0，數字加得起來，重試另有一句話。
func TestHelperStatusRetryingIsNotFailure(t *testing.T) {
	p := collector.SyncProgress{Total: 5, Done: 4, Pending: 1, Failing: 1}
	st := UIState{Accounts: []UIAccount{{
		Name: "知識庫", Host: "h", PortalURL: "https://h.example",
		Progress: &UIProgress{Total: p.Total, Done: p.Done, Pending: p.Pending, Waiting: p.Waiting(), Errors: p.Errors()},
		Trouble:  &UITrouble{Count: 1, Title: "這個知識庫有 1 份現在送不上去"},
		Folders:  []UIFolder{{Path: "/x", Total: 5, Done: 4, Errors: p.Errors(), Sync: folderSyncWorking}},
	}}}
	a := buildHelperStatus(st).Accounts[0]
	if a.State != "ok" || a.Upload.State == "error" || a.Upload.Failed != 0 {
		t.Fatalf("重試中不是失敗：%+v", a)
	}
	if a.Files.Errors != 0 || a.Files.Waiting != 1 || a.Files.Done+a.Files.Waiting+a.Files.Errors != a.Files.Total {
		t.Fatalf("可讀 5＝已送上 4＋待上傳 1＋出錯 0 要對得起來：%+v", a.Files)
	}
	if a.Retry == nil || a.Retry.Count != 1 {
		t.Fatalf("重試中要有一句「自動重試中」：%+v", a.Retry)
	}
	if a.Folders[0].Failed != 0 {
		t.Fatalf("資料夾列不准顯示出錯：%+v", a.Folders[0])
	}
}

func TestEncodeIsStableForChangeDetection(t *testing.T) {
	if buildHelperStatus(sampleState()).encode() != buildHelperStatus(sampleState()).encode() {
		t.Error("同一份狀態必須序列化成同一串，推送端才能判斷「沒變就不送」")
	}
}
