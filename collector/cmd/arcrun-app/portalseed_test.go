package main

import (
	"os/exec"
	"strings"
	"testing"
)

// #418 第 10 則：頂層 Portal 要開出來就是已登入——寫入登入票、只寫給自己的 origin、最多重載一次。
func TestPortalSessionSeedJS(t *testing.T) {
	js := portalSessionSeedJS("https://arcrun-rag-ui.b.workers.dev", "dk1.abc")
	if _, err := exec.LookPath("node"); err != nil {
		if !strings.Contains(js, "arcrun_portal_session") || !strings.Contains(js, "location.origin!==") {
			t.Fatalf("注入碼缺 origin 檢查或登入票鍵：%s", js)
		}
		t.Skip("沒有 node，只做靜態檢查")
	}
	run := func(origin, existing, seeded string) string {
		harness := `var ls={},ss={},reloads=0;` +
			`if(` + jsExpr(existing) + `)ls['arcrun_portal_session']=` + jsExpr(existing) + `;` +
			`if(` + jsExpr(seeded) + `)ss['__arcrunSeeded']='1';` +
			`var localStorage={getItem:function(k){return k in ls?ls[k]:null},setItem:function(k,v){ls[k]=v}};` +
			`var sessionStorage={getItem:function(k){return k in ss?ss[k]:null},setItem:function(k,v){ss[k]=v}};` +
			`var location={origin:` + jsExpr(origin) + `,reload:function(){reloads++}};` +
			js + `console.log((ls['arcrun_portal_session']||'')+'|'+reloads);`
		out, err := exec.Command("node", "-e", harness).CombinedOutput()
		if err != nil {
			t.Fatalf("node 執行失敗：%v %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	if got := run("https://arcrun-rag-ui.b.workers.dev", "", ""); got != "dk1.abc|1" {
		t.Errorf("沒有登入票應寫入並重載一次，得到 %s", got)
	}
	if got := run("https://arcrun-rag-ui.b.workers.dev", "dk1.abc", ""); got != "dk1.abc|0" {
		t.Errorf("已是同一把不該重載，得到 %s", got)
	}
	if got := run("https://evil.example.com", "", ""); got != "|0" {
		t.Errorf("別的網站不該拿到憑證，得到 %s", got)
	}
	if got := run("https://arcrun-rag-ui.b.workers.dev", "", "1"); got != "|0" {
		t.Errorf("這個分頁已重載過（憑證被拒）不該再寫、再重載，得到 %s", got)
	}
}
