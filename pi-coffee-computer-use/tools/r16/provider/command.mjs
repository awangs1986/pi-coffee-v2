// One SSH exec per request. Keep the same worker capability off the command line.
import {randomBytes} from 'node:crypto';

export function commandChannel({execute,command,context,signal,valid,authorized}){
 const session=randomBytes(32).toString('hex');
 let sequence=0,returning=false,notStarted=false;
 const life=new AbortController(),pending=new AbortController();
 let heartbeat,pinging=false,lost=false,closingRequest;
 function destroy(){
  clearInterval(heartbeat);
  signal.removeEventListener('abort',destroy);
  life.abort();
 }
 signal.addEventListener('abort',destroy,{once:true});
 async function ping(){
  if(pinging||returning)return;
  pinging=true;
  try{await request('ping',{},AbortSignal.timeout(12000))}
  catch{
   if(!returning){
    lost=true;
    // The heartbeat result tells us nothing about worker termination.
    // Attempt one close and keep its receipt available to retire/reconnect.
    await request('close').catch(()=>{});
   }
  }
  finally{pinging=false}
 }
 function request(name,args={},abort){
  if(name==='close')return closingRequest??=send(name,args,abort);
  return send(name,args,abort);
 }
 async function send(name,args,abort){
  const closing=name==='close';
  if(lost&&!closing)throw Error('transport_closed');
  if(closing){returning=true;clearInterval(heartbeat);pending.abort()}
  if(life.signal.aborted||signal.aborted||abort?.aborted)throw Error('transport_closed');
  if(!closing&&(returning||!await (name==='resources'?authorized:valid)()||returning))
   throw Error('binding_changed');
  const id=++sequence;
  const input=Buffer.from(JSON.stringify({session,id,name,args})+'\n');
  if(input.length>2*1024*1024)throw Error('request_too_large');
  const deadline=AbortSignal.any([life.signal,signal,abort,closing?undefined:pending.signal,
    AbortSignal.timeout(closing?24000:55000)].filter(Boolean));
  const failure=()=>Error('transport_closed');
  let cancel;
  const stopped=new Promise((_,reject)=>{cancel=()=>reject(failure())});
  if(deadline.aborted)throw failure();
  deadline.addEventListener('abort',cancel,{once:true});
  let reply,code;
  try{
   const result=await Promise.race([stopped,execute(command,input,{context,signal:deadline})]);
   code=result.code;
   if(typeof result.stdout!=='string'||Buffer.byteLength(result.stdout)>48*1024*1024)throw failure();
   reply=JSON.parse(result.stdout);
   if(reply?.id!==id||Object.hasOwn(reply,'error')===Object.hasOwn(reply,'result'))throw failure();
  }catch{throw failure()}
  finally{deadline.removeEventListener('abort',cancel)}
  if(Object.hasOwn(reply,'error')){
   const reason=typeof reply.error==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(reply.error)?reply.error:'device_error';
   if(id===1&&name==='open'&&reply.workerStarted===false&&Object.keys(reply).length===3&&
     /^desktop_[a-z_]{1,55}$/.test(reason))notStarted=true;
   throw Error(reason);
  }
  if(code!==0||deadline.aborted)throw failure();
  if(name==='open'&&!returning)heartbeat=setInterval(ping,9000).unref();
  return reply.result;
 }
 return {transport:'cli',request,destroy,workerNotStarted:()=>notStarted};
}
