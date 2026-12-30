import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createDesktopProvider} from '../provider/index.mjs';
async function fixture(t,changes={}){
 const root=await mkdtemp(join(tmpdir(),'pc-turn-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const cancel=new AbortController();
 const binding={scope:'tester',task:randomUUID(),generation:'A',turn:randomUUID(),engine:'pi',runtimeId:'one',
  signal:cancel.signal,current:async()=>true,target:{purpose:'testing',revision:'a'.repeat(64),alias:'alpha'}};
 const log=[],stops=[];
 const connection=async({platform})=>{log.push(platform);return {async request(name,args){
  log.push(name);
  if(name==='open')return {platform,driverVersion:'0.84.1',assistantVersion:'0.12.0',instance:'seat-1'};
  if(name==='inspect')return {status:'observed',windowId:'w',view:'v',access:args.requestControl?'control':'view'};
  if(name==='run')return {status:'verified',dispatch:'sent',id:'device-41'};
  if(name==='close')return {confirmed:true,displayReturned:true};
 },destroy(){}}};
 const grant={platform:'linux',mode:'control',grantId:'granted',current:async()=>true,runnerRoot:root};
 const opts={root,resolve:async b=>b.scope===binding.scope?grant:undefined,onStop:async(_b,result)=>stops.push(result),connect:connection,...changes};
 const provider=await createDesktopProvider(opts);
 t.after(()=>provider.shutdown());
 return {binding,root,log,stops,opts,grant,cancel,provider};
}
const call=(s,name,args,operationId=randomUUID())=>s.invoke({name:'desktop.'+name,arguments:args,operationId,signal:new AbortController().signal});
test('the V2 host keeps discovery local, only a scoped inspect opens Linux and releases once',async t=>{
 const f=await fixture(t);
 assert.equal(f.provider.version,'0.12.0');
 assert.deepEqual(f.provider.capabilities.map(t=>t.name).sort(),['desktop.inspect','desktop.run','desktop.status']);
 const s=await f.provider.open(f.binding);
 assert.equal((await call(s,'status',{})).result.state,'unverified');
 assert.equal((await call(s,'inspect',{requestControl:true,window:'other'})).status,'refused');
 assert.deepEqual(f.log,[]);
 assert.equal((await call(s,'inspect',{window:'Writer'})).result.status,'observed');
 assert.deepEqual(f.log,['linux','open','inspect']);
 await s.close();await s.close();
 assert.equal(f.stops.length,1);
 assert.equal(f.stops[0].displayReturned,true);
});
test('device ids and stable host ids stay distinct across turns, a lost write blocks a new number',async t=>{
 const f=await fixture(t),s=await f.provider.open(f.binding);
 await call(s,'inspect',{window:'Demo'});
 const action={base:'v',steps:[{op:'invoke',ref:'one'}]};
 const ok=await call(s,'run',action,'save');
 assert.equal(ok.result.id,'device-41');
 await s.close();
 const s2=await f.provider.open({...f.binding,turn:'new'});
 assert.equal((await s2.receipt('save')).result.id,'device-41');
 assert.equal((await call(s2,'run',action,'save')).result.replay,true);
 assert.equal((await call(s2,'run',{...action,base:'v2'},'save')).reason,'operation_conflict');
 assert.equal(f.log.filter(x=>x==='run').length,1);
 const other=await f.provider.open({...f.binding,turn:'newer',target:{...f.binding.target,revision:'b'.repeat(64)}});
 assert.equal((await other.receipt('save')).status,'effect_unknown');
});
test('unconfirmed effect quarantines the original write even on a new connection',async t=>{
 let writes=0;
 const f=await fixture(t,{connect:async()=>({destroy(){},async request(n){
  if(n==='open')return {assistantVersion:'0.12.0',platform:'linux',driverVersion:'0.84.1'};
  if(n==='run'){writes++;throw Error('socket_closed')}
  if(n==='close')return {confirmed:true};
  return {status:'observed'};
 }})});
 const action={base:'seed',steps:[{op:'invoke',ref:'red'}]};
 for(const id of ['last','fresh']){
  const s=await f.provider.open({...f.binding,turn:id});
  await call(s,'inspect',{window:'Demo'});
  const r=await call(s,'run',action,id);
  assert.equal(r.status,'effect_unknown');
  assert.equal(r.result.canReplay,false);
  await s.close();
 }
 assert.equal(writes,1);
});
test('only a trusted expectation and a new process can retire a pending save',async t=>{
 let fresh=false;
 const f=await fixture(t,{connect:async()=>({destroy(){},async request(n,a){
  if(n==='open')return {assistantVersion:'0.12.0',platform:'linux',driverVersion:'0.84.1'};
  if(n==='inspect')return {status:'observed',_window:fresh?'b':'a',windowId:'untrusted',controls:[{id:'q',value:'final',valueTruncated:false}]};
  if(n==='run')return {id:'tx',status:'delivered',dispatch:'sent',effect:'observed_change',...(a.base==='close'?{status:'verified',effect:'window_closed'}:{})};
  if(n==='evidence')return a.spec.expectedText?{state:'disk_verified',sha256:'7'.repeat(64)}:{state:'missing'};
  if(n==='close')return {confirmed:true};
 }})});
 f.grant.saveTarget=async(b,k)=>k==='write'?{path:'/x',expectedText:'final'}:undefined;
 const s=await f.provider.open(f.binding);
 await call(s,'inspect',{window:'Demo'});
 const reply=await call(s,'run',{base:'save',steps:[{op:'invoke',ref:'b'}]},'write');
 assert.equal(reply.result.progress,'waiting_reopen');
 const verify=()=>s.verifyReopenedText('write',{openedPath:'/x',ref:'q'});
 await call(s,'inspect',{window:'Demo'});
 assert.equal(await verify(),false);
 await call(s,'run',{base:'close',steps:[{op:'invoke',ref:'c'}]});
 fresh=true;
 const r=await call(s,'inspect',{window:'Demo'});
 assert.equal(r.result._window,undefined);
 assert.equal(await verify(),true);
 assert.equal((await s.receipt('write')).result.progress,'reopened');
});
test('the Host routes the device resource snapshot and emits real reminders',async t=>{
 const messages=[];
 const f=await fixture(t,{onReminder:async(b,r)=>messages.push(r),connect:async()=>({destroy(){},async request(n,a){
  if(n==='open')return {assistantVersion:'0.12.0',platform:'linux',driverVersion:'0.84.1'};
  if(n==='inspect')return {status:'observed'};
  if(n==='resources')return {records:[{ref:'private'}],summary:{counts:{running:1},reminder:a.prior.length?undefined:'finish'}};
  if(n==='close')return {confirmed:true};
 }})});
 const s=await f.provider.open(f.binding);
 await call(s,'inspect',{window:'Demo'});
 assert.equal((await s.checkResources()).counts.running,1);
 assert.deepEqual(messages,['finish']);
});
test('a document bound to a Work must not turn edits or a close into save attempts',async t=>{
 const f=await fixture(t);
 f.grant.saveTarget=async()=>({path:'/draft',expectedText:'wish'});
 const s=await f.provider.open(f.binding);
 await call(s,'inspect',{window:'Demo'});
 const r=await call(s,'run',{base:'x',steps:[{op:'set',ref:'editor',value:'draft'}]});
 assert.equal(r.result.status,'verified');
 assert.ok(!f.log.includes('evidence'));
});
test('a lost acknowledgement is cleared only by trusted independent reconciliation, never by resubmission',async t=>{
 const f=await fixture(t,{connect:async()=>({destroy(){},async request(name){
  if(name==='open')return {assistantVersion:'0.12.0',platform:'linux',driverVersion:'0.84.1'};
  if(name==='run')throw Error('interrupted');
  return {status:'observed'};
 }})});
 const s=await f.provider.open(f.binding);
 await call(s,'inspect',{window:'Demo'});
 const reply=await call(s,'run',{base:'v',steps:[{op:'invoke',ref:'button'}]},'lost');
 assert.equal(reply.status,'effect_unknown');
 assert.equal(await s.resolveUncertain('lost'),false);
 assert.equal(await s.resolveUncertain('other',{outcome:'verified',evidenceId:randomUUID()}),false);
 assert.equal(await s.resolveUncertain('lost',{outcome:'verified',evidenceId:randomUUID()}),true);
 assert.equal((await s.receipt('lost')).result.canReplay,false);
});

test('Mac cancellation closes the waiting worker before admission completes',async t=>{
 let begin,finish;
 const ready=new Promise(r=>begin=r);
 const trace=[];
 const f=await fixture(t,{connect:async()=>({destroy(){},async request(name){
  if(name==='open'){begin();return new Promise((_,reject)=>{finish=()=>reject(Error('desktop_stopped'))})}
  if(name==='close'){trace.push(name);finish();return {confirmed:false,displayReturned:false}}
 }})});
 f.grant.platform='macos';f.grant.posixPolicy={allowReconnect:true};
 const s=await f.provider.open(f.binding);
 const pending=call(s,'inspect',{window:'Demo'});
 await ready;
 f.cancel.abort();
 await new Promise(r=>setImmediate(r));
 const early=trace.length;
 finish();
 await pending;await s.close();
 assert.equal(early,1);
 assert.deepEqual(trace,['close']);
 assert.equal(f.stops[0].displayReturned,false);
});
test('an unsettled receipt cannot authorize a new Mac recovery request',async t=>{
 const allow=[];
 const f=await fixture(t,{connect:async()=>({destroy(){},async request(name,args){
  if(name==='open'){allow.push(args.policy.allowReconnect);return {platform:'macos',assistantVersion:'0.12.0',driverVersion:'0.84.1'}}
  if(name==='run')throw Error('lost');
  if(name==='close')return {confirmed:true,displayReturned:true};
  return {status:'observed'};
 }})});
 f.grant.platform='macos';f.grant.posixPolicy={allowReconnect:true,seatService:true};
 const s=await f.provider.open(f.binding);
 await call(s,'inspect',{window:'Demo'});
 assert.equal((await call(s,'run',{base:'v',steps:[{op:'invoke',ref:'x'}]})).status,'effect_unknown');
 await s.close();
 const clean=await f.provider.open({...f.binding,turn:'new'});
 await call(clean,'inspect',{window:'Demo'});
 assert.deepEqual(allow,[true,false]);
});
