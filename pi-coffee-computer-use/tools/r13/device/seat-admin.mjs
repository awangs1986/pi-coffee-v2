// Run once from an administrator-owned installation. No password handling,
// configuration writes, shell commands, GUI input or general command RPC.
import {createServer} from 'node:net'
import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {lstat,readFile,mkdir,chmod,chown,rmdir} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {encode,frames,servicePath,seatId} from './seat-service.mjs'
const logind='/usr/bin/loginctl'
const exec=promisify(execFile)
const deny=()=>{throw Error('desktop_service_denied')}
function local(uid){
  if(process.platform!=='linux'||process.getuid()!==0)deny()
  return {
    runDir:'/run',admin:0,socketUid:uid,poll:500,
    boot:async()=> (await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),
    run:async(cmd,args)=>(await exec(cmd,args,{timeout:3000,maxBuffer:16384,
      env:{PATH:'/usr/bin:/bin',LC_ALL:'C',SYSTEMD_COLORS:'0'}})).stdout
  }
}
async function snapshot(sys,{id,uid,seat}){
  const props=['Id','User','Seat','Type','Leader','TimestampMonotonic','Class','Active','State','Remote','LockedHint']
  const raw=await sys.run(logind,['show-session',id,'--no-pager','--all',...props.map(p=>'--property='+p)])
  const row=Object.fromEntries(raw.trim().split('\n').map(line=>line.split('=')))
  const boot=await sys.boot()
  if(row.Id!==id||row.User!==String(uid)||row.Seat!==seat||row.Class!=='user'||row.Remote!=='no'||
     row.Active!=='yes'||row.State!=='active'||!['x11','wayland'].includes(row.Type)||
     !/^\d+$/.test(row.TimestampMonotonic)||!/^\d+$/.test(row.Leader)||!['yes','no'].includes(row.LockedHint)||
     !/^[a-f0-9-]{36}$/.test(boot))deny()
  const type=row.Type,leader=row.Leader,timestamp=row.TimestampMonotonic
  const instance=createHash('sha256').update(JSON.stringify([boot,uid,id,seat,type,leader,timestamp])).digest('hex')
  return {identity:{id,uid,instance,seat,type,leader,timestamp},locked:row.LockedHint==='yes'}
}

export async function startSeatService({id,seat,uid,seconds},sys=local(uid)){
  if(!seatId.test(seat)||!seatId.test(id)||typeof id!=='string'||typeof seat!=='string'||
     !Number.isSafeInteger(seconds)||seconds<10||seconds>300)deny()
  const {dir,path}=servicePath(uid,sys.runDir)
  const run=await lstat(sys.runDir)
  if(!run.isDirectory()||run.uid!==sys.admin||(run.mode&0o022))deny()
  const initial=await snapshot(sys,{id,uid,seat})
  if(!initial.locked)deny()
  const {identity}=initial
  const locked=async()=>{
    const now=await snapshot(sys,identity)
    if(now.identity.instance!==identity.instance)deny()
    return now.locked
  }
  const waitState=async state=>{
    const end=performance.now()+6000
    do{
      if(await locked()===state)return
      await delay(100)
    }while(performance.now()<end)
    deny()
  }
  const change=action=>sys.run(logind,['--no-ask-password',action,id])
  let channel,task,authorized=false,requested=false,owner=false,stopping,watch,timer,done
  let returned=false,changed=false
  const closed=new Promise(resolve=>{done=resolve})
  const deadline=performance.now()+seconds*1000
  function finish(taken=false){
    if(taken)owner=true
    return stopping??=(async()=>{
      clearTimeout(timer)
      clearTimeout(watch)
      server.close()
      let confirmed=false
      try{
        // The SSH client may disappear while logind is processing the unlock.
        // Wait for that operation before deciding whether to lock back.
        await task?.catch(()=>{})
        if(!owner&&!changed){
          if(requested&&!returned&&!await locked()){
            if(owner||changed||returned)deny()
            await change('lock-session')
            await waitState(true)
          }
          confirmed=true
        }
      }catch{/* Unknown return is never acknowledged as locked. */}
      if(channel&&!channel.destroyed){
        const drained=new Promise(resolve=>channel.once('close',resolve))
        channel.end(encode({state:owner?'released':confirmed&&requested?'locked':'unknown'}))
        const deadline=setTimeout(()=>channel.destroy(),1000)
        await drained
        clearTimeout(deadline)
      }
      await rmdir(dir).catch(()=>{})
      done(confirmed)
      return confirmed
    })()
  }
  async function monitor(){
    try{
      if(stopping)return
      // An independently observed lock ends this grant permanently. A user
      // unlocking the display after that point must never be locked out again.
      returned=await locked()
      if(returned||performance.now()>=deadline)return finish()
      if(!stopping)watch=setTimeout(monitor,sys.poll)
    }catch{changed=true;await finish()}
  }
  async function resume(message){
    if(message.op!=='resume'||Object.keys(message).length!==Object.keys(identity).length+2||
       !Object.entries(identity).every(([k,v])=>message[k]===v))deny()
    if(!await locked()||stopping||owner||performance.now()>=deadline||channel.destroyed)deny()
    requested=true
    await change('unlock-session')
    await waitState(false)
    if(stopping||performance.now()>=deadline||channel.destroyed)deny()
    authorized=true
    channel.write(encode({state:'ready',id,instance:identity.instance}))
    watch=setTimeout(monitor,sys.poll)
  }
  const server=createServer(client=>{
    if(channel||stopping||performance.now()>=deadline)return client.destroy()
    channel=client
    client.setTimeout(3000,()=>client.destroy())
    client.once('close',()=>void finish())
    frames(client,message=>{
      if(stopping)return client.destroy()
      if(!task){
        client.setTimeout(0)
        task=resume(message)
        task.catch(()=>void finish())
        return
      }
      if(!authorized||Object.keys(message).length!==2||!['return','takeover'].includes(message.op))
        return client.destroy()
      void finish(message.op==='takeover')
    })
  })
  // A fresh admin-owned directory prevents pathname substitution. Existing
  // sockets, including a stale directory from another run, are never replaced.
  await mkdir(dir,{mode:0o700})
  try{
    await new Promise((resolve,reject)=>{
      server.once('error',reject)
      server.listen(path,resolve)
    })
    server.on('error',()=>void finish())
    await chmod(path,0o600)
    if(sys.admin!==sys.socketUid)await chown(path,sys.socketUid,-1)
    timer=setTimeout(()=>void finish(),Math.max(0,deadline-performance.now()))
    await chmod(dir,0o711)
  }catch(e){
    server.close()
    await rmdir(dir).catch(()=>{})
    throw e
  }
  return {stop:()=>finish(),takeover:()=>finish(true),closed}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const [uid,id,seat,seconds,...rest]=process.argv.slice(2)
    if(rest.length||!/^\d+$/.test(uid)||!/^\d+$/.test(seconds))deny()
    const service=await startSeatService({uid:Number(uid),id,seat,seconds:Number(seconds)})
    for(const signal of ['SIGHUP','SIGINT','SIGTERM'])process.on(signal,()=>void service.stop())
    process.on('SIGUSR2',()=>void service.takeover())
    process.stdout.write('seat_service_ready\n')
    process.stdout.write(await service.closed?'seat_service_closed\n':'seat_service_return_unconfirmed\n')
  }catch{process.stderr.write('seat_service_unavailable\n');process.exitCode=1}
}
