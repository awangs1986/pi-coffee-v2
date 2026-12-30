import test from 'node:test';
import assert from 'node:assert/strict';
import {createTracker} from '../windows/processes.mjs';

test('register only direct launches, probe just the requested identities including session 0',async()=>{
 const seen=[];
 const tracker=createTracker({guard:{async processInfo(pid,parent){
  seen.push({pid,parent});
  if(pid===44)return null;
  if(pid===45)throw Error('unreadable');
  return {pid,sessionId:pid===43?0:1,createdAt:'638900000000000007',workingSetMB:75};
 }}});
 const launched=await tracker.register(42);
 assert.equal(launched.birth,'133988768000000007');
 const unknown=await tracker.register(45);
 const events=tracker.drain();
 assert.deepEqual(events,[
  {source:'desktop',launchId:launched.ref,pid:42,sessionId:1,createdAt:'638900000000000007'},
  {source:'desktop',launchId:unknown.ref,retention:'unknown'}
 ]);
 assert.deepEqual(tracker.drain(),[]);
 const snapshot=await tracker.snapshot([42,43,44,45,43]);
 assert.deepEqual(snapshot.queried,[42,43,44,45]);
 assert.equal(snapshot.processes[1].sessionId,0);
 assert.deepEqual(snapshot.processes[2],{pid:45,error:'unreadable'});
 assert.deepEqual(seen.map(s=>s.pid),[42,45,42,43,44,45]);
 assert.ok(seen.slice(0,2).every(s=>s.parent===process.pid));
 assert.ok(seen.slice(2).every(s=>s.parent===undefined));
 await assert.rejects(tracker.snapshot([42,'43']),/invalid_pid/);
});
