import test from 'node:test';
import assert from 'node:assert/strict';
import {withMacContinuation} from '../device/mac-continuation.mjs';
async function fixture(){
 let count=0,locked=false,granted=true,receipt=true;
 const calls=[];
 const options={platform:'macos',policy:{allowReconnect:true},authorized:async()=>granted,signal:new AbortController().signal};
 const open=async o=>{
  const n=++count;
  if(n>1)assert.equal(o.policy.expectedInstance,'original');
  calls.push('open-'+n);
  return {status:{instance:'original',recovery:n>1?'owner_unlock':'existing'},current:async()=>!locked||n>1,
    interruptedByLock:()=>locked&&n===1,
    async inspect({window}){calls.push('inspect-'+n);return {status:'observed',windowId:'id-'+n,title:window}},
    async run(){calls.push('write-'+n);return {status:'effect_unknown',dispatch:'unknown'}},
    async resources(){return {records:[],summary:{}}},async close(){
     calls.push('close-'+n);return {confirmed:receipt,displayReturned:true};
    }};
 };
 const session=await withMacContinuation(options,open);
 return {session,calls,lock:()=>{locked=true},revoke:()=>{granted=false},loseReceipt:()=>{receipt=false}};
}
test('a relock permits only a clean observation under the original login and discards the old view',async()=>{
 const f=await fixture(),s=f.session;
 await s.inspect({window:'Demo'});
 f.lock();
 assert.equal((await s.run({base:'v'})).dispatch,'not_sent');
 assert.equal((await s.inspect({window:'id-1',requestControl:true})).dispatch,'not_sent');
 assert.equal((await s.inspect({window:'id-1'})).reason,'fresh_selector_required');
 const fresh=await s.inspect({window:'Demo'});
 assert.equal(fresh.windowId,'id-2');
 assert.equal(fresh.recovery,'owner_unlock');
 assert.deepEqual(f.calls,['open-1','inspect-1','close-1','open-2','inspect-2']);
 await s.close();
});
test('an uncertain write, a revoked lease or missing stop receipt can never trigger reconnection',async()=>{
 for(const variant of ['unknown','revoked','no-receipt']){
  const f=await fixture(),s=f.session;
  await s.inspect({window:'Demo'});
  if(variant==='unknown')await s.run({base:'v'});
  f.lock();
  if(variant==='revoked')f.revoke();
  if(variant==='no-receipt')f.loseReceipt();
  assert.equal((await s.inspect({window:'Demo'})).dispatch,'not_sent');
  assert.ok(!f.calls.includes('open-2'));
  await s.close();
 }
});

test('failed admission never fabricates successful driver or display cleanup',async()=>{
 const {failedAdmission}=await import('../device/session.mjs');
 for(const reason of ['display_return_unconfirmed','mac_daemon_return_unconfirmed','driver_stop_unconfirmed']){
  assert.deepEqual(failedAdmission(Error(reason)),{confirmed:false,displayReturned:false});
 }
 assert.deepEqual(failedAdmission(Error('desktop_locked')),{confirmed:true,displayReturned:true});
});
test('a missing top-level lock probe result is fatal when the property exists',async()=>{
 const {consoleLock}=await import('../device/mac.mjs');
 assert.throws(()=>consoleLock('<key>IOConsoleLocked</key>',false,undefined),/desktop_session_unknown/);
 assert.equal(consoleLock('<dict/>',false,undefined),false);
 assert.equal(consoleLock('',true,'false'),true);
 assert.equal(consoleLock('',false,'true'),true);
});
