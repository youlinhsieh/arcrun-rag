import {test} from 'node:test';
import assert from 'node:assert/strict';
import {marketSubmissionRoute} from './market-submissions.mjs';
import {handleSubmissionConfirmation} from '../../landing/worker.js';
const STAGE='https://arcrun-installer-youlin-stage.arcrun-yuga3bse.workers.dev',SOURCE='https://arcrun-cypher-executor.arcrun-yuga3bse.workers.dev',MAIL='https://arcrun-landing-staging.uncle6-me.workers.dev';
const enc=new TextEncoder();
const hash=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s))),n=>n.toString(16).padStart(2,'0')).join('');
function fakeR2(){
 const rows=new Map();let seq=0;
 return {rows, async get(k){const i=rows.get(k);return i?{etag:i.etag,text:async()=>i.value}:null},
  async put(k,value,opts={}){const i=rows.get(k);const cond=opts.onlyIf;if(cond instanceof Headers&&cond.get('If-None-Match')==='*'&&i)return null;
   if(cond?.etagMatches&&i?.etag!==cond.etagMatches)return null;
   const etag=String(++seq);rows.set(k,{etag,value});return{etag};}};
}
function kv(){const m=new Map();return{async get(k){return m.get(k)||null},async put(k,v){m.set(k,v)}}}
function post(base,path,body){return new Request(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}
async function envelope(){
 const payload_json=JSON.stringify({schema:1,kind:'recipe',asset:{canonical_id:'fixture',display_name:'Fixture',endpoint:'https://example.invalid/recipe',method:'GET'}});
 const content_hash=await hash('arcrun-submission-v2\n'+payload_json);
 const subject='b'.repeat(64),author='Fixture',email='fixture@example.invalid';
 return {payload_json,content_hash,subject,author,email,submission_id:await hash(JSON.stringify([SOURCE,subject,STAGE,content_hash,author])),market:STAGE,source:SOURCE,proof:'c'.repeat(64),operation:'receive'};
}
function changeOperation(p,operation){const {payload_json,...rest}=p;return {...rest,operation,proof:({notify:'d',status:'e'})[operation].repeat(64)}}
async function rig(){
 const p=await envelope(); const bucket=fakeR2(),env={DIST:bucket};
 let mails=0,verifyCalls=0,confirm=null;
 const mailEnv={SIGNUPS:kv(),EMAIL_ENABLED:'true',EMAIL_FROM:'noreply@arcrun.dev',MAIL_TO_ALLOW:p.email};
 const fetcher=async(url,init)=>{
  const x=JSON.parse(init.body);
  if(url===SOURCE+'/portal/data/submissions/verify-source'){verifyCalls++;const op=({['c'.repeat(64)]:'receive',['d'.repeat(64)]:'notify',['e'.repeat(64)]:'status'})[x.proof];return Response.json({success:!!op,claim:{...Object.fromEntries(['submission_id','subject','source','market','content_hash'].map(k=>[k,p[k]])),email_sha256:await hash(p.email),author_sha256:await hash(p.author),operation:op}})}
  if(url===MAIL+'/api/submission-confirmation'){
   confirm=x.confirm_token;
   return handleSubmissionConfirmation(mailEnv,new Request(url,init),fetcher,async({email,raw})=>{assert.equal(email,p.email);assert.ok(raw.includes('Content-Type: multipart/alternative'));assert.equal(raw.includes('example.invalid/recipe'),false);mails++});
  }
  if(url===STAGE+'/api/market/submissions/mail-verify')return marketSubmissionRoute(new Request(url,init),env,STAGE,MAIL,fetcher);
  throw new Error('unexpected network '+url);
 };
 env.SUBMISSION_SOURCE={async fetch(req){
   assert.equal(req.url,SOURCE+'/portal/data/submissions/verify-source');
   assert.equal(req.method,'POST');
   const body=await req.text();
   const proof=JSON.parse(body).proof;
   if(!['c','d','e'].some(x=>proof===x.repeat(64)))return Response.json({success:false},{status:403});
   return fetcher(req.url,{body});
 }};
 const send=(body)=>marketSubmissionRoute(post(STAGE,'/api/market/submissions',body),env,STAGE,MAIL,fetcher);
 return{p,bucket,env,send,fetcher,mails:()=>mails,verifyCalls:()=>verifyCalls,confirm:()=>confirm};
}
test('real receiver contract: private receive has no mail side effect; separately authorized notify sends one confirmation',async()=>{
 const r=await rig();
 const first=await r.send(r.p);assert.equal(first.status,200);assert.deepEqual(await first.json(),{submission_id:r.p.submission_id,state:'received',mail_status:'pending'});
 assert.equal(r.mails(),0);assert.equal(r.bucket.rows.size,1);
 const mail=await r.send(changeOperation(r.p,'notify'));assert.equal(mail.status,200);assert.deepEqual(await mail.json(),{submission_id:r.p.submission_id,state:'received',mail_status:'sent'});
 assert.equal(r.mails(),1);
 const meta=JSON.parse([...r.bucket.rows.values()][0].value);
 assert.equal(meta.review,'pending');assert.equal(meta.member_id,null);assert.equal(meta.email_verified_at,null);assert.equal(meta.contact.email,r.p.email);
 assert.ok(!meta.payload_json.includes(r.p.email));assert.ok(!meta.payload_json.includes(r.p.proof));
 assert.ok([...r.bucket.rows.keys()].every(k=>k.startsWith('market/intake/')));
 const replay=await r.send(r.p);assert.equal(replay.status,200);const notifyAgain=await r.send(changeOperation(r.p,'notify'));assert.equal(notifyAgain.status,200);assert.equal(r.mails(),1);assert.equal(r.bucket.rows.size,1);
 const link=STAGE+'/api/market/submissions/confirm?id='+r.p.submission_id+'&token='+r.confirm();
 const get=await marketSubmissionRoute(new Request(link),r.env,STAGE,MAIL,r.fetcher);assert.equal(get.status,200);assert.match(await get.text(),/確認投稿/);
 assert.equal(JSON.parse([...r.bucket.rows.values()][0].value).email_verified_at,null);
 const done=await marketSubmissionRoute(new Request(STAGE+'/api/market/submissions/confirm',{method:'POST',headers:{Origin:STAGE},body:new URLSearchParams({id:r.p.submission_id,token:r.confirm()})}),r.env,STAGE,MAIL,r.fetcher);
 assert.equal(done.status,200);assert.equal(JSON.parse([...r.bucket.rows.values()][0].value).review,'pending');
 assert.ok(JSON.parse([...r.bucket.rows.values()][0].value).email_verified_at);
});
test('concurrent receive one R2 row, concurrent notify one email; status before receive has no writes',async()=>{
 const r=await rig(); const empty=await r.send(changeOperation(r.p,'status'));assert.equal((await empty.json()).state,'not_received');assert.equal(r.bucket.rows.size,0);
 assert.equal((await r.send(changeOperation(r.p,'notify'))).status,404);
 const both=await Promise.all([r.send(r.p),r.send(r.p)]);assert.ok(both.every(x=>x.status===200));assert.equal(r.bucket.rows.size,1);assert.equal(r.mails(),0);
 const mailed=await Promise.all([r.send(changeOperation(r.p,'notify')),r.send(changeOperation(r.p,'notify'))]);assert.ok(mailed.every(x=>x.status===200));assert.equal(r.mails(),1);
});
test('forged source, wrong destination, changed bytes, real email embedded and prod all fail closed',async()=>{
 const r=await rig();
 for(const p of [{...r.p,source:'https://bad.example.invalid'},{...r.p,market:'https://install.arcrun.dev'},{...r.p,proof:'a'.repeat(64)},{...r.p,payload_json:r.p.payload_json+' '}]) assert.ok((await r.send(p)).status>=400);
 assert.equal((await r.send({...changeOperation(r.p,'notify'),proof:'c'.repeat(64)})).status,403);
 const p={...r.p,payload_json:JSON.stringify({schema:1,kind:'recipe',asset:{description:'private@example.invalid'}})};
 p.content_hash=await hash('arcrun-submission-v2\n'+p.payload_json);
 p.submission_id=await hash(JSON.stringify([SOURCE,p.subject,STAGE,p.content_hash,p.author]));
 assert.equal((await r.send(p)).status,422);
 const prod=await marketSubmissionRoute(post('https://install.arcrun.dev','/api/market/submissions',r.p),{MARKET:r.bucket},'https://install.arcrun.dev',MAIL,r.fetcher);
 assert.equal(prod.status,503);assert.equal(r.bucket.rows.size,0);assert.equal(r.mails(),0);
});

test('stage callback is a fixed service binding; forged proof is 403, outage or missing binding is 502 and never falls back',async()=>{
 const r=await rig();
 const fake={...r.p,proof:'a'.repeat(64)};
 const denied=await r.send(fake);assert.equal(denied.status,403);assert.equal((await denied.json()).code,'unverified_source');
 assert.equal(r.bucket.rows.size,0);assert.equal(r.mails(),0);
 const refuseGlobal=async()=>{throw new Error('public fallback must not be used')};
 const noBinding=await marketSubmissionRoute(post(STAGE,'/api/market/submissions',r.p),{DIST:r.bucket},STAGE,MAIL,refuseGlobal);
 assert.equal(noBinding.status,502);assert.deepEqual(await noBinding.json(),{success:false,code:'source_unavailable',reason:'binding_missing'});
 r.env.SUBMISSION_SOURCE={fetch:async()=>Response.json({success:false},{status:503})};
 const offline=await r.send(r.p);assert.equal(offline.status,502);assert.deepEqual(await offline.json(),{success:false,code:'source_unavailable',reason:'upstream_http_503'});
 r.env.SUBMISSION_SOURCE={fetch:async req=>{assert.equal(req.redirect,'manual');return new Response(null,{status:302,headers:{Location:'https://example.invalid/no-follow'}})}};
 const redirect=await r.send(r.p);assert.equal(redirect.status,502);
 assert.deepEqual(await redirect.json(),{success:false,code:'source_unavailable',reason:'upstream_http_302'});
 r.env.SUBMISSION_SOURCE={fetch:async()=>{throw new Error('Cloudflare 1042 deliberately sensitive fixture body')}};
 const transport=await r.send(r.p);assert.equal(transport.status,502);
 assert.deepEqual(await transport.json(),{success:false,code:'source_unavailable',reason:'binding_transport_cf_1042'});
 assert.equal(r.bucket.rows.size,0);assert.equal(r.mails(),0);
});
