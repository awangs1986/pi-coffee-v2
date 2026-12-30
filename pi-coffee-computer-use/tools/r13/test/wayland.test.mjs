import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,writeFile,mkdir,rm,access} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import * as api from '../device/wayland.mjs'

const privateHome=async t=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-r13-wl-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const env={HOME:root,XDG_DATA_HOME:join(root,'data'),XDG_RUNTIME_DIR:join(root,'runtime'),XDG_CONFIG_HOME:join(root,'config'),XDG_CACHE_HOME:join(root,'cache'),PATH:'/usr/bin:/bin',DBUS_SESSION_BUS_ADDRESS:'unix:path='+join(root,'absent')}
  return {env,root}
}
test('X11 stays X11 and has no Wayland or desktop-specific side effects',async t=>{
  const {env,root}=await privateHome(t)
  const runtime=await api.prepareWayland({root,env:{...env,DISPLAY:':251',XDG_CURRENT_DESKTOP:'GNOME',XDG_SESSION_TYPE:'x11'}})
  assert.equal(runtime.state,'not_wayland')
  assert.equal(runtime.env.CUA_DRIVER_RS_ENABLE_WAYLAND,undefined)
  assert.equal(await runtime.current(),true)
  assert.equal(await runtime.release(),true)
  assert.equal(await runtime.current(),false)
  await assert.rejects(access(env.XDG_DATA_HOME))
})

test('native Wayland keeps AX available with no helper; Xwayland is never used silently',async t=>{
  const {env,root}=await privateHome(t)
  const active={...env,XDG_SESSION_TYPE:'wayland',WAYLAND_DISPLAY:'wayland-lab',DISPLAY:':251',XDG_CURRENT_DESKTOP:'ubuntu:GNOME'}
  const g=await api.prepareWayland({root,env:active})
  assert.equal(g.desktop,'gnome')
  assert.equal(g.env.CUA_DRIVER_RS_ENABLE_WAYLAND,'1')
  assert.equal(g.env.DISPLAY,undefined)
  assert.equal(g.geometry,false)
  assert.equal(g.inputGate,false)
  assert.equal(g.state,'winrects_unavailable')
  assert.equal(active.DISPLAY,':251')
  const k=await api.prepareWayland({root,env:{...active,XDG_CURRENT_DESKTOP:'KDE'}})
  assert.equal(k.desktop,'kde')
  assert.equal(k.state,'kwin_not_authorized')
  assert.equal(k.env.DISPLAY,undefined)
  await assert.rejects(access(env.XDG_DATA_HOME))
  await assert.rejects(api.prepareWayland({env:{...active,WAYLAND_DISPLAY:''}}),/wayland_socket_missing/)
})

const driver=process.env.COFFEE_CUA_DRIVER||process.env.CUA
test('the 0.84.1 WinRects payload can be staged in an isolated session before Shell starts',{skip:!driver},async t=>{
  const {root,env}=await privateHome(t)
  const ctx=await api.prepareNestedWayland({driver,root,env,desktop:'gnome'})
  assert.equal(ctx.state,'winrects_staged')
  const dest=join(env.XDG_DATA_HOME,'gnome-shell','extensions','winrects@cua')
  const meta=JSON.parse(await readFile(join(dest,'metadata.json'),'utf8'))
  assert.equal(meta.version,13)
  const {stdout}=await promisify(execFile)('/usr/bin/gsettings',['get','org.gnome.shell','enabled-extensions'],{env:ctx.env})
  assert.match(stdout,/winrects@cua/)
  assert.equal(ctx.env.GSETTINGS_BACKEND,'memory')
  assert.equal(env.GSETTINGS_SCHEMA_DIR,undefined)
  assert.equal((await api.prepareNestedWayland({driver,root,env,desktop:'gnome'})).state,'winrects_staged')
  await writeFile(join(dest,'extension.js'),'operator-installed')
  await assert.rejects(api.prepareNestedWayland({driver,root,env,desktop:'gnome'}),/winrects_conflict/)
  assert.equal(await readFile(join(dest,'extension.js'),'utf8'),'operator-installed')
})

const helper=process.env.COFFEE_KWIN_HELPER||process.env.PC_KWIN_TEST_HELPER
const kwinHelper=helper&&{path:helper,sha256:process.env.COFFEE_KWIN_DIGEST||process.env.PC_KWIN_TEST_SHA256}
test('KWin staging binds the official executable and the matching optional effect to one sandbox',{skip:!driver||!kwinHelper},async t=>{
  const {env,root}=await privateHome(t)
  const opts={env,root,driver,desktop:'kde'}
  const denied=await api.prepareNestedWayland(opts)
  assert.equal(denied.state,'kwin_not_authorized')
  await assert.rejects(access(env.XDG_DATA_HOME))
  await assert.rejects(api.prepareNestedWayland({...opts,policy:{allowKwinCapture:true,kwinHelper:{...kwinHelper,sha256:'0'.repeat(64)}}}),/kwin_helper_digest/)
  const {env:ready,state}=await api.prepareNestedWayland({...opts,policy:{allowKwinCapture:true,kwinHelper}})
  assert.equal(state,'kwin_staged')
  const entry=await readFile(join(ready.XDG_DATA_HOME,'applications','ai.cua.driver.desktop'),'utf8')
  assert.ok(entry.includes(driver))
  assert.ok(entry.includes('org.kde.KWin.ScreenShot2'))
  assert.equal((await readFile(join(ready.HOME,'.cua-driver','kwin-window-capture'),'utf8')).trim(),'on')
  assert.match(await readFile(join(ready.XDG_CONFIG_HOME,'kwinrc'),'utf8'),/cua_kwin_target_helperEnabled=true/)
  assert.ok(ready.QT_PLUGIN_PATH.startsWith(root+'/'))
  assert.ok(!ready.KWIN_SCREENSHOT_NO_PERMISSION_CHECKS)
  assert.ok(!ready.KWIN_WAYLAND_NO_PERMISSION_CHECKS)
  assert.equal(ready.XDG_MENU_PREFIX,'plasma-')
  await access(join(ready.XDG_CONFIG_DIRS,'menus/plasma-applications.menu'))
})

function compositor(desktop,windows){
  const kde=desktop==='kde'
  const bus={owner:':1.234',version:kde?2:13,windows,
    identify:async()=>({owner:bus.owner,pid:625,version:bus.version}),
    rows:async()=>bus.windows,
    focus:async uuid=>({known:bus.windows.some(w=>w.uuid===uuid),keyboard:bus.keyboard??true,active:bus.active??true})}
  return bus
}
const window={is_on_screen:true,pid:11,window_id:43,title:'Editor',bounds:{x:4,y:6,width:400,height:300}}
const row={pid:11,id:43,focused:true,minimized:false,visible:true,x:4,y:6,w:400,h:300}
test('GNOME binds only the exact Shell window and retires handles on compositor replacement',async t=>{
  const {root,env}=await privateHome(t)
  const bus=compositor('gnome',[row,{...row,id:85,focused:false}])
  const d=await api.prepareWayland({root,env:{...env,WAYLAND_DISPLAY:'wl',XDG_CURRENT_DESKTOP:'GNOME'},bus})
  assert.equal(d.geometry,true)
  assert.equal(await d.focus(window),true)
  assert.equal(await d.focus({...window,pid:12}),false)
  assert.equal(await d.focus({...window,window_id:85}),false)
  bus.windows=[{...row,minimized:true}]
  assert.equal(await d.focus(window),false)
  bus.windows=[row,row]
  assert.equal(await d.focus(window),false)
  bus.owner=':1.345'
  assert.equal(await d.current(),false)
  bus.owner=':1.234'
  assert.equal(await d.current(),false)
  assert.equal(await d.focus(window),false)
})

test('KWin windows use the helper UUID under a verified focus gate, not titles or stale coordinates',async t=>{
  const {root,env}=await privateHome(t)
  const kw={...row,token:8,uuid:'00112233-4455-4466-8877-8899aabbccdd',active:true}
  const bus=compositor('kde',[kw])
  bus.kwinEnabled=async()=>true
  const options={env:{...env,XDG_CURRENT_DESKTOP:'KDE',WAYLAND_DISPLAY:'wayland-lab'},root,bus,policy:{allowKwinCapture:true}}
  const d=await api.prepareWayland(options)
  assert.equal(d.inputGate,true)
  const target={pid:11,window_id:0xe0000002}
  const second=async()=>({windows:[{...window,...target}]})
  assert.equal(await d.focus(target,second),true)
  assert.equal(await d.focus(target,async()=>({windows:[{...window,...target,bounds:{...window.bounds,x:11}}]})),false)
  // Cua's helper-only tokens cannot enter the libei gate.
  assert.equal(await d.focus({...target,window_id:8}),false)
  assert.equal(await d.focus({...target,window_id:77},second),false)
  bus.keyboard=false
  assert.equal(await d.focus(target,second),false)
  bus.keyboard=true
  bus.windows=[kw,{...kw,token:23,uuid:'aabbccdd-0000-0000-0000-001122334455'}]
  assert.equal(await d.focus(target,second),false)
  bus.version=1
  const discovery=await api.prepareWayland(options)
  assert.equal(discovery.inputGate,false)
  assert.equal(await discovery.focus({...target,window_id:8}),false)
  bus.kwinEnabled=async()=>false
  const denied=await api.prepareWayland(options)
  assert.equal(denied.geometry,false)
  assert.equal(denied.inputGate,false)
})

test('authorized GNOME startup stages only the pinned extension, respects disablement and reports the login boundary',{skip:!driver},async t=>{
  const {env,root}=await privateHome(t)
  const bus={identify:async()=>null}
  const options={root,driver,env:{...env,WAYLAND_DISPLAY:'wl',XDG_CURRENT_DESKTOP:'gnome',GSETTINGS_BACKEND:'memory'},bus}
  const path=join(env.XDG_DATA_HOME,'gnome-shell/extensions/winrects@cua/metadata.json')
  const first=await api.prepareWayland(options)
  assert.equal(first.state,'winrects_unavailable')
  await assert.rejects(access(path))
  const staged=await api.prepareWayland({...options,policy:{allowWinRects:true}})
  assert.equal(staged.state,'winrects_login_required')
  assert.equal(JSON.parse(await readFile(path)).version,13)
  assert.equal(staged.geometry,false)
  const conflict=await writeFile(path,'foreign-helper')
  const blocked=await api.prepareWayland({...options,policy:{allowWinRects:true}})
  assert.equal(blocked.state,'winrects_conflict')
  assert.equal(await readFile(path,'utf8'),'foreign-helper')
})

test('software capture is restricted to a matching private KWin, an exact live surface and an active grant',async t=>{
  const {root,env}=await privateHome(t)
  const kw={...row,token:8,uuid:'00112233-4455-4466-8877-8899aabbccdd',active:true}
  const bus=compositor('kde',[kw])
  bus.kwinEnabled=async()=>true
  const policy={allowKwinCapture:true,allowVirtual:true,display:'virtual',kwinHelper:{path:'/private/kwin',sha256:'a'.repeat(64)}}
  const options={env:{...env,XDG_CURRENT_DESKTOP:'KDE',WAYLAND_DISPLAY:'wl'},root,bus,policy,compositorPid:625}
  assert.equal((await api.prepareWayland({...options,compositorPid:23})).fallbackCapture,undefined)
  assert.equal((await api.prepareWayland({...options,policy:{...policy,display:'original'}})).fallbackCapture,undefined)
  const d=await api.prepareWayland(options)
  assert.equal(typeof d.fallbackCapture,'function')
  let calls=0
  const target={pid:11,window_id:0xe0000002}
  const second=async()=>({windows:[{...window,...target}]})
  const frame=Buffer.alloc(26)
  frame.write('89504e470d0a1a0a0000000d49484452',0,'hex')
  frame.writeUInt32BE(kw.w,16)
  frame.writeUInt32BE(kw.h,20)
  bus.frame=async(uuid,pid,id)=>{
    assert.equal(uuid,kw.uuid)
    assert.equal(pid,11)
    assert.equal(id,bus.owner)
    calls++
    return frame.toString('base64')
  }
  assert.equal(await d.fallbackCapture({...target,pid:18},second),null)
  assert.equal(await d.fallbackCapture({...target,window_id:8},second),null)
  assert.equal(calls,0)
  assert.equal((await d.fallbackCapture(target,second)).width,kw.w)
  assert.equal(calls,1)
  frame.writeUInt32BE(kw.w+2,16)
  assert.equal(await d.fallbackCapture(target,second),null)
  frame.writeUInt32BE(kw.w,16)
  bus.frame=async()=>{bus.windows=[];return frame.toString('base64')}
  assert.equal(await d.fallbackCapture(target,second),null)
  bus.windows=[kw]
  bus.kwinEnabled=async()=>false
  bus.frame=async()=>{throw Error('unexpected capture')}
  assert.equal(await d.fallbackCapture(target,second),null)
})
