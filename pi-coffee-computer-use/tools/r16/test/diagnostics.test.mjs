import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createComputerUse} from '../provider/index.mjs';
import {fixture,binding} from '../examples/standalone.mjs';

async function consumer(t,extensions={},respond){
 const root=await mkdtemp(join(tmpdir(),'cu-diag-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const {sent,options,control}=fixture(respond);
 const provider=createComputerUse({...options,root,extensions});
 t.after(()=>provider.shutdown());
 const session=await provider.open(binding('control'));
 return {provider,session,sent,control};
}

test('REPORT persists a redacted failure and appends notes without another device call',async t=>{
 const events=[];
 const {session,sent,provider}=await consumer(t,{onEvent:(_,event)=>events.push(event)});
 const result=await session.inspect({});
 assert.ok(result.result.eventId);
 const filter={eventId:result.result.eventId};
 const [event]=await session.events(filter);
 assert.equal(event.system.code,'window_required');
 assert.deepEqual(event.notes,[]);
 await session.report({...filter,cause:'possible stale selector',evidence:'password=secret'});
 const [after]=await session.events(filter);
 assert.deepEqual(after.system,event.system);
 assert.equal(after.notes[0].cause,'possible stale selector');
 assert.equal(after.notes[0].evidence,'[redacted]');
 assert.equal(events.length,2);
 for(const changed of [{task:'another'},{generation:2},{target:{revision:'other'}},{target:{domain:'another',revision:'local-v1'}}]){
  const other=await provider.open({...binding('control'),...changed});
  assert.deepEqual(await other.events(filter),[]);
  await assert.rejects(other.report({...filter,actual:'not observed'}),/report_not_found/);
 }
 assert.equal(sent.length,0);
});

test('business failure for an observed window leaves the original successful observation unchanged',async t=>{
 const {session,sent}=await consumer(t);
 const view=await session.inspect({window:'Doc'});
 const before=structuredClone(view);
 const filter={eventId:view.result.eventId};
 assert.ok(filter.eventId);
 assert.deepEqual(await session.events(),[]);
 await session.report({...filter,expected:'text visible',actual:'no controls'});
 const [event]=await session.events(filter);
 assert.equal(event.kind,'business');
 assert.equal(event.system.status,'ok');
 assert.deepEqual(view,before);
 assert.deepEqual(sent.map(m=>m.name),['open','inspect']);
});

test('only attributed processes reach consolidated reminders and a fresh probe confirms exit',async t=>{
 const reminders=[],runner={pid:31,sessionId:2,createdAt:'638900000000000007'};
 const desktop={source:'desktop',launchId:'local',...runner,pid:32};
 let live=true;
 const {session,sent,provider}=await consumer(t,{allowProcesses:true,allowLaunch:true,
  onReminder:(_,summary,stage)=>reminders.push({summary,stage})},
  ({name,args})=>{
   if(name==='run')return {operationId:args.operationId,status:'verified',dispatch:'sent',_launches:[desktop]};
   if(name==='resources')return {complete:true,queried:args.pids,observedAt:1798000000000,
    availableMB:100,totalMB:8000,processes:[
     {...runner,workingSetMB:101},...(live?[{...desktop,workingSetMB:151}]:[])]};
  });
 const {ref}=await session.registerProcess({source:'runner',launchId:'cli',...runner});
 await session.status();
 assert.equal(sent.length,0);
 await session.inspect({window:'Doc'});
 assert.equal(reminders[0].stage,'pressure');
 const editor=await session.inspect({window:'w1',requestControl:true});
 const action=await session.run({base:editor.result.view,steps:[{op:'activate'}]},'dispatch');
 assert.equal(action.status,'ok');
 assert.doesNotMatch(JSON.stringify(action),/launchId|createdAt/);
 const next=await session.checkResources('before_batch');
 assert.equal(next.counts.running,2);
 assert.match(next.reminder,/252 MB/);
 assert.doesNotMatch(JSON.stringify(next),/pid|createdAt|sessionId/);
 await session.retainProcess(ref,'unsaved');
 const kept=await session.checkResources('verify');
 assert.equal(kept.counts.retained,1);
 assert.equal(kept.items.find(row=>row.ref===ref).reason,'unsaved');
 const other=await provider.open({...binding('control'),task:'unrelated'});
 await assert.rejects(other.retainProcess(ref,'shared'),/unknown_resource/);
 await session.close();
 assert.equal(reminders.at(-1).stage,'finish');
 assert.equal(reminders.at(-1).summary.counts.running,1);
 const resumed=await provider.open(binding('control'));
 await resumed.inspect({window:'Doc'});
 live=false;
 const exit=await resumed.checkResources('verify');
 assert.deepEqual(exit.counts,{running:0,retained:1,exited:1,unknown:0});
 assert.equal(sent.filter(m=>m.name==='run').length,1);
});

test('ungranted and closed sessions cannot add process ownership or perform cleanup input',async t=>{
 const {session,sent}=await consumer(t);
 const record={source:'runner',launchId:'cli',pid:31,sessionId:2,createdAt:'638900000000000007'};
 await assert.rejects(session.registerProcess(record),/registration_unavailable/);
 await session.inspect({window:'Doc'});
 const rejected=await session.reopen('past-save');
 assert.equal(rejected.status,'refused');
 assert.ok(rejected.result.eventId);
 assert.equal((await session.events({eventId:rejected.result.eventId}))[0].system.tool,'desktop.reopen');
 assert.equal((await session.checkResources('finish')).reason,'resources_unavailable');
 await session.close();
 assert.deepEqual(sent.map(m=>m.name),['open','inspect','close']);
 const granted=await consumer(t,{allowProcesses:true});
 await assert.rejects(granted.session.registerProcess({...record,source:'desktop'}),/invalid_launch/);
 await granted.session.close();
 await assert.rejects(granted.session.registerProcess(record),/binding_changed/);
});

test('an unresolved operation suppresses a reminder and preserves the process for later verification',async t=>{
 const runner={pid:50,sessionId:2,createdAt:'638900000000000007'};
 const {session,sent}=await consumer(t,{allowProcesses:true},({name,args})=>{
  if(name==='run')return {status:'effect_unknown',dispatch:'unknown'};
  if(name==='resources')return {complete:true,queried:args.pids,observedAt:1798000000000,
   availableMB:8000,totalMB:16000,processes:[{...runner,workingSetMB:42}]};
 });
 await session.registerProcess({...runner,source:'runner',launchId:'cli'});
 await session.inspect({window:'Doc'});
 const editor=await session.inspect({window:'w1',requestControl:true});
 await session.run({base:editor.result.view,steps:[{op:'activate'}]},'uncertain');
 const finish=await session.checkResources('finish');
 assert.equal(finish.reminder,undefined);
 assert.equal(finish.items[0].reason,'pending');
 await session.close();
 assert.equal(sent.filter(m=>m.name==='run').length,1);
});
