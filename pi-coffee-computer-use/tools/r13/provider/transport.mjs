import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {isAbsolute} from 'node:path';
import {prepareDeployment} from './deploy.mjs';

export function createChannel(child,{valid,signal,authorized=valid}){
 let returning=false,sequence=0,dead=false,pinging=false;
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
  clearInterval(ping);
  signal?.removeEventListener('abort',destroy);
  child.stdin.destroy();
  for(const p of waiters.values())p.reject(Error('transport_closed'));
  waiters.clear();
  if(child.exitCode===null){
   const timer=setTimeout(()=>child.kill('SIGTERM'),13000);
   timer.unref();child.once('close',()=>clearTimeout(timer));
  }
 }
 child.on('error',destroy);
 child.once('close',destroy);
 child.stdin.on('error',destroy);
 child.stdout.on('error',destroy);
 signal?.addEventListener('abort',destroy,{once:true});
 const reader=createInterface({input:child.stdout});
 reader.on('line',line=>{
  if(line.length>48*1024*1024)return destroy();
  let reply;
  try{reply=JSON.parse(line)}catch{return destroy()}
  const waiting=waiters.get(reply?.id);
  if(!waiting)return destroy();
  if(reply.error)waiting.reject(Error(/^[a-z][a-z0-9_]{0,63}$/.test(reply.error)?reply.error:'device_error'));
  else waiting.resolve(reply.result);
 });
 async function request(name,args={},abort){
  if(dead||signal?.aborted||abort?.aborted)throw Error('transport_closed');
  if(name==='close'){returning=true;clearInterval(ping)}
  else if(returning||!await (name==='resources'?authorized:valid)()||abort?.aborted||dead)throw Error('binding_changed');
  const id=++sequence;
  const line=JSON.stringify({id,name,args});
  if(line.length>2*1024*1024)throw Error('request_too_large');
  let timer;
  try{
   return await new Promise((resolve,reject)=>{
    waiters.set(id,{resolve,reject});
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
 return {request,destroy};
}
export function boundTransport({platform,grant,signal,valid}){
 if(!grant.withConnection)throw Error('connection_required');
 let first;
 async function launch(command){
  if(signal?.aborted||!await valid()||signal?.aborted)throw Error('binding_changed');
  // Snapshot inside RunnerManager's queue. Never wait for permission or
  // network I/O while holding its serial lock.
  const {row,knownHosts,password}=await grant.withConnection((row,knownHosts,password)=>({
   row:{platform:row.platform,host:row.host,port:row.port,username:row.username},knownHosts,password}));
  if(row.platform!==platform||typeof knownHosts!=='string'||!isAbsolute(knownHosts)||/[\n\r%]/.test(knownHosts)||
     !Number.isInteger(row.port)||row.port<1||row.port>65535||!row.host||!row.username)throw Error('target_changed');
  const target=JSON.stringify([row,knownHosts]);
  if(first&&first!==target)throw Error('target_changed');
  first=target;
  if(!await valid()||signal?.aborted)throw Error('binding_changed');
  const args=['-T','-F','/dev/null','-o','UserKnownHostsFile='+knownHosts,'-o','StrictHostKeyChecking=yes',
   '-o','ConnectionAttempts=1','-o','ConnectTimeout=10','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=2',
   '-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o','NumberOfPasswordPrompts=1','-o','BatchMode='+(password?'no':'yes')];
  if(password)args.push('-o','PreferredAuthentications=password,keyboard-interactive');
  args.push('-p',String(row.port),'-l',row.username,'--',row.host,command);
  const child=spawn(password?'sshpass':'ssh',password?['-d','3','ssh',...args]:args,
    {stdio:['pipe','pipe','ignore',password?'pipe':'ignore']});
  if(password){
   child.stdio[3].on('error',()=>{});
   child.stdio[3].end(password+'\n');
  }
  return child;
 }
 async function execute(command,input){
  const child=await launch(command);
  const cancel=()=>{child.stdin.destroy();child.kill('SIGTERM')};
  const timer=setTimeout(cancel,75000);
  signal?.addEventListener('abort',cancel,{once:true});
  try{
   return await new Promise((resolve,reject)=>{
    let stdout='';
    child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;if(stdout.length>65536)cancel()});
    child.once('error',()=>reject(Error('ssh_unavailable')));
    child.once('close',code=>resolve({code,stdout}));
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
   });
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',cancel)}
 }
 return {launch,execute};
}
export async function connect({platform,grant,assets,policy,signal,valid,authorized}){
 const {launch,execute}=boundTransport({platform,grant,signal,valid});
 const {command,driver,policy:settings}=await prepareDeployment({platform,assets,policy,signal,execute});
 const child=await launch(command);
 return {driver,policy:settings,...createChannel(child,{valid,signal,authorized})};
}
