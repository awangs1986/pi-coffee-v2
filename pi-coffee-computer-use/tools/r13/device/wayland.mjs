// Linux compositor preparation. No input, shell commands, fallback display or
// global settings. The caller binds env to one trusted active session.
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {copyFile,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises'
import {join,dirname,resolve,relative,isAbsolute} from 'node:path'
import {userInfo} from 'node:os'

const exec=promisify(execFile)
const hash=data=>createHash('sha256').update(data).digest('hex')
const uuid='winrects@cua'
const pinned={
  'metadata.json':'6714ce491a37d8762511ff2c56fb21ec3948b83a03f211e5356574c85aacbfde',
  'extension.js':'c4d8fd0abbbf9590b8407c5e9269cdac39e73c4dd1d26860e60e79947bfdc78c'
}
async function run(binary,args,env,signal,timeout=6000,maxBuffer=1<<20){
  signal?.throwIfAborted()
  const r=await exec(binary,args,{signal,timeout,env:{...env,LC_ALL:'C',PATH:'/usr/bin:/bin'},maxBuffer})
  return r.stdout.trim()
}
function dataHome(env){return env.XDG_DATA_HOME||join(env.HOME,'.local/share')}
function inside(base,path){
  const r=relative(base,path)
  return isAbsolute(path)&&!isAbsolute(r)&&r!=='..'&&!r.startsWith('../')
}
async function privateProfile(root,env){
  if(!root||!env.HOME||!isAbsolute(root)||env.HOME===userInfo().homedir||
    !inside(root,env.HOME)||![dataHome(env),env.XDG_CONFIG_HOME,env.XDG_CACHE_HOME,env.XDG_RUNTIME_DIR]
       .filter(Boolean).every(p=>inside(root,p)))throw Error('isolated_profile_required')
  const stat=await lstat(env.HOME)
  if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077)||
    await realpath(env.HOME)!==resolve(env.HOME))throw Error('isolated_profile_required')
}
async function compatibleGnome(env,signal){
  const version=await run('/usr/bin/gnome-shell',['--version'],env,signal)
  const major=Number(version.match(/GNOME Shell (\d+)/)?.[1])
  return major>=45&&major<=49
}
async function pinnedFile(path,digest,code){
  const stat=await lstat(path)
  if(!stat.isFile()||stat.size>4*1024*1024)throw Error(code)
  const data=await readFile(path)
  if(hash(data)!==digest)throw Error(code)
  return data
}
async function stageWinRects(driver,env){
  const target=join(dataHome(env),'gnome-shell','extensions',uuid)
  const stat=await lstat(target).catch(e=>{if(e.code!=='ENOENT')throw e})
  if(stat){
    if(!stat.isDirectory())throw Error('winrects_conflict')
    for(const [name,digest] of Object.entries(pinned))
      await pinnedFile(join(target,name),digest,'winrects_conflict').catch(()=>{throw Error('winrects_conflict')})
    return
  }
  const source=join(dirname(await realpath(driver)),'wayland-helper',uuid)
  await mkdir(dirname(target),{recursive:true,mode:0o700})
  const temp=await mkdtemp(join(dirname(target),'.winrects-'))
  try{
    for(const [name,digest] of Object.entries(pinned)){
      const bytes=await pinnedFile(join(source,name),digest,'winrects_digest')
      await writeFile(join(temp,name),bytes,{flag:'wx',mode:0o600})
    }
    await rename(temp,target)
  }finally{await rm(temp,{recursive:true,force:true})}
}
async function setupGnome(driver,env,signal,bus,policy){
  const missing=state=>lease(env,'gnome',state,signal)
  try{
    const proof=await bus.identify().catch(()=>null)
    if(proof&&proof.version>=9&&proof.version<=13)
      return bindHelper(missing('winrects_ready'),bus,proof)
    if(proof)return missing('winrects_incompatible')
    if(policy.allowWinRects!==true)return missing('winrects_unavailable')
    if(!await compatibleGnome(env,signal))return missing('winrects_incompatible')
    if(!env.HOME||!isAbsolute(env.HOME)||!isAbsolute(dataHome(env))||!env.DBUS_SESSION_BUS_ADDRESS)
      return missing('winrects_user_session_required')
    const setting=key=>run('/usr/bin/gsettings',['get','org.gnome.shell',key],env,signal)
    if(await setting('disable-user-extensions')!=='false'||(await setting('disabled-extensions')).includes(uuid))
      return missing('winrects_disabled')
    signal?.throwIfAborted()
    await stageWinRects(driver,env)
    // GNOME may index a newly installed extension only at the next login.
    // Do not restart Shell, force-enable user extensions, or replace a
    // different installed copy. A successful CLI call is not a live grant.
    await run('/usr/bin/gnome-extensions',['enable',uuid],env,signal).catch(()=>{})
    signal?.throwIfAborted()
    const loaded=await bus.identify().catch(()=>null)
    if(loaded&&loaded.version>=9&&loaded.version<=13)
      return bindHelper(missing('winrects_ready'),bus,loaded)
    return missing('winrects_login_required')
  }catch(e){
    signal?.throwIfAborted()
    return missing(['winrects_conflict','winrects_digest'].includes(e.message)?e.message:'winrects_unavailable')
  }
}
// Only use at creation of a private session. This schema never applies to
// the user's normal profile and does not require a Shell restart.
export async function prepareNestedWayland({driver,root,env,desktop,signal,policy={}}){
  signal?.throwIfAborted()
  await privateProfile(root,env)
  if(desktop==='kde'){
    if(policy.allowKwinCapture!==true)return {env:{...env},state:'kwin_not_authorized'}
    // KService builds its cache from the named Applications menu. An empty
    // XDG_CONFIG_DIRS hides even the authorized Cua desktop file on Debian.
    const menus=await mkdtemp(join(root,'coffee-plasma-'))
    await mkdir(join(menus,'menus'),{mode:0o700})
    await copyFile('/etc/xdg/menus/plasma-applications.menu',join(menus,'menus/plasma-applications.menu'))
    const kde={...env,XDG_CURRENT_DESKTOP:'KDE',XDG_SESSION_DESKTOP:'plasma',
      XDG_MENU_PREFIX:'plasma-',XDG_CONFIG_DIRS:menus}
    if(policy.kwinHelper){
      const {path,sha256}=policy.kwinHelper
      const blob=await pinnedFile(path,sha256,'kwin_helper_digest')
      const plugins=await mkdtemp(join(root,'coffee-kwin-'))
      const effects=join(plugins,'kwin','effects','plugins')
      await mkdir(effects,{recursive:true,mode:0o700})
      await writeFile(join(effects,'cua_kwin_target_helper.so'),blob,{mode:0o500,flag:'wx'})
      const dir=env.XDG_CONFIG_HOME||join(env.HOME,'.config')
      await mkdir(dir,{recursive:true,mode:0o700})
      await writeFile(join(dir,'kwinrc'),'[Plugins]\ncua_kwin_target_helperEnabled=true\n',{mode:0o600,flag:'wx'})
      kde.QT_PLUGIN_PATH=plugins
      kde.PI_COFFEE_PRIVATE_CONTROLLER=String(process.pid)
    }
    // Start the official switch with only this private HOME. No compositor
    // exists yet; do not let configuration contact the live user's bus.
    const isolated={HOME:env.HOME,XDG_CONFIG_HOME:env.XDG_CONFIG_HOME,
      XDG_CONFIG_DIRS:kde.XDG_CONFIG_DIRS,XDG_MENU_PREFIX:kde.XDG_MENU_PREFIX,XDG_CURRENT_DESKTOP:'KDE',
      XDG_CACHE_HOME:env.XDG_CACHE_HOME,XDG_DATA_HOME:dataHome(env),
      XDG_RUNTIME_DIR:env.XDG_RUNTIME_DIR,QT_QPA_PLATFORM:'offscreen',
      DBUS_SESSION_BUS_ADDRESS:'unix:path='+join(root,'unconnected-bus')}
    await run(driver,['kwin-capture','on'],isolated,signal,14000)
    return {env:kde,state:'kwin_staged'}
  }
  if(desktop==='gnome'){
    if(!await compatibleGnome(env,signal))throw Error('winrects_incompatible')
    await stageWinRects(driver,env)
    const dest=await mkdtemp(join(root,'coffee-schemas-'))
    const source='/usr/share/glib-2.0/schemas'
    for(const name of await readdir(source)){
      if(name.endsWith('.xml'))await copyFile(join(source,name),join(dest,name))
    }
    await writeFile(join(dest,'99-coffee.gschema.override'),"[org.gnome.shell]\nenabled-extensions=['winrects@cua']\n",{flag:'wx',mode:0o600})
    await run('/usr/bin/glib-compile-schemas',[dest],env,signal)
    return {env:{...env,GSETTINGS_SCHEMA_DIR:dest,GSETTINGS_BACKEND:'memory'},state:'winrects_staged'}
  }
  throw Error('wayland_desktop_unsupported')
}
// The caller cannot select a bus name or command. Use the same pinned unique
// D-Bus owner throughout the turn, including the final focus read.
function compositorBus(desktop,env,signal,driver){
  const kde=desktop==='kde'
  const name=kde?'org.cua.KWinTarget':'org.cua.WinRects'
  const path=kde?'/org/cua/KWinTarget':'/org/cua/WinRects'
  const address=env.DBUS_SESSION_BUS_ADDRESS
  async function call(to,object,iface,method,args=[]){
    if(!/^unix:(path=\/|abstract=)/.test(address)||address.includes(';'))throw Error('desktop_session_bus_missing')
    const raw=await run('/usr/bin/busctl',['--address='+address,'--json=short','--timeout=2s','call',
      to,object,iface,method,...args],env,signal,2900,method==='CoffeeWindowPng'?12<<20:1<<20)
    const {data}=JSON.parse(raw)
    if(!Array.isArray(data)||data.length!==1)throw Error('desktop_helper_reply')
    return data[0]
  }
  const broker=(method,arg)=>call('org.freedesktop.DBus','/org/freedesktop/DBus','org.freedesktop.DBus',method,['s',arg])
  const owner=()=>broker('GetNameOwner',name)
  return {
    owner,
    async kwinEnabled(){
      const value=await run(driver,['kwin-capture','status'],env,signal)
      return /^kwin window capture: on$/m.test(value)&&!/^kept off:/m.test(value)&&
        /^desktop entry: \/[^\n]+\/ai\.cua\.driver\.desktop$/m.test(value)
    },
    async identify(){
      const id=await owner()
      if(!/^:\d+\.\d+$/.test(id))return
      const [uid,pid]=await Promise.all([broker('GetConnectionUnixUser',id),broker('GetConnectionUnixProcessID',id)])
      if(uid!==process.getuid()||!Number.isSafeInteger(pid)||pid<=1)return
      const binary=kde?'/usr/bin/kwin_wayland':'/usr/bin/gnome-shell'
      if(await realpath('/proc/'+pid+'/exe')!==await realpath(binary))return
      if(kde&&await broker('GetNameOwner','org.kde.KWin')!==id)return
      const version=await call(id,path,name,'GetVersion')
      if(await owner()!==id)return
      return {owner:id,pid,version}
    },
    async rows(id){
      return JSON.parse(await call(id,path,name,kde?'GetWindows':'GetRects'))
    },
    async focus(uuid,id){
      return JSON.parse(await call(id,path,name,'GetFocus',['s',uuid]))
    },
    async frame(uuid,pid,id){
      return call(id,path,name,'CoffeeWindowPng',['su',uuid,String(pid)])
    }
  }
}
function lease(env,desktop,state,signal){
  let closed=false
  return {env,desktop,state,geometry:false,inputGate:false,
    async resolveWindow(){return null},async focus(){return false},
    async current(){return !closed&&!signal?.aborted},
    async release(){closed=true;return true}}
}
function bindHelper(result,bus,proof){
  const valid=result.current
  result.geometry=true
  const kde=result.desktop==='kde'
  result.inputGate=kde&&proof.version===2
  result.current=async()=>{
    if(!await valid())return false
    try{
      const owner=bus.owner instanceof Function?await bus.owner():(await bus.identify())?.owner
      if(owner===proof.owner)return await valid()
    }catch{}
    await result.release()
    return false
  }
  result.resolveWindow=async({pid,window_id},call)=>{
    if(!Number.isSafeInteger(pid)||pid<=0||!Number.isSafeInteger(window_id)||window_id<=0||!await result.current())return null
    const all=await bus.rows(proof.owner)
    if(!Array.isArray(all))return null
    let rows=all.filter(r=>r.pid===pid)
    if(kde&&window_id>=0xe0000000&&window_id<0xf0000000){
      // Cua assigns a separate range to UUIDs discovered through Plasma
      // management. These numbers are not KWin helper tokens. A placement
      // is usable only if BOTH live inventories are unambiguous.
      if(!call)return null
      const roster=await call('list_windows',{pid})
      if(roster.code||!Array.isArray(roster.windows))return null
      const ids=roster.windows.filter(w=>w.pid===pid&&w.window_id===window_id)
      if(ids.length!==1||ids[0].is_on_screen!==true)return null
      const b=ids[0].bounds
      const exact=r=>r.x===b?.x&&r.y===b?.y&&r.w===b?.width&&r.h===b?.height
      rows=rows.filter(exact)
      if(roster.windows.filter(w=>w.pid===pid&&w.bounds?.x===b?.x&&w.bounds?.y===b?.y&&
        w.bounds?.width===b?.width&&w.bounds?.height===b?.height).length!==1)return null
    }else if(kde){
      rows=rows.filter(r=>r.token===window_id)
    }else{
      rows=rows.filter(r=>Math.max(1,r.id)===window_id)
    }
    if(rows.length!==1||!await result.current())return null
    const row=rows[0]
    if(row.minimized||row.visible===false||![row.x,row.y,row.w,row.h].every(Number.isFinite)||row.w<=0||row.h<=0)return null
    const bounds={x:row.x,y:row.y,width:row.w,height:row.h}
    if(!kde)return {pid,window_id,bounds,focused:row.focused===true}
    if(!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.uuid))return null
    // Only UUIDs assigned by Plasma management participate in Cua's gate.
    const focus=result.inputGate&&window_id>=0xe0000000&&window_id<0xf0000000&&await bus.focus(row.uuid,proof.owner)
    if(!await result.current())return null
    return {pid,window_id,bounds,uuid:row.uuid,
      focused:row.active===true&&focus?.known===true&&focus.active===true&&focus.keyboard===true}
  }
  result.focus=async(target,call)=>{
    try{return (await result.resolveWindow(target,call))?.focused===true}catch{return false}
  }
  return result
}
function desktopOf(env){
  const session=[env.XDG_CURRENT_DESKTOP,env.XDG_SESSION_DESKTOP,env.DESKTOP_SESSION].join(':').toLowerCase().split(/[:;,]/)
  if(session.includes('gnome'))return 'gnome'
  if(session.includes('kde')||session.includes('plasma'))return 'kde'
  return 'other'
}
function withPrivateFrames(binding,bus,proof){
  binding.fallbackCapture=async(target,call)=>{
    try{
      const id=target.window_id
      if(!(id>=0xe0000000&&id<0xf0000000)||!await bus.kwinEnabled())return null
      const first=await binding.resolveWindow(target,call)
      if(!first||!await binding.current())return null
      const data=await bus.frame(first.uuid,target.pid,proof.owner)
      if(typeof data!=='string'||!data||data.length>11<<20)return null
      const header=Buffer.from(data.slice(0,36),'base64')
      if(header.length<24||header.toString('hex',0,16)!=='89504e470d0a1a0a0000000d49484452')return null
      const width=header.readUInt32BE(16),height=header.readUInt32BE(20)
      if(width!==first.bounds.width||height!==first.bounds.height||width*height>6000000)return null
      const last=await binding.resolveWindow(target,call)
      if(last?.uuid!==first.uuid||JSON.stringify(last.bounds)!==JSON.stringify(first.bounds)||
        !await bus.kwinEnabled()||!await binding.current())return null
      return {data,mimeType:'image/png',width,height,source:'kwin_software_window'}
    }catch{return null}
  }
  return binding
}
export async function prepareWayland({env,signal,driver,policy={},bus,compositorPid}){
  signal?.throwIfAborted()
  const desktop=desktopOf(env)
  env={...env}
  if(env.XDG_SESSION_TYPE==='x11'||(!env.WAYLAND_DISPLAY&&env.XDG_SESSION_TYPE!=='wayland')){
    delete env.CUA_DRIVER_RS_ENABLE_WAYLAND
    delete env.WAYLAND_DISPLAY
    return lease(env,desktop,'not_wayland',signal)
  }
  if(!env.WAYLAND_DISPLAY)throw Error('wayland_socket_missing')
  env.CUA_DRIVER_RS_ENABLE_WAYLAND='1'
  delete env.DISPLAY
  bus??=compositorBus(desktop,env,signal,driver)
  if(desktop==='gnome')return setupGnome(driver,env,signal,bus,policy)
  if(desktop==='kde'){
    if(policy.allowKwinCapture!==true||!await bus.kwinEnabled().catch(()=>false))
      return lease(env,desktop,'kwin_not_authorized',signal)
    const proof=await bus.identify().catch(()=>null)
    if(proof&&[1,2].includes(proof.version)){
      const state=proof.version===2?'kwin_input_gate':'kwin_capture_only'
      const binding=bindHelper(lease(env,desktop,state,signal),bus,proof)
      if(policy.display==='virtual'&&policy.allowVirtual===true&&policy.kwinHelper&&
        proof.version===2&&Number.isSafeInteger(compositorPid)&&proof.pid===compositorPid)
        return withPrivateFrames(binding,bus,proof)
      return binding
    }
    // Window management + ScreenShot2 is independent of the v2 input
    // gate. Cua still has to produce the actual window-specific frame.
    return lease(env,desktop,'kwin_capture_candidate',signal)
  }
  return lease(env,desktop,'wayland_semantic',signal)
}
