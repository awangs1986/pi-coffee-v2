import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import type {Writable} from 'node:stream';
import {resolveAuthorizedWindowsTurn,type DesktopAuthority,type Mode} from './desktop-authority.js';
import type {DesktopBinding} from './desktop-provider.js';
import type {ChannelRequest as Request} from './desktop-r16-contract.js';
import {isR16RdpCommand,r16DisplayCommand} from './desktop-r16-display.js';
import {desktopSshArgs,killRunnerChild,runRunner} from './runner-ssh.js';
import {validSshHost} from './work-connections.js';

const budgets={probe:20000,verify:45000,upload:180000,launch:15000,display:8000,command:90000};
type Stage=keyof typeof budgets;
export type R16SshTrace={stage:Stage;inputBytes:number;durationMs:number;timeoutMs:number;
 stdinFinished?:boolean;code?:number;stdoutType?:'string';reason?:string};
type DesktopPlatform='windows'|'linux'|'macos';
type Route={host:string;port:number;username:string;knownHosts:string;mode:Mode};
const level={view:0,background:1,control:2};
class Failure extends Error {}

// Only called by the pinned Provider. No model arguments or default runner
// selection may enter this transport. One Provider instance owns one route.
export function r16Transport(binding:DesktopBinding,grant:DesktopAuthority,assets:string,trace?:(row:R16SshTrace)=>void,targetPlatform:DesktopPlatform='windows'){
 const {scope,task,generation,target:{purpose,revision}}=binding;
 const {grantId,mode:ceiling}=grant;
 let route:Route;
 // Keep one fixed cleanup capability only for the worker started by this grant.
 let shutdown:{command:string;session:string;fixed:Awaited<ReturnType<typeof prepare>>}|undefined;
 async function prepare(command:string,{context}:Request,signal:AbortSignal){
  const mode=context.mode??'view';
  const check=async()=>{
   if(signal.aborted||await resolveAuthorizedWindowsTurn(binding)!==grant||signal.aborted||
      grant.grantId!==grantId||grant.mode!==ceiling||binding.scope!==scope||binding.task!==task||
      binding.generation!==generation||binding.target.purpose!==purpose||binding.target.revision!==revision)
    throw new Failure('binding_changed');
  };
  if(!command||command.length>8000||/[\0\r]/.test(command)||targetPlatform==='windows'&&command.includes('\n'))throw new Failure('invalid_bootstrap');
  if(!grant.withConnection||context.scope!==scope||context.task!==task||context.generation!==generation||
     context.target.domain!==purpose||context.target.revision!==revision||!Object.hasOwn(level,mode)||level[mode]>level[ceiling])
   throw new Failure('binding_changed');
  await check();
  // The callback completes inside RunnerManager's serial queue. DNS and
  // the second authority check must run after that queue has been released.
  const {next,password}=await grant.withConnection(({host,port,username,platform},knownHosts,password)=>{
   if(platform!==targetPlatform||!validSshHost(host)||!Number.isInteger(port)||port<1||port>65535||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(username)||!isAbsolute(knownHosts)||/[\0\r\n%]/.test(knownHosts))
    throw new Failure('target_changed');
   return {next:{host,port,username,knownHosts,mode},password};
  },signal).catch(error=>{
   if(error instanceof Error&&['ssh_host_key_unverified','ssh_authentication_failed','desktop_login_probe_failed','binding_changed'].includes(error.message))
    throw new Failure(error.message);
   throw error;
  });
  if(signal.aborted)throw new Failure('binding_changed');
  route??=next;
  if(route.host!==next.host||route.port!==next.port||route.username!==next.username||
     route.knownHosts!==next.knownHosts||route.mode!==mode)throw new Failure('target_changed');
  const args=await desktopSshArgs(route,route.knownHosts,!!password,command);
  await check();
  return {args,password};
 }
 async function start(stage:Stage,command:string,request:Request,input?:Uint8Array,
  reserved?:Awaited<ReturnType<typeof prepare>>){
  const began=Date.now(),timeoutMs=budgets[stage],deadline=AbortSignal.timeout(timeoutMs);
  const signal=AbortSignal.any(reserved?[request.signal,deadline]:[binding.signal,request.signal,deadline]);
  const cancelled=()=>new Failure(deadline.aborted?'desktop_ssh_timeout':'binding_changed');
  const summary:R16SshTrace={stage,inputBytes:input?.byteLength??0,durationMs:0,timeoutMs};
  try{
   if(signal.aborted)throw cancelled();
   let cancel:()=>void;
   const aborted=new Promise<never>((_,reject)=>{
    cancel=()=>reject(cancelled());
    signal.addEventListener('abort',cancel,{once:true});
   });
   const {args,password}=await Promise.race([reserved??prepare(command,request,signal),aborted])
    .finally(()=>signal.removeEventListener('abort',cancel));
   if(signal.aborted)throw cancelled();
   if(!reserved&&await resolveAuthorizedWindowsTurn(binding)!==grant||signal.aborted)throw cancelled();
   const child=spawn(password?'sshpass':'ssh',password?['-d','3','ssh',...args]:args,
    {detached:process.platform!=='win32',stdio:['pipe','pipe','ignore',password?'pipe':'ignore']});
   const stdin=child.stdin!,stdout=child.stdout!;
   let stopped=false;
   const kill=()=>{
    if(stopped)return;
    stopped=true;
    killRunnerChild(child);
    stdin.destroy();stdout.destroy();
   };
   child.once('close',()=>{stopped=true;});
   if(password){
    const fd=child.stdio[3] as Writable;
    fd.on('error',()=>{});fd.end(password+'\n');
   }
   if(stage==='launch'){
    // The public binding signal tells the Provider to send close and read
    // the acknowledgement. Its separate channel signal ends the SSH relay.
    request.signal.addEventListener('abort',kill,{once:true});
    child.once('close',()=>request.signal.removeEventListener('abort',kill));
    await new Promise<void>((resolve,reject)=>{
     child.once('error',()=>reject(new Failure('ssh_unavailable')));
     child.once('spawn',resolve);
    });
    if(signal.aborted){kill();throw cancelled();}
    return {stdin,stdout,on:child.on.bind(child),once:child.once.bind(child),get exitCode(){return child.exitCode;},kill};
   }
   return await new Promise<{code:number;stdout:string}>((resolve,reject)=>{
    const chunks:Buffer[]=[];
    let bytes=0;
    const outputLimit=stage==='command'?48*1024*1024-1024:65536;
    const fail=(error:Failure)=>{kill();reject(error);};
    const cancel=()=>fail(cancelled());
    signal.addEventListener('abort',cancel,{once:true});
    child.once('error',()=>fail(new Failure('ssh_unavailable')));
    child.once('close',code=>{
     signal.removeEventListener('abort',cancel);
     if(typeof code!=='number')return reject(new Failure('desktop_ssh_interrupted'));
     summary.code=code;
     if(code===0&&!summary.stdinFinished)return reject(new Failure('desktop_ssh_incomplete'));
     const output=Buffer.concat(chunks,bytes);
     try{
      const stdout=stage==='command'?new TextDecoder('utf-8',{fatal:true}).decode(output):output.toString('utf8');
      summary.stdoutType='string';
      resolve({code,stdout});
     }catch{reject(new Failure('desktop_ssh_invalid_utf8'));}
    });
    stdout.on('error',()=>fail(new Failure('desktop_ssh_interrupted')));
    stdout.on('data',(chunk:Buffer)=>{
     bytes+=chunk.length;
     if(bytes>outputLimit)return fail(new Failure('desktop_ssh_output_limit'));
     chunks.push(chunk);
    });
    summary.stdinFinished=false;
    stdin.on('error',()=>fail(new Failure('desktop_ssh_incomplete')));
    stdin.once('finish',()=>{summary.stdinFinished=true;});
    // Archive bytes go only to stdin. Even a probe needs an explicit EOF.
    stdin.end(input);
   });
  }catch(error){
   summary.reason=error instanceof Failure?error.message:'desktop_ssh_failed';
   throw new Error(summary.reason);
  }finally{
   summary.durationMs=Date.now()-began;
   // A failed observer must not change the dispatch outcome.
   try{
    if(trace)trace({...summary});
    else if(summary.reason||summary.code&&!(stage==='probe'&&summary.code===1))console.warn('[pi-coffee] desktop_r16_ssh',summary);
   }catch{}
  }
 }
 return {assets,
  async file(op:{kind:'exec';command:string;localSendInput:Buffer}|{kind:'upload';local:string;remote:string},
   context:Request['context'],attempt:AbortSignal){
   const signal=AbortSignal.any([binding.signal,attempt]);
   const {password}=await prepare('file',{context,signal},signal);
   const {username,host,port,knownHosts}=route;
   const row={username,host,port,platform:targetPlatform,id:grantId,name:'R16',workdir:''};
   return runRunner(row,password,knownHosts,{...op,requireKnownHost:true,singleFile:true,signal},{
    row,current:async()=>!signal.aborted&&await resolveAuthorizedWindowsTurn(binding)===grant&&
     grant.grantId===grantId&&grant.mode===ceiling&&!signal.aborted
   });
  },
  // Issued before starting our own RDP client. No command, destination,
  // credential lookup or new grant can be supplied on display return.
  async reserveDisplayProbe(request:Request,command=r16DisplayCommand()){
   if(purpose!=='testing'||targetPlatform!=='windows')throw Error('binding_changed');
   const fixed=await prepare(command,request,AbortSignal.any([binding.signal,request.signal]));
   if(!fixed.password)throw Error('display_unavailable');
   const {host,username,port}=route;
   return {host,username,port,address:fixed.args.at(-2)!,async read(signal:AbortSignal){
    const result=await start('display',command,{context:request.context,signal},undefined,fixed);
    if(!('code' in result))throw Error('invalid_transport');
    return result;
   }};
  },
  async execute(command:string,input:Uint8Array|undefined,request:Request){
   const result=await start(input?'upload':command.startsWith('where.exe ')?'probe':
    command===r16DisplayCommand()||isR16RdpCommand(command)?'display':'verify',
    command,request,input);
   if(!('code' in result))throw Error('invalid_transport');
   return result;
  },
  async executeCommand(command:string,input:Uint8Array,request:Request){
   const msg=JSON.parse(Buffer.from(input).toString('utf8'));
   if(msg.name==='open'&&typeof msg.session==='string'&&/^[a-f0-9]{64}$/.test(msg.session)){
    shutdown={command,session:msg.session,fixed:await prepare(command,request,AbortSignal.any([binding.signal,request.signal]))};
   }
   const closing=msg.name==='close'&&Object.keys(msg.args??{}).length===0&&shutdown!==undefined&&
    shutdown.command===command&&shutdown.session===msg.session&&Number.isSafeInteger(msg.id);
   const reserved=closing?shutdown?.fixed:undefined;
   if(closing)shutdown=undefined;
   const result=await start('command',command,request,reserved?
    Buffer.from(JSON.stringify({session:msg.session,id:msg.id,name:'close',args:{}})+'\n'):input,reserved);
   if(!('code' in result))throw Error('invalid_transport');
   return result;
  },
  async launch(command:string,request:Request){
   const result=await start('launch',command,request);
   if(!('stdin' in result))throw Error('invalid_transport');
   return result;
  }
 };
}
