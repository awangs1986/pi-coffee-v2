import {test} from 'node:test'
import assert from 'node:assert/strict'
import {prepareSeat} from '../device/seat.mjs'
import {randomUUID} from 'node:crypto'

function fixture(t){
  const control=new AbortController()
  const sid='9'+String(Math.floor(Math.random()*1e8))
  const f={
    boot:randomUUID(),row:{Id:sid,User:'1000',Name:'owner',Class:'user',State:'active',Active:'yes',Remote:'no',
      Desktop:'',Seat:'seat0',Type:'wayland',Leader:'1259',LockedHint:'no',TimestampMonotonic:'784492'},
    extra:[], signal:control.signal, abort:()=>control.abort(), calls:[],
    manager:'XDG_CURRENT_DESKTOP=GNOME\nWAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nTOKEN=sensitive',
    bus:911, portal:992,
    system:{
      user:{uid:1000,username:'owner',homedir:'/home/owner'},
      boot:async()=>f.boot,
      async run(cmd,args){
        if(cmd==='/usr/bin/systemctl')return f.manager
        if(cmd!=='/usr/bin/loginctl')throw Error('unknown_command')
        const sessions=[f.row,...f.extra].filter(Boolean)
        if(args.includes('show-user'))return sessions.map(r=>r.Id).join(' ')+'\n'
        if(args.includes('list-sessions'))return sessions.map(r=>[r.Id,r.User,r.Name,r.Seat].join(' ')).join('\n')
        if(args.includes('show-session')){
          const row=sessions.find(r=>args.includes(r.Id))
          if(!row)throw Error('no_session')
          return Object.entries(row).map(([k,v])=>k+'='+v).join('\n')+'\n'
        }
        const action=args.find(s=>s==='lock-session'||s==='unlock-session')
        if(!action||!args.includes(sid))throw Error('wrong_session')
        f.calls.push(action)
        if(f.control)return f.control(action)
        f.row.LockedHint=action==='unlock-session'?'no':'yes'
        return ''
      },
      async stat(path){
        const folder=path==='/run/user/1000'
        const socket=path==='/run/user/1000/bus'||path==='/run/user/1000/wayland-0'||path==='/tmp/.X11-unix/X0'
        return {mode:0o700,uid:1000,ino:path.endsWith('bus')?f.bus:f.portal,dev:5,
          isDirectory:()=>folder,isSocket:()=>socket,isFile:()=>false}
      }
    }
  }
  f.open=async(policy={},opts={})=>{
    const lease=await prepareSeat({policy,system:f.system,signal:f.signal,...opts})
    t.after(()=>lease.release())
    return lease
  }
  return f
}

test('SSH worker borrows the only active local display and never copies unrelated environment or releases a user session',async t=>{
  const f=fixture(t)
  f.extra.push({...f.row,Id:'719',Type:'tty',Seat:'',Remote:'yes'})
  const display=await f.open()
  assert.equal(display.sessionId,f.row.Id)
  assert.equal(display.env.WAYLAND_DISPLAY,'wayland-0')
  assert.equal(display.env.DBUS_SESSION_BUS_ADDRESS,'unix:path=/run/user/1000/bus')
  assert.equal(display.env.TOKEN,undefined)
  assert.equal(display.env.DISPLAY,undefined)
  assert.equal(display.desktop,'GNOME')
  assert.equal(display.reconnected,false)
  assert.equal(await display.current(),true)
  assert.equal(await display.release(),true)
  assert.equal(await display.current(),false)
  assert.deepEqual(f.calls,[])
})

test('authorized reconnect returns the same login, waits for the lock signal and relocks exactly once',async t=>{
  const f=fixture(t)
  f.row.LockedHint='yes'
  await assert.rejects(f.open({allowLogin:true}),/desktop_locked/)
  assert.deepEqual(f.calls,[])
  f.control=action=>{setTimeout(()=>{ f.row.LockedHint=action==='unlock-session'?'no':'yes' },20)}
  const seat=await f.open({allowReconnect:true})
  assert.equal(seat.reconnected,true)
  assert.equal(seat.sessionId,f.row.Id)
  assert.equal(f.row.LockedHint,'no')
  assert.equal(await seat.current(),true)
  assert.deepEqual(await Promise.all([seat.release(),seat.release()]),[true,true])
  assert.equal(f.row.LockedHint,'yes')
  assert.deepEqual(f.calls,['unlock-session','lock-session'])
})

test('lock during an action, replacement compositor or reboot retires all old handles even after a fresh unlock',async t=>{
  for(const kind of ['locked','boot','display','bus','leader','session']){
    const f=fixture(t)
    const seat=await f.open({allowReconnect:true})
    const undo=Object.assign({},f.row),boot=f.boot
    if(kind==='locked')f.row.LockedHint='yes'
    if(kind==='boot')f.boot=randomUUID()
    if(kind==='display')f.portal++
    if(kind==='bus')f.bus++
    if(kind==='leader')f.row.Leader='153'
    if(kind==='session')f.row.Id='231'
    assert.equal(await seat.current(),false,kind)
    f.boot=boot;f.row=undo;f.portal=992;f.bus=911
    assert.equal(await seat.current(),false)
    assert.deepEqual(f.calls,[])
    assert.equal(await seat.release(),true)
  }
})

test('stopping while a trusted login service is authenticating quarantines the late unlock and returns it using an independent signal',async t=>{
  const f=fixture(t)
  f.row.LockedHint='yes'
  const events=[]
  async function resume(identity){
    events.push(['resume',identity])
    f.abort()
    f.row.LockedHint='no'
  }
  async function restore(identity){
    events.push(['restore',identity])
    f.row.LockedHint='yes'
  }
  await assert.rejects(f.open({allowReconnect:true},{resume,restore}),/desktop_stopped/)
  assert.equal(f.row.LockedHint,'yes')
  assert.deepEqual(events.map(e=>e[0]),['resume','restore'])
  for(const [,row] of events)assert.deepEqual([row.id,row.uid,row.leader,row.timestamp,row.seat,row.type],
    [f.row.Id,1000,f.row.Leader,f.row.TimestampMonotonic,'seat0','wayland'])
  assert.equal(events[0][1].instance,events[1][1].instance)
  assert.equal(events[0][1].signal.aborted,true)
  assert.equal(events[1][1].signal.aborted,false)
  assert.deepEqual(f.calls,[])
})

test('revocation relocks a borrowed locked seat, explicit human takeover never relocks it or retakes control',async t=>{
  for(const reason of ['revoked','taken']){
    const f=fixture(t)
    f.row.LockedHint='yes'
    let live=true
    const opts={authorized:async()=>live,takeover:async()=>!live&&reason==='taken'}
    const seat=await f.open({allowReconnect:true},opts)
    live=false
    assert.equal(await seat.current(),false)
    live=true
    assert.equal(await seat.current(),false)
    assert.equal(await seat.release(),reason==='revoked')
    assert.equal(f.row.LockedHint,reason==='revoked'?'yes':'no')
    assert.equal(f.calls.filter(c=>c==='unlock-session').length,1)
  }
  const denied=fixture(t)
  denied.row.LockedHint='yes'
  await assert.rejects(denied.open({allowReconnect:true},{authorized:async()=>false}),/desktop_not_authorized/)
  assert.deepEqual(denied.calls,[])
})

test('X11 accepts only the local display bound to its login, rejects SSH forwarding and stale user-manager data',async t=>{
  const f=fixture(t)
  Object.assign(f.row,{Type:'x11',Desktop:'XFCE',Display:':0'})
  f.manager='DISPLAY=localhost:10.0'
  await assert.rejects(f.open(),/desktop_session_changed/)
  f.manager='DISPLAY=:0\nXDG_SESSION_ID=22'
  await assert.rejects(f.open(),/desktop_session_changed/)
  f.manager='DISPLAY=:0\nXAUTHORITY=/home/other/.Xauthority'
  await assert.rejects(f.open(),/desktop_runtime_untrusted/)
  f.manager='DISPLAY=:0.0\nXAUTHORITY=/home/owner/.Xauthority\nXDG_CURRENT_DESKTOP=XFCE\nDBUS_SESSION_BUS_ADDRESS=unix:path=/bad'
  const raw=f.system.stat
  f.system.stat=async path=>path==='/home/owner/.Xauthority'?{uid:1000,dev:1,ino:193,mode:0o600,isFile:()=>true}:raw(path)
  const seat=await f.open()
  assert.equal(seat.type,'x11')
  assert.equal(seat.env.DISPLAY,':0.0')
  assert.equal(seat.env.XAUTHORITY,'/home/owner/.Xauthority')
  assert.equal(seat.env.WAYLAND_DISPLAY,undefined)
  assert.equal(seat.env.DBUS_SESSION_BUS_ADDRESS,'unix:path=/run/user/1000/bus')
})

test('new login requires a separate authorized service and cannot restore an old instance by coincidence',async t=>{
  const f=fixture(t)
  const row=f.row
  f.row=undefined
  let established=false
  const login=async({uid})=>{
    assert.equal(uid,1000)
    f.row=row
    established=true
    return {id:row.Id}
  }
  await assert.rejects(f.open({allowReconnect:true},{login}),/desktop_login_required/)
  await assert.rejects(f.open({allowLogin:true,expectedInstance:'0'.repeat(64)},{login}),/desktop_session_changed/)
  await assert.rejects(f.open({allowLogin:true}),/desktop_login_service_missing/)
  assert.equal(established,false)
  const seat=await f.open({allowLogin:true},{login})
  assert.equal(seat.newLogin,true)
  assert.equal(seat.reconnected,false)
  assert.equal(await seat.release(),true)
  assert.deepEqual(f.calls,['lock-session'])
})

test('one live owner per login even when callers race, released seats can be borrowed again',async t=>{
  const f=fixture(t)
  const first=await f.open()
  await assert.rejects(f.open(),/desktop_busy/)
  assert.equal(await first.release(),true)
  const next=await f.open()
  assert.equal(next.instance,first.instance)
  assert.equal(await next.release(),true)
})

test('denied login never escalates and a nonresponding lock manager never confirms return',async t=>{
  const f=fixture(t)
  f.row.LockedHint='yes'
  f.control=()=>{throw Object.assign(Error('confidential'),{stderr:'Access denied'})}
  await assert.rejects(f.open({allowReconnect:true}),/desktop_authentication_required/)
  assert.deepEqual(f.calls,['unlock-session'])
  f.control=()=>{}
  await assert.rejects(f.open({allowReconnect:true},{timeout:50}),/desktop_resume_unconfirmed/)
  f.control=action=>{if(action==='unlock-session')f.row.LockedHint='no'}
  const s=await f.open({allowReconnect:true},{timeout:50})
  assert.equal(await s.release(),false)
  assert.equal(await s.current(),false)
})
test('foreign, inactive or ambiguous graphical sessions cannot initiate resume or login',async t=>{
  for(const row of [{User:'1001'},{Name:'other'},{Active:'no'},{Remote:'yes'},{Seat:''},{LockedHint:''}]){
    const f=fixture(t)
    Object.assign(f.row,row)
    await assert.rejects(f.open({allowReconnect:true}),/desktop_/)
    assert.deepEqual(f.calls,[])
  }
  const f=fixture(t)
  f.extra.push({...f.row,Id:'75'})
  await assert.rejects(f.open(),/desktop_session_ambiguous/)
})
test('an authorization explicitly revoked while opening an unlocked seat never returns a live lease',async t=>{
  const f=fixture(t)
  const run=f.system.run
  let valid=true
  f.system.run=(cmd,args)=>{if(cmd==='/usr/bin/systemctl')valid=false;return run(cmd,args)}
  await assert.rejects(f.open({},{authorized:async()=>valid}),/desktop_not_authorized/)
})

test('a replacement compositor in the same user login must not inherit a relock command',async t=>{
  const f=fixture(t)
  f.row.LockedHint='yes'
  const seat=await f.open({allowReconnect:true})
  f.portal++
  assert.equal(await seat.current(),false)
  assert.equal(await seat.release(),false)
  assert.deepEqual(f.calls,['unlock-session'])
})

import {startSeatService} from '../device/seat-admin.mjs'
import {managedSeat} from '../device/seat-client.mjs'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

async function service(t,f){
  const run=await mkdtemp(join(tmpdir(),'seat-admin-'))
  t.after(()=>rm(run,{recursive:true,force:true}))
  f.row.LockedHint='yes'
  const runtime={...f.system,runDir:run,admin:process.getuid(),socketUid:process.getuid(),poll:20}
  const admin=await startSeatService({id:f.row.Id,seat:'seat0',uid:1000,seconds:20},runtime)
  t.after(()=>admin.stop())
  const client=managedSeat(1000,runtime)
  f.system.managed=client
  return {admin,client,runtime}
}
const servicePolicy={allowReconnect:true,seatService:true}
test('a one-shot admin grant restores only its original locked login and cleans up the socket',async t=>{
  const f=fixture(t)
  const {admin}=await service(t,f)
  const lease=await f.open(servicePolicy)
  assert.equal(lease.reconnected,true)
  assert.equal(await lease.current(),true)
  assert.equal(await lease.release(),true)
  assert.equal(await admin.closed,true)
  assert.deepEqual(f.calls,['unlock-session','lock-session'])
  assert.equal(f.row.LockedHint,'yes')
})

test('an admin service never receives commands for a replaced login, even with the same session number',async t=>{
  for(const key of ['Leader','TimestampMonotonic','Seat','boot']){
    const f=fixture(t)
    const {admin}=await service(t,f)
    if(key==='boot')f.boot=randomUUID()
    else f.row[key]+=1
    await assert.rejects(f.open(servicePolicy),/desktop_|display_/)
    await admin.stop()
    assert.deepEqual(f.calls,[])
  }
})

test('admin grant requires explicit reconnect permission and never falls back to an unapproved channel',async t=>{
  const f=fixture(t)
  f.row.LockedHint='yes'
  await assert.rejects(f.open({seatService:true}),/desktop_locked/)
  f.system.managed=managedSeat(1000,{runDir:'/unused-test-service',admin:0,socketUid:1000})
  await assert.rejects(f.open(servicePolicy),/desktop_service_unavailable/)
  assert.deepEqual(f.calls,[])
})

test('service relocks on client loss or deadline but leaves explicit human takeover intact',async t=>{
  for(const event of ['disconnect','deadline','takeover','adminTakeover']){
    const f=fixture(t)
    const {admin,client}=await service(t,f)
    let taken=false
    const lease=await f.open(servicePolicy,{takeover:async()=>taken})
    if(event==='disconnect')client.close()
    else if(event==='deadline')await admin.stop()
    else if(event==='adminTakeover')await admin.takeover()
    else{taken=true;await lease.release()}
    const user=event==='takeover'||event==='adminTakeover'
    assert.equal(await admin.closed,!user)
    assert.equal(await lease.current(),false)
    assert.equal(f.row.LockedHint,user?'no':'yes')
    assert.deepEqual(f.calls,user?['unlock-session']:['unlock-session','lock-session'])
    await lease.release()
  }
})

test('the admin watchdog never locks a replacement session on loss of the client',async t=>{
  const f=fixture(t)
  const {admin,client}=await service(t,f)
  const lease=await f.open(servicePolicy)
  f.row.Leader='30222'
  client.close()
  assert.equal(await admin.closed,false)
  assert.deepEqual(f.calls,['unlock-session'])
  await lease.release()
})

import {createServer} from 'node:net'
import {mkdir,chmod} from 'node:fs/promises'
import {encode,frames,servicePath} from '../device/seat-service.mjs'
import {createHash} from 'node:crypto'

test('a managed login can only hand off a newly authenticated and independently verified session',async t=>{
  const f=fixture(t),row=f.row
  f.row=undefined
  const runDir=await mkdtemp(join(tmpdir(),'seat-login-'))
  t.after(()=>rm(runDir,{recursive:true,force:true}))
  const {dir,path}=servicePath(1000,runDir)
  await mkdir(dir,{mode:0o700})
  const requests=[]
  const manager=createServer(socket=>frames(socket,m=>{
    requests.push(m)
    if(m.op==='login'){
      f.row=row
      const instance=createHash('sha256').update(JSON.stringify([f.boot,1000,row.Id,row.Seat,row.Type,row.Leader,row.TimestampMonotonic])).digest('hex')
      socket.write(encode({state:'ready',id:row.Id,instance}))
    }else{
      row.LockedHint='yes'
      socket.end(encode({state:'locked'}))
    }
  }))
  await new Promise(resolve=>manager.listen(path,resolve))
  t.after(()=>manager.close())
  await chmod(path,0o600)
  f.system.managed=managedSeat(1000,{runDir,admin:process.getuid(),socketUid:process.getuid()})
  const lease=await f.open({seat:'seat0',allowLogin:true,seatService:true})
  assert.equal(lease.newLogin,true)
  assert.equal(lease.reconnected,false)
  assert.equal(await lease.release(),true)
  assert.deepEqual(requests,[{v:1,op:'login',uid:1000,seat:'seat0'},{v:1,op:'return'}])
  assert.deepEqual(f.calls,[])
})
test('the one-shot grant is not reusable if the session is locked independently and then resumed by its user',async t=>{
  const f=fixture(t)
  const {admin}=await service(t,f)
  const lease=await f.open(servicePolicy)
  let lockedCheck=0
  Object.defineProperty(f.row,'LockedHint',{enumerable:true,configurable:true,
    get(){return ++lockedCheck===1?'yes':'no'},set(){throw Error('user_present')}})
  assert.equal(await admin.closed,true)
  assert.deepEqual(f.calls,['unlock-session'])
  assert.equal(await lease.current(),false)
  await lease.release()
})
test('client loss while logind is processing an unlock still triggers an identity-checked return',async t=>{
  const f=fixture(t)
  const {admin,client}=await service(t,f)
  f.control=async action=>{
    if(action==='unlock-session'){
      client.close()
      await new Promise(resolve=>setTimeout(resolve,60))
      f.row.LockedHint='no'
    }else f.row.LockedHint='yes'
  }
  await assert.rejects(f.open(servicePolicy),/desktop_|display_/)
  assert.equal(await admin.closed,true)
  assert.deepEqual(f.calls,['unlock-session','lock-session'])
  assert.equal(f.row.LockedHint,'yes')
})
