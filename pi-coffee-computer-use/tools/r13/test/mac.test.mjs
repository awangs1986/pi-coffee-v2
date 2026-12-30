import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareMac} from '../device/mac.mjs';

function fixture(overrides={}) {
  const app='/Applications/CuaDriver.app';
  const driver=app+'/Contents/MacOS/cua-driver';
  const seat={uid:501,id:117,console:true,login:true,locked:false};
  const perms={daemon_running:true,accessibility:true,screen_recording:true,
    source:{pid:817,attribution:'driver-daemon',bundle_id:'com.trycua.driver',executable:driver}};
  const calls=[];
  const sys={
    uid:501,session:async()=>seat,driver:async()=>({command:driver,app}),
    permissions:async()=>perms,start:async()=>calls.push('start'),
    processIdentity:async pid=>'born1-'+pid,
    ...overrides
  };
  return {seat,perms,sys,calls,open:(options={})=>prepareMac({root:'/tmp/fixture',system:sys,...options})};
}
test('macOS: only the matching interactive login can prepare a driver',async()=>{
  for(const [change,reason] of [
    [{uid:502},'desktop_login_required'],[{console:false},'desktop_login_required'],
    [{login:false},'desktop_login_required'],[{locked:true},'desktop_locked'],
  ]){
    const f=fixture({driver:async()=>assert.fail('do not access the app before the seat is verified')});
    Object.assign(f.seat,change);
    await assert.rejects(f.open(),new RegExp(reason));
  }
});

function service(overrides={}){
  let exits=0;
  const daemon={pid:817,socket:'/private/tmp/coffee-test/cua.sock',
    current:async()=>true, release:async()=>{exits++;return true;}};
  return {...fixture({start:async()=>daemon,...overrides}),daemon,exits:()=>exits};
}
test('macOS: only the app-owned daemon may report TCC permissions, no implicit prompts or shared default daemon',async()=>{
  for(const [update,reason] of [
    [{source:{attribution:'caller'}},'mac_permission_identity'],
    [{source:{attribution:'driver-daemon',pid:111}},'mac_permission_identity'],
    [{accessibility:false},'mac_accessibility_required'],
  ]){
    const f=service();
    Object.assign(f.perms,update);
    await assert.rejects(f.open(),new RegExp(reason));
    assert.equal(f.exits(),1);
  }
  const f=service(),s=await f.open();
  assert.deepEqual(s.args,['mcp','--legacy-mcp','--socket',f.daemon.socket]);
  assert.equal(await s.current(),true);
  f.seat.id=789;
  assert.equal(await s.current(),false);
  f.seat.id=117;
  assert.equal(await s.current(),false);
  assert.deepEqual(await Promise.all([s.release(),s.release()]),[true,true]);
  assert.equal(f.exits(),1);
});

test('macOS: immutable Universal archive is bound to the release and a bad input never reaches installation',async t=>{
  const {mkdtemp,writeFile,rm,readdir}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os'),{join}=await import('node:path');
  const {prepareMacDriver,macRelease}=await import('../device/mac.mjs');
  assert.equal(macRelease?.version,'0.84.1');
  assert.equal(macRelease?.sha256,'bd5d1750cb4e175400a600a9c80ec45e8472e839785a64535923d9fea61f9db1');
  const root=await mkdtemp(join(tmpdir(),'mac-candidate-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const macArchive=join(root,'archive.tgz');
  await writeFile(macArchive,'not a release');
  await assert.rejects(prepareMacDriver({root,policy:{macArchive}}),/mac_archive_mismatch/);
  assert.deepEqual((await readdir(root)).filter(n=>n==='CuaDriver.app'),[]);
});

test('Mac keeps nonvisual controls available, routes each token through the installed Mac schema, and refuses stale permissions',async()=>{
  const f=service();
  f.perms.screen_recording=false;
  const s=await f.open(),seen=[];
  const send=async(name,args)=>{
    seen.push([name,args]);
    if(name==='get_window_state')return {structuredContent:{
      window_id:35,pid:22,elements_complete:false,
      elements:[{role:'AXTextField',element_token:'s00000001:2',label:'Comment',value:'ok',actions:['AXPress']},
        {role:'AXCheckBox',selected:true,element_token:'s00000001:3',enabled:true}],
      observations:[{role:'AXStaticText',label:'Total'}]
    },content:[{type:'image',data:'forbidden',mimeType:'image/png'}]};
    return {structuredContent:{committed:'committed'}};
  };
  const result=await s.call('get_window_state',{pid:22,window_id:35,tree_format:'both',include_screenshot:true},send);
  assert.equal(seen[0][1].include_screenshot,false);
  assert.equal(result.image,undefined);
  assert.equal(result.screenshot_error.code,'mac_screen_recording_required');
  assert.equal(result.elements[0].role,'text');
  assert.equal(result.elements[1].checked,true);
  assert.equal(result.elements_complete,false);
  assert.equal(result.observations[0].role,'label');
  await s.call('set_value',{element_token:'s00000001:2',delivery_mode:'background',value:'x',ui_tree_revision:13},send);
  assert.deepEqual(seen[1],['set_value',{element_token:'s00000001:2',value:'x'}]);
  f.perms.accessibility=false;
  await assert.rejects(s.call('click',{element_token:'s00000001:3'},send),/mac_accessibility_required/);
  assert.equal(seen.length,2);
  await s.release();
});

test('foreground checks use current Space, active application and the specific on-screen ordinary window',async()=>{
  const f=service(),s=await f.open();
  const target={pid:55,window_id:75};
  const windows=[{...target,layer:0,on_current_space:true,is_on_screen:true,z_index:0},
    {...target,window_id:88,kind:'window_sharing_indicator',layer:0,is_on_screen:true,z_index:1}];
  const apps=[{pid:55,active:true}];
  let commands=0;
  const send=async(name,args)=>{
    if(name==='list_apps')return {apps};
    if(name==='list_windows')return {windows};
    commands++;return {effect:'confirmed'};
  };
  assert.equal(await s.focus(target),false);
  assert.equal((await s.call('list_windows',{},send)).windows.length,1);
  assert.equal(await s.focus(target),true);
  apps[0].active=false;
  assert.equal(await s.focus(target),false);
  apps[0].active=true;
  windows[0].on_current_space=false;
  assert.equal(await s.focus(target),false);
  windows[0].on_current_space=true;
  windows.unshift({...windows[0],pid:7,window_id:16});
  assert.equal(await s.focus(target),false);
  assert.equal(commands,0);
  await s.release(); assert.equal(await s.focus(target),false);
});

test('macOS: screenshot regions are exact image pixels, no zoom padding or Retina point rounding',async()=>{
  const {inflateSync}=await import('node:zlib');
  const source={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAF0lEQVR4nGP4z8DAAMENDQ2MTMyOTs4AOo0FSof13cEAAAAASUVORK5CYII='};
  const f=service(),session=await f.open();
  const shot=await session.crop(source,{x:1,y:0,width:2,height:2});
  assert.deepEqual([shot.width,shot.height,shot.mimeType],[2,2,'image/png']);
  const png=Buffer.from(shot.data,'base64');
  assert.equal(png.readUInt32BE(16),2);assert.equal(png.readUInt32BE(20),2);
  const index=png.indexOf('IDAT');
  assert.deepEqual([...inflateSync(png.subarray(index+4,index+4+png.readUInt32BE(index-4)))],
    [0,0,255,0,0,0,255,0,1,2,3,65,66,67]);
  const {cropPng}=await import('../device/png.mjs');
  for(const x of [-1,0.5,2])assert.throws(()=>cropPng(source,{x,y:0,width:2,height:2}),/invalid_region/);
  assert.throws(()=>cropPng({...source,data:source.data.slice(0,-8)},{x:0,y:0,width:1,height:1}),/invalid_image/);
  await session.release();
});

test('console probe understands the different Apple spellings for login and lock without mistaking Fast User Switching',async()=>{
  const {macConsole}=await import('../device/mac.mjs');
  const active={kCGSSessionOnConsoleKey:true,kCGSSessionIDKey:257,kCGSessionLoginDoneKey:true,
    kCGSSessionUserIDKey:501,kSCSecuritySessionID:100008,CGSSessionUniqueSessionUUID:'A'};
  const dormant={...active,kCGSSessionOnConsoleKey:false,kCGSSessionUserIDKey:502};
  const user=macConsole([dormant,active]);
  assert.equal(user.login,true);
  assert.equal(user.locked,false);
  assert.equal(user.uid,501);
  assert.equal(macConsole([{...active,CGSSessionScreenIsLocked:true}]).locked,true);
  assert.throws(()=>macConsole([active,active]),/desktop_login_required/);
  const f=service({session:async()=>macConsole([active])});
  const s=await f.open();
  active.CGSSessionUniqueSessionUUID='B';
  assert.equal(await s.current(),false);
  await s.release();
});

test('macOS: pre-dispatch refusals, partial effects, and failed screenshots stay distinct across MCP envelopes',async()=>{
  const f=service(),s=await f.open();
  const action=(name,result)=>s.call(name,{element_token:'t:1'},async()=>result);
  const refusal=await action('click',{isError:true,structuredContent:{
    status:'refused',refusal:{code:'stale_element_token'}}});
  assert.deepEqual([refusal.error,refusal.code,refusal.effect],[true,'stale_element_token','refused']);
  const partial=await action('bring_to_front',{isError:true,structuredContent:{status:'partial'}});
  assert.equal(partial.error,true);assert.notEqual(partial.effect,'refused');
  for(const committed of ['not_committed','unproven']){
    const r=await action('set_value',{structuredContent:{committed,effect:'unverifiable'}});
    assert.equal(r.error,true);assert.notEqual(r.effect,'refused');
  }
  const error=await s.call('get_window_state',{pid:18,window_id:2,include_screenshot:true},async()=>({
    content:[{type:'text',text:JSON.stringify({pid:18,window_id:2,capture_id:'invalid',screenshot_frame_valid:false})},
      {type:'image',mimeType:'image/png',data:'invalid'}]}));
  assert.equal(error.pid,18);
  for(const key of ['image','capture_id','content','structuredContent'])assert.equal(error[key],undefined);
  let sends=0;
  for(const reject of [{scope:'desktop'},{locked_input:true}]){
    await assert.rejects(s.call('click',reject,async()=>{sends++;return {}; }),/unsupported_target/);
  }
  assert.equal(sends,0);
  await s.release();
});

test('macOS: abort and revoked accessibility retire one private daemon, with no replay on re-grant',async()=>{
  const a=service(),ac=new AbortController();
  const s=await a.open({signal:ac.signal});
  ac.abort();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(a.exits(),1);
  assert.equal(await s.release(),true);
  assert.equal(a.exits(),1);
  const b=service(),t=await b.open();
  b.perms.accessibility=false;
  const send=async()=>assert.fail('never send to a revoked session');
  await assert.rejects(t.call('list_windows',{},send),/mac_accessibility_required/);
  b.perms.accessibility=true;
  assert.equal(await t.current(),false);
  assert.equal(await t.release(),true);
  assert.equal(b.exits(),1);
});

test('macOS: through the MCP proxy, a sharing overlay is not an app, a native text field is verified by independent AX reread',async t=>{
  const {openDriver}=await import('../device/driver.mjs');
  const {createDesktop}=await import('../device/desktop.mjs');
  const f=service(),session=await f.open();
  t.after(()=>session.release());
  const program=`
    import {createInterface} from 'node:readline';
    let value='old',reads=0;
    const target={pid:111,window_id:38};
    const w={...target,layer:0,on_current_space:true,is_on_screen:true,z_index:1,
      title:'One',app_name:'Writer',bounds:{x:0,y:0,width:200,height:80}};
    const overlay={...w,window_id:39,z_index:0,kind:'window_sharing_indicator'};
    const methods={
      list_apps:()=>({apps:[{pid:111,active:true}]}),
      list_windows:()=>({windows:[overlay,w]}),
      get_window_state:args=>{
        if(args.pid!==111||args.window_id!==38||args.include_screenshot)throw Error('wrong window');
        return {...target,elements:[{element_token:'view'+(++reads)+':1',element_index:1,role:'AXTextField',label:'Subject',value}]};
      },
      set_value:args=>{
        if(args.element_token!=='view2:1'||Object.keys(args).length!==2)throw Error('wrong lease or schema');
        value=args.value;
        return {committed:'committed'};
      },
      click:()=>({status:'refused'})
    };
    for await(const line of createInterface({input:process.stdin})){
      const m=JSON.parse(line);
      if(m.id===undefined)continue;
      const result=m.method==='initialize'?{serverInfo:{name:'cua-driver',version:'0.84.1'}}:
        m.method==='tools/list'?{tools:Object.keys(methods).map(name=>({name}))}:
        {structuredContent:methods[m.params.name](m.params.arguments)};
      console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
    }`;
  const client=await openDriver({...session,command:process.execPath,args:['--input-type=module','-e',program]});
  t.after(()=>client.close());
  const desktop=createDesktop({...session,call:client.call,platform:'macos',mode:'background'});
  const v=await desktop.inspect({window:'Writer'});
  assert.equal(v.status,'observed');
  assert.equal(v.focused,true);
  assert.equal(v.access,'view');
  assert.equal(v.controls[0].value,'old');
  const c=await desktop.inspect({window:v.windowId,requestControl:true});
  const op={base:c.view,steps:[{op:'set',ref:c.controls[0].id,value:'测试 41'}]};
  assert.equal((await desktop.run(op)).effect,'value_readback');
  assert.equal((await desktop.run(op)).dispatch,'not_sent');
  assert.equal((await desktop.inspect({window:v.windowId})).controls[0].value,'测试 41');
});

test('exact crop rebuilds RGBA sub, up, average and Paeth predictors and rejects even out-of-region invalid scanlines',async()=>{
  const {deflateSync,inflateSync,crc32}=await import('node:zlib');
  const {cropPng}=await import('../device/png.mjs');
  const chunk=(id,bytes)=>{
    const packet=Buffer.alloc(12+bytes.length);
    packet.writeUInt32BE(bytes.length,0);
    packet.write(id,4);
    bytes.copy(packet,8);
    packet.writeUInt32BE(crc32(packet.subarray(4,-4)),packet.length-4);
    return packet;
  };
  const row=(filter,...colors)=>[filter,...colors.flatMap(n=>[n,n,n,n])];
  const head=Buffer.from('00000003000000050806000000','hex');
  const sample=filter=>{
    const body=Buffer.from([...row(0,10,20,30),...row(1,12,10,10),...row(2,2,2,2),...row(3,9,6,6),...row(filter,2,2,2)]);
    const packet=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),chunk('IDAT',deflateSync(body)),chunk('IEND',Buffer.alloc(0))]);
    return {mimeType:'image/png',data:packet.toString('base64')};
  };
  const shot=cropPng(sample(4),{x:1,y:1,width:2,height:4});
  const bytes=Buffer.from(shot.data,'base64'),ix=bytes.indexOf('IDAT');
  assert.deepEqual([...inflateSync(bytes.subarray(ix+4,ix+4+bytes.readUInt32BE(ix-4)))],
    [...row(0,22,32),...row(0,24,34),...row(0,26,36),...row(0,28,38)]);
  assert.throws(()=>cropPng(sample(7),{x:1,y:2,width:1,height:1}),/invalid_image/);
});

test('a contradictory lock signal cannot admit the seat, and permission loss cannot be hidden by a previous valid frame',async()=>{
  const {macConsole}=await import('../device/mac.mjs');
  const active={kCGSSessionOnConsoleKey:true,kCGSSessionIDKey:100,kCGSessionLoginDoneKey:true,
    kCGSSessionUserIDKey:501,CGSSessionScreenIsLocked:false,kCGSSessionScreenIsLockedKey:true};
  assert.equal(macConsole([active]).locked,true);
  const f=service(),s=await f.open();
  const read=body=>s.call('get_window_state',{pid:18,window_id:7,include_screenshot:true},async()=>({
    structuredContent:{pid:18,window_id:7,capture_id:'c1',...body},
    content:[{type:'image',data:'pixels',mimeType:'image/png'}]}));
  const accepted=await read({screenshot_frame_valid:true});
  assert.equal(accepted.capture_id,'c1');
  assert.equal(accepted.image.data,'pixels');
  const unbound=await read({});
  assert.equal(unbound.capture_id,undefined);
  f.perms.screen_recording=false;
  const denied=await read({screenshot_frame_valid:true});
  assert.equal(denied.image,undefined);
  assert.equal(denied.capture_id,undefined);
  await s.release();
});
test('Mac uses the top ordinary on-screen window even when the roster has no sort order',async()=>{
 const f=service(),s=await f.open();
 const target={pid:19,window_id:81},row={...target,layer:0,is_on_screen:true,z_index:7};
 const windows=[{...row,z_index:2,window_id:46},row,{...row,z_index:1,pid:57}];
 await s.call('list_windows',{},async name=>name==='list_apps'?{apps:[{pid:19,active:true}]}:{windows});
 assert.equal(await s.focus(target),true);
 windows[0].z_index=7;assert.equal(await s.focus(target),false);
 windows[0].z_index=8;assert.equal(await s.focus(target),false);
 await s.release();
});
test('a confirmed Mac action with unproven commit must be eligible for independent readback',async()=>{
 const f=service(),s=await f.open();
 const r=await s.call('set_value',{element_token:'t'},async()=>({structuredContent:{effect:'confirmed',committed:'unproven'}}));
 assert.equal(r.error,undefined);
 assert.equal(r.committed,'unproven');
 await s.release();
});
test('Mac revocation of screen recording blocks a pixel action before dispatch, without suppressing controls',async()=>{
 const f=service(),s=await f.open();
 f.perms.screen_recording=false;
 for(const name of ['drag','click']){
  const r=await s.call(name,{capture_id:'f'},async()=>assert.fail('no pixels after revocation'));
  assert.equal(r.effect,'refused');
 }
 await s.release();
});
