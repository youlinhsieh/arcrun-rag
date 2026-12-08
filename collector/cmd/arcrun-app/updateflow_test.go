package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func flowDeps(check, dl UpdateInfo, applyErr error, log *[]string) updateFlowDeps {
	return updateFlowDeps{
		check:    func() UpdateInfo { *log = append(*log, "check"); return check },
		download: func() UpdateInfo { *log = append(*log, "download"); return dl },
		apply:    func() error { *log = append(*log, "apply"); return applyErr },
		notify:   func() { *log = append(*log, "n:"+currentUpdateProgress().Phase) },
	}
}

func resetFlow(t *testing.T) {
	t.Helper()
	setUpdateProgress(updateProgress{})
	old := updResultTTL
	updResultTTL = time.Hour
	t.Cleanup(func() { updResultTTL = old; setUpdateProgress(updateProgress{}) })
}

func TestUpdateFlow_AlreadyLatest(t *testing.T) {
	resetFlow(t)
	var log []string
	p := runUpdateFlow(flowDeps(UpdateInfo{Latest: "0.18.135"}, UpdateInfo{}, nil, &log))
	if p.Phase != updPhaseLatest || p.Latest != "0.18.135" {
		t.Fatalf("got %+v", p)
	}
	if strings.Contains(strings.Join(log, ","), "download") || strings.Contains(strings.Join(log, ","), "apply") {
		t.Fatalf("已是最新不該下載／換版：%v", log)
	}
	if !strings.Contains(updateResultText(p), "已是最新") {
		t.Fatal(updateResultText(p))
	}
}

func TestUpdateFlow_NewVersionDownloadsThenApplies(t *testing.T) {
	resetFlow(t)
	var log []string
	p := runUpdateFlow(flowDeps(UpdateInfo{Latest: "0.18.136", Available: true}, UpdateInfo{Staged: true}, nil, &log))
	want := "n:checking,check,n:downloading,download,n:applying,apply"
	if got := strings.Join(log, ","); got != want {
		t.Fatalf("順序不對：\n got %s\nwant %s", got, want)
	}
	if p.Phase != updPhaseApplying {
		t.Fatalf("got %+v", p)
	}
}

func TestUpdateFlow_AlreadyStagedSkipsDownload(t *testing.T) {
	resetFlow(t)
	var log []string
	runUpdateFlow(flowDeps(UpdateInfo{Latest: "0.18.136", Available: true, Staged: true}, UpdateInfo{}, nil, &log))
	if strings.Contains(strings.Join(log, ","), "download") {
		t.Fatalf("背景已備妥不該重複下載：%v", log)
	}
}

func TestUpdateFlow_DownloadFails(t *testing.T) {
	resetFlow(t)
	var log []string
	p := runUpdateFlow(flowDeps(UpdateInfo{Latest: "0.18.136", Available: true}, UpdateInfo{Err: "下載失敗：x"}, nil, &log))
	if p.Phase != updPhaseError || !strings.Contains(p.Err, "下載失敗") {
		t.Fatalf("got %+v", p)
	}
	if strings.Contains(strings.Join(log, ","), "apply") {
		t.Fatal("下載失敗不該換版")
	}
}

func TestUpdateFlow_CheckFailsAndApplyFails(t *testing.T) {
	resetFlow(t)
	var log []string
	p := runUpdateFlow(flowDeps(UpdateInfo{Err: "暫時連不上更新伺服器：x"}, UpdateInfo{}, nil, &log))
	if p.Phase != updPhaseError {
		t.Fatalf("got %+v", p)
	}
	setUpdateProgress(updateProgress{})
	p = runUpdateFlow(flowDeps(UpdateInfo{Latest: "1", Available: true}, UpdateInfo{Staged: true}, errors.New("boom"), &log))
	if p.Phase != updPhaseError || !strings.Contains(p.Err, "換版失敗") {
		t.Fatalf("got %+v", p)
	}
}

func TestUpdateFlow_StoreVersion(t *testing.T) {
	resetFlow(t)
	var log []string
	p := runUpdateFlow(flowDeps(UpdateInfo{StoreManaged: true}, UpdateInfo{}, nil, &log))
	if p.Phase != updPhaseStore || strings.Join(log, ",") != "n:checking,check,n:store" {
		t.Fatalf("Store 版不該下載／換版：%+v %v", p, log)
	}
}

func TestUpdateFlow_BusyIgnoresSecondPress(t *testing.T) {
	resetFlow(t)
	setUpdateProgress(updateProgress{Phase: updPhaseDownloading, Latest: "9"})
	var log []string
	p := runUpdateFlow(flowDeps(UpdateInfo{}, UpdateInfo{}, nil, &log))
	if p.Phase != updPhaseDownloading || len(log) != 0 {
		t.Fatalf("進行中連按不該再跑：%+v %v", p, log)
	}
}

func TestUpdateFlow_ResultClearsAfterTTL(t *testing.T) {
	resetFlow(t)
	updResultTTL = 20 * time.Millisecond
	var log []string
	runUpdateFlow(flowDeps(UpdateInfo{Latest: "1"}, UpdateInfo{}, nil, &log))
	time.Sleep(120 * time.Millisecond)
	if p := currentUpdateProgress(); p.Phase != "" {
		t.Fatalf("結果應自動消失：%+v", p)
	}
}

func TestHelperStatus_CarriesUpdatePhaseAndCap(t *testing.T) {
	resetFlow(t)
	setUpdateProgress(updateProgress{Phase: updPhaseDownloading, Latest: "0.18.136"})
	msg := buildHelperStatus(UIState{Version: "0.18.135"})
	u := msg.Helper.Update
	if u == nil || u.Phase != "downloading" || u.Latest != "0.18.136" {
		t.Fatalf("got %+v", u)
	}
	found := false
	for _, c := range msg.Helper.Caps {
		found = found || c == "check-update"
	}
	if !found {
		t.Fatal("caps 沒宣告 check-update")
	}
}

func TestBridge_CheckUpdateAction(t *testing.T) {
	h := newFakeHost()
	handleHelperAction(h, &directConfig{}, -1, incoming{Action: "check-update"})
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		h.mu.Lock()
		n := h.checks
		h.mu.Unlock()
		if n == 1 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("check-update 沒觸發 checkUpdate")
}
