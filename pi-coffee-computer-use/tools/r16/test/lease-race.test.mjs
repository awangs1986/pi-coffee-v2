import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createComputerUse} from '../provider/index.mjs';
import {fixture,binding} from '../examples/standalone.mjs';

async function setup(t){
 const root=await mkdtemp(join(tmpdir(),'cu-lease-'));
 const seat={state:'active',instance:'test-login',client:'console'};
 const f=fixture(({name})=>['run','reopen'].includes(name)?{status:'verified',dispatch:'sent'}:undefined);
 const hooks={};
 const p=createComputerUse({...f.options,root,extensions:{
  allowLaunch:true,display:{probe:async()=>hooks.probe?.()??({...seat})},
  saveTarget:async(_,id)=>hooks.lookup?.(id)
 }});
 t.after(async()=>{await p.shutdown();await rm(root,{recursive:true,force:true})});
 const s=await p.open(binding('control'));
 await s.inspect({window:'Doc'});
 const ctrl=await s.inspect({window:'w1',requestControl:true});
 return {s,seat,hooks,sent:f.sent,base:ctrl.result.view};
}

test('losing the borrowed display during document lookup refuses input before dispatch',async t=>{
 const {s,hooks,seat,base,sent}=await setup(t);
 hooks.lookup=async()=>{seat.state='taken-over'};
 const answer=await s.run({base,steps:[{op:'activate'}]},'pending');
 assert.equal(answer.status,'refused');
 assert.equal(answer.result.dispatch,'not_sent');
 assert.equal(sent.some(m=>m.name==='run'),false);
 assert.equal((await s.inspect({window:'w1',requestControl:true})).status,'refused');
});

test('a callback that closes the session cannot later yield a control observation',async t=>{
 const {s,hooks,sent}=await setup(t);
 hooks.lookup=async()=>{await s.close()};
 const answer=await s.inspect({window:'w1',requestControl:true});
 assert.equal(answer.status,'refused');
 assert.equal(answer.result.view,undefined);
 assert.equal(sent.filter(m=>m.name==='inspect').length,2);
 assert.equal(sent.filter(m=>m.name==='close').length,1);
});

test('closing during the post-observation resource callback suppresses the now stale view',async t=>{
 const root=await mkdtemp(join(tmpdir(),'cu-resource-race-'));
 const row={pid:33,sessionId:2,createdAt:'638900000000000007'};
 const f=fixture(({name,args})=>name==='resources'?{
  complete:true,queried:args.pids,observedAt:1798000000000,
  availableMB:100,totalMB:8000,processes:[{...row,workingSetMB:125}]
 }:undefined);
 let s;
 const p=createComputerUse({...f.options,root,extensions:{
  allowProcesses:true,onReminder:async()=>{await s.close()}
 }});
 t.after(async()=>{await p.shutdown();await rm(root,{recursive:true,force:true})});
 s=await p.open(binding('control'));
 await s.registerProcess({...row,source:'runner',launchId:'cli'});
 const answer=await s.inspect({window:'Doc'});
 assert.equal(answer.status,'refused');
 assert.equal(answer.result.view,undefined);
 assert.equal(f.sent.filter(m=>m.name==='close').length,1);
});

test('reopen refuses the old seat when takeover is seen at the final dispatch boundary',async t=>{
 const {s,hooks,seat,sent}=await setup(t);
 hooks.lookup=async()=>{
  // The first probe still sees the original login. The next one sees takeover.
  hooks.probe=()=>{const state={...seat};seat.state='taken-over';return state};
  return {path:'C:\\Work\\notes.txt'};
 };
 const result=await s.reopen('save');
 assert.equal(result.result.dispatch,'not_sent');
 assert.equal(sent.some(m=>m.name==='reopen'),false);
});
