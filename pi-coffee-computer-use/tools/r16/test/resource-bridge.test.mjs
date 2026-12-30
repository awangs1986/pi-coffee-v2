import test from 'node:test';
import assert from 'node:assert/strict';
import {resourceBridge} from '../provider/resources.mjs';

test('Work receives desktop launch and combines with its existing command ledger for a single reminder',async()=>{
 const events=[],binding={},reminders=[];
 const snapshot={queried:[45,46]};
 const bridge=resourceBridge({binding,authorized:async()=>true,
  resources:{pids:async owner=>{assert.equal(owner,binding);return [45,events[0].pid]}},
  options:{onReminder:()=>reminders.push('duplicate')},
  work:{register:async row=>events.push(row),check:async query=>{
   assert.deepEqual(query,{stage:'finish',snapshot});
   reminders.push('finish');
   return {reminder:'finish'};
  }}});
 const launch={source:'desktop',launchId:'new',pid:46,sessionId:1,createdAt:'638900000000000007'};
 await bridge.collect([launch]);
 await assert.rejects(bridge.collect([{...launch,source:'runner'}]),/invalid_launch/);
 const result=await bridge.sample({request:async(name,args)=>{
  assert.equal(name,'resources');
  assert.deepEqual(args,{pids:[45,46]});
  return snapshot;
 }});
 assert.equal(result.reminder,'finish');
 assert.deepEqual(reminders,['finish']);
});
