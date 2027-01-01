// #806: Node accepts redirect:"error"; the older deployed workerd does not.
// Use the existing Arcrun MCP's lock-pinned Wrangler/Miniflare dependency.
// ARCRUN_REPO_ROOT=/path/to/Arcrun node --test installer/oauth-prototype/market-submissions-workerd.test.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';

const root=process.env.ARCRUN_REPO_ROOT;
assert(root,'This runtime gate requires ARCRUN_REPO_ROOT and its frozen mcp dependencies');
const req=createRequire(path.join(path.resolve(root),'mcp/package.json'));
const wranglerReq=createRequire(req.resolve('wrangler/package.json'));
const {Miniflare}=await import(pathToFileURL(wranglerReq.resolve('miniflare')).href);
const SOURCE='https://arcrun-cypher-executor.arcrun-yuga3bse.workers.dev';
const STAGE='https://arcrun-installer-youlin-stage.arcrun-yuga3bse.workers.dev';
const MAIL='https://arcrun-landing-staging.uncle6-me.workers.dev';
const h=s=>createHash('sha256').update(s).digest('hex');
const payload_json=JSON.stringify({schema:1,kind:'recipe',asset:{canonical_id:'fixture',display_name:'Fixture',endpoint:'https://example.invalid/recipe',method:'GET'}});
const content_hash=h('arcrun-submission-v2\n'+payload_json),subject='b'.repeat(64),author='Fixture',email='fixture@example.invalid';
const envelope={payload_json,content_hash,subject,author,email,submission_id:h(JSON.stringify([SOURCE,subject,STAGE,content_hash,author])),market:STAGE,source:SOURCE,proof:'c'.repeat(64),operation:'receive'};
test('older real workerd: forged proof through fixed binding is 403, not 502',async()=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'market-submission-runtime-'));
 fs.copyFileSync(new URL('./market-submissions.mjs',import.meta.url),path.join(d,'market.mjs'));
 fs.writeFileSync(path.join(d,'worker.mjs'),`import {marketSubmissionRoute} from './market.mjs';export default {fetch(req,env){return marketSubmissionRoute(req,env,${JSON.stringify(STAGE)},${JSON.stringify(MAIL)})}}`);
 const m=new Miniflare({workers:[
  {name:'installer',modules:true,modulesRoot:d,scriptPath:path.join(d,'worker.mjs'),compatibilityDate:'2026-01-01',compatibilityFlags:['global_fetch_strictly_public'],r2Buckets:['DIST'],serviceBindings:{SUBMISSION_SOURCE:'source'}},
  {name:'source',modules:true,compatibilityDate:'2025-02-19',script:"export default{fetch(req){if(req.redirect!=='manual')return new Response('unexpected redirect',{status:500});return Response.json({success:false},{status:403})}}"}
 ]});
 try {
  const r=await m.dispatchFetch(STAGE+'/api/market/submissions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(envelope)});
  assert.equal(r.status,403);
  assert.equal((await r.json()).code,'unverified_source');
 } finally {await m.dispose();fs.rmSync(d,{recursive:true,force:true})}
});
