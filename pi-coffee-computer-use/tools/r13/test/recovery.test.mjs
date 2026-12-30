import test from 'node:test';
import assert from 'node:assert/strict';
import {linuxDisplay} from '../device/session.mjs';
test('explicit unattended fallback is allowed only when there is no graphical login and no original identity',async()=>{
 let calls=0;
 const virtual=async({policy})=>{calls++;return {type:'x11',display:policy.display}};
 const fail=reason=>async()=>{throw Error(reason)};
 const policy={allowVirtual:true,whenLoggedOut:'virtual'};
 for(const reason of ['desktop_locked','desktop_session_ambiguous','desktop_session_changed','display_unavailable','desktop_authentication_required']){
  await assert.rejects(linuxDisplay({mode:'control',policy},fail(reason),virtual),new RegExp(reason));
 }
 for(const flags of [{allowVirtual:false},{sessionId:'2'},{expectedInstance:'x'},{allowLogin:true},{whenLoggedOut:undefined}]){
  await assert.rejects(linuxDisplay({mode:'control',policy:{...policy,...flags}},fail('desktop_login_required'),virtual),/login_required/);
 }
 assert.equal(calls,0);
 const d=await linuxDisplay({mode:'control',policy},fail('desktop_login_required'),virtual);
 assert.equal(d.seat.display,'virtual');
 assert.equal(d.reason,'logged_out');
 assert.equal(calls,1);
});
test('a view-only request must not run startup programs in a fresh display',async()=>{
 await assert.rejects(linuxDisplay({mode:'view',policy:{display:'virtual',allowVirtual:true,startup:[{}]}},null,async()=>true),/startup_not_authorized/);
});
