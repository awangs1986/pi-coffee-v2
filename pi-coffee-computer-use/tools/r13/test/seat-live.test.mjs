// Opt in only on a dedicated, originally locked test account.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {openSession} from '../device/session.mjs';
const {PC_ORIGINAL:sessionId,CUA:driver}=process.env;
const state=()=>Object.fromEntries(execFileSync('loginctl',['show-session',sessionId,'-p','User','-p','TimestampMonotonic','-p','Leader','-p','LockedHint','-p','Active','-p','Seat'],{encoding:'utf8'}).trim().split('\n').map(s=>s.split('=')));
test('original login, same leader, same seat, temporary resume and verified return',{skip:!sessionId},async t=>{
 const before=state();
 assert.equal(before.LockedHint,'yes');
 assert.equal(before.Active,'yes');
 assert.equal(before.User,String(process.getuid()));
 const root=await mkdtemp(join(tmpdir(),'coffee-live-'));
 const policy={allowReconnect:true,sessionId,seat:before.Seat,seatService:process.env.PC_SERVICE==='yes',
   apps:{'Coffee Proof 13':{executable:'/usr/bin/python3',args:[resolve('test/document.py'),root],cwd:root}}};
 const session=await openSession({root,mode:'control',platform:'linux',driver,policy});
 const proof={original:session.status.display==='original',resumed:session.status.reconnected};
 try{
  assert.equal(proof.original,true);assert.equal(proof.resumed,true);
  assert.deepEqual(state(),{...before,LockedHint:'no'});
  const q={window:'Coffee Proof 13'};
  const view=await session.inspect(q);
  proof.discovery=view.reason??view.status;
  if(process.env.PC_DISCOVER_ONLY==='yes')return;
  assert.equal(view.reason,'app_not_running',view.reason);
  const offer=await session.inspect({...q,requestControl:true});
  assert.ok(offer.launchRef);
  const start=await session.run({base:offer.view,steps:[{op:'launch',ref:offer.launchRef}]});
  proof.launch=start.effect??start.reason;
  assert.equal(start.effect,'window_opened');
  const original=await session.inspect({window:start.windowId});
  assert.equal(original.status,'observed',original.reason);
  const control=()=>session.inspect({window:original.windowId,requestControl:true});
  const write=await control();
  assert.equal(write.access,'control');
  const ref=write.controls.find(c=>c.name==='Note'&&c.enabled)?.id;
  assert.ok(ref);
  const value='Original '+Date.now();
  const action=await session.run({base:write.view,steps:[{op:'set',ref,value}]});
  proof.write=action.status;
  assert.equal(action.status,'verified');
  const after=await control();
  assert.ok(after.controls.some(c=>c.name==='Note'&&c.value===value));
  const done=await session.run({base:after.view,steps:[{op:'invoke',ref:after.controls.find(c=>c.name==='Finish').id}]});
  proof.finish=done.effect??done.reason;
  assert.equal(done.effect,'window_closed',done.reason);
  proof.independent=await readFile(join(root,'done.txt'),'utf8')===value;
  assert.equal(proof.independent,true);
 }finally{
  proof.closed=await session.close();
  proof.locked=state().LockedHint==='yes';
  console.log('PROOF '+JSON.stringify(proof));
  assert.deepEqual(state(),before);
  assert.deepEqual(proof.closed,{confirmed:true,displayReturned:true});
 }
});
test('a crashed device worker does not leave an originally locked session unlocked',{skip:!sessionId||process.env.PC_CRASH!=='yes'},async()=>{
 const {spawn}=await import('node:child_process');
 const {createChannel}=await import('../provider/transport.mjs');
 const {setTimeout:sleep}=await import('node:timers/promises');
 const before=state();
 assert.equal(before.LockedHint,'yes');
 const worker=spawn(process.execPath,['device/worker.mjs'],{stdio:['pipe','pipe','ignore']});
 const channel=createChannel(worker,{valid:async()=>true});
 try{
  const status=await channel.request('open',{platform:'linux',mode:'view',driver,owner:'b'.repeat(64),policy:{allowReconnect:true,sessionId}});
  const initial=await channel.request('inspect',{window:'Coffee Proof 13 inactive'});
  assert.equal(initial.reason,'window_not_found');
  assert.equal(status.reconnected,true);
  assert.deepEqual(state(),{...before,LockedHint:'no'});
  assert.ok(worker.kill('SIGKILL'));
  for(let i=0;i<60&&state().LockedHint!=='yes';i++)await sleep(150);
  assert.deepEqual(state(),before);
 }finally{
  channel.destroy();
  const after=state();
  if(JSON.stringify(after)===JSON.stringify({...before,LockedHint:'no'}))
   execFileSync('loginctl',['--no-ask-password','lock-session',sessionId]);
 }
});
