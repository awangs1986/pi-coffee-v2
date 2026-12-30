import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {bindR16Transfer} from '../integration/localsend.mts';

const binding={scope:'account',task:'job',generation:1,target:{revision:'ssh-v1'}};
const context={...binding,mode:'view',target:{...binding.target,domain:'default'}};
const request={context,source:resolve('trusted.zip'),destination:'C:\\CoffeeStage\\unique.zip',size:62929579,sha256:'4'.repeat(64)};
const staged=({operationId,bytes,sha256})=>({operationId,state:'staged',bytes,sha256});

function host(service,options={}){
 const receipts=[],calls=[],control=new AbortController();
 const target={identity:Symbol('bound')};
 const adapter=bindR16Transfer({
  binding,target,signal:control.signal,current:()=>true,
  remainingMs:()=>340000,reserveMs:100000,
  server:{bind(bound){calls.push(['bind',bound]);return service}},
  onReceipt:event=>receipts.push(event),
  scp:async()=>{calls.push(['scp'])},
  ...options
 });
 const upload=(patch={})=>adapter.transfer.localSend({...request,signal:control.signal,...patch});
 return {adapter,upload,receipts,calls,control,target};
}

test('V2 b04ce50 binds lazily and maps absolute paths and bytes with an independent ID',async()=>{
 const sent=[];
 const h=host({async send(copy){sent.push(copy);return {...staged(copy),reason:'private path'}}});
 assert.deepEqual(h.calls,[]);
 await h.upload();
 assert.equal(sent.length,1);
 const {operationId,signal}=sent[0];
 assert.match(operationId,/^[a-f0-9-]{36}$/);
 assert.equal(signal.aborted,false);
 assert.deepEqual(sent[0],{operationId,signal,local:request.source,remote:'C:/CoffeeStage/unique.zip',bytes:request.size,sha256:request.sha256});
 assert.deepEqual(h.calls,[['bind',h.target]]);
 assert.deepEqual(h.receipts,[{...staged(sent[0]),via:'send'}]);
});

test('V2 LocalSend rejects incomplete or unrelated receipts and never exports the service reason',async()=>{
 for(const bad of [{operationId:'secret'}, {bytes:0}, {sha256:undefined}, {sha256:'f'.repeat(64)}, {state:'failed'}, {state:'not_sent'}]){
  const h=host({async send(file){return {...staged(file),...bad,reason:'secret'}}});
  await assert.rejects(h.upload(),/localsend_unconfirmed/);
  assert.equal(h.receipts.length,1);
  assert.notEqual(h.receipts[0].state,'staged');
  assert.ok(!JSON.stringify(h.receipts).includes('secret'));
  assert.deepEqual(h.calls.map(x=>x[0]),['bind']);
 }
});

test('V2 LocalSend queries an unknown delivery once under the original transfer ID, without resending',async()=>{
 for(const reply of ['lost','unknown','no status']){
  const ids=[];
  let copy;
  const h=host({
   async send(file){
    ids.push(file.operationId);
    copy=file;
    if(reply==='lost')throw Error('lost token');
    return {...staged(file),state:'unknown'};
   },
   async status(id){
    ids.push(id);
    if(reply==='no status')throw Error('private');
    return staged(copy);
   }
  });
  if(reply==='no status')await assert.rejects(h.upload(),/localsend_unconfirmed/);
  else await h.upload();
  assert.deepEqual(ids,[copy.operationId,copy.operationId]);
  assert.equal(h.receipts.length,1);
  assert.equal(h.receipts[0].via,'status');
  assert.equal(h.receipts[0].state,reply==='no status'?'unknown':'staged');
 }
});

test('V2 binding changes invalidate the whole preparation before either upload can start',async()=>{
 for(const patch of [{task:'other'},{scope:'other'},{generation:2},{mode:'control'},
    {target:{revision:'ssh-v2'}},{target:{...binding.target,domain:'other'}}]){
  const h=host({async send(file){return staged(file)}});
  await assert.rejects(h.upload({context:{...context,...patch}}),/binding_changed/);
  assert.ok(h.adapter.signal.aborted);
  assert.equal(await h.adapter.current(context),false);
  await assert.rejects(h.adapter.transfer.scp({...request,signal:h.control.signal}));
  assert.deepEqual(h.calls,[]);
 }
});

test('V2 revocation during binding or dispatch prevents further calls even after a full staged reply',async()=>{
 for(const step of ['bind','send','lost','status','scp']){
  let active=true;
  const calls=[];
  const h=host({
   async send(file){
    calls.push('send');
    if(step!=='status')active=false;
    if(step==='lost'||step==='status')throw Error('lost');
    return staged(file);
   },
   async status(operationId){calls.push('status');active=false;return staged({...request,bytes:request.size,operationId})}
  },{
   current:async()=>active,
   ...(step==='bind'?{server:{bind(){active=false;return {}}}}:{}),
   async scp(){calls.push('scp');active=false}
  });
  const upload=step==='scp'?h.adapter.transfer.scp({...request,signal:h.control.signal}):h.upload();
  await assert.rejects(upload,/binding_changed/);
  assert.ok(h.adapter.signal.aborted);
  assert.deepEqual(calls,step==='bind'?[]:step==='status'?['send','status']:[step==='scp'?'scp':'send']);
  const expected=step==='bind'?[['prepare','not_sent']]:step==='scp'?[]:
   [[step==='status'?'status':'send','unknown']];
  assert.deepEqual(h.receipts.map(e=>[e.via,e.state]),expected);
 }
});

test('V2 abort ends a stalled status lookup and late success cannot reopen a pending transfer',async()=>{
 for(const stop of ['stage','host']){
  const stage=new AbortController(),started=Promise.withResolvers(),late=Promise.withResolvers();
  let copy;
  const h=host({
   async send(file){copy=file;return {...staged(file),state:'unknown'}},
   status(){started.resolve();return late.promise}
  });
  const result=h.upload({signal:stage.signal}).then(()=>'ok',()=> 'stopped');
  await started.promise;
  (stop==='stage'?stage:h.control).abort();
  try{
   assert.equal(await Promise.race([result,new Promise(resolve=>setImmediate(()=>resolve('pending')))]),'stopped');
   assert.equal(copy.signal.aborted,true);
   assert.equal(h.adapter.signal.aborted,stop==='host');
   if(stop==='stage'){
    h.adapter.transfer.onAttempt({method:'localSend',state:'failed',size:request.size,sha256:request.sha256});
    await assert.rejects(h.adapter.transfer.scp({...request,signal:h.control.signal}));
   }
  }finally{late.resolve(staged(copy));await result}
  assert.deepEqual(h.receipts.map(x=>[x.via,x.state]),[['status','unknown']]);
  assert.equal(h.calls.some(([name])=>name==='scp'),false);
 }
});

test('V2 computes per-channel limits on a cache miss, with LocalSend omitted when disabled',async()=>{
 let left=340000,reads=0;
 const budget={remainingMs:()=>{reads++;return left},reserveMs:100000};
 const h=host({},budget);
 const disabled=host({},{...budget,server:undefined});
 assert.equal(reads,0);
 left-=20000;
 assert.equal(h.adapter.transfer.timeoutMs,110000);
 assert.equal(disabled.adapter.transfer.localSend,undefined);
 assert.equal(disabled.adapter.transfer.timeoutMs,180000);
 left=420000;
 assert.equal(h.adapter.transfer.timeoutMs,120000);
 assert.equal(host({},{...budget,scp:undefined}).adapter.transfer.timeoutMs,120000);
 await disabled.adapter.transfer.scp({...request,signal:disabled.control.signal});
 assert.deepEqual(disabled.calls,[['scp']]);
 left=100001;
 assert.throws(()=>h.adapter.transfer.timeoutMs,/transfer_budget/);
});

test('V2 Host checks the selected target before binding the service',async()=>{
 const verified=[];
 const h=host({async send(file){return staged(file)}},{
  current(ctx,target){verified.push([ctx,target]);return target!==h.target}
 });
 await assert.rejects(h.upload(),/binding_changed/);
 assert.deepEqual(verified,[[context,h.target]]);
 assert.deepEqual(h.calls,[]);
 assert.ok(h.adapter.signal.aborted);
});

test('V2 cancels SCP on host revocation even while the individual stage remains live',async()=>{
 const entered=Promise.withResolvers(),done=Promise.withResolvers();
 const h=host({}, {async scp({signal}){entered.resolve(signal);await done.promise}});
 const stage=new AbortController();
 const result=h.adapter.transfer.scp({...request,signal:stage.signal});
 const signal=await entered.promise;
 h.control.abort();
 done.resolve();
 await assert.rejects(result,/binding_changed/);
 assert.equal(signal.aborted,true);
 assert.equal(stage.signal.aborted,false);
});

test('V2 keeps Host callbacks on the same bound target for audit and SCP',async()=>{
 const targets=[];
 const h=host({async send(file){return staged(file)}},{
  onReceipt(){targets.push(this.target)},
  onAttempt(){targets.push(this.target)},
  async scp(){targets.push(this.target)}
 });
 await h.upload();
 h.adapter.transfer.onAttempt({method:'localSend',state:'failed',size:request.size,sha256:request.sha256});
 await h.adapter.transfer.scp({...request,signal:h.control.signal});
 assert.deepEqual(targets,Array(3).fill(h.target));
});

test('V2 records the independent ID and source metadata before dispatch and blocks a second pending send',async()=>{
 const records=[];
 const h=host({
  async send(file){records.push({sent:file.operationId});return {operationId:file.operationId,state:'unknown'}},
  async status(operationId){return {operationId,state:'unknown'}}
 },{
  async onStart(entry){await Promise.resolve();records.push(entry)}
 });
 await assert.rejects(h.upload(),/localsend_unconfirmed/);
 const {operationId}=h.receipts[0];
 assert.deepEqual(records,[{operationId,bytes:request.size,sha256:request.sha256},{sent:operationId}]);
 await assert.rejects(h.upload(),/localsend_pending/);
 assert.equal(records.length,2);
});
