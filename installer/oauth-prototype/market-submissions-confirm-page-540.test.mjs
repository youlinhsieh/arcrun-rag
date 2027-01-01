// inkstone/arcrun-rag#540：「確認投稿」頁四態（待確認／衝突／已確認／連結失效），稿＝Stitch projects/16017063804489781914。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {marketSubmissionRoute} from './market-submissions.mjs';
const STAGE='https://arcrun-installer-youlin-stage.arcrun-yuga3bse.workers.dev',MAIL='https://arcrun-landing-staging.uncle6-me.workers.dev';
const enc=new TextEncoder();
const hash=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s))),n=>n.toString(16).padStart(2,'0')).join('');
const ID='a'.repeat(64),TOKEN='b'.repeat(64),HTML={Accept:'text/html,*/*'};
function r2(rec,{stealOnPut=false}={}){
 const rows=new Map([['market/intake/'+ID+'.json',{etag:'1',value:JSON.stringify(rec)}]]);
 return {rows,async get(k){const i=rows.get(k);return i?{etag:i.etag,text:async()=>i.value}:null},
  async put(k,v,o={}){const i=rows.get(k);
   if(stealOnPut){ // 另一個請求搶先確認：本次寫入一律撞到 etag
     rows.set(k,{etag:'2',value:JSON.stringify({...JSON.parse(i.value),email_verified_at:null})});
     if(stealOnPut==='loser')return null;}
   if(o.onlyIf?.etagMatches&&i?.etag!==o.onlyIf.etagMatches)return null;
   rows.set(k,{etag:String(Number(i.etag)+1),value:v});return{etag:'x'}}};
}
const fresh=async()=>({confirm_hash:await hash(TOKEN),confirm_expires_at:Date.now()+1e6,email_verified_at:null});
const form=(o={})=>new URLSearchParams({id:ID,token:TOKEN,...o});
const route=(req,bucket)=>marketSubmissionRoute(req,{DIST:bucket},STAGE,MAIL,async()=>{throw new Error('no net')});
const get=(q,h=HTML)=>new Request(STAGE+'/api/market/submissions/confirm?'+new URLSearchParams(q),{headers:h});
const postReq=(body,h={})=>new Request(STAGE+'/api/market/submissions/confirm',{method:'POST',headers:{Origin:STAGE,...h},body});

test('待確認：稿上有標題、？提示、確認鈕、隱藏 id/token；POST 路徑不變；無舊版說明句',async()=>{
 const res=await route(get({id:ID,token:TOKEN}),r2(await fresh()));
 assert.equal(res.status,200);assert.match(res.headers.get('content-type'),/text\/html/);
 const t=await res.text();
 assert.match(t,/Arcrun Portal/);assert.match(t,/<h1>確認投稿<button[^>]*class="q"/);assert.match(t,/確認後仍需審核/);
 assert.match(t,/action="\/api\/market\/submissions\/confirm"/);assert.match(t,/name="id" value="a{64}"/);assert.match(t,/name="token" value="b{64}"/);
 assert.ok(!t.includes('確認這是你的投稿'));assert.ok(!t.includes('class="toast"'));assert.ok(!t.includes('<script'));
 assert.match(res.headers.get('content-security-policy'),/form-action 'self'/);assert.match(res.headers.get('content-security-policy'),/default-src 'none'/);
});
test('已確認：瀏覽器 POST 回「已確認／等待審核」並寫入；已確認過再按仍是已確認',async()=>{
 const b=r2(await fresh());
 const res=await route(postReq(form(),HTML),b);const t=await res.text();
 assert.equal(res.status,200);assert.match(t,/已確認/);assert.match(t,/等待審核/);assert.ok(!t.includes('<button class="go"'));
 assert.ok(JSON.parse(b.rows.get('market/intake/'+ID+'.json').value).email_verified_at);
 const again=await route(postReq(form(),HTML),b);assert.equal(again.status,200);assert.match(await again.text(),/已確認/);
});
test('衝突：409 仍是待確認頁（按鈕還在）＋暫時提示「未完成，請重試」；缺 Origin 亦同（403）',async()=>{
 const res=await route(postReq(form(),HTML),r2(await fresh(),{stealOnPut:'loser'}));
 const t=await res.text();assert.equal(res.status,409);assert.match(t,/<button class="go">確認投稿/);assert.match(t,/class="toast"[^>]*>.*未完成，請重試/);
 const noOrigin=await route(new Request(STAGE+'/api/market/submissions/confirm',{method:'POST',headers:HTML,body:form()}),r2(await fresh()));
 assert.equal(noOrigin.status,403);assert.match(await noOrigin.text(),/未完成，請重試/);
});
test('連結失效：id/token 不合格式、對不上、過期、紀錄不存在 ⇒ 403「連結失效」，GET 與 POST 都一樣，頁上沒有確認鈕也不回顯輸入',async()=>{
 const good=await fresh();
 const cases=[
  [get({id:'zz',token:TOKEN}),good],[get({id:ID,token:'c'.repeat(64)}),good],[get({id:ID}),good],
  [get({id:ID,token:TOKEN}),{...good,confirm_expires_at:Date.now()-1}],[get({id:'d'.repeat(64),token:TOKEN}),good],
  [postReq(form({token:'c'.repeat(64)}),HTML),good],[postReq(form({id:'<x>'}),HTML),good]];
 for(const [req,rec] of cases){
  const res=await route(req,r2(rec));const t=await res.text();
  assert.equal(res.status,403);assert.match(t,/連結失效/);assert.ok(!t.includes('<form'));assert.ok(!t.includes('&lt;x'));assert.ok(!t.includes('<x>'));
 }
});
test('非瀏覽器呼叫（沒帶 text/html）維持原本 JSON 回應與狀態碼',async()=>{
 const b=r2(await fresh());
 const bad=await route(get({id:ID,token:'c'.repeat(64)},{}),b);assert.equal(bad.status,403);assert.deepEqual(await bad.json(),{success:false,code:'invalid_confirmation'});
 const ok=await route(postReq(form()),b);assert.equal(ok.status,200);assert.deepEqual(await ok.json(),{success:true,state:'confirmed',review:'pending'});
 const conflict=await route(postReq(form()),r2(await fresh(),{stealOnPut:'loser'}));assert.equal(conflict.status,409);assert.deepEqual(await conflict.json(),{success:false,code:'confirmation_conflict'});
 const origin=await route(new Request(STAGE+'/api/market/submissions/confirm',{method:'POST',body:form()}),r2(await fresh()));assert.equal(origin.status,403);assert.equal((await origin.json()).code,'invalid_origin');
});
