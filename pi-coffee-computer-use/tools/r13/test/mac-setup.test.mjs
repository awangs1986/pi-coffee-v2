import test from 'node:test';
import assert from 'node:assert/strict';
import {setupDevice} from '../device/mac-setup.mjs';

const driver='/Users/guest/Cua 1/cua-driver',guide='/Users/guest/PI Coffee.app';
function fixture(){
  const seat={uid:501,id:11,generation:'login-a',console:true,login:true,locked:true};
  const report={accessibility:false,screen_recording:false,
    source:{pid:331,attribution:'driver-daemon',bundle_id:'com.trycua.driver'}};
  const events=[];
  let saved;
  const system={
    uid:501,session:async()=>({...seat}),readStatus:async()=>saved,
    isGuide:async pid=>pid===process.pid||pid===process.ppid,
    openGuide:async args=>{events.push({open:args});},
    driver:async()=>{events.push('validate');return {command:driver,app:'/Users/guest/Cua 1/CuaDriver.app'};},
    start:async()=>{
      events.push('start');
      return {pid:331,current:async()=>true,release:async()=>{events.push('stop');return true}};
    },
    permissions:async()=>{events.push('check');return structuredClone(report);}
  };
  return {seat,report,events,system,save:s=>{saved=s;},
    setup:(action='start',opts={})=>setupDevice({driver,guide,action,system,...opts})};
}
test('locked explicit start may launch one local guide for the same user without invoking Cua',async()=>{
  const f=fixture();
  const reply=await f.setup();
  assert.equal(reply.state,'pending');
  assert.equal(reply.guideOpened,true);
  assert.equal(reply.reason,'desktop_locked');
  assert.equal(f.events.length,1);
  const {open}=f.events[0];
  assert.ok(open.includes(guide)&&open.includes('--args'));
  assert.equal(open[open.indexOf('--driver')+1],driver);
  assert.equal(open[open.indexOf('--probe-node')+1],process.execPath);
  assert.ok(open[open.indexOf('--probe-module')+1].endsWith('/mac-setup.mjs'));
  assert.match(open[open.indexOf('--seat')+1],/^[0-9a-f]{64}$/);
  f.seat.uid=502;
  assert.equal((await f.setup()).reason,'desktop_login_required');
  assert.equal(f.events.length,1);
});

test('status reads only a private guide record, suppresses duplicates and expires abandoned pending records',async()=>{
  const f=fixture();
  const current={at:Date.now(),pid:process.pid,step:'screen',state:'pending'};
  f.save({...current,private:'untrusted'});
  assert.deepEqual(await f.setup('status'),current);
  assert.equal((await f.setup()).guideOpened,true);
  assert.deepEqual(f.events,[]);
  f.save({...current,at:Date.now()-95000});
  assert.equal((await f.setup('status')).state,'deferred');
  f.save({...current,state:'ready'});
  assert.equal((await f.setup('status')).state,'unavailable');
  const done={...current,step:'verify',state:'ready'};
  f.save(done);
  f.system.session=async()=>assert.fail('status may not inspect the console');
  assert.deepEqual(await f.setup('status'),done);
  assert.deepEqual(f.events,[]);
});

test('a recorded success avoids the guide only after both live grants are attested by the private daemon',async()=>{
  const f=fixture();
  f.seat.locked=false;
  f.save({state:'ready',step:'verify',at:Date.now(),pid:process.pid});
  Object.assign(f.report,{accessibility:true,screen_recording:true});
  const granted=await f.setup();
  assert.equal(granted.state,'ready');
  assert.equal(granted.guideOpened,false);
  assert.deepEqual(f.events,['validate','start','check','stop']);
  f.events.length=0;
  f.report.screen_recording=false;
  const revoked=await f.setup();
  assert.equal(revoked.state,'pending');
  assert.equal(revoked.step,'screen');
  assert.equal(revoked.guideOpened,true);
  assert.equal(f.events.at(-1).open[f.events.at(-1).open.indexOf('--app')+1],'/Users/guest/Cua 1/CuaDriver.app');
  f.events.length=0;
  f.report.source.attribution='caller';
  const invalid=await f.setup();
  assert.equal(invalid.reason,'mac_permission_identity');
  assert.deepEqual(f.events,['validate','start','check','stop']);
});

import {PassThrough} from 'node:stream';
const image={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAF0lEQVR4nGP4z8DAAMENDQ2MTMyOTs4AOo0FSof13cEAAAAASUVORK5CYII='};
test('watch waits through lock, reads only grants until verify, checks only the owning guide and stops its own daemon on EOF',
  {timeout:4000},async()=>{
    const {watchGuide}=await import('../device/mac-setup.mjs');
    const f=fixture(),input=new PassThrough(),rows=[],reads=[];
    const target={pid:process.ppid,window_id:823};
    f.system.processIdentity=async pid=>pid===process.ppid?'guide-instance':null;
    f.system.openProbe=async()=>({
      call:async(tool,args)=>{
        reads.push({tool,args});
        if(tool==='list_windows')return {windows:[{...target,layer:0,is_on_screen:true}]};
        return {...target,screenshot_frame_valid:true,image};
      },
      close:async()=>{f.events.push('client-stop');return true;}
    });
    await watchGuide({driver,system:f.system,input,interval:8,notify:r=>{
      rows.push(r);
      switch(rows.length){
        case 1:
          assert.deepEqual(f.events,[]);
          f.seat.locked=false;
          break;
        case 2:
          f.report.accessibility=true;
          break;
        case 3:
          f.report.screen_recording=true;
          break;
        case 4:
          assert.equal(reads.length,0);
          input.write('verify\n');
          break;
        default:input.end();
      }
    }});
    assert.deepEqual(rows.map(r=>r.step),['accessibility','accessibility','screen','verify','verify']);
    assert.equal(rows[0].reason,'desktop_locked');
    assert.deepEqual(rows[3],{state:'pending',step:'verify',accessibility:true,screenRecording:true,verified:false});
    assert.deepEqual(rows[4],{state:'ready',step:'verify',accessibility:true,screenRecording:true,verified:true});
    assert.deepEqual(reads.map(x=>x.tool),['list_windows','get_window_state']);
    assert.equal(reads[0].args.pid,target.pid);
    assert.equal(reads[1].args.pid,target.pid);
    assert.equal(reads[1].args.window_id,target.window_id);
    assert.equal(reads[1].args.include_screenshot,true);
    assert.equal(f.events.filter(e=>e==='start').length,f.events.filter(e=>e==='stop').length);
    assert.equal(f.events.at(-1),'stop');
    assert.ok(!JSON.stringify(rows).includes('iVBOR'));
});

test('a different parent process cannot run the private guide probe or inherit a previous pending launch',async()=>{
  const {watchGuide}=await import('../device/mac-setup.mjs');
  const f=fixture(),input=new PassThrough(),rows=[];
  f.system.isGuide=async()=>false;
  f.seat.locked=false;
  await watchGuide({driver,system:f.system,input,interval:8,notify:r=>{rows.push(r);input.end();}});
  assert.equal(rows[0].reason,'guide_process_changed');
  assert.deepEqual(f.events,[]);
  f.seat.locked=true;
  f.save({state:'pending',step:'accessibility',pid:process.pid,at:Date.now()});
  await f.setup();
  assert.equal(f.events.length,1);
  assert.ok(f.events[0].open.includes(guide));
});

test('a status poll reads a bounded private JSON file and never reflects unrelated fields or follows symlinks',async t=>{
  const {mkdtemp,rm,writeFile,chmod,symlink,rename}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os'),{join}=await import('node:path');
  const guideRoot=await mkdtemp(join(tmpdir(),'pc-guide-status-'));
  t.after(()=>rm(guideRoot,{recursive:true,force:true}));
  const path=join(guideRoot,'guide-status.json');
  const poll=()=>setupDevice({action:'status',system:{guideRoot,uid:process.getuid()}});
  assert.equal((await poll()).reason,'guide_not_started');
  const record={state:'ready',step:'verify',pid:process.pid,at:Date.now()};
  await writeFile(path,JSON.stringify({...record,private:'not returned'}),{mode:0o600});
  assert.deepEqual(await poll(),record);
  await chmod(path,0o640);
  assert.equal((await poll()).reason,'guide_status_invalid');
  await chmod(path,0o600);
  await rename(path,path+'.old');
  await symlink(path+'.old',path);
  assert.equal((await poll()).reason,'guide_status_invalid');
});

test('relocking retires the probe, and unlocking a different login cannot resume the old guide',async()=>{
  const {watchGuide}=await import('../device/mac-setup.mjs');
  const f=fixture(),input=new PassThrough(),rows=[];
  f.seat.locked=false;
  await watchGuide({driver,system:f.system,input,interval:8,notify:r=>{
    rows.push(r);
    if(rows.length===1)f.seat.locked=true;
    else if(rows.length===2){
      f.seat.locked=false;
      f.seat.generation='login-b';
    }else input.end();
  }});
  assert.equal(rows[1].reason,'desktop_locked');
  assert.equal(rows[2].reason,'desktop_session_changed');
  assert.deepEqual(f.events,['validate','start','check','stop']);
});

test('verified requires a unique guide window and a valid matching PNG; no fallback to another window',async()=>{
  const {watchGuide}=await import('../device/mac-setup.mjs');
  const row={pid:process.ppid,window_id:17,is_on_screen:true,layer:0};
  for(const [windows,reply,reason] of [
    [[{...row,pid:0}],{},'guide_window_required'],
    [[row,{...row,window_id:18}],{},'guide_window_required'],
    [[row],{...row,window_id:78,image},'guide_capture_unverified'],
    [[row],{...row,image:{mimeType:'image/png',data:'broken'}},'guide_capture_unverified']
  ]){
    const f=fixture(),input=new PassThrough(),rows=[],calls=[];
    f.seat.locked=false;
    Object.assign(f.report,{accessibility:true,screen_recording:true});
    f.system.processIdentity=async()=>'signed-guide';
    f.system.openProbe=async()=>({
      call:async name=>{
        calls.push(name);
        return name==='list_windows'?{windows}:{screenshot_frame_valid:true,...reply};
      },
      close:async()=>true
    });
    await watchGuide({driver,input,system:f.system,interval:8,notify:r=>{
      rows.push(r);
      if(rows.length===1)input.write('verify\n');
      else input.end();
    }});
    assert.equal(rows[1].reason,reason);
    assert.equal(rows[1].verified,false);
    assert.equal(calls.length,reason==='guide_window_required'?1:2);
  }
});

test('a stale TCC denial gets a bounded private refresh, with no endless relaunch or screenshot',async()=>{
  const {watchGuide}=await import('../device/mac-setup.mjs');
  const f=fixture(),input=new PassThrough(),rows=[];
  f.seat.locked=false;
  let clock=0;
  f.system.now=()=>clock;
  f.system.permissions=async()=>{
    const starts=f.events.filter(e=>e==='start').length;
    return {...f.report,accessibility:starts>=2};
  };
  await watchGuide({driver,input,system:f.system,interval:5,notify:r=>{
    rows.push(r);
    clock+=130000;
    if(rows.length===12)input.end();
  }});
  assert.equal(rows[0].step,'accessibility');
  assert.equal(rows[1].step,'screen');
  const starts=f.events.filter(e=>e==='start').length;
  assert.ok(starts<=5);
  assert.equal(f.events.filter(e=>e==='stop').length,starts);
});
