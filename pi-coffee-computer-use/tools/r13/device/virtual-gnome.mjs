// Only the newly created nested GNOME and KDE displays. Cua reads and operates
// controls inside Wayland. Its one pointer target is the verified Xvfb stage.
// Never call private Mutter APIs or try a second route after dispatch.
import {randomUUID} from 'node:crypto'
import {lstat,readFile,realpath} from 'node:fs/promises'
import {openDriver} from './driver.mjs'
import {cropPng} from './png.mjs'
const requireState=(ok,reason='nested_target_changed')=>{if(!ok)throw Error(reason)}
const same=(a,b)=>['x','y','width','height'].every(k=>a?.[k]===b?.[k]&&Number.isSafeInteger(a?.[k]))
function dimensions(image,bounds){
 requireState(image?.mimeType==='image/png'&&typeof image.data==='string')
 const header=Buffer.from(image.data.slice(0,36),'base64')
 requireState(header.length>=24&&header.readUInt32BE(16)===bounds.width&&header.readUInt32BE(20)===bounds.height)
}
export function pointOnStage(target,outer,child,stage,{x,y}){
 const b=target?.bounds,s=outer?.bounds
 requireState(target?.focused===true&&same(b,b)&&same(s,s)&&s.x>=0&&s.y>=0&&s.x+s.width<=1366&&s.y+s.height<=850)
 dimensions(child,b)
 dimensions(stage,s)
 requireState([x,y].every(Number.isSafeInteger)&&x>=0&&y>=0&&x<b.width&&y<b.height&&
  b.x>=0&&b.y>=0&&b.x+b.width<=s.width&&b.y+b.height<=s.height)
 const left=Math.max(0,x-24),top=Math.max(0,y-24)
 const region={x:left,y:top,width:Math.min(b.width,x+25)-left,height:Math.min(b.height,y+25)-top}
 requireState(cropPng(child,region).data===cropPng(stage,{...region,x:b.x+left,y:b.y+top}).data,'nested_frame_changed')
 return {x:b.x+x,y:b.y+y}
}
async function attestation(seat){
 const {instance,outerDisplay,env,compositorPid:pid}=seat
 const display=/^:(\d{3,5})$/.exec(outerDisplay)
 requireState(/^coffee-task-[a-f0-9-]{36}\.service$/.test(instance)&&display&&Number(display[1])>=170&&
   Number.isSafeInteger(pid)&&pid>1&&env.WAYLAND_DISPLAY==='wayland-coffee'&&seat.type==='wayland'&&
   /^\/tmp\/pc-desk-[a-zA-Z0-9]+\/tmp$/.test(env.TMPDIR)&&env.XAUTHORITY?.startsWith(env.TMPDIR+'/')&&
   !env.XAUTHORITY.includes('..'),'nested_runtime_missing')
 const proc='/proc/'+pid
 const [binary,cgroup,root,socket,auth]=await Promise.all([
  realpath(proc+'/exe'),readFile(proc+'/cgroup','utf8'),lstat(proc),
  lstat('/tmp/.X11-unix/X'+display[1]),lstat(env.XAUTHORITY)])
 requireState(binary===await realpath(seat.desktop==='kde-wayland'?'/usr/bin/kwin_wayland':'/usr/bin/gnome-shell')&&cgroup.split('\n').some(s=>s.endsWith('/'+instance))&&
   root.uid===process.getuid()&&socket.isSocket()&&socket.uid===root.uid&&auth.isFile()&&auth.uid===root.uid&&
   !(auth.mode&0o077),'nested_runtime_untrusted')
 return [root.ino,socket.dev,socket.ino,auth.dev,auth.ino].join('/')
}
export async function nestedGnomePointer({client,seat,policy,driver,mode,signal,wayland,authorized}){
 const gnome=policy.desktop==='gnome-wayland'&&wayland?.desktop==='gnome'
 const kde=policy.desktop==='kde-wayland'&&wayland?.desktop==='kde'&&wayland.inputGate===true
 if(policy.display!=='virtual'||policy.allowVirtual!==true||mode!=='control'||!gnome&&!kde||
    seat.desktop!==policy.desktop||!wayland.geometry)return client
 let ended=false,closing,opening,observation
 const current=()=>!ended&&!signal?.aborted&&client.current()
 const valid=async()=>current()&&await seat.current()&&await wayland.current()&&(!authorized||await authorized())&&current()
 async function host(){
  const stamp=await attestation(seat)
  requireState(await valid())
  const env={...seat.env,XDG_SESSION_TYPE:'x11',GDK_BACKEND:'x11',QT_QPA_PLATFORM:'xcb',DISPLAY:seat.outerDisplay}
  delete env.WAYLAND_DISPLAY
  delete env.CUA_DRIVER_RS_ENABLE_WAYLAND
  const outer=await openDriver({command:driver,args:['mcp','--legacy-mcp'],env,signal})
  return {outer,stamp}
 }
 async function stage(outer){
  const r=await outer.call('list_windows',{})
  requireState(!r.code&&!r.error&&r.windows?.length===1)
  const w=r.windows[0]
  requireState(w.pid===seat.compositorPid&&w.is_on_screen===true&&Number.isSafeInteger(w.window_id)&&w.window_id>0)
  return w
 }
 async function prepare(args,seen){
  requireState(seen?.image&&seen.capture_id&&args.capture_id===seen.capture_id&&args.window_id===seen.window_id&&
    args.pid===seen.pid&&[1,2].includes(args.count)&&args.delivery_mode==='foreground','nested_frame_required')
  const {outer,stamp}=await (opening??=host())
  requireState(outer.current()&&await valid()&&stamp===await attestation(seat))
  const w=await stage(outer)
  const target=await wayland.resolveWindow(args,client.call)
  const identity={pid:w.pid,window_id:w.window_id}
  const shot=await outer.call('get_window_state',{...identity,include_accessibility_tree:false,
    include_screenshot:true,max_image_dimension:0,timeout_ms:3300})
  requireState(!shot.error&&!shot.code&&shot.window_id===w.window_id&&shot.pid===w.pid&&
    shot.coordinate_frame==='window'&&shot.capture_id&&shot.screenshot_frame_valid===true&&same(shot.window_bounds,w.bounds))
  const coords=pointOnStage(target,w,seen.image,shot.image,args)
  const fresh=await wayland.resolveWindow(args,client.call)
  const after=await stage(outer)
  requireState(fresh?.focused===true&&same(fresh.bounds,target.bounds)&&after.window_id===w.window_id&&
    same(w.bounds,after.bounds)&&stamp===await attestation(seat)&&await valid())
  return {outer,command:{...identity,...coords,capture_id:shot.capture_id,count:args.count,delivery_mode:'foreground'}}
 }
 async function call(name,args){
  if(name==='click'&&args.delivery_mode==='foreground'&&!args.element_token){
   const seen=observation
   observation=undefined
   let action
   try{action=await prepare(args,seen)}
   catch(e){return {error:true,effect:'none',code:/^nested_[a-z_]+$/.test(e.message)?e.message:'nested_input_unavailable'}}
   // A transport failure here has an unknown effect. Let desktop.run own it.
   return action.outer.call('click',action.command)
  }
  // A KWin software image has no native driver token. Its local nonce
  // is consumed above and is never forwarded to either Cua client.
  if(String(args.capture_id??'').startsWith('nested-kwin:'))
   return {error:true,effect:'none',code:'nested_frame_required'}
  let r=await client.call(name,args)
  if(name==='get_window_state'){
   observation=undefined
   if(kde&&args.include_screenshot&&r?.screenshot_error?.code==='surface_identity_unproven'&&
      r.pid===args.pid&&r.window_id===args.window_id&&!r.code&&!r.error&&await valid()){
    const image=await wayland.fallbackCapture?.({pid:r.pid,window_id:r.window_id},client.call)
    if(image?.source==='kwin_software_window'&&await valid())
     r={...r,image,capture_id:'nested-kwin:'+randomUUID(),screenshot_frame_valid:true,screenshot_error:undefined}
   }
   if(r?.image&&r?.capture_id&&!r.error&&!r.code&&!r.screenshot_error)observation=r
  }
  return r
 }
 const close=()=>closing??=(async()=>{
   ended=true
   observation=undefined
   const extra=await opening?.catch(()=>null)
   const result=await Promise.allSettled([client.close(),extra?extra.outer.close():true])
   return result.every(r=>r.status==='fulfilled'&&r.value===true)
 })()
 return {...client,call,current,close}
}
