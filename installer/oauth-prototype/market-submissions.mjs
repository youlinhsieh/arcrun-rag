/** #806 v2 / #821: use current official market R2, not a second registry.
 * Stage first. Production deliberately fails closed pending #822 member
 * verification and release approval. An accepted item is NOT published.
 * R2 CAS uses HTTP If-None-Match:* / If-Match (atomic conditional writes).
 * https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
 */
const STAGE='https://arcrun-installer-youlin-stage.arcrun-yuga3bse.workers.dev';
const SOURCE='https://arcrun-cypher-executor.arcrun-yuga3bse.workers.dev';
const PROD='https://install.arcrun.dev';
const MAIL_STAGE='https://arcrun-landing-staging.uncle6-me.workers.dev';
const HEX=/^[a-f0-9]{64}$/;
const EMAIL=/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const MAX=2*1024*1024;
const enc=new TextEncoder();
const json=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
const error=(code,status=400)=>json({success:false,code},status);
const key=id=>'market/intake/'+id+'.json';
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a===b;
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(value))),n=>n.toString(16).padStart(2,'0')).join('');
function token(){return Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('')}
async function readBody(req,max){
 const len=Number(req.headers.get('content-length')||0);if(len>max) return null;
 // Streams are bounded before parse, not just caller's Content-Length.
 const reader=req.body?.getReader(); if(!reader)return null;
 let chunks=[],total=0;
 try{for(;;){const v=await reader.read();if(v.done)break;total+=v.value.byteLength;if(total>max){await reader.cancel();return null}chunks.push(v.value)}}
 catch{return null}
 const data=new Uint8Array(total);let offset=0;for(const a of chunks){data.set(a,offset);offset+=a.length}
 try{return JSON.parse(new TextDecoder().decode(data))}catch{return null}
}
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const validAlias=(a,email)=>a===email||typeof a==='string'&&/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(a)&&!/(?:sk[-_]|ghp_|xox[abprs]-|AIza)/.test(a);
function envelopeValid(p,market){
 if(!object(p)||Object.keys(p).some(k=>!['submission_id','subject','source','market','content_hash','payload_json','author','email','proof','operation'].includes(k)))return false;
 return ['submission_id','subject','content_hash','proof'].every(k=>HEX.test(p[k]||''))
 &&p.source===SOURCE&&p.market===market&&['receive','notify','status'].includes(p.operation)
 &&typeof p.email==='string'&&p.email.length<=254&&p.email===p.email.trim().toLowerCase()&&EMAIL.test(p.email)
 &&validAlias(p.author,p.email)&&(p.operation==='receive'
 ? typeof p.payload_json==='string'&&enc.encode(p.payload_json).length<=MAX
 : p.payload_json===undefined);
}
// Independent quarantine defense for untrusted instance envelopes. The full
// typed source validator and human review are still required; this is not a
// public installation or publication validator.
function conservativePayload(text){
 let p;try{p=JSON.parse(text)}catch{return false}
 if(!object(p)||Object.keys(p).sort().join(',')!=='asset,kind,schema'||p.schema!==1||!['app','workflow','recipe','credential_schema'].includes(p.kind)||!object(p.asset))return false;
 const ref=/^(?:(?:Bearer|Basic|token)\s+)?\{\{[^{}\r\n]+\}\}$/i;
 const bad=/-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[\w-]{20,}|\bghp_[\w]{30,}|\bAIza[\w-]{30,}|\bxox[abprs]-[\w-]{20,}|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
 const field=/^(?:authorization|cookie|x-api-key|api[_-]?key|password|client[_-]?secret|private[_-]?key|refresh[_-]?token|access[_-]?token|secret|token)$/i;
 const scan=(v,k='')=>{
   if(typeof v==='string')return (!field.test(k)||ref.test(v))&&!bad.test(v);
   if(Array.isArray(v))return !field.test(k)&&v.every(x=>scan(x));
   if(object(v))return !field.test(k)&&Object.entries(v).every(([n,x])=>!['__proto__','constructor','prototype'].includes(n)&&scan(x,n));
   return !field.test(k);
 };
 if(p.kind==='credential_schema'&&object(p.asset.oauth2)&&('client_id'in p.asset.oauth2||'client_secret'in p.asset.oauth2))return false;
 return scan(p);
}
async function read(bucket,k){
 const obj=await bucket.get(k);if(!obj)return null;
 return {record:JSON.parse(await obj.text()),etag:obj.etag};
}
async function create(bucket,k,data){
 return bucket.put(k,JSON.stringify(data),{onlyIf:new Headers({'If-None-Match':'*'}),httpMetadata:{contentType:'application/json',cacheControl:'no-store'}});
}
async function merge(bucket,k,patch){
 for(let n=0;n<4;n++){
  const item=await read(bucket,k);if(!item)return false;
  const values=typeof patch==='function'?patch(item.record):patch;
  if(!values)return false;
  const result=await bucket.put(k,JSON.stringify({...item.record,...values}),{onlyIf:{etagMatches:item.etag},httpMetadata:{contentType:'application/json',cacheControl:'no-store'}});
  if(result)return true;
 }
 return false;
}
const receipt=r=>({submission_id:r.submission_id,state:'received',mail_status:['dispatching','sending'].includes(r.mail_status)?'pending':r.mail_status});
class SourceVerificationUnavailable extends Error {
 constructor(reason){super(reason);this.reason=reason}
}
async function verifySource(p,env){
 // The stage market and its source are in the same Cloudflare account.
 // Bind the exact stage Worker: never fall back to public fetch or to another tenant.
 // Public envelopes still require the one-use proof and exact source digest.
 if(typeof env.SUBMISSION_SOURCE?.fetch!=='function')throw new SourceVerificationUnavailable('binding_missing');
 // Old Cloudflare compatibility dates reject redirect:'error' before fetch.
 // manual never follows redirects; the status gate below denies every 3xx.
 const req=new Request(SOURCE+'/portal/data/submissions/verify-source',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({proof:p.proof}),redirect:'manual'});
 let res;
 try{res=await env.SUBMISSION_SOURCE.fetch(req)}
 catch(e){
   // Only fixed error classes and an explicit known Cloudflare error code;
   // never return an exception message, proof, header, request or body.
   const m=String(e?.message||'');
   const code=/(?:1042|1019|1101|1102|1020)/.exec(m)?.[0];
   throw new SourceVerificationUnavailable(code?'binding_transport_cf_'+code:'binding_transport');
 }
 if(res.status===403)return false;
 if(!res.ok)throw new SourceVerificationUnavailable('upstream_http_'+Number(res.status));
 let d;try{d=await res.json()}catch{throw new SourceVerificationUnavailable('upstream_invalid_json')}
 const c=d.claim;
 return d.success===true&&object(c)&&['submission_id','subject','source','market','content_hash','operation'].every(k=>equal(c[k],p[k]))
 &&equal(c.email_sha256,await hash(p.email))&&equal(c.author_sha256,await hash(p.author));
}
async function readReceiptState(bucket,k,p){
 const x=await read(bucket,k);if(!x)return null;
 return ['submission_id','subject','source','market','content_hash'].every(n=>x.record[n]===p[n])&&x.record.contact.email===p.email&&x.record.author===p.author?x.record:false;
}
// User's received email confirmation must stay private and cannot make a
// package public; review and separate market-publish authority still required.
// 「確認投稿」頁：照 Stitch 稿 projects/16017063804489781914（桌面＋手機各四態：待確認／衝突／已確認／連結失效）。
// 衝突＝待確認頁加暫時提示，不是獨立畫面。文字全是固定字串；id／token 只進隱藏欄且已通過 HEX 驗證。
const PAGE_CSS='*{box-sizing:border-box}body{margin:0;background:#F3F1EE;color:#1a1a1a;font:14px/1.5 system-ui,"Noto Sans TC",sans-serif}header{background:#FDFCFB;border-bottom:1px solid #E8D5CE;height:44px;display:flex;align-items:center;padding:0 16px}header b{font:700 14px Georgia,serif;display:flex;align-items:center;gap:8px}header i{width:10px;height:10px;background:#B04A2F;display:block}main{max-width:576px;margin:24px 16px}@media(min-width:640px){main{margin:24px auto}header{padding-left:150px}}section{background:#FDFCFB;border:1px solid #E8D5CE;border-radius:8px;padding:20px 24px}h1{margin:0;font-size:20px;display:flex;align-items:center;gap:8px}h1 svg{flex:none}p{margin:8px 0 0}hr{border:0;border-top:1px solid #E8D5CE;margin:16px 0}form{margin:0}button.go{background:#B04A2F;color:#fff;border:0;border-radius:6px;height:40px;padding:0 20px;font:700 14px system-ui;cursor:pointer}button.go:hover{background:#963E26}button.go:active{background:#80351F}button.go:focus-visible{outline:2px solid #B04A2F;outline-offset:2px}@media(max-width:639px){button.go{width:100%;height:44px}}.q{width:16px;height:16px;border:1px solid #B9B2AD;border-radius:50%;background:none;color:#8a837e;font:11px/14px system-ui;padding:0;cursor:pointer}.tip{display:none;font-size:12px;font-weight:400;border:1px solid #E8D5CE;background:#fff;border-radius:6px;padding:2px 8px}.q:focus+.tip{display:inline-block}.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);display:flex;align-items:center;gap:8px;background:#fff;border:1px solid #E8D5CE;border-radius:8px;padding:10px 14px;font-size:13px;animation:t 4s forwards}@media(max-width:639px){.toast{left:16px;right:16px;transform:none}}@keyframes t{0%,85%{opacity:1}100%{opacity:0;visibility:hidden}}';
const ICON_OK='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0F5C5C" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/></svg>';
const ICON_BAD=s=>'<svg width="'+s+'" height="'+s+'" viewBox="0 0 24 24" fill="none" stroke="#C0272D" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 7v6M12 16.5v.5"/></svg>';
const PAGE_HEADERS={'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
const page=(body,status=200,toast='')=>new Response('<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>確認投稿</title><style>'+PAGE_CSS+'</style><header><b><i></i>Arcrun Portal</b></header><main>'+body+'</main>'+(toast?'<div class="toast" role="status">'+ICON_BAD(16)+toast+'</div>':'')+'</html>',{status,headers:PAGE_HEADERS});
const wantsHtml=r=>(r.headers.get('accept')||'').includes('text/html');
const confirmHtml=(id,proof,retry=false,status=200)=>page('<section><h1>確認投稿<button type="button" class="q" aria-label="說明">?</button><span class="tip">確認後仍需審核</span></h1><hr><form method="post" action="/api/market/submissions/confirm"><input type="hidden" name="id" value="'+id+'"><input type="hidden" name="token" value="'+proof+'"><button class="go">確認投稿</button></form></section>',status,retry?'未完成，請重試':'');
const confirmedHtml=()=>page('<section><h1>'+ICON_OK+'已確認</h1><p>等待審核</p></section>');
const invalidHtml=()=>page('<section><h1>'+ICON_BAD(20)+'連結失效</h1></section>',403);
export async function marketSubmissionRoute(request,env,marketUrl,mailBase,fetchImpl=fetch){
 const u=new URL(request.url),path=u.pathname,market=marketUrl;
 if(market===PROD)return error('official_member_verification_pending',503);
 if(market!==STAGE||u.origin!==STAGE||mailBase!==MAIL_STAGE||!env.DIST)return error('market_not_configured',503);
 const bucket=env.DIST;
 if(path==='/api/market/submissions/confirm'){
   if(request.method!=='GET'&&request.method!=='POST')return error('method',405);
   const f=request.method==='POST'?await request.formData().catch(()=>null):u.searchParams;
   const id=f?.get('id'),proof=f?.get('token');
   const html=wantsHtml(request),bad=()=>html?invalidHtml():error('invalid_confirmation',403);
   if(!HEX.test(id||'')||!HEX.test(proof||''))return bad();
   const k=key(id),x=await read(bucket,k);
   if(!x||!equal(x.record.confirm_hash,await hash(proof))||Date.now()>x.record.confirm_expires_at)return bad();
   if(request.method==='GET')return confirmHtml(id,proof);
   if(request.headers.get('origin')!==STAGE)return html?confirmHtml(id,proof,true,403):error('invalid_origin',403);
   if(x.record.email_verified_at)return html?confirmedHtml():json({success:true,state:'confirmed'});
   const at=new Date().toISOString();
   if(!await merge(bucket,k,r=>r.confirm_hash===x.record.confirm_hash&&!r.email_verified_at?{email_verified_at:at}:null)){
     const latest=await read(bucket,k);if(!latest?.record.email_verified_at)return html?confirmHtml(id,proof,true,409):error('confirmation_conflict',409);
   }
   return html?confirmedHtml():json({success:true,state:'confirmed',review:'pending'});
 }
 if(request.method!=='POST')return error('method',405);
 if(path==='/api/market/submissions/mail-verify'){
   const p=await readBody(request,1024);
   if(!p||!HEX.test(p.submission_id||'')||!HEX.test(p.proof||'')||!HEX.test(p.confirm_token||''))return error('invalid_mail_claim',403);
   const x=await read(bucket,key(p.submission_id));
   if(!x||x.record.mail_status!=='dispatching'||!equal(x.record.mail_claim_hash,await hash(p.proof))
     ||!equal(x.record.confirm_hash,await hash(p.confirm_token)))return error('invalid_mail_claim',403);
   // Atomically consume the mail capability before returning the private
   // contact. Concurrent relay attempts cannot both get permission to send.
   const won=await merge(bucket,key(p.submission_id),r=>r.mail_status==='dispatching'&&r.mail_claim_hash===x.record.mail_claim_hash?{mail_status:'sending',mail_claim_hash:null}:null);
   if(!won)return error('mail_claim_already_used',403);
   return json({success:true,email:x.record.contact.email,submission_id:x.record.submission_id});
 }
 if(path!=='/api/market/submissions')return error('not_found',404);
 const p=await readBody(request,MAX+32768);
 if(!envelopeValid(p,market))return error('invalid_envelope',400);
 const actualId=await hash(JSON.stringify([p.source,p.subject,p.market,p.content_hash,p.author]));
 if(actualId!==p.submission_id)return error('private_or_invalid_payload',422);
 if(p.operation==='receive'){
   const actualHash=await hash('arcrun-submission-v2\n'+p.payload_json);
   if(actualHash!==p.content_hash||!conservativePayload(p.payload_json))return error('private_or_invalid_payload',422);
 }
 try {if(!await verifySource(p,env))return error('unverified_source',403)}
 catch(e){return json({success:false,code:'source_unavailable',reason:e instanceof SourceVerificationUnavailable?e.reason:'unknown'},502)}
 const k=key(p.submission_id);
 let existing=await readReceiptState(bucket,k,p);
 if(existing===false)return error('id_conflict',409);
 if(p.operation==='status')return existing?json(receipt(existing)):json({submission_id:p.submission_id,state:'not_received'});
 if(p.operation==='receive'){
   if(existing)return json(receipt(existing));
   const record={schema:1,submission_id:p.submission_id,subject:p.subject,source:p.source,market,
     content_hash:p.content_hash,author:p.author,contact:{email:p.email},payload_json:p.payload_json,
     received_at:new Date().toISOString(),review:'pending',member_id:null,email_verified_at:null,
     mail_status:'pending',confirm_hash:null,confirm_expires_at:null,mail_claim_hash:null};
   const created=await create(bucket,k,record);
   if(created)return json(receipt(record));
   existing=await readReceiptState(bucket,k,p);
   return existing?json(receipt(existing)):error('receipt_unconfirmed',503);
 }
 // notify is a separately invoked Recipe operation. Only an existing receipt can acquire one mail claim.
 // No automatic email side effect of receive; the declarative workflow controls this sequence.
 if(!existing)return error('receipt_not_found',404);
 if(existing.mail_status!=='pending')return json(receipt(existing));
 const confirm_token=token(),proof=token();
 const patch={mail_status:'dispatching',confirm_hash:await hash(confirm_token),confirm_expires_at:Date.now()+86400000,mail_claim_hash:await hash(proof)};
 if(!await merge(bucket,k,r=>r.mail_status==='pending'?patch:null)){
   existing=await readReceiptState(bucket,k,p);
   return existing?json(receipt(existing)):error('receipt_unconfirmed',503);
 }
 // Exactly one caller owns initial mail attempt; uncertainty must not cause blind duplicate mail.
 let mail_status='unknown';
 try{
  const res=await fetchImpl(mailBase+'/api/submission-confirmation',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({submission_id:p.submission_id,proof,confirm_token,market}),redirect:'manual',signal:AbortSignal.timeout(15000)});
  if(res.status>=300&&res.status<400)throw new SourceVerificationUnavailable('mail_redirect');
  const d=await res.json().catch(()=>null);
  if(res.ok&&d?.ok===true&&d?.sent===true)mail_status='sent';
  else if(d?.ok===false&&d?.sent===false)mail_status='failed';
 }catch{}
 const written=await merge(bucket,k, r=>['dispatching','sending'].includes(r.mail_status)?{mail_status,mail_claim_hash:null}:null);
 if(!written)mail_status='unknown';
 return json(receipt({...existing,mail_status}));
}
