import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {chmod,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {managedSeat} from '../device/seat-client.mjs';
import {servicePath,frames,encode} from '../device/seat-service.mjs';
import {prepareResumableMac} from '../device/mac-resume.mjs';

function fixture(){
  const controller=new AbortController();
  const events=[];
  const seat={uid:501,id:42,console:true,login:true,generation:'generation-a',locked:true};
  const state={allowed:true,taken:false,active:true,ready:true};
  const driver='/Applications/CuaDriver.app/Contents/MacOS/cua-driver';
  const service={
    async resume(identity){
      events.push('resume');
      seat.locked=false;
      return {id:identity.id,instance:identity.instance};
    },
    async restore({signal}){
      assert.ok(!signal.aborted);
      events.push('return');seat.locked=true;
    },
    current:()=>state.active,
    async takeover(){events.push('yield');},
    close(){state.active=false;events.push('disconnect');},
  };
  const system={
    uid:seat.uid,
    session:async()=>({...seat}),
    readStatus:async()=>state.ready?{state:'ready',step:'verify',pid:process.pid,at:Date.now()}:undefined,
    driver:async()=>{
      assert.equal(seat.locked,false);events.push('driver');
      return {app:'/Applications/CuaDriver.app',command:driver};
    },
    start:async()=>{
      events.push('start');
      return {pid:60,socket:'/private/tmp/fixture.sock',current:async()=>true,
        release:async()=>{events.push('stop');return true;}};
    },
    permissions:async()=>({accessibility:true,screen_recording:true,
      source:{attribution:'driver-daemon',pid:60,bundle_id:'com.trycua.driver'}})
  };
  const open=(policy={},overrides={})=>prepareResumableMac({
    system,signal:controller.signal,driver,policy,authorized:async()=>state.allowed,
    takeover:async()=>state.taken,managed:service,pollMs:3,restoreTimeoutMs:80,...overrides
  });
  return {open,controller,state,system,service,seat,events};
}

test('macOS resume: refuse a missing login, absent grant or incomplete setup without touching the desktop',async()=>{
  const f=fixture();
  await assert.rejects(f.open({seatService:true}),/desktop_locked/);
  f.state.ready=false;
  await assert.rejects(f.open({allowReconnect:true,seatService:true}),/mac_setup_required/);
  f.state.ready=true;f.state.allowed=false;
  await assert.rejects(f.open({allowReconnect:true,seatService:true}),/desktop_not_authorized/);
  f.state.allowed=true;f.seat.login=false;
  await assert.rejects(f.open({allowReconnect:true,allowLogin:true}),/desktop_login_required/);
  assert.deepEqual(f.events,[]);
});

test('macOS resume: owner unlock is distinct from managed recovery and never relocks the owner',async()=>{
  const f=fixture();
  let reads=0;
  f.system.session=async()=>{
    if(++reads===3)f.seat.locked=false;
    return {...f.seat};
  };
  const session=await f.open({allowReconnect:true,macResumeTimeoutMs:250});
  assert.equal(session.recovery,'owner_unlock');
  assert.equal(session.reconnected,true);
  assert.match(session.instance,/^[a-f0-9]{64}$/);
  assert.equal(await session.current(),true);
  assert.equal(await session.release(),true);
  assert.equal(f.seat.locked,false);
  assert.deepEqual(f.events,['driver','start','stop']);

  const g=fixture();
  g.seat.locked=false;g.state.ready=false;
  const ordinary=await g.open({});
  assert.equal(ordinary.recovery,'existing');
  assert.equal(ordinary.reconnected,false);
  await ordinary.release();
  assert.deepEqual(g.events,['driver','start','stop']);
});

const managed={allowReconnect:true,seatService:true,macResumeTimeoutMs:200};
test('macOS resume: a bounded wait stops on timeout, revocation, cancel, takeover or identity change',async()=>{
  for(const [kind,expected] of [
    ['deadline',/desktop_resume_timeout/],['revoke',/desktop_not_authorized/],
    ['abort',/desktop_stopped/],['take',/desktop_taken_over/],
    ['new',/desktop_session_changed/],['missing',/desktop_session_unknown/],
  ]){
    const f=fixture();
    let calls=0;
    if(kind==='missing')delete f.seat.generation;
    f.system.session=async()=>{
      if(++calls===2){
        if(kind==='revoke')f.state.allowed=false;
        if(kind==='abort')f.controller.abort();
        if(kind==='take')f.state.taken=true;
        if(kind==='new'){f.seat.generation='next';f.seat.locked=false;}
      }
      return {...f.seat};
    };
    await assert.rejects(f.open({allowReconnect:true,macResumeTimeoutMs:35}),expected);
    assert.deepEqual(f.events,[]);
  }
});
test('macOS resume: bind the active session at driver start and invalidate it permanently on relock',async()=>{
  const f=fixture();
  f.seat.locked=false;
  await assert.rejects(f.open({expectedInstance:'0'.repeat(64)}),/desktop_session_changed/);
  await assert.rejects(f.open({sessionId:'55'}),/desktop_session_changed/);
  const s=await f.open();
  f.seat.locked=true;
  assert.equal(await s.current(),false);
  assert.equal(s.interruptedByLock(),true);
  f.seat.locked=false;
  assert.equal(await s.current(),false);
  await s.release();
  const next=await f.open({expectedInstance:s.instance});
  assert.equal(await next.current(),true);
  await next.release();
  f.seat.generation='reused-number';
  await assert.rejects(f.open({expectedInstance:s.instance}),/desktop_session_changed/);
  const changing=fixture();
  changing.seat.locked=false;
  let calls=0;
  changing.system.session=async()=>{
    if(++calls===2)changing.seat.generation='other';
    return {...changing.seat};
  };
  await assert.rejects(changing.open(),/desktop_session_changed/);
  assert.deepEqual(changing.events,[]);
});
test('macOS resume: service return and local lock proof are both required, and release is idempotent',async()=>{
  for(const lock of [true,false]){
    const f=fixture();
    if(!lock)f.service.restore=async()=>{f.events.push('return');};
    const seat=await f.open(managed);
    assert.equal(seat.recovery,'managed');
    assert.equal(seat.reconnected,true);
    assert.equal(await seat.current(),true);
    assert.deepEqual(await Promise.all([seat.release(),seat.release()]),[lock,lock]);
    assert.equal(f.seat.locked,lock);
    assert.deepEqual(f.events,['resume','driver','start','stop','return','disconnect']);
    assert.equal(await seat.current(),false);
  }
});
test('macOS resume: replacement login and takeover must never be relocked; revoked access must return the original lock',async()=>{
  for(const reason of ['changed','take','revoke','abort','lost']){
    const f=fixture(),seat=await f.open(managed);
    if(reason==='changed')f.seat.generation='different';
    if(reason==='take')f.state.taken=true;
    if(reason==='revoke')f.state.allowed=false;
    if(reason==='abort')f.controller.abort();
    if(reason==='lost')f.state.active=false;
    assert.equal(await seat.current(),false);
    const returned=['abort','revoke'].includes(reason);
    assert.equal(await seat.release(),returned);
    assert.equal(f.events.includes('return'),returned);
    assert.equal(f.events.includes('yield'),['changed','take'].includes(reason));
    assert.equal(f.events.filter(event=>event==='stop').length,1);
    assert.equal(f.events.at(-1),'disconnect');
  }
});
test('macOS resume: late unlock after cancel and missing live permissions trigger independent restoration',async()=>{
  for(const reason of ['abort','denied','recording']){
    const f=fixture(),resume=f.service.resume;
    if(reason==='abort')f.service.resume=async identity=>{
      f.controller.abort();
      return resume(identity);
    };
    const permissions=f.system.permissions;
    if(reason!=='abort')f.system.permissions=async()=>({...await permissions(),
      accessibility:reason!=='denied',screen_recording:reason!=='recording'});
    await assert.rejects(f.open(managed),reason==='abort'?/desktop_stopped/:
      reason==='denied'?/mac_accessibility_required/:/mac_screen_recording_required/);
    assert.equal(f.seat.locked,true);
    assert.equal(f.events.filter(event=>event==='return').length,1);
    assert.equal(f.events.at(-1),'disconnect');
  }
});
test('macOS resume: no request to the service after the owner already unlocked, no implicit fallback on service failure',async()=>{
  const f=fixture();
  let reads=0;
  f.system.session=async()=>{
    if(++reads===2)f.seat.locked=false;
    return {...f.seat};
  };
  const s=await f.open(managed);
  assert.equal(s.recovery,'owner_unlock');
  assert.equal(await s.release(),true);
  assert.deepEqual(f.events,['driver','start','stop']);
  const g=fixture();
  g.service.resume=async()=>{g.events.push('attempt');throw Error('private state');};
  await assert.rejects(g.open(managed),/desktop_service_unavailable/);
  // A rejected response does not prove authentication was never requested.
  // Cancel the outstanding lease on a still-live channel before disconnect.
  assert.deepEqual(g.events,['attempt','return','disconnect']);
});
test('macOS resume: real private socket negotiates only resume and return, with a same-seat acknowledgement',async t=>{
  const f=fixture();
  const dir=await mkdtemp(join(tmpdir(),'pc-ms-'));
  const endpoint=servicePath(f.seat.uid,dir);
  await mkdir(endpoint.dir,{mode:0o700});
  const wire=[];
  const server=createServer(socket=>{
    frames(socket,message=>{
      wire.push(message);
      if(message.op==='resume'){
        socket.write(encode({state:'ready',id:message.id,instance:message.instance}));
        setTimeout(()=>{f.seat.locked=false;},10);
      }else if(message.op==='return'){
        socket.write(encode({state:'locked'}));
        setTimeout(()=>{f.seat.locked=true;},10);
      }else socket.destroy();
    });
  });
  t.after(async()=>{server.close();await rm(dir,{recursive:true,force:true});});
  server.listen(endpoint.path);
  await once(server,'listening');
  await chmod(endpoint.path,0o600);
  const target=managedSeat(f.seat.uid,{runDir:dir,admin:process.getuid(),socketUid:process.getuid()});
  const session=await f.open({...managed,macResumeTimeoutMs:1000},{managed:target,restoreTimeoutMs:1000});
  assert.equal(session.recovery,'managed');
  assert.equal(await session.release(),true);
  await wait(1);
  assert.deepEqual(wire,[{v:1,op:'resume',uid:501,id:'42',instance:session.instance,seat:'console',type:'macos'},{v:1,op:'return'}]);
});

test('macOS resume: an already locked screen cannot fake the return receipt of a lost service',async()=>{
  const f=fixture();
  const seat=await f.open(managed);
  f.state.active=false;
  f.seat.locked=true;
  assert.equal(await seat.release(),false);
  assert.deepEqual(f.events,['resume','driver','start','stop','disconnect']);
});
