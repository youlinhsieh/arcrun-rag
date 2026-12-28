package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// #508：底部列只准用橋既有的白名單動作，不新增、不放寬。
func TestNativeBarOnlyUsesExistingBridgeActions(t *testing.T) {
	src, err := os.ReadFile("helperbridge.go")
	if err != nil {
		t.Fatal(err)
	}
	allowed := map[string]bool{}
	for _, m := range regexp.MustCompile(`case ((?:"[a-z-]+"(?:, )?)+):`).FindAllStringSubmatch(string(src), -1) {
		for _, a := range regexp.MustCompile(`"([a-z-]+)"`).FindAllStringSubmatch(m[1], -1) {
			allowed[a[1]] = true
		}
	}
	used := regexp.MustCompile(`post\('([a-z-]+)'`).FindAllStringSubmatch(nativeBarJS, -1)
	if len(used) == 0 {
		t.Fatal("底部列沒有任何動作，腳本沒嵌進來？")
	}
	for _, u := range used {
		if !allowed[u[1]] {
			t.Errorf("底部列用了橋白名單沒有的動作 %q", u[1])
		}
	}
	// 第一刀要有的：同步、暫停、繼續、資料夾加入／打開／移除、匯出診斷檔、通報
	for _, want := range []string{"retry", "pause", "resume", "pick-folder", "open-folder", "remove-folder", "export-diagnostics", "report-errors"} {
		if !strings.Contains(nativeBarJS, "'"+want+"'") {
			t.Errorf("底部列缺動作 %s", want)
		}
	}
	if !strings.Contains(nativeBarJS, "arcrun:embed-reconnect") {
		t.Error("底部列缺帳號重新連線")
	}
	if strings.Contains(nativeBarJS, "fetch(") || strings.Contains(nativeBarJS, "XMLHttpRequest") {
		t.Error("底部列不准自己打網路，資料只走橋")
	}
}

func TestFrontDoorOriginsAreLocalOnly(t *testing.T) {
	for _, o := range frontDoorOrigins {
		if !strings.HasPrefix(o, "wails://") && !strings.Contains(o, "wails.localhost") {
			t.Errorf("前門 origin 不該是遠端：%s", o)
		}
		if strings.Contains(o, "workers.dev") || strings.Contains(o, "arcrun.dev") {
			t.Errorf("前門 origin 不准含遠端網域：%s", o)
		}
	}
}

// 真的在 JS 引擎裡跑「橋＋底部列」：視窗被帶去別的網站什麼都沒有；前門頁與已連帳號 Portal 有；
// 沒有橋（瀏覽器直開）不畫；宣告 __arcrunNativeBar 並藏起舊 Portal 的 #hbar。
func TestNativeBarInjectionGating(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("沒有 node")
	}
	dir := t.TempDir()
	script := helperInjectJSWithFront([]string{"https://arcrun-rag-ui.a.workers.dev"}, frontDoorOrigins, "SECRET123") + nativeBarScript
	if err := os.WriteFile(filepath.Join(dir, "inject.js"), []byte(script), 0o644); err != nil {
		t.Fatal(err)
	}
	test := `
const fs=require('fs'), vm=require('vm');
const src=fs.readFileSync(process.argv[2],'utf8');
function stub(){ // 夠用的假 DOM：任何屬性都吞掉，記下 style 文字與掛上去的元素
  const mk=()=>{const o={style:{setProperty(){}},children:[],firstChild:null,_text:''};
    return new Proxy(o,{get(t,k){ if(k in t)return t[k]; if(k==='appendChild')return(c)=>{t.children.push(c);return c};
      if(k==='attachShadow')return()=>mk(); if(k==='textContent')return t._text; return typeof k==='string'?(()=>{}):undefined},
      set(t,k,v){t[k]=v;return true}})};
  const doc={head:mk(),body:mk(),documentElement:mk(),createElement:()=>mk(),createElementNS:()=>mk(),createTextNode:()=>mk()};
  return doc;
}
function mkw(origin,native){
  const events=[]; const doc=stub(); const styles=[];
  doc.createElement=(t)=>{const o=stub().createElement(); if(t==='style')styles.push(o); return o};
  const w={location:{origin},document:doc,CustomEvent:function(n){this.type=n},dispatchEvent:(e)=>events.push(e.type),addEventListener(){},innerHeight:800,setTimeout,clearTimeout};
  w.window=w; w.__events=events; w.__styles=styles; w.__sent=[];
  if(native) w.chrome={webview:{postMessage:(m)=>w.__sent.push(m)}};
  return w;
}
function run(w){vm.createContext(w);vm.runInContext(src,w);return w;}
let ok=true; const fail=(m)=>{ok=false;console.log('FAIL',m)};
let w=run(mkw('https://evil.workers.dev',true));
if(w.__arcrunHelper||w.__arcrunNativeBar) fail('別的網站不該有橋或底部列');
w=run(mkw('wails://wails',true));
if(!w.__arcrunHelper||!w.__arcrunNativeBar) fail('mac 前門頁應有橋與底部列');
w=run(mkw('http://wails.localhost',true));
if(!w.__arcrunHelper||!w.__arcrunNativeBar) fail('Windows 前門頁應有橋與底部列');
w=run(mkw('https://arcrun-rag-ui.a.workers.dev',true));
if(!w.__arcrunNativeBar) fail('已連帳號 Portal 應有底部列');
if(!w.__events.includes('arcrun:native-bar')) fail('應發 arcrun:native-bar');
if(!w.__styles.some(s=>String(s._text||s.textContent).includes('#hbar'))) fail('應藏起舊 Portal 的 #hbar');
// 重複注入（同一份文件）不會建第二條
const n=w.document.body.children.length; vm.runInContext(src,w);
if(w.document.body.children.length!==n) fail('重複注入不該再掛一條');
process.exit(ok?0:1);`
	if err := os.WriteFile(filepath.Join(dir, "run.js"), []byte(test), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(node, filepath.Join(dir, "run.js"), filepath.Join(dir, "inject.js")).CombinedOutput()
	if err != nil {
		t.Fatalf("底部列注入行為不對：%v\n%s", err, out)
	}
}
