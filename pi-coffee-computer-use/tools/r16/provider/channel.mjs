import {readFrames} from '../windows/framing.mjs';
export function createChannel(child,{valid,signal,authorized=valid}){
 let returning=false,sequence=0,dead=false,pinging=false,stopReading,notStarted=false;
 const waiters=new Map();
 const ping=setInterval(async()=>{
  if(pinging)return;
  pinging=true;
  try{
   if(!await authorized()&&!returning)return destroy();
   if(!dead)child.stdin.write('{"name":"ping"}\n');
  }catch{destroy()}finally{pinging=false}
 },7000);
 ping.unref();
 function destroy(){
  if(dead)return;
  dead=true;
  stopReading?.();
  clearInterval(ping);
  signal?.removeEventListener('abort',destroy);
  child.stdin.destroy();
  for(const p of waiters.values())p.reject(Error('transport_closed'));
  waiters.clear();
  if(child.exitCode===null&&child.kill){
   const timer=setTimeout(()=>child.kill('SIGTERM'),13000);
   timer.unref();child.once('close',()=>clearTimeout(timer));
  }
 }
 child.on('error',destroy);
 child.once('close',destroy);
 child.stdin.on('error',destroy);
 child.stdout.on('error',destroy);
 child.stdout.once('end',destroy);
 signal?.addEventListener('abort',destroy,{once:true});
 stopReading=readFrames(child.stdout,48*1024*1024,line=>{
  let reply;
  try{reply=JSON.parse(line)}catch{return destroy()}
  const waiting=waiters.get(reply?.id);
  if(!waiting||typeof reply!=="object"||Object.hasOwn(reply,"error")===Object.hasOwn(reply,"result"))return destroy();
  waiters.delete(reply.id);
  if(Object.hasOwn(reply,'error')){
   // Only the relay's initial rejection can attest that no worker was created.
   // EOF and an unmarked error can also occur after a worker started.
   if(reply.id===1&&waiting.name==='open'&&reply.workerStarted===false&&
      typeof reply.error==='string'&&/^desktop_[a-z_]{1,55}$/.test(reply.error)&&
      Object.keys(reply).length===3)notStarted=true;
   waiting.reject(Error(/^[a-z][a-z0-9_]{0,63}$/.test(reply.error)?reply.error:'device_error'));
  }else waiting.resolve(reply.result);
 },destroy);
 async function request(name,args={},abort){
  if(dead||signal?.aborted||abort?.aborted)throw Error('transport_closed');
  if(name==='close'){returning=true;clearInterval(ping)}
  else if(returning||!await (name==='resources'?authorized:valid)()||
          returning||signal?.aborted||abort?.aborted||dead)throw Error('binding_changed');
  const id=++sequence;
  const line=JSON.stringify({id,name,args});
  if(Buffer.byteLength(line)>2*1024*1024)throw Error('request_too_large');
  let timer;
  try{
   return await new Promise((resolve,reject)=>{
    waiters.set(id,{name,resolve,reject});
    timer=setTimeout(destroy,name==='close'?24000:55000);
    abort?.addEventListener('abort',destroy,{once:true});
    child.stdin.write(line+'\n');
   });
  }finally{
   clearTimeout(timer);
   abort?.removeEventListener('abort',destroy);
   waiters.delete(id);
  }
 }
 return {request,destroy,workerNotStarted:()=>notStarted};
}
