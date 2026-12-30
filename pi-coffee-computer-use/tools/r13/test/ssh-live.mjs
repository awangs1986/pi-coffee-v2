// Run on an explicitly assigned Linux test VM, with its pinned known_hosts
// file. This exercises the same SSH transport as a remote Host, over self-SSH.
import {randomUUID} from 'node:crypto';
import {userInfo,tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
const {PC_ORIGINAL:sessionId,PC_SSH_HOST:host,PC_KNOWN_HOSTS:knownHosts,PC_DEPLOY_ASSETS:assets}=process.env;
if(!sessionId||!host||!knownHosts||!assets||!process.stdin.isTTY)throw Error('assigned_test_machine_required');
const {createDesktopProvider}=process.env.PC_V2?{}:await import(process.env.PC_PACKAGED?'@pi-coffee/desktop-provider':'../provider/index.mjs');
const read=()=>execFileSync('loginctl',['show-session',sessionId,'-p','User','-p','LockedHint','-p','Leader','-p','Active','-p','TimestampMonotonic'],{encoding:'utf8'});
const initial=read();
assert.ok(initial.includes('LockedHint=yes')&&initial.includes('Active=yes')&&initial.includes('User='+process.getuid()+'\n'));
const row={platform:'linux',username:userInfo().username,host,port:22};
const root=await mkdtemp(join(tmpdir(),'pc-proof-'));
const doc=join(root,'saved.txt'),expectedText='Proof '+randomUUID();
const proof={};
const binding={scope:'r13-lab',generation:'one',turn:randomUUID(),task:randomUUID(),runtimeId:'isolated',engine:'codex',
 target:{purpose:'testing',revision:'c'.repeat(64),alias:'lab'},signal:new AbortController().signal,current:async()=>true};
async function ask(){
 execFileSync('/usr/bin/stty',['-echo'],{stdio:['inherit','ignore','ignore']});
 try{
  console.log('Confirmed self-SSH '+row.username+'@'+host+' password:');
  const [buf]=await once(process.stdin,'data');
  process.stdin.pause();
  return buf.toString().replace(/[\r\n]+$/,'');
 }finally{execFileSync('/usr/bin/stty',['echo'],{stdio:['inherit','ignore','ignore']})}
}
let password=await ask();
const policy={allowReconnect:true,sessionId,apps:{'Coffee Proof 13':{
 executable:'/usr/bin/python3',args:[fileURLToPath(new URL('./document.py',import.meta.url)),root],cwd:root}}};
const grant={platform:'linux',mode:'control',runnerRoot:root,grantId:randomUUID(),current:binding.current,
 posixPolicy:policy,saveTarget:async(_,id)=>id==='save'?{path:doc,expectedText}:undefined,
 withConnection:async fn=>fn(row,knownHosts,password)};
const provider=process.env.PC_V2?null:await createDesktopProvider({root,assets,resolve:async()=>grant,
 onReminder:async()=>{proof.reminder=true},onStop:async(_,r)=>{proof.closed=r.confirmed;proof.returned=r.displayReturned}});
const s=provider?await provider.open(binding):await (await import('./http-live.mjs')).httpSession({row,policy,knownHosts,password,assets,root,proof,binding,doc,expectedText});
async function invoke(name,args={},id=randomUUID()){
 const r=await s.invoke({name:'desktop.'+name,arguments:args,operationId:id,signal:binding.signal});
 assert.equal(r.status,'ok',name+' '+(r.reason??r.status));
 return r.result;
}
const inspect=(window,requestControl=false)=>invoke('inspect',{window,requestControl});
const run=(v,step,id)=>invoke('run',{base:v.view,steps:[step]},id);
const launch=async()=>{
 const title='Coffee Proof 13';
 const absent=await inspect(title);
 assert.equal(absent.reason,'app_not_running');
 const view=await inspect(title,true);
 assert.ok(view.launchRef);
 const started=await run(view,{op:'launch',ref:view.launchRef});
 assert.equal(started.effect,'window_opened');
 const check=await inspect(started.windowId);
 assert.equal(check.windowId,started.windowId);
 return check.windowId;
};
async function press(window,name,id){
 const view=await inspect(window,true);
 return run(view,{op:'invoke',ref:view.controls.find(c=>c.name===name).id},id);
}
try{
 const first=await launch();
 const status=await invoke('status');
 assert.equal(status.reconnected,true);
 assert.equal(status.display,'original');
 proof.driver=status.driverVersion;
 proof.assistant=status.assistantVersion;
 proof.sameLogin=read()===initial.replace('LockedHint=yes','LockedHint=no');
 assert.equal(proof.sameLogin,true);
 const v=await inspect(first,true);
 const typed=await run(v,{op:'set',ref:v.controls.find(c=>c.name==='Note').id,value:expectedText});
 assert.equal(typed.effect,'value_readback');
 proof.typed=true;
 const report=await s.checkResources();
 assert.equal(report.counts?.running,1);
 assert.ok(proof.reminder);
 const saved=await press(first,'Write','save');
 proof.disk=saved.fileEvidence?.state;
 assert.equal(proof.disk,'disk_verified');
 assert.equal(await readFile(doc,'utf8'),expectedText);
 assert.equal(saved.progress,'waiting_reopen');
 assert.equal((await press(first,'Finish')).effect,'window_closed');
 proof.closedFirst=true;
 const second=await launch();
 assert.notEqual(first,second);
 const fresh=await inspect(second);
 const field=fresh.controls.find(c=>c.name==='Note');
 assert.equal(field.value,expectedText);
 assert.ok(await s.verifyReopenedText('save',{ref:field.id,openedPath:doc}));
 if(s.receipt){
  proof.receipt=(await s.receipt('save')).result.progress;
  assert.equal(proof.receipt,'reopened');
 }
 assert.equal((await press(second,'Finish')).effect,'window_closed');
 const end=await s.checkResources();
 proof.resources=end.counts;
 assert.equal(end.counts.running,0);
 assert.equal(end.counts.exited,2);
}finally{
 await s.close();
 await provider?.shutdown();
 password=undefined;
 proof.locked=initial===read();
 console.log('PROOF '+JSON.stringify(proof));
 assert.ok(proof.locked&&proof.closed&&proof.returned);
}
