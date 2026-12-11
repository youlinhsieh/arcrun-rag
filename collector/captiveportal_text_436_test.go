package collector

import "testing"

// #436：App 端用它判斷「要不要推『這個網路要先登入』的系統通知」，判準只住 collector 這一處。
func TestIsCaptivePortalText(t *testing.T) {
	e := &captivePortalError{detail: "302 → login.example"}
	if !IsCaptivePortalText(e.Error()) {
		t.Fatal("登入頁攔截的錯誤文字要認得")
	}
	if IsCaptivePortalText("雲端暫時回 500，稍後重試") || IsCaptivePortalText("") {
		t.Fatal("別種失敗不能被當成網路登入")
	}
}
