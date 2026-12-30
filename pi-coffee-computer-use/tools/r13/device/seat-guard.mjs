// The holder lives outside the driver and its worker. Even SIGKILL of the
// latter closes the private IPC pipe. Only the original logind lease is returned.
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {prepareSeat} from './seat.mjs';
const self=fileURLToPath(import.meta.url);
const unavailable=()=>Error('desktop_session_unavailable');

async function guard(){
 const life=new AbortController();
 let seat,acquiring,closing,expiry;
 const respond=msg=>{if(process.connected)process.send(msg,e=>{if(e)void stop()})};
 function arm(){clearTimeout(expiry);expiry=setTimeout(()=>void stop(),39000)}
 function stop(id){
  return closing??=(async()=>{
   clearTimeout(expiry);
   life.abort();
   await acquiring?.catch(()=>{});
   const ok=!seat||await seat.release().catch(()=>false);
   if(id)respond({id,value:ok});
   if(process.connected)process.disconnect();
  })();
 }
 for(const sig of ['SIGTERM','SIGINT','SIGHUP','disconnect'])process.once(sig,()=>void stop());
 process.on('error',()=>void stop());
 process.on('message',async({id,name,policy})=>{
  if(closing)return;
  arm();
  if(name==='release')return void stop(id);
  if(name==='alive')return;
  try{
   if(name==='acquire'&&!acquiring){
    acquiring=prepareSeat({policy,signal:life.signal});
    seat=await acquiring;
    const {env,type,desktop,instance,reconnected,newLogin,sessionId}=seat;
    if(!closing)respond({id,value:{env,type,desktop,instance,reconnected,newLogin,sessionId}});
   }else if(name==='current'&&seat){
    const ok=await seat.current();
    if(!closing)respond({id,value:ok});
   }else throw unavailable();
  }catch(e){
   if(!closing)respond({id,error:/^(desktop|display)_[a-z_]+$/.test(e.message)?e.message:'desktop_session_unavailable'});
  }
 });
 arm();
}
if(process.argv[1]===self&&process.send)await guard();

export async function guardedSeat({policy,signal}){
 signal.throwIfAborted();
 const child=fork(self,[],{stdio:['ignore','ignore','ignore','ipc'],detached:true,execArgv:[]});
 let serial=0,returned,ended=false;
 const pending=new Map();
 const pulse=setInterval(()=>{if(child.connected)child.send({name:'alive'},e=>{if(e)lost()})},9000);
 function lost(){
  clearInterval(pulse);
  ended=true;
  for(const p of pending.values())p.reject(unavailable());
  pending.clear();
  if(child.connected)child.disconnect();
 }
 child.once('error',lost);
 child.once('disconnect',lost);
 child.on('message',({id,value,error})=>{
  const p=pending.get(id);
  if(error)p?.reject(Error(error));else p?.resolve(value);
 });
 async function send(name,settings){
  if(ended||!child.connected)throw unavailable();
  const id=++serial;
  const timeout=setTimeout(lost,20000);
  try{
   return await new Promise((resolve,reject)=>{
    pending.set(id,{resolve,reject});
    child.send({name,id,policy:settings},e=>{if(e)lost()});
   });
  }finally{clearTimeout(timeout);pending.delete(id)}
 }
 const release=()=>returned??=send('release').then(v=>v===true,()=>false).finally(()=>{
  clearInterval(pulse);signal.removeEventListener('abort',release);
  if(child.connected)child.disconnect();
 });
 signal.addEventListener('abort',release,{once:true});
 try{
  const {seat,sessionId,expectedInstance,allowLogin,allowReconnect,seatService}=policy;
  const info=await send('acquire',{seat,sessionId,expectedInstance,allowLogin,allowReconnect,seatService});
  signal.throwIfAborted();
  return {...info,current:async()=>!returned&&!ended&&await send('current').catch(()=>false),release};
 }catch(e){
  await release();
  throw e;
 }
}
