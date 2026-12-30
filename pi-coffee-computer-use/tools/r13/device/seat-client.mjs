import {createConnection} from 'node:net'
import {lstat} from 'node:fs/promises'
import {encode,frames,servicePath,seatId} from './seat-service.mjs'

const unavailable=()=>Object.assign(Error('desktop_service_unavailable'),{code:'desktop_service_unavailable'})
export function managedSeat(uid,{runDir='/run',admin=0,socketUid=uid}={}){
  const {path,dir}=servicePath(uid,runDir)
  let socket,waiting,ended=false
  function close(){
    ended=true
    socket?.destroy()
    waiting?.reject(unavailable())
  }
  async function connect(){
    try{
      const parent=await lstat(dir),entry=await lstat(path)
      if(!parent.isDirectory()||parent.uid!==admin||(parent.mode&0o022)||
         !entry.isSocket()||entry.uid!==socketUid||(entry.mode&0o077))throw unavailable()
      socket=createConnection({path})
      frames(socket,obj=>{
        if(!waiting)return close()
        waiting.resolve(obj)
      })
      socket.on('close',close)
    }catch{throw unavailable()}
  }
  async function request(data,signal){
    if(!socket||ended||waiting||signal?.aborted)throw unavailable()
    const deadline=AbortSignal.any([signal??new AbortController().signal,AbortSignal.timeout(8000)])
    try{
      return await new Promise((resolve,reject)=>{
        waiting={resolve,reject}
        deadline.addEventListener('abort',close,{once:true})
        socket.write(encode(data))
      })
    }finally{
      waiting=undefined
      deadline.removeEventListener('abort',close)
    }
  }
  async function start(op,{id,instance,seat,type,leader,timestamp,signal}){
    if(socket||!seatId.test(seat??''))throw unavailable()
    await connect()
    const result=await request({op,uid,id,instance,seat,type,leader,timestamp},signal)
    if(result.state!=='ready'||!seatId.test(result.id??'')||!(/^[a-f0-9]{64}$/.test(result.instance))||
       (op==='resume'&&(id!==result.id||result.instance!==instance)))throw unavailable()
    return {id:result.id,instance:result.instance}
  }
  async function finish(op,signal){
    const result=await request({op},signal)
    if(result.state!==(op==='return'?'locked':'released'))throw unavailable()
  }
  return {
    resume:identity=>start('resume',identity),login:identity=>start('login',identity),
    restore:({signal})=>finish('return',signal),takeover:()=>finish('takeover'),
    current:()=>!!socket&&!ended&&!socket.destroyed,close
  }
}
