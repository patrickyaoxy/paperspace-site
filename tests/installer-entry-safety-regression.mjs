// Actual install-loader and production DOM handlers in separate isolated Chrome.
// The engine and navigator.serial are deliberately modeled; never opens a device.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
const root=new URL('../',import.meta.url);
const out=resolve(process.argv[2]||''); assert.ok(process.argv[2]);await mkdir(out);
const sha=b=>createHash('sha256').update(b).digest('hex');
const source=await readFile(new URL('real-flasher-ui.js',root));
const loader=await readFile(new URL('install-loader.js',root));
const engine=await readFile(new URL('real-flash/engine.js',root));
const cases=['normal','expanded','ota-preflight','security','write-abort','ota-postwrite','read-loss','read-md5-preflight','reset-fail','policy-disabled','unsupported-browser','close-uncertain'];
const fake=`
const scenario=window.scenario; window.calls=[];
export async function loadOwnerPolicy(){return{enabled:scenario!=='policy-disabled',target:{board:'Read Pico',model:'ESP32-S3 / 16MB / Zbit',version:'2.3.10'}}}
export function createController(){
 const st={connected:false,phase:'selecting',connection:{stage:'request-port',build:'synthetic-engine'},device:null};
 let mode='dual-slot-update';
 function p(){return {id:'fixture',mode,sha256:'a'.repeat(64),backupRequired:false,backupAllowed:true,executable:true,destructive:mode==='clean-reinstall',dataEffect:mode==='clean-reinstall'?'erase-internal':'preserve',version:'2.3.10'}}
 return {
  connectFromUserGesture({mode:requested='auto'}={}){
   window.calls.push('request-port:'+requested);mode=requested==='clean-reinstall'?'clean-reinstall':'dual-slot-update';
   if(requested==='auto'&&scenario==='security'){st.connection.stage='security-read';throw Error('SECURITY_READ_FAILED')}
   if(requested==='auto'&&(scenario==='read-loss'||scenario==='close-uncertain')){st.connection.stage='partition-read';throw Error('READ_FLASH: No serial data received')}
   st.connected=true;st.phase='ready';st.connection.stage='ready';st.device={layout:requested==='clean-reinstall'?'unknown':scenario==='expanded'?'unknown':'dual',reason:'UNKNOWN_PARTITION_TABLE'};
   return Promise.resolve();
  },
  async loadCandidate(){window.calls.push('download');return{}},
  async prepare(_,opts){window.calls.push('prepare:'+opts.mode);
   if(scenario==='ota-preflight')throw Error('OTA_UNCONFIRMED_BOOT');
   if(scenario==='read-md5-preflight'){st.connection.md5={readOnly:true,verified:false};throw Error('READ_FLASH: preflight mismatch')}
   return p();
  },
  confirm(plan,opts){window.calls.push('confirm');if(plan.destructive&&!opts.destructiveAccepted)throw Error('no-destructive-consent');return{}},
  async execute(plan){window.calls.push('execute');st.phase='writing';
   if(scenario==='write-abort')throw new DOMException('stream interrupted','AbortError');
   if(scenario==='ota-postwrite'){st.connection.appMd5Verified=true;st.connection.otaCommitAttempted=true;st.connection.otaCommitVerified=false;throw Error('OTA_COMMIT_UNVERIFIED')}
   return{verified:true,md5Verified:true,readbackSha256:null,sha256ReadbackVerified:false,verificationMethod:'device-md5',imageSha256:plan.sha256,bootSelectionChanged:true,otaCommitPerformed:true};
  },
  async restart(){window.calls.push('restart');if(scenario==='reset-fail')throw Error('RESET_FAILED');st.connected=false;st.phase='closed';return{resetCommandSent:true,bootHealthVerified:false}},
  cancel(){window.calls.push('cancel')},
  async disconnect(){window.calls.push('disconnect');if(scenario==='close-uncertain'){st.connected=false;st.phase='closing';st.portCloseUncertain=true;st.connection={stage:'closing'};return;}st.connected=false;st.phase='closed';st.connection={stage:'closed'};},
  snapshot(){return structuredClone(st)}
 }
}
`;
const tester=`
const q=id=>document.querySelector('#install-'+id),snap=()=>window.PaperspaceInstaller?.snapshot();
const check=(v,msg)=>{if(!v)throw Error(msg)};
const wait=async f=>{for(let n=0;n<800;n++){if(f())return;await new Promise(r=>setTimeout(r,5));}throw Error('wait condition')};
const idle=()=>wait(()=>snap()&&!snap().busy);
const clicks=s=>calls.filter(x=>x===s).length;
const text=id=>q(id).textContent;
const shown=id=>!q(id).hidden;
const log=()=>JSON.parse(q('detail').value);
async function test(){
 await idle();check(calls.length===0,'USB before user gesture');
 const installer=document.getElementById('flash-real-root'),download=document.getElementById('firmware-download');
 check(document.querySelector('.flash-heading h2')?.textContent.includes('2.3.10 历史公开版'),'historical tool heading');
 check(document.querySelector('.flash-heading').textContent.includes('5.25MiB'),'explicit expanded-layout warning');
 check(Boolean(installer.compareDocumentPosition(download)&Node.DOCUMENT_POSITION_FOLLOWING),'preserve installer precedes manual download');
 check(download.closest('details')&&!download.closest('details').open,'destructive manual download collapsed by default');
 check(!shown('runtime-check'),'manual runtime before write');
 if(scenario==='unsupported-browser'||scenario==='policy-disabled'){
  check(q('connect').disabled,'unsupported/disabled must block');check(calls.length===0,'no backend');return;
 }
 check(text('release-scope').includes('2.3.10')&&!text('release-scope').includes('2.1.1'),'real pinned version label');
 q('connect').click();await idle();
 switch(scenario){
 case 'normal':{
  check(snap().writeVerified&&snap().resetCommandSent&&snap().bootHealthVerified===false,'write not boot');
  check(snap().runtimeIdentityAutomaticallyVerified===false&&shown('runtime-check'),'manual UI');
  check(clicks('execute')===1&&clicks('restart')===1,'normal commands once');
  q('runtime-version').value='2.4.47';q('runtime-confirm').click();
  check(snap().runtimeVersionManualMatch===false&&text('runtime-status').includes('不一致'),'wrong reported version');
  q('runtime-version').value='v2.3.10';q('runtime-confirm').click();
  check(snap().runtimeVersionManualMatch===true&&snap().runtimeVersionSource==='user-reported-device-display'&&snap().bootHealthVerified===false,'manual not auto verification');
  check(clicks('execute')===1&&clicks('restart')===1,'manual confirmation no device calls');
  q('reload').click();await idle();check(!snap().writeVerified&&!snap().resetCommandSent&&snap().runtimeVersionReported===null&&!shown('runtime-check'),'stale prior write after reload');break;
 }
 case 'expanded':
  check(clicks('execute')===0&&shown('clean'),'expanded layout preserve stop');
  check(text('result').includes('扩容'),'layout guidance');
  window.dialogAccept=false;q('clean').click();await idle();
  check(clicks('execute')===0&&window.dialogs.length===1,'declined clean no write');
  check(window.dialogs[0].includes('v2.3.10')&&window.dialogs[0].includes('原有分区布局')&&window.dialogs[0].includes('清空'),'explicit full overwrite');
  check(shown('clean'),'explicit clean may be reconsidered after decline');
  window.dialogAccept=true;q('clean').click();await idle();
  check(clicks('execute')===1&&window.dialogs.length===2,'only accepted explicit new session writes');check(calls.filter(x=>x.startsWith('request-port:')).length===3,'fresh sessions');break;
 case 'ota-preflight':case 'security':
  check(clicks('execute')===0&&!shown('clean')&&clicks('restart')===0,'security/OTA never offer destructive retry');break;
 case 'write-abort':
  check(snap().phase==='failed'&&clicks('execute')===1&&clicks('restart')===0,'write abort not prewrite cancel');
  check(!text('progress-label').includes('尚未开始')&&!shown('clean'),'write abort truthful and no clean');break;
 case 'ota-postwrite':
  check(clicks('execute')===1&&clicks('restart')===0&&!shown('clean'),'OTA commit failure no clean/restart');
  check(text('result').includes('启动选择提交结果不确定'),'pre-close OTA evidence retained');
  check(log().device.connection.otaCommitAttempted===true&&log().closeObservation.phase==='closed','failed and cleanup observations');break;
 case 'read-loss':
  check(clicks('execute')===0&&shown('clean'),'only recognized prewrite read stop explicit clean');
  check(log().device.connection.stage==='partition-read'&&log().closeObservation.phase==='closed','pre-close stage retained');break;
 case 'read-md5-preflight':
  check(clicks('execute')===0&&!text('status').includes('备用槽应用已通过'),'read-only failure cannot claim prior write');break;
 case 'reset-fail':
  check(snap().writeVerified&&snap().resetCommandSent===false&&snap().bootHealthVerified===false&&shown('runtime-check'),'reset pending manual');break;
 case 'close-uncertain':
  check(snap().portCloseUncertain&&q('connect').disabled&&q('clean').disabled&&clicks('execute')===0,'uncertain close blocks new connection');break;
 default:throw Error('unknown');
 }
}
try{await test();parent.postMessage({case:scenario,status:'PASS'},location.origin)}catch(e){parent.postMessage({case:scenario,status:'FAIL',error:String(e.stack||e)},location.origin)}
`;
const server=createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,'http://localhost');
    if(u.pathname==='/all'){
      res.setHeader('Content-Type','text/html; charset=utf-8');res.end(`<pre id="result"></pre><script>const allowed=${JSON.stringify(cases)};const results={};addEventListener("message",e=>{if(e.origin!==location.origin||!allowed.includes(e.data?.case))return;results[e.data.case]=e.data;document.getElementById("result").textContent=btoa(unescape(encodeURIComponent(JSON.stringify(results))));});for(const s of allowed){const f=document.createElement("iframe");f.src="/case?name="+s+"#flash";document.body.append(f);}</script>`.replace('<pre','<body><pre'));
    }else if(u.pathname==='/case'){
      const name=u.searchParams.get('name');assert.ok(cases.includes(name));res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end(`<div id="flash-root"></div><script>window.scenario=${JSON.stringify(name)};window.dialogAccept=true;window.dialogs=[];window.confirm=(s)=>{dialogs.push(s);return dialogAccept};Object.defineProperty(navigator,'serial',{value:scenario==='unsupported-browser'?undefined:{addEventListener(){},requestPort(){throw Error('real device access forbidden')}}});</script><script type="module" src="/install-loader.js"></script><script type="module" src="/tester.mjs"></script>`);
    }else if(u.pathname==='/install-loader.js'||u.pathname==='/real-flasher-ui.js'||u.pathname==='/real-flash/engine.js'||u.pathname==='/tester.mjs'){
      res.setHeader('Content-Type','application/javascript; charset=utf-8');res.end(u.pathname==='/install-loader.js'?loader:u.pathname==='/real-flasher-ui.js'?source:u.pathname==='/real-flash/engine.js'?fake:tester);
    }else{res.statusCode=404;res.end('no external resources')}
  }catch(e){res.statusCode=500;res.end(String(e))}
});
await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)});
const profile=join(out,'isolated-chrome');await mkdir(profile);
const chrome=process.env.CHROMIUM_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let stdout='',stderr='';const url=`http://127.0.0.1:${server.address().port}/all`;
try{
 const child=spawn(chrome,['--headless=new','--dump-dom','--virtual-time-budget=12000','--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run','--no-default-browser-check','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+profile,url],{stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
 const code=await new Promise((r,j)=>{const t=setTimeout(()=>{child.kill();j(Error('Chrome test timeout'))},45000);child.once('error',e=>{clearTimeout(t);j(e)});child.once('exit',c=>{clearTimeout(t);r(c)})});
 assert.equal(code,0);
}finally{await new Promise(r=>server.close(r));await writeFile(join(out,'chrome.log'),stderr);}
const b64=stdout.match(/<pre id="result">([A-Za-z0-9+/=]+)<\/pre>/)?.[1];assert.ok(b64,'No browser test report');
const reports=JSON.parse(Buffer.from(b64,'base64').toString('utf8'));const results=cases.map(c=>reports[c]||{case:c,status:'FAIL',error:'no result'});
await writeFile(join(out,'report.json'),JSON.stringify({status:results.every(x=>x.status==='PASS')?'PASS':'FAIL',cases:results,entrySha256:sha(loader),uiSha256:sha(source),unchangedEngineSha256:sha(engine),scope:'Actual headless Chrome page, production #flash loader/UI and synthetic controller only; no permission picker, hardware or device writes'},null,2)+'\n');
console.log(results.map(x=>x.case+' '+x.status+(x.error?' '+x.error:'')).join('\n'));
assert.ok(results.every(x=>x.status==='PASS'),'Entry safety regression failed');
