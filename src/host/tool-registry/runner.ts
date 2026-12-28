import {createHash} from 'node:crypto';
import {mkdir,writeFile,unlink,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import type {Binding} from './service.js';
import {refused,type Definition,type Loader,type Active} from './registry.js';
export type Capability={definition:Definition;load:Loader};

export async function resolveRunner(binding:Binding,active:Active){
 const target=await binding.target(active.turn);
 if(!target?.runner||target.blocked||!target.valid||!await target.valid())return;
 if(JSON.stringify([target.purpose,target.revision,target.blocked])!==active.target||!await active.current?.())return;
 return target;
}
export function runnerCapabilities(binding:Binding):Capability[]{
 return [{
  definition:{name:'runner.exec',version:1,scopes:['work'],effect:'write',priority:1,providerId:'runner',entrypointId:'runner.exec',
   aliases:['运行测试','运行单测','跑测试','项目测试','测试项目','run tests','run a test','远程命令','构建','编译'],tags:['test','测试','命令','build','command','wsl','powershell'],
   description:'Run a project command on the bound remote machine. Never use this for desktop input. Do not repeat a command with an unknown result.',
   timeoutMs:330000,inputSchema:{type:'object',additionalProperties:false,required:['environment','command'],properties:{
    environment:{type:'string',enum:['windows','wsl','posix']},command:{type:'string',minLength:1,maxLength:16384},
    timeoutMs:{type:'integer',minimum:100,maximum:320000}
   }}},
  load:async()=>({invoke:async(args,signal,operationId,active)=>{
   const target=await resolveRunner(binding,active);
   if(!target?.runner||signal.aborted)return refused('target_unavailable');
   const command=String(args.command);
   if(!command.trim()||command.includes('\0'))return refused('invalid_arguments');
   const environment=args.environment==='wsl'?'wsl':args.environment==='posix'?'posix':'windows';
   if(target.windows===(environment==='posix'))return refused('unsupported_environment');
   if(target.readiness?.windowsReady===false)return refused('runner_offline');
   if(environment==='wsl'&&target.readiness?.wslReady===false)return refused('wsl_unavailable');
   const info={operationId,purpose:target.purpose,alias:target.alias,revision:target.revision.slice(0,12),environment,canReplay:false};
   // Refuse the same command while the original may still be running.
   // Store no invocation text or credential. Do not include the client id,
   // transport timeout, or turn in this key: they can change on reconnect.
   const folder=join(target.runner.stateRoot,'command-fences');
   const digest=createHash('sha256').update(JSON.stringify([binding.scope,binding.task,binding.generation,
    target.purpose,target.alias,environment,command.trim()])).digest('hex');
   const marker=join(folder,digest);
   try{
    await mkdir(folder,{recursive:true,mode:0o700});
    if((await readdir(folder)).length>=4096)return refused('receipt_limit');
    await writeFile(marker,'',{flag:'wx',mode:0o600,flush:true});
   }catch(error){
    return (error as NodeJS.ErrnoException).code==='EEXIST'?
     {...refused('pending_command'),next:'Verify the previous command on the same machine. Do not retry.'}:refused('receipt_unavailable');
   }
   const release=()=>unlink(marker).catch(()=>{});
   if(signal.aborted||!await active.current?.()||!await target.valid?.()){
    await release();return refused('binding_changed');
   }
   try{
    const result=await target.runner.run({kind:'exec',command,environment:environment==='posix'?undefined:environment,signal:AbortSignal.any([signal,AbortSignal.timeout(Number(args.timeoutMs??300000))])});
    if(result.code===255||signal.aborted||!Number.isSafeInteger(result.code)||result.code<0)throw Error('connection_interrupted');
    await release();
    return {...info,state:'exited',dispatch:'sent',status:result.code===0?'verified':'error',code:result.code,
     stdout:result.stdout.slice(0,32768),stderr:result.stderr.slice(0,8192),truncated:result.stdout.length>32768||result.stderr.length>8192};
   }catch{
    return {...info,status:'error',state:'unknown',reason:'remote_command_interrupted',dispatch:'unknown',effect:'unknown'};
   }
  }})
 }];
}
