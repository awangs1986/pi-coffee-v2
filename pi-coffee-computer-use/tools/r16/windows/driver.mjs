import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
export const version='0.84.1';
const actions=new Set(['get_window_state','list_windows','set_value','click','hotkey','press_key','type_text','bring_to_front','scroll','drag','invoke_menu']);
export async function openDriver({command,args,env,signal,call:adapt}){
 signal?.throwIfAborted();
 const child=spawn(command,args,{env,windowsHide:true,stdio:['pipe','pipe','ignore']});
 let id=0,stopped=false,closing,resolveExit;
 const pending=new Map(),exit=new Promise(resolve=>{resolveExit=resolve});
 function stop(){
  stopped=true;
  for(const r of pending.values())r.reject(Error('driver_disconnected'));
  pending.clear();
 }
 child.once('close',()=>{stop();resolveExit(true)});
 child.once('error',()=>{stop();resolveExit(false)});
 child.stdin.on('error',stop);
 const lines=createInterface({input:child.stdout});
 lines.on('line',line=>{
  if(line.length>48*1024*1024){stop();return}
  let msg;
  try{msg=JSON.parse(line)}catch{return}
  const r=pending.get(msg.id);
  if(!r)return;
  if(msg.error)r.reject(Error('driver_rpc_error'));else r.resolve(msg.result);
 });
 const close=()=>closing??=(async()=>{
  stop();signal?.removeEventListener('abort',close);child.stdin.end();
  const wait=n=>Promise.race([exit,sleep(n,false,{ref:false})]);
  if(await wait(1900))return true;
  child.kill('SIGTERM');
  if(await wait(1300))return true;
  child.kill('SIGKILL');
  return wait(1000);
 })();
 signal?.addEventListener('abort',close,{once:true});
 async function request(method,params,timeout=16500){
  if(stopped||signal?.aborted)throw Error('driver_disconnected');
  const n=++id;
  let timer;
  try{return await new Promise((resolve,reject)=>{
   pending.set(n,{resolve,reject});
   timer=setTimeout(()=>{reject(Error('driver_timeout'));void close()},timeout);
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n');
  })}finally{clearTimeout(timer);pending.delete(n)}
 }
 try{
  const hello=await request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'pi-coffee',version:'0.12.0'}});
  if(hello.serverInfo?.name!=='cua-driver'||hello.serverInfo?.version!==version)throw Error('driver_version_mismatch');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tools=new Set((await request('tools/list',{})).tools.map(t=>t.name));
  for(const name of ['get_window_state','list_windows','set_value','click'])if(!tools.has(name))throw Error('incomplete_driver');
  const send=async(name,args)=>{
   if(!tools.has(name)||(!actions.has(name)&&name!=='list_apps'))throw Error('unsupported_tool');
   return request('tools/call',{name,arguments:args});
  };
  async function call(name,args){
   if(!actions.has(name))throw Error('unsupported_tool');
   const reply=adapt?await adapt(name,args,send):await send(name,args);
   if(!reply.content&&!reply.structuredContent)return reply;
   const content=reply.content??[];
   let result=reply.structuredContent;
   if(!result)try{result=JSON.parse(content.find(x=>x.type==='text')?.text)}catch{}
   const image=content.find(x=>x.type==='image'&&['image/png','image/jpeg'].includes(x.mimeType));
   return {...result,...(image?{image:{data:image.data,mimeType:image.mimeType}}:{}),...((!result||reply.isError)?{error:true}:{})};
  }
  return {call,close,supports:name=>tools.has(name)&&actions.has(name),current:()=>!stopped,version};
 }catch(e){await close();throw e}
}
