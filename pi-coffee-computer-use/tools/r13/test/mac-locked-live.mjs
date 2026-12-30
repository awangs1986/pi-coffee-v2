// Run only after the selected Mac has naturally locked. Never request a
// login, change screen protection, or start a desktop under another user.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {nativeSystem,seatKey} from '../device/mac.mjs';
import {openSession} from '../device/session.mjs';
const {PC_LAB_ROOT,CUA:driver}=process.env;
const root=await mkdtemp(join(PC_LAB_ROOT,'locked-'));
const system=nativeSystem();
const identity=row=>seatKey({...row,locked:false},system.uid);
const initial=await system.session();
assert.ok(initial.locked&&initial.generation);
const results={};
async function trial(type,expected,policy){
 const cancel=new AbortController();
 let timer;
 if(type==='cancel')timer=setTimeout(()=>cancel.abort(),350);
 const start=performance.now();
 try{
  const view=await openSession({platform:'macos',mode:'view',root,policy,driver,signal:cancel.signal});
  await view.close();
  assert.fail('Initial state changed during the sample');
 }catch(error){
  assert.equal(error.message,expected);
  const row=await system.session();
  assert.ok(row.locked&&identity(row)===identity(initial));
  results[type]={reason:expected,ms:Math.round(performance.now()-start)};
 }finally{clearTimeout(timer)}
}
await trial('disabled','desktop_locked',{});
await trial('shortWait','desktop_resume_timeout',{allowReconnect:true,macResumeTimeoutMs:600});
await trial('cancel','desktop_stopped',{allowReconnect:true,macResumeTimeoutMs:3000});
console.log('MAC-LOCKED '+JSON.stringify({...results,sameLogin:true,lockedAfter:true}));
await rm(root,{recursive:true,force:true});
