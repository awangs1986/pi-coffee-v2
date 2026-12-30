import test from 'node:test';
import assert from 'node:assert/strict';
import {createComputerUse} from '../provider/index.mjs';
import {binding,fixture,hello} from '../examples/standalone.mjs';

const read=s=>s.inspect({window:'Review'});
const control=(s,window)=>s.inspect({window,requestControl:true});
const edit=(s,base,id='original')=>s.run({base,steps:[{op:'activate'}]},id);
async function acquire(s){
 const observed=await read(s);
 assert.equal(observed.status,'ok');
 const access=await control(s,observed.result.windowId);
 assert.equal(access.result.access,'control');
 return access.result;
}

test('R13 reconnect rejects a changed login, an authorized new login starts without the prior view',async t=>{
 const seat={state:'active',instance:'original',client:'console'};
 const starts=[],releases=[];
 const display={allowReconnect:true,allowLogin:true,probe:async()=>({...seat}),
  async start({client,newLogin}){
   starts.push(newLogin);
   Object.assign(seat,{state:'active',client,instance:'replacement',locked:false});
   return {active:()=>true,close:async()=>{
    releases.push(seat.instance);
    Object.assign(seat,{state:'disconnected',locked:true});
   }};
  }};
 const f=fixture(({name,args})=>{
  if(name==='open')return {...hello,instance:seat.instance};
  if(name==='inspect')return {status:'observed',windowId:'window-'+seat.instance,
   view:'view-'+seat.instance,access:args.requestControl?'control':'view',controls:[]};
 });
 const p=createComputerUse({...f.options,extensions:{display}});
 t.after(()=>p.shutdown());
 const original=await p.open(binding('control'));
 const old=await acquire(original);
 await original.close();
 Object.assign(seat,{state:'disconnected',locked:true});
 const reconnect=await p.open(binding('control'));
 const denied=await read(reconnect);
 assert.equal(denied.status,'refused');
 assert.equal(denied.phase,'display');
 assert.deepEqual(starts,[false]);
 assert.deepEqual(releases,['replacement']);
 assert.equal(f.sent.filter(m=>m.name==='open').length,1);
 assert.equal((await edit(reconnect,old.view)).result.dispatch,'not_sent');
 // A separate, explicitly vacant fixture has an independent login policy.
 const vacant=fixture(({name})=>{
  if(name==='open')return {...hello,instance:'new-login'};
  if(name==='inspect')return {status:'observed',windowId:'new-id',view:'new-view',access:'view',controls:[]};
 });
 Object.assign(seat,{state:'vacant',instance:undefined,client:undefined,locked:false});
 const login={...display,async start(request){
  const lease=await display.start(request);
  seat.instance='new-login';
  return lease;
 }};
 const next=createComputerUse({...vacant.options,extensions:{display:login}});
 t.after(()=>next.shutdown());
 const fresh=await next.open(binding('control'));
 assert.equal((await control(fresh,old.windowId)).reason,'inspect_first');
 assert.equal((await edit(fresh,old.view)).reason,'inspect_first');
 assert.deepEqual(vacant.sent,[]);
 const observed=await read(fresh);
 assert.equal(observed.status,'ok');
 assert.equal(observed.result.access,'view');
 assert.notEqual(observed.result.windowId,old.windowId);
 assert.equal((await fresh.status()).result.newLogin,true);
 assert.deepEqual(starts,[false,true]);
 assert.equal((await fresh.close()).displayReturned,true);
 assert.deepEqual(releases,['replacement','new-login']);
 assert.equal([...f.sent,...vacant.sent].filter(m=>m.name==='run').length,0);
});

test('R07 R11 R12 retirement and new grants cannot turn an unproved write into a second dispatch',async t=>{
 const unresolved={status:'effect_unknown',dispatch:'unknown'};
 for(const response of [{...unresolved,operationId:'original'},unresolved,
  {status:'verified',dispatch:'sent',operationId:'wrong'}]){
  let proof=false;
  const f=fixture(({name,args})=>{
   if(name==='run')return response;
   if(name==='receipt')return {...unresolved,operationId:args.id};
   if(name==='reconcile'){
    if(!proof)return {...unresolved,operationId:args.id};
    return {status:'verified',dispatch:'sent',operationId:args.id,token:'proof-1',settled:args.ack==='proof-1'};
   }
  });
  const first=createComputerUse(f.options);
  t.after(()=>first.shutdown());
  const original=await first.open(binding('control'));
  const old=await acquire(original);
  const result=await edit(original,old.view);
  assert.equal(result.status,'effect_unknown');
  if(response.operationId==='original')assert.equal(result.result.operationId,'original');
  assert.equal((await original.receipt('original')).status,'effect_unknown');
  assert.equal((await first.retire()).reason,'pending_receipt');
  const second=createComputerUse(f.options);
  t.after(()=>second.shutdown());
  const other=await second.open({...binding('control'),generation:2});
  assert.equal((await read(other)).result.access,'view');
  assert.equal((await control(other,'w1')).reason,'pending_receipt');
  assert.equal((await edit(other,old.view,'different')).reason,'pending_receipt');
  assert.equal(f.sent.filter(m=>m.name==='reconcile').length,0);
  await other.close();
  const same=await second.open(binding('control'));
  assert.equal((await read(same)).result.reconciliation.blocked,true);
  assert.equal((await same.resumeReceipt('original')).next,'verify_only');
  assert.equal((await same.reconcile('wrong')).blocked,true);
  proof=true;
  assert.equal((await same.reconcile('original')).settled,true);
  assert.equal((await same.resumeReceipt('original')).next,'inspect');
  assert.equal(f.sent.filter(m=>m.name==='run').length,1);
  assert.deepEqual(f.sent.filter(m=>m.name==='reconcile').map(m=>[m.args.id,m.args.ack]),
   [['original',undefined],['original',undefined],['original','proof-1']]);
  await same.close();
 }
});

test('R07 R15 EOF, non-protocol output and mismatched line IDs isolate one write without breaking subsequent reads',async t=>{
 for(const fault of ['eof','noise','wrong-id']){
  const broken=fixture(({name,id,args},child)=>{
   if(name!=='run')return;
   if(fault==='eof')child.stdout.end();
   else if(fault==='noise')child.stdout.write('not protocol\n');
   else child.stdout.write(JSON.stringify({id:id+1,result:{
    status:'verified',dispatch:'sent',operationId:args.operationId
   }})+'\n');
   return null;
  });
  const prior=createComputerUse(broken.options);
  t.after(()=>prior.shutdown());
  const s=await prior.open(binding('control'));
  const old=await acquire(s);
  const result=await edit(s,old.view);
  assert.equal(result.status,'effect_unknown',fault);
  assert.equal(result.result.canReplay,false);
  assert.equal((await prior.retire()).ready,false);
  // Keep the same ledger. A new healthy read channel may inspect but not
  // recover by sending another write or inheriting the previous writer.
  const healthy=fixture();
  const next=createComputerUse({...healthy.options,root:broken.options.root});
  t.after(()=>next.shutdown());
  const observer=await next.open(binding('view'));
  const observed=await read(observer);
  assert.equal(observed.result.access,'view');
  assert.equal(observed.result.windowId,'w1');
  assert.equal((await edit(observer,old.view)).reason,'view_only');
  assert.equal((await observer.close()).confirmed,true);
  assert.deepEqual(healthy.sent.map(m=>m.name),['open','inspect','close']);
  assert.equal(broken.sent.filter(m=>m.name==='run').length,1);
 }
});
