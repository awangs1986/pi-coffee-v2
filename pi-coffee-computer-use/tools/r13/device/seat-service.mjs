import {join} from 'node:path'
export const seatId=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/
export function servicePath(uid,runDir='/run'){
  if(!Number.isSafeInteger(uid)||uid<=0)throw Error('desktop_identity_changed')
  const dir=join(runDir,'pi-coffee-seat-'+uid)
  return {dir,path:join(dir,'lease.sock')}
}
// Two bounded JSON messages at most: resume/login followed by return/takeover.
export function frames(socket,onFrame){
  let chunk='',count=0
  socket.on('error',()=>socket.destroy())
  socket.on('data',buffer=>{
    if(buffer.length>2048)return socket.destroy()
    chunk+=buffer.toString('utf8')
    if(chunk.length>2048)return socket.destroy()
    while(chunk.includes('\n')){
      const end=chunk.indexOf('\n')
      if(++count>2||end>1024)return socket.destroy()
      try{
        const obj=JSON.parse(chunk.slice(0,end))
        if(!obj||obj.v!==1)return socket.destroy()
        chunk=chunk.slice(end+1)
        onFrame(obj)
      }catch{return socket.destroy()}
    }
  })
}
export const encode=obj=>JSON.stringify({v:1,...obj})+'\n'
