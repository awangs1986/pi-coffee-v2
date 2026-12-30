import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resourceTracker} from '../device/resources.mjs';

test('only registered instances contribute memory and a reminder; a later turn keeps the same opaque ref',async()=>{
  const processIdentity=async pid=>{assert.equal(pid,process.pid);return 'private-birth';};
  const tracker=resourceTracker({processIdentity});
  assert.deepEqual((await tracker.snapshot()).summary.items,[]);
  const record=await tracker.register(process.pid);
  assert.deepEqual(await tracker.register(process.pid),record);
  const {records,summary}=await tracker.snapshot();
  assert.deepEqual(summary.counts,{exited:0,running:1,retained:0,unknown:0});
  const [item]=summary.items;
  assert.equal(item.ref,record.ref);
  assert.equal(item.source,'desktop');
  assert.ok(item.workingSetMB>0);
  assert.ok(summary.availableMB>=0);
  assert.ok(['normal','low','critical'].includes(summary.pressure));
  assert.match(summary.reminder,/正常退出/);
  assert.doesNotMatch(JSON.stringify(summary),/private-birth|"pid"|"birth"/);
  assert.equal(await tracker.exited(process.pid,record.birth),false);
  const resumed=resourceTracker({processIdentity});
  const same=await resumed.snapshot({prior:[...records,...records]});
  assert.equal(same.summary.items.length,1);
  assert.equal(same.summary.items[0].ref,record.ref);
  assert.equal(same.summary.reminder,undefined);
});
test('failed probes of a live process stay unknown; PID reuse retires only the old instance',async()=>{
  let generation='one';
  const tracker=resourceTracker({processIdentity:async()=>{if(!generation)throw Error('unreadable');return generation;}});
  const first=await tracker.register(process.pid);
  generation=null;
  const uncertain=await tracker.snapshot();
  assert.equal(uncertain.summary.counts.unknown,1);
  assert.equal(uncertain.records.length,1);
  assert.equal(uncertain.summary.reminder,undefined);
  assert.equal(await tracker.exited(process.pid,first.birth),false);
  generation='two';
  const second=await tracker.register(process.pid);
  assert.notEqual(second.ref,first.ref);
  assert.equal(await tracker.exited(process.pid,first.birth),true);
  const after=await tracker.snapshot();
  assert.equal(after.summary.counts.exited,1);
  assert.equal(after.summary.counts.running,1);
  assert.deepEqual(after.records.map(r=>r.ref),[second.ref]);
});
test('a registered child that exits by itself is confirmed absent even if its identity reader fails',async()=>{
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
  let exited=false;
  const done=once(child,'exit');
  const tracker=resourceTracker({processIdentity:async pid=>{
    assert.equal(pid,child.pid);if(exited)throw Error('no process');return 'child-generation';
  }});
  let record;
  try{record=await tracker.register(child.pid);}finally{child.stdin.end();}
  await done;
  exited=true;
  assert.equal(await tracker.exited(record.pid,record.birth),true);
  const {records,summary}=await tracker.snapshot();
  assert.deepEqual(records,[]);
  assert.equal(summary.counts.exited,1);
  assert.equal(summary.reminder,undefined);
});
test('unavailable launch identity cannot claim ownership after access returns; invalid input never reaches OS probes',async()=>{
  let count=0;
  const tracker=resourceTracker({processIdentity:async()=>count++===0?undefined:'next'});
  await assert.rejects(tracker.register(-1),/invalid_process/);
  await assert.rejects(tracker.snapshot({prior:[{pid:0,birth:'invalid'}]}),/invalid_process/);
  assert.equal(count,0);
  const first=await tracker.register(process.pid);
  assert.equal(first.birth,null);
  const {summary}=await tracker.snapshot();
  assert.equal(summary.items[0].status,'unknown');
  assert.equal(summary.items[0].reason,'untracked');
  assert.equal(summary.reminder,undefined);
  assert.equal(await tracker.exited(process.pid,first.birth),false);
});
