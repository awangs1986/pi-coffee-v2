import test from 'node:test';
import assert from 'node:assert/strict';
import {crc32,deflateSync} from 'node:zlib';
import {createDesktop} from '../device/desktop.mjs';
import {cropPng} from '../device/png.mjs';

function png(width,height,fill) {
  const chunk=(name,bytes)=>{
    const buf=Buffer.alloc(12+bytes.length);
    buf.writeUInt32BE(bytes.length);buf.write(name,4);bytes.copy(buf,8);
    buf.writeUInt32BE(crc32(buf.subarray(4,-4)),8+bytes.length);
    return buf;
  };
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;
  const stride=width*4+1;
  const rows=Buffer.alloc(height*stride,fill);
  for(let i=0;i<height;i++)rows[i*stride]=0;
  const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
  return {mimeType:'image/png',data:bytes.toString('base64')};
}

async function fixture({mode='control',scale=2,mutate,fail=false,platform='macos'}={}){
  const bounds={x:-200,y:130,width:120,height:100};
  const row={app_name:'Demo',title:'Twin',pid:58,window_id:127,layer:0,is_on_screen:true,bounds};
  const region={x:13,y:15,width:97,height:74};
  const trace={focused:true,allowed:true,version:'launch-A',calls:[],frames:0};
  const driver=async(name,args)=>{
    if(name==='list_windows')return {windows:[structuredClone(row)]};
    if(name==='get_window_state'){
      const info={pid:row.pid,window_id:row.window_id,window_bounds:{...row.bounds},elements:[]};
      if(args.include_screenshot){
        trace.frames++;
        Object.assign(info,{screenshot_frame_valid:true,screenshot_scale:scale,
          capture_id:'photo-'+trace.frames,image:png(120*scale,100*scale,trace.calls.length?33:11)});
        if(trace.frames===2)mutate?.(info,trace,row);
      }
      return info;
    }
    trace.calls.push({name,args});
    if(fail)throw Error('disconnected');
    return {effect:'unverifiable'};
  };
  const session=createDesktop({mode,platform,current:async()=>trace.allowed,
    processIdentity:async()=>trace.version,focus:async()=>trace.focused,crop:cropPng,call:driver});
  const first=await session.inspect({window:'Demo'});
  const view=await session.inspect({window:first.windowId,requestControl:true,image:true,region});
  const drag={op:'drag',frame:view.frame,x:6,y:15,toX:92,toY:70,durationMs:430};
  function run(fields={},tail=[{op:'waitChange'}]){
    return session.run({base:view.view,steps:[{...drag,...fields},...tail]});
  }
  return {run,trace,view};
}

test('Mac drag uses two crop offsets in screenshot pixels at both 1x and 2x, checks the live crop, and verifies two fresh frames',async()=>{
  for(const scale of [1,2]){
    const f=await fixture({scale});
    assert.ok(f.view.commands.includes('drag'));
    const result=await f.run();
    assert.equal(result.effect,'region_changed',result.reason);
    assert.equal(f.trace.frames,4);
    assert.deepEqual(f.trace.calls,[{name:'drag',args:{pid:58,window_id:127,scope:'window',
      from_x:19,from_y:30,to_x:105,to_y:85,duration_ms:430,delivery_mode:'foreground'}}]);
    assert.equal((await f.run()).dispatch,'not_sent');
    assert.equal(f.trace.calls.length,1);
  }
});

test('drag requires an advertised control frame, an in-crop path and a bounded duration',async()=>{
  for(const opts of [{mode:'background'},{mode:'view'},{platform:'linux'}]){
    const f=await fixture(opts);
    assert.ok(!f.view.commands?.includes('drag'));
    assert.equal((await f.run()).dispatch,'not_sent');
    assert.equal(f.trace.calls.length,0);
  }
  for(const bad of [{frame:'old'},{x:-1},{toX:97},{toY:74},{toY:1.5},{toX:6,toY:15},
    {durationMs:99},{durationMs:2001},{durationMs:300.5},{durationMs:null},{scope:'desktop'},{window_id:12}]){
    const f=await fixture(),r=await f.run(bad);
    assert.equal(r.dispatch,'not_sent',JSON.stringify(bad));
    assert.deepEqual(f.trace.calls,[]);
  }
  const f=await fixture();
  assert.equal((await f.run({},[])).dispatch,'not_sent');
  assert.deepEqual(f.trace.calls,[]);
});

test('a changed frame, new identity, lost focus or changed scale before dispatch cancels a drag',async()=>{
  for(const mutate of [
    s=>{s.image=png(240,200,14);},
    s=>{s.screenshot_frame_valid=false;},
    s=>{s.capture_id=undefined;},
    s=>{s.window_id++;},
    s=>{s.window_bounds.x++;},
    s=>{s.screenshot_scale=1;},
    s=>{s.image=png(235,200,11);},
    (_,state)=>{state.version='launch-B';},
    (_,state)=>{state.focused=false;},
    (_,state)=>{state.allowed=false;},
    (_,state,w)=>{w.bounds.y++;},
  ]){
    const f=await fixture({mutate});
    assert.equal((await f.run()).dispatch,'not_sent',String(mutate));
    assert.deepEqual(f.trace.calls,[]);
  }
});

test('a missing drag reply is ambiguous, and cannot issue a fallback or repeat the physical input',async()=>{
  const f=await fixture({fail:true});
  const r=await f.run();
  assert.equal(r.status,'effect_unknown');
  assert.equal(r.canReplay,false);
  assert.equal((await f.run()).dispatch,'not_sent');
  assert.equal(f.trace.calls.length,1);
});
