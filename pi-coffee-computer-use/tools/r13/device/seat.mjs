import {managedSeat} from './seat-client.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {lstat,readFile} from 'node:fs/promises'
import {userInfo} from 'node:os'
import {createServer} from 'node:net'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
const exec=promisify(execFile)
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail=code=>{ throw Object.assign(new Error(code),{code}) }
const plain={PATH:'/usr/bin:/bin',LC_ALL:'C',SYSTEMD_COLORS:'0'}
const logind='/usr/bin/loginctl'
const systemd=()=>{
  if(process.platform!=='linux')fail('unsupported_platform')
  return {
    user:userInfo(),
    stat:lstat,
    boot:async()=> (await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),
    run:async(cmd,args,env=plain)=>(await exec(cmd,args,{env,timeout:3000,maxBuffer:262144})).stdout
  }
}
const sessionId=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,64}$/
const lines=raw=>Object.fromEntries(raw.split('\n').map(line=>{
  const sep=line.indexOf('=')
  return [line.slice(0,sep),line.slice(sep+1)]
}).filter(([key])=>key))

async function discover(sys,policy){
  const {uid,username}=sys.user
  const available=await sys.run(logind,['list-sessions','--no-legend','--no-pager'])
  const ids=available.trim().split('\n').map(s=>s.trim().split(/\s+/)).filter(cols=>cols[1]===String(uid)).map(cols=>cols[0])
  if(ids.some(id=>!sessionId.test(id)))fail('desktop_session_unknown')
  const rows=await Promise.all(ids.map(async id=>{
    const props=['Id','User','Name','Class','State','Remote','Type','Active','LockedHint','Seat','Desktop','TimestampMonotonic','Leader','Display']
    const row=lines(await sys.run(logind,['show-session',id,'--no-pager','--all',...props.map(p=>'--property='+p)]))
    if(row.Id!==id||row.User!==String(uid)||row.Name!==username)fail('desktop_identity_changed')
    return row
  }))
  const graphics=rows.filter(r=>['wayland','x11'].includes(r.Type)&&r.Class==='user')
  if(!graphics.length)fail('desktop_login_required')
  if(graphics.length!==1)fail('desktop_session_ambiguous')
  const row=graphics[0]
  if(row.Active!=='yes'||row.State!=='active'||!row.Seat||row.Remote!=='no')fail('desktop_session_inactive')
  if(policy.seat!==undefined&&row.Seat!==policy.seat||policy.sessionId!==undefined&&row.Id!==String(policy.sessionId))fail('desktop_session_changed')
  const boot=await sys.boot()
  if(!/^[a-f0-9-]{36}$/.test(boot)||!/^\d+$/.test(row.TimestampMonotonic)||!/^\d+$/.test(row.Leader)||
     !['yes','no'].includes(row.LockedHint))fail('desktop_session_unknown')
  const instance=hash([boot,uid,row.Id,row.Seat,row.Type,row.Leader,row.TimestampMonotonic])
  if(policy.expectedInstance!==undefined&&instance!==policy.expectedInstance)fail('desktop_session_changed')
  return {row,instance,locked:row.LockedHint==='yes'}
}

// Never inherit the SSH login's DISPLAY or the entire desktop environment.
async function graphical(sys,{row}){
  const {uid,username,homedir}=sys.user
  const runtime='/run/user/'+uid
  const dir=await sys.stat(runtime)
  if(dir.uid!==uid||!dir.isDirectory()||(dir.mode&0o077))fail('desktop_runtime_untrusted')
  const bus=await sys.stat(runtime+'/bus')
  if(bus.uid!==uid||!bus.isSocket())fail('desktop_runtime_untrusted')
  const env={PATH:'/usr/bin:/bin',LANG:'C.UTF-8',HOME:homedir,USER:username,LOGNAME:username,
    XDG_RUNTIME_DIR:runtime,DBUS_SESSION_BUS_ADDRESS:'unix:path='+runtime+'/bus',
    XDG_SESSION_ID:row.Id,XDG_SESSION_TYPE:row.Type,XDG_SEAT:row.Seat}
  const data=lines(await sys.run('/usr/bin/systemctl',['--user','--no-pager','show-environment'],{...env,...plain}))
  if(data.XDG_SESSION_ID&&data.XDG_SESSION_ID!==row.Id)fail('desktop_session_changed')
  const desktop=data.XDG_CURRENT_DESKTOP||row.Desktop
  if(desktop&&/^[A-Za-z0-9_.:-]{1,128}$/.test(desktop))env.XDG_CURRENT_DESKTOP=desktop
  if(data.XDG_SESSION_TYPE&&data.XDG_SESSION_TYPE!==row.Type)fail('desktop_session_changed')
  if(row.Type==='x11'){
    const display=data.DISPLAY||row.Display
    const m=/^:(\d{1,5})(?:\.\d+)?$/.exec(display)
    if(!m||row.Display&&row.Display.split('.')[0]!==':'+m[1])fail('desktop_session_changed')
    const socket=await sys.stat('/tmp/.X11-unix/X'+m[1])
    const auth=data.XAUTHORITY||homedir+'/.Xauthority'
    if(![uid,0].includes(socket.uid)||!socket.isSocket()||auth.includes('..')||
        !(auth.startsWith(homedir+'/')||auth.startsWith(runtime+'/')||/^\/tmp\/xauth_[a-zA-Z0-9]+$/.test(auth)))
      fail('desktop_runtime_untrusted')
    const file=await sys.stat(auth)
    if(file.uid!==uid||!file.isFile()||(file.mode&0o077))fail('desktop_runtime_untrusted')
    Object.assign(env,{DISPLAY:display,XAUTHORITY:auth})
    return {env:Object.freeze(env),identity:hash([bus.ino,bus.dev,socket.ino,socket.dev,file.ino,file.dev,env])}
  }
  const name=data.WAYLAND_DISPLAY
  if(row.Type!=='wayland'||!/^wayland-[\w.-]+$/.test(name))fail('display_unavailable')
  const socket=await sys.stat(runtime+'/'+name)
  if(!socket.isSocket()||socket.uid!==uid)fail('desktop_runtime_untrusted')
  Object.assign(env,{WAYLAND_DISPLAY:name,CUA_DRIVER_RS_ENABLE_WAYLAND:'1'})
  return {env:Object.freeze(env),identity:hash([bus.ino,bus.dev,socket.ino,socket.dev,env])}
}

async function change(sys,action,id){
  try{await sys.run(logind,['--no-ask-password',action,id])}
  catch(e){
    if(/access denied|not authorized|permission denied|authenticat|not permitted/i.test(e.stderr??''))
      fail('desktop_authentication_required')
    fail('desktop_'+(action==='lock-session'?'lock':'resume')+'_unconfirmed')
  }
}

// logind acknowledges a request to the session manager, not a completed
// unlock. Verify the transition on the original instance in both directions.
async function waitForState(read,locked,timeout){
  const end=Date.now()+timeout
  do{
    const now=await read()
    if(now.locked===locked)return now
    if(Date.now()>=end)break
    await delay(120)
  }while(true)
  fail(locked?'display_return_unconfirmed':'desktop_resume_unconfirmed')
}

// A Linux abstract UNIX socket acts as a process-wide reservation. It has
// no TCP port or stale filesystem path, including when the worker crashes.
async function reserve(uid){
  const owner=createServer(client=>client.destroy())
  await new Promise((resolve,reject)=>{
    owner.once('error',reject)
    owner.listen('\0pi-coffee-original-seat-'+uid,resolve)
  }).catch(()=>fail('desktop_busy'))
  owner.unref()
  let close
  return ()=>close??=new Promise(resolve=>owner.close(resolve))
}

export async function prepareSeat(options={}){
  const sys=options.system??systemd()
  if(!Number.isSafeInteger(sys.user.uid)||sys.user.uid<=0)fail('desktop_identity_changed')
  const relinquish=await reserve(options.system?'isolated-'+process.pid+'-'+sys.user.uid:sys.user.uid)
  const service=options.policy?.seatService===true?(options.system?.managed??managedSeat(sys.user.uid)):undefined
  try{return await acquire(options,sys,relinquish,service)}
  catch(e){
    service?.close()
    await relinquish()
    if(typeof e.code==='string'&&/^(desktop_|display_)[a-z_]+$/.test(e.code))fail(e.code)
    fail('desktop_session_unavailable')
  }
}

async function acquire({policy={},signal=new AbortController().signal,resume,restore,login,authorized=async()=>true,takeover=async()=>false,timeout=6000},sys,relinquish,service){
  let taken=false,managed=false,yielding
  async function yieldSeat(){
    if(managed&&service.current())await (yielding??=service.takeover().catch(()=>{}))
  }
  async function wasTaken(){
    if(taken){await yielding;return true}
    try{if(await takeover()!==false)taken=true}catch{taken=true}
    if(taken)await yieldSeat()
    return taken
  }
  async function check(){
    if(signal.aborted)fail('desktop_stopped')
    if(await wasTaken())fail('desktop_taken_over')
    let ok=false
    try{ok=await authorized()===true}catch{}
    if(!ok)fail('desktop_not_authorized')
    if(signal.aborted)fail('desktop_stopped')
  }
  await check()
  let initial,newLogin=false
  try{initial=await discover(sys,policy)}
  catch(e){
    if(e.code!=='desktop_login_required')throw e
    if(policy.expectedInstance!==undefined||policy.sessionId!==undefined)fail('desktop_session_changed')
    if(policy.allowLogin!==true)throw e
    if(service){
      if(!sessionId.test(policy.seat??''))fail('desktop_login_service_missing')
      login=service.login
      managed=true
    }
    if(typeof login!=='function')fail('desktop_login_service_missing')
    await check()
    // A trusted login service performs normal authentication, rules out
    // other occupied seats, and owns cleanup until it returns a live ID.
    const created=await login({uid:sys.user.uid,seat:policy.seat,signal})
    if(!created?.id||!sessionId.test(created.id))fail('desktop_login_unconfirmed')
    initial=await discover(sys,{...policy,sessionId:String(created.id),expectedInstance:created.instance})
    newLogin=true
  }
  if(initial.locked&&(newLogin||policy.allowReconnect!==true))fail('desktop_locked')
  let display
  const id=initial.row.Id
  const read=()=>discover(sys,{...policy,expectedInstance:initial.instance})
  let ended=false,closing,requested=false
  const identity=s=>({id,uid:sys.user.uid,instance:initial.instance,signal:s,seat:initial.row.Seat,
    type:initial.row.Type,leader:initial.row.Leader,timestamp:initial.row.TimestampMonotonic})
  async function returnDisplay(){
    if(!requested&&!newLogin)return true
    try{
      const selected=await read()
      if(selected.locked)return true
      if(display&&(await graphical(sys,selected)).identity!==display.identity){
        await yieldSeat()
        return false
      }
      if(await wasTaken())return false
      if(managed)await service.restore(identity(AbortSignal.timeout(timeout)))
      else if(restore)await restore(identity(AbortSignal.timeout(timeout)))
      else await change(sys,'lock-session',id)
      await waitForState(read,true,timeout)
      return true
    }catch{return false}
  }
  function release(){
    ended=true
    signal.removeEventListener('abort',release)
    return closing??=returnDisplay().finally(()=>{service?.close();return relinquish()})
  }
  async function current(){
    if(ended||signal.aborted)return false
    try{
      await check()
      const row=await read()
      if(!row.locked&&(await graphical(sys,row)).identity===display.identity){
        await check()
        if(!managed||service.current())return !ended&&!signal.aborted
      }
    }catch{/* A vanished compositor or unknown identity cannot re-enable this lease. */}
    ended=true
    return false
  }
  try{
    display=await graphical(sys,initial)
    if(initial.locked){
      if(!(await read()).locked)fail('desktop_session_changed')
      await check()
      requested=true
      if(service){managed=true;await service.resume(identity(signal))}
      else if(resume)await resume(identity(signal))
      else await change(sys,'unlock-session',id)
      await waitForState(read,false,timeout)
    }
    await check()
    if(!await current())fail('desktop_session_changed')
    await check()
    signal.addEventListener('abort',release,{once:true})
    return {
      env:display.env,sessionId:id,instance:initial.instance,type:initial.row.Type,desktop:display.env.XDG_CURRENT_DESKTOP,
      reconnected:requested,newLogin,
      current,
      release
    }
  }catch(e){
    if(!await release())fail('display_return_unconfirmed')
    throw e
  }
}
