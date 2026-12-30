import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as api from '../provider/processes.mjs';

const binding={scope:'account',task:'task',turn:'first',target:{purpose:'testing',revision:'deviceA'}};
const instance={pid:192,sessionId:3,createdAt:'639020000000000000'};
const launch={...instance,launchId:'operation-A',source:'desktop',label:'Smoke'};
const snapshot=(processes=[{...instance,workingSetMB:121}])=>({
  complete:true,observedAt:1798000000000,availableMB:8000,totalMB:16000,processes,
});
async function workspace(t){
  const root=await mkdtemp(join(tmpdir(),'process-ledger-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}

test('next batch sees only registered launches after a Host restart and a new turn',async t=>{
  const root=await workspace(t);
  const {ref}=await api.createProcessTracker(root).register(binding,launch);
  const second=api.createProcessTracker(root);
  const result=await second.check({...binding,turn:'second'},{stage:'before_batch',snapshot:snapshot([
    {...instance,workingSetMB:121},{...instance,pid:999,workingSetMB:8172},
  ])});
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].ref,ref);
  assert.equal(result.items[0].workingSetMB,121);
  assert.equal(result.items[0].status,'running');
  assert.ok(result.items[0].runtimeMs>0);
  assert.match(result.reminder,/121 MB/);
  assert.doesNotMatch(JSON.stringify(result),/8172|operation-A|createdAt|pid|sessionId/);
});

test('a complete check confirms exit even when a different process has reused the PID',async t=>{
  const tracker=api.createProcessTracker(await workspace(t));
  await tracker.register(binding,launch);
  await tracker.register(binding,{...launch,pid:278,launchId:'operation-B',source:'verifier'});
  const result=await tracker.check(binding,{stage:'finish',snapshot:snapshot([
    {...instance,createdAt:'639020000000000001',workingSetMB:1200}
  ])});
  assert.deepEqual(result.counts,{running:0,retained:0,exited:2,unknown:0});
  assert.equal(result.reminder,undefined);
  assert.ok(result.items.every(row=>row.status==='exited'&&row.workingSetMB===undefined));
  assert.equal((await tracker.check(binding,{stage:'verify'})).items.length,0);
});


test('a failed, partial, outdated or wrong-login probe is inconclusive and preserves the original registration',async t=>{
  const tracker=api.createProcessTracker(await workspace(t));
  await tracker.register(binding,launch);
  for(const bad of [
    undefined,{...snapshot([]),complete:false},{...snapshot([]),queried:[123]},
    {...snapshot([]),observedAt:1234},snapshot([{pid:192,error:'unreadable'}]),
    snapshot([{...instance,sessionId:9,workingSetMB:12}]),snapshot([{...instance,sessionId:null}]),
  ]){
    const check=await tracker.check(binding,{stage:'verify',snapshot:bad});
    assert.equal(check.counts.unknown,1);
    assert.equal(check.counts.exited,0);
    assert.equal(check.reminder,undefined);
  }
  assert.equal((await tracker.check(binding,{stage:'verify',snapshot:snapshot()})).counts.running,1);
});

test('reminders ignore working-set noise, verify-only probes and duplicate calls but escalate once for a low-memory signal',async t=>{
  const root=await workspace(t),tracker=api.createProcessTracker(root);
  await tracker.register(binding,launch);
  const poll=(stage='before_batch',pressure)=>api.createProcessTracker(root).check(binding,{stage,pressure,snapshot:snapshot()});
  assert.equal((await poll('verify')).reminder,undefined);
  assert.equal((await poll('pressure','normal')).reminder,undefined);
  assert.ok((await poll()).reminder);
  assert.ok((await poll('finish')).reminder);
  const low=await poll('pressure','low');
  assert.equal(low.pressure,'low');
  assert.match(low.reminder,/内存/);
  assert.equal((await poll('pressure','low')).reminder,undefined);
  assert.ok((await poll('pressure','critical')).reminder);
  assert.ok((await poll('finish')).reminder);
  assert.equal((await tracker.check(binding,{stage:'pressure',snapshot:{...snapshot(),availableMB:100}})).pressure,'critical');
});

test('a user request, unsaved work, shared app or pending operation prevents a release suggestion, across turns',async t=>{
  const root=await workspace(t),tracker=api.createProcessTracker(root);
  const {ref}=await tracker.register(binding,{...launch,retention:'requested'});
  await tracker.register(binding,{launchId:'missing',source:'scheduled',scheduleId:'schedule1',retention:'unknown'});
  for(const reason of ['requested','shared','pending','unsaved','active','unknown']){
    if(reason!=='requested')await tracker.retain(binding,ref,reason);
    const result=await api.createProcessTracker(root).check(binding,{stage:'finish',snapshot:snapshot()});
    assert.equal(result.reminder,undefined);
    assert.equal(result.counts.retained,1);
    assert.equal(result.items[0].reason,reason);
    assert.equal(result.counts.unknown,1);
    assert.equal(result.items[1].reason,'untracked');
  }
  await tracker.retain(binding,ref,null);
  assert.ok((await tracker.check(binding,{stage:'finish',snapshot:snapshot()})).reminder);
  await assert.rejects(tracker.retain({...binding,task:'other'},ref,null),/unknown_resource/);
});

test('concurrent launch receipts survive, child attribution requires a live parent record and duplicate registration is idempotent',async t=>{
  const root=await workspace(t);
  const tracker=api.createProcessTracker(root);
  const {ref}=await tracker.register(binding,launch);
  const child={...launch,source:'child',launchId:'child-B',pid:211,parentRef:ref};
  const scheduled={...launch,source:'scheduled',launchId:'job-C',pid:378,scheduleId:'schedule-A'};
  const [repeat,second]=await Promise.all([tracker.register(binding,launch),
    tracker.register(binding,child),api.createProcessTracker(root).register(binding,scheduled)]);
  assert.equal(repeat.ref,ref);
  const live=await tracker.check(binding,{stage:'finish',snapshot:snapshot([instance,child,scheduled].map(info=>({...info,workingSetMB:1})))});
  assert.equal(live.counts.running,3);
  assert.equal(live.items.find(item=>item.ref===second.ref).parentRef,ref);
  await assert.rejects(tracker.register(binding,{...child,pid:332,launchId:'child-C',parentRef:'another'}),/unknown_parent/);
  await assert.rejects(tracker.register(binding,{...launch,pid:333}),/launch_conflict/);
  for(const other of [{task:'other'},{scope:'different'},{target:{purpose:'testing',revision:'another'}}])
    assert.deepEqual(await tracker.pids({...binding,...other}),[]);
});

test('invalid or ambiguous identity never becomes a task-owned release candidate',async t=>{
  const tracker=api.createProcessTracker(await workspace(t));
  for(const bad of [{pid:0},{pid:'192;echo bad'},{createdAt:'1'},{sessionId:null},{launchId:''},
    {source:'existing'},{retention:'force'},{label:'D:/password=123'},{source:'scheduled'}])
    await assert.rejects(tracker.register(binding,{...launch,...bad}),/invalid_launch/);
  const {ref}=await tracker.register(binding,launch);
  await assert.rejects(tracker.register(binding,{...launch,launchId:'new'}),/launch_conflict/);
  await assert.rejects(tracker.retain(binding,ref,'remove'),/invalid_retention/);
  await assert.rejects(tracker.pids({...binding,task:''}),/invalid_binding/);
  const check=await tracker.check(binding,{stage:'finish',snapshot:snapshot([{pid:'192'}])});
  assert.equal(check.counts.unknown,1);
  assert.equal(check.reminder,undefined);
});
