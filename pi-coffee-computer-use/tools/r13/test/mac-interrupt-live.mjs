// CoffeeLab must already be open. Only inject the locked state, never
// clear a native lock. No input is sent to the Mac by this test.
import assert from 'node:assert/strict';
import {mkdtemp,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {nativeSystem} from '../device/mac.mjs';
import {openSession} from '../device/session.mjs';
const {PC_LAB_ROOT:dir,CUA:driver}=process.env;
const root=await mkdtemp(join(dir,'interruption-'));
const cancel=new AbortController();
const system=nativeSystem(cancel.signal);
const leases=[];
let interrupt=false;
const realSession=system.session,realStart=system.start;
system.session=async()=>{
 const row=await realSession();
 return {...row,locked:row.locked||interrupt};
};
system.start=async app=>{
 const lease=await realStart(app);
 leases.push(lease);
 return lease;
};
const closed=async lease=>{
 assert.equal(await stat(lease.socket).then(()=>false,e=>e.code==='ENOENT'),true);
 for(let i=0;i<50;i++){
  try{process.kill(lease.pid,0)}catch(e){if(e.code==='ESRCH')return;throw e}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 assert.fail('daemon still running');
};
const policy={allowReconnect:true,macResumeTimeoutMs:4500};
const session=await openSession({root,driver,mode:'view',platform:'macos',policy,system,signal:cancel.signal});
const first=session.status.instance;
try{
 const list=await session.inspect({window:'Coffee Twin'});
 assert.equal(list.reason,'ambiguous_window');
 assert.equal(list.windows.length,2);
 const {id}=list.windows[0];
 const observed=await session.inspect({window:id});
 assert.equal(observed.status,'observed');
 interrupt=true;
 const stale=await session.inspect({window:id});
 assert.equal(stale.dispatch,'not_sent');
 assert.equal(stale.reason,'fresh_selector_required');
 assert.equal(leases.length,1);
 await closed(leases[0]);
 const timer=setTimeout(()=>{interrupt=false},600);
 const fresh=await session.inspect({window:'Coffee Twin'}).finally(()=>clearTimeout(timer));
 assert.equal(fresh.recovery,'owner_unlock');
 assert.equal(fresh.reason,'ambiguous_window');
 assert.ok(fresh.windows.every(w=>!list.windows.some(old=>old.id===w.id)));
 assert.equal(session.status.instance,first);
 assert.equal(leases.length,2);
 const read=await session.inspect({window:fresh.windows[0].id});
 assert.equal(read.status,'observed');
 cancel.abort();
 assert.equal((await session.inspect({window:fresh.windows[0].id})).dispatch,'not_sent');
}finally{
 assert.deepEqual(await session.close(),{confirmed:true,displayReturned:true});
}
await closed(leases[1]);
console.log('MAC-INTERRUPT '+JSON.stringify({lock:'injected',drivers:2,staleRejected:true,
 freshWindowIds:true,sameLogin:true,afterCancel:'not_sent',released:2}));
