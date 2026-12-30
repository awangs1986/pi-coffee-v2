import test from 'node:test';
import assert from 'node:assert/strict';
import {createComputerUse} from '../provider/index.mjs';
import {fixture,binding} from '../examples/standalone.mjs';
async function start(state,policy={}){
 const f=fixture();
 const log=[];
 const display={...policy,
  probe:async()=>({...state}),
  async start({client}){
   log.push('rdp');
   Object.assign(state,{state:'active',client,locked:false});
   return {active:()=>true,close:async()=>{
    log.push('close');
    Object.assign(state,{state:'disconnected',locked:true,client:undefined});
   }};
  }};
 const p=createComputerUse({...f.options,extensions:{display}});
 const s=await p.open(binding());
 return {s,log,sent:f.sent,inspect:()=>s.inspect({window:'doc'})};
}
test('active desktop remains borrowed, with zero display starts and no attempt to reclaim after takeover',async()=>{
 const state={state:'active',instance:'test-login',client:'console'};
 const {inspect,s,log}=await start(state,{allowReconnect:true});
 assert.equal((await inspect()).status,'ok');
 state.state='taken-over';
 assert.equal((await inspect()).status,'refused');
 await s.close();
 assert.deepEqual(log,[]);
});
test('locked sessions require delegated recovery and return to the same protected login',async()=>{
 const state={state:'locked',instance:'test-login',locked:true};
 const denied=await start(state);
 assert.equal((await denied.inspect()).phase,'display');
 assert.deepEqual(denied.sent,[]);
 const {s,log,inspect}=await start(state,{allowReconnect:true});
 assert.equal((await inspect()).status,'ok');
 assert.equal((await s.close()).displayReturned,true);
 assert.deepEqual(log,['rdp','close']);
});
test('reconnection cannot imply authority to establish a new login',async()=>{
 const {inspect,log}=await start({state:'vacant'},{allowReconnect:true});
 assert.equal((await inspect()).reason,'desktop_login_required');
 assert.deepEqual(log,[]);
});

test('C8: enable a disabled RDP endpoint only on an authorized recovery, and verify before connecting',async()=>{
 const state={state:'locked',instance:'test-login',locked:true};
 let enabled=false;
 const checks=[];
 const {s,inspect,log}=await start(state,{allowReconnect:true,rdp:{
  allowEnable:true,
  async probe({context}){
   assert.equal(context.target.revision,'local-v1');
   checks.push(enabled?'enabled':'disabled');
   return checks.at(-1);
  },
  async enable(){checks.push('enable');enabled=true}
 }});
 try{
  assert.equal((await inspect()).status,'ok');
  assert.deepEqual(checks,['disabled','enable','enabled']);
  assert.deepEqual(log,['rdp']);
 }finally{await s.close()}
});

test('C8: disabled, unknown, refused or unverified RDP never launches a client or worker',async()=>{
 for(const [state,allowEnable,outcome,reason] of [
  ['disabled',false,'none','desktop_rdp_disabled'],
  ['unknown',true,'none','desktop_rdp_unavailable'],
  ['disabled',true,'denied','desktop_rdp_denied'],
  ['disabled',true,'timeout','desktop_rdp_unconfirmed'],
  ['disabled',true,'unchanged','desktop_rdp_unconfirmed']
 ]){
  let attempted=0;
  const {inspect,sent,log}=await start({state:'locked',instance:'test-login',locked:true},{
   allowReconnect:true,rdp:{allowEnable,probe:async()=>state,async enable(){
    attempted++;
    if(outcome==='denied')throw Error('desktop_rdp_denied');
    if(outcome==='timeout')throw Error('private host error');
   }}
  });
  const result=await inspect();
  assert.equal(result.reason,reason);
  assert.equal(result.phase,'display');
  assert.equal(attempted,outcome==='none'?0:1);
  assert.deepEqual([...log,...sent],[]);
 }
});
