import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openWindows} from '../provider/session.mjs';

async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'r141-host-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const controller=new AbortController();
 const binding={scope:'test',task:'t',generation:'g1',engine:'codex',runtimeId:'r',turn:'turn',
  target:{purpose:'testing',alias:'testing',revision:'device'},signal:controller.signal,current:async()=>true};
 const state={runs:0,stops:0,connections:0,releases:0,inspections:0,active:true,recover:true,settled:false};
 const spec={path:join(root,'report.txt')};
 const grant={current:async()=>state.active,mode:'control',grantId:'auth',saveTarget:async()=>spec,
  prepareDisplay:async()=>({ready:true,current:async()=>!state.locked,release:async()=>{++state.releases;state.locked=false;return true}})};
 const calls=[];
 const connect=async()=>{
  const i=++state.connections;
  return {destroy(){},async request(name,a){
   calls.push([name,a]);
   switch(name){
    case 'open':return {platform:'windows',assistantVersion:'0.16.0-rc.1',workerId:'worker',capabilities:{windows:true},driverVersion:'0.84.1',executor:'cua',
      instance:state.changed&&i>1?'different':'same'};
    case 'inspect':
     ++state.inspections;
     if(state.dead){state.dead=false;throw Error('driver_disconnected')}
     return {status:'observed',access:a.requestControl?'control':'view',windowId:'w'+i,view:'v'+i};
    case 'run':if(++state.runs===1)throw Error('transport_closed');
     return {status:'verified',dispatch:'sent',operationId:a.operationId};
    case 'reconcile':
     assert.equal(a.id,'save');
     assert.deepEqual(a.spec,spec);
     if(!state.recover)return {status:'effect_unknown'};
     if(a.ack){assert.equal(a.ack,'receipt-1');state.settled=true;
      if(state.dropAck){state.dropAck=false;throw Error('transport_closed')}}
     return {status:'verified',dispatch:'sent',effect:'disk_verified',token:'receipt-1',
      operationId:a.id,settled:state.settled,progress:'waiting_reopen'};
    case 'resources':return {counts:{}};
    case 'receipt':throw Error('transport_closed'); // Recover from the settled Host record.
    case 'close':state.stops++;return {confirmed:true};
    default:throw Error('unexpected');
   }
  }};
 };
 const open=async()=>openWindows({binding,grant,connect,options:{root},work:{record:async()=>{}}});
 const invoke=(s,name,args,id)=>s.invoke({name:'desktop.'+name,arguments:args,operationId:id,signal:controller.signal});
 const observe=(s,w='app',control=false)=>invoke(s,'inspect',{window:w,requestControl:control});
 const save=async s=>{
  await observe(s);await observe(s,'w1',true);
  return invoke(s,'run',{base:'v1',steps:[{op:'keys',keys:['Ctrl+S']}]},'save');
 };
 return {open,state,observe,save,invoke,calls,binding,controller};
}

test('Recovered device response survives loss of the acknowledgement, without repeating a save',async t=>{
 const {open,state,save,observe,invoke}=await fixture(t);
 let s=await open();
 assert.equal((await save(s)).status,'effect_unknown');
 state.dropAck=true;
 await s.close();
 s=await open();
 await observe(s);
 await s.close();
 s=await open();
 const r=await observe(s);
 assert.equal(r.result.access,'view');
 assert.equal((await s.receipt('save')).result.progress,'waiting_reopen');
 assert.equal((await s.resumeReceipt('save')).next,'inspect');
 assert.equal(state.settled,true);
 assert.equal(state.runs,1);
 await observe(s,r.result.windowId,true);
 assert.equal((await invoke(s,'run',{base:'v3',steps:[{op:'invoke',ref:'close'}]},'next')).status,'ok');
 assert.equal(state.runs,2);
 await s.close();
});

test('Different tasks cannot resolve pending work, missing evidence cannot release a writer',async t=>{
 const {open,state,observe,save,binding,calls,invoke}=await fixture(t);
 const s=await open();state.recover=false;
 await save(s);await s.close();
 binding.task='other';
 const other=await open();await observe(other);
 assert.equal(calls.filter(c=>c[0]==='reconcile').length,0);
 await other.close();binding.task='t';
 const resumed=await open();await observe(resumed);
 const r=await invoke(resumed,'run',{base:'v1',steps:[{op:'activate'}]},'next');
 assert.notEqual(r.status,'ok');assert.equal(state.runs,1);
 assert.equal((await resumed.resumeReceipt('save')).next,'verify_only');
 await resumed.close();
});

test('A locked desktop retires the old view and resumes on a fresh inspect only',async t=>{
 const {open,state,observe,invoke}=await fixture(t);
 const s=await open();
 await observe(s);await observe(s,'w1',true);state.locked=true;
 assert.equal((await invoke(s,'run',{base:'v1',steps:[{op:'activate'}]},'x')).result.dispatch,'not_sent');
 const fresh=await observe(s);
 assert.equal(fresh.result.windowId,'w2');
 assert.equal(fresh.result.access,'view');
 assert.equal(state.connections,2);assert.equal(state.runs,0);
 await s.close();
 assert.equal(state.releases,2);
});
test('Driver failure can repeat a read only, never steal a new login',async t=>{
 const {open,state,observe}=await fixture(t);
 const s=await open();await observe(s);state.dead=true;
 const fresh=await observe(s);
 assert.equal(fresh.result.windowId,'w2');
 state.dead=true;state.changed=true;
 assert.notEqual((await observe(s)).status,'ok');
 assert.equal(state.runs,0);await s.close();
});

test('Host and device settle the original save across a dropped link before the next control',async t=>{
 const {createWork}=await import('../windows/work.mjs');
 const {writeFile}=await import('node:fs/promises');
 const root=await mkdtemp(join(tmpdir(),'r141-both-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const {binding}=await fixture(t);
 const path=join(root,'file.txt');
 await writeFile(path,'');
 const active=async()=>true;
 const grant={mode:'control',grantId:'trusted',current:active,saveTarget:async()=>({path})};
 let count=0,serial=0;
 const connect=async()=>{
  let spec,w;
  const desktop={
   inspect:async q=>({status:'observed',access:q.requestControl?'control':'view',view:'v'+(++serial),windowId:'target',
    _target:{pid:1,birth:'1',window_id:1},controls:[]}),
   async run(){
    count++;
    await writeFile(path,'独立保存');
    return {dispatch:'sent',status:'delivered',effect:'save_requested'};
   }
  };
  return {destroy(){},async request(name,args){
   spec=args.spec;
   switch(name){
    case 'open':
     w=await createWork({root,binding:args.binding,mode:args.mode,desktop,current:active,saveTarget:async()=>spec});
     return {platform:'windows',executor:'cua',assistantVersion:'0.16.0-rc.1',workerId:'worker',capabilities:{windows:true},driverVersion:'0.84.1',instance:'same'};
    case 'inspect':return w.inspect(args);
    case 'run':await w.run(args);throw Error('transport_closed');
    case 'reconcile':return w.reconcile(args.id,args);
    case 'receipt':return w.receipt(args.id);
    case 'close':return {confirmed:true};
    default:throw Error('unexpected');
   }
  }};
 };
 const session=await openWindows({binding,grant,connect,options:{root},work:{record:async()=>{}}});
 t.after(()=>session.close());
 const observe=requestControl=>session.invoke({name:'desktop.inspect',arguments:{window:'target',requestControl}});
 await observe(false);
 const first=(await observe(true)).result;
 const lost=await session.invoke({name:'desktop.run',operationId:'one',arguments:{base:first.view,steps:[{op:'key',key:'Ctrl+S'}]}});
 assert.equal(lost.status,'effect_unknown');
 assert.equal((await observe(true)).result.dispatch,'not_sent');
 const fresh=(await observe(false)).result;
 assert.equal(fresh.reconciliation?.settled,true);
 assert.equal(fresh.reconnected,true);
 assert.equal((await session.receipt('one')).result.effect,'file_changed');
 assert.equal((await session.resumeReceipt('one')).next,'inspect');
 assert.equal((await observe(true)).result.access,'control');
 assert.equal(count,1);
});

test('unresolved input on the same device is fenced across unrelated provider roots and domains', async t=>{
 const {createWork}=await import('../windows/work.mjs');
 const root=await mkdtemp(join(tmpdir(),'cu-fenced-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 let actions=0;
 const desktop={
  inspect:async()=>({status:'observed',windowId:'w',view:'v',access:'control',
    _target:{pid:4,birth:'test',window_id:1},controls:[]}),
  run:async()=>{actions++;return {status:'effect_unknown',dispatch:'unknown'}}
 };
 const open=async scope=>createWork({root,desktop,current:async()=>true,mode:'control',
  binding:{scope,task:'t',generation:1,target:{purpose:scope,revision:'same'}}});
 const first=await open('one'),second=await open('two');
 const act={base:'v',steps:[{op:'activate'}],operationId:'one'};
 await first.inspect({});
 assert.equal((await first.run(act)).status,'effect_unknown');
 await second.inspect({});
 assert.equal((await second.run({...act,operationId:'two'})).reason,'pending_receipt');
 assert.equal((await second.receipt('one')).status,'effect_unknown');
 assert.equal(actions,1);
});

test('wrong operation identity and contradictory delivery cannot settle a run, reopen or receipt',async t=>{
 const {createComputerUse}=await import('../provider/index.mjs');
 const {binding,fixture}=await import('../examples/standalone.mjs');
 for(const bad of [
  {status:'verified',dispatch:'sent',operationId:'other'},
  {status:'verified',dispatch:'not_sent',operationId:'save'},
  {status:'verified',dispatch:'sent'}
 ]){
  for(const kind of ['run','reopen']){
   const f=fixture(({name})=>[kind,'receipt'].includes(name)?bad:undefined);
   const p=createComputerUse({...f.options,extensions:{allowLaunch:true}});
   const s=await p.open(binding('control'));
   await s.inspect({window:'Doc'});
   const view=await s.inspect({window:'w1',requestControl:true});
   const reply=kind==='run'?await s.run({base:view.result.view,steps:[{op:'activate'}]},'save'):await s.reopen('save');
   assert.equal(reply.status,'effect_unknown');
   assert.equal((await s.receipt('save')).status,'effect_unknown');
   assert.equal((await p.retire()).ready,false);
   assert.equal(f.sent.filter(m=>m.name===kind).length,1);
  }
 }
});
