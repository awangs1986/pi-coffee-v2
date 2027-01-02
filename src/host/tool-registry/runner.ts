import {createHash} from 'node:crypto';
import {mkdir,writeFile,unlink,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {stageProjectInputs,ProjectSourceUnavailable,UnverifiedEnvironment} from './project-inputs.js';
import {validRunnerDirectory,type RunnerOperation} from '../runner-ssh.js';
import type {Binding} from './service.js';
import {refused,type Definition,type Loader,type Active} from './registry.js';
export type Capability={definition:Definition;load:Loader};

type TargetIdentity=Pick<NonNullable<Awaited<ReturnType<Binding['target']>>>,'purpose'|'revision'|'blocked'|'workVersion'>;
export function targetId(target?:TargetIdentity){
 // Keep the existing dedicated and saved-SSH receipt identities unchanged.
 return JSON.stringify([target?.purpose,target?.revision,target?.blocked,...(target?.workVersion?[target.workVersion]:[])]);
}

export async function resolveRunner(binding:Binding,active:Active){
 const selected=await binding.target(active.turn);
 const target=active.route?.intent==='maintain'?
  selected?.validLogin&&{...selected,valid:selected.validLogin}:selected;
 if(!target?.runner||target.blocked||!target.valid||!await target.valid())return;
 if(targetId(target)!==active.target||!await active.current?.())return;
 if(active.route?.intent==='test'||active.route?.intent==='maintain'){
  // The SSH dispatcher checks this after DNS, immediately before spawn.
  // Cleanup carries no project bytes and only requires a live destination.
  const run=(op:RunnerOperation,source?:()=>Promise<boolean>)=>target.runner.run(op,
   source?async()=>!!await active.current?.()&&source():active.current);
  return {...target,runner:{...target.runner,run}};
 }
 return target;
}
// An intent label alone cannot turn an arbitrary project command into
// maintenance. Accept complete read-only forms with literal arguments.
function maintenanceCommand(environment:string,command:string){
 if(environment==='wsl'||/[\r\n]/.test(command))return false;
 if(command==='hostname')return true;
 if(environment==='windows')return /^(?:Get-Service -Name [a-z0-9_][a-z0-9_.-]{0,127}|Get-Content -LiteralPath [a-z]:\\(?:[a-z0-9_-]+\\)*[a-z0-9_.-]+\.log -Tail [1-9]\d{0,2})$/i.test(command);
 return /^(?:uptime|df -h|systemctl is-active [a-zA-Z0-9_][a-zA-Z0-9_.@-]{0,127}|tail -n [1-9]\d{0,2} \/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)$/.test(command);
}
// Observe test-case events in the bound receiver's output. A shell exit,
// dependency collection or a zero-test summary provides no such evidence.
// Other runners can emit the versioned line from a case-start hook.
function observedCase(stdout:string,stderr:string){
 const report=(stdout+'\n'+stderr).replace(/\x1b\[[0-9;]*m/g,'');
 const tap=/^TAP version 1[34]\r?$/m.test(report);
 for(const line of report.split(/\r?\n/)){
  if(line==='COFFEE_TEST_CASE_STARTED_V1')return true;
  if(/^[ \t]*(?:Tests[ \t]+|=+[ \t]+)[1-9]\d* (?:failed|passed)\b/.test(line)||
     /^(?:--- (?:FAIL|PASS): \S+ \(|test \S+ \.\.\. (?:ok|FAILED)[ \t]*$)/.test(line))return true;
  // TAP also emits a failing *file* and a fail count when the module
  // loader fails before any case runs. Require a named case instead.
  const entry=tap&&/^[ \t]*(?:not )?ok [1-9]\d* - (.+)$/i.exec(line);
  if(entry&&!/# (?:SKIP|TODO)\b|\.[cm]?[jt]sx?(?::\d+)*\s*$/i.test(entry[1]))return true;
 }
 return false;
}
export function runnerCapabilities(binding:Binding):Capability[]{
 return [{
  definition:{name:'runner.exec',version:1,scopes:['work'],effect:'write',priority:1,providerId:'runner',entrypointId:'runner.exec',
   aliases:['日志','logs','运行测试','运行单测','跑测试','项目测试','测试项目','run tests','run a test','远程命令','构建','编译'],tags:['test','测试','命令','build','command','wsl','powershell'],
   description:'Run a project command on the bound remote machine. Pass an explicit user-specified directory in workdir. Use workdir=login for directory-independent commands or to find an alternative to the configured default on the same machine and login. Never test on the production Host. No GUI input or replay of unknown actions.',
   timeoutMs:330000,inputSchema:{type:'object',additionalProperties:false,required:['environment','command'],properties:{
    environment:{type:'string',enum:['windows','wsl','posix']},command:{type:'string',minLength:1,maxLength:16384},
    workdir:{type:'string',minLength:1,maxLength:1024,description:'Omit for the configured default folder. login: start in the same account login folder. If the user names a directory, pass its absolute remote path. A failed explicit directory stops the command. Staged inputs use their own verified directory.'},
    inputs:{type:'array',minItems:1,maxItems:32,items:{type:'string',minLength:1,maxLength:220},
     description:'Relative project source files to copy with local edits and run in an isolated directory. Required across personal project machines. No credentials.'},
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
   const inputs=args.inputs as string[]|undefined;
   if(active.equivalent&&!inputs)return refused('project_inputs_required');
   const maintenance=active.route?.intent==='maintain';
   if(maintenance&&(inputs||!maintenanceCommand(environment,command)))return refused('maintenance_command_required');
   const workdir=typeof args.workdir==='string'?args.workdir:'configured';
   const explicit=workdir!=='configured'&&workdir!=='login';
   if(explicit&&(inputs||maintenance||!validRunnerDirectory(workdir,environment)))return refused('invalid_arguments');
   const directoryPolicy=inputs?'staged':maintenance||workdir==='login'?'login':explicit?'explicit':'configured';
   const source=maintenance?undefined:await binding.projectInput(active.turn);
   if(typeof source==='string')return refused(source);
   if(source===null)return refused('project_connection_unavailable');
   if(source&&!inputs)return {...refused('project_inputs_required'),next:'List the required relative project files in inputs. Do not run a stale checkout.'};
   if(inputs&&(environment==='wsl'||target.purpose==='sshme'))return refused('unsupported_project_copy');
   const info={operationId,purpose:target.purpose,alias:target.alias,revision:target.revision.slice(0,12),environment,directoryPolicy,canReplay:false};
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
   const deadline=AbortSignal.any([signal,AbortSignal.timeout(Number(args.timeoutMs??300000))]);
   let staged:Awaited<ReturnType<typeof stageProjectInputs>>|undefined;
   if(inputs){
    try{
     staged=await stageProjectInputs({workspace:binding.workspace,source,target,operationId,inputs,signal:deadline,equivalent:active.equivalent});
     if(!await active.current?.()||!await target.valid()||deadline.aborted)throw Error('target_changed');
    }catch(error){
     await staged?.cleanup().catch(()=>{});
     await release();
     const reason=error instanceof Error?error.message:'';
     return {phase:'inputs',businessStarted:'not_started',...refused(error instanceof ProjectSourceUnavailable||error instanceof UnverifiedEnvironment||
      ['invalid_project_inputs','target_changed'].includes(reason)?reason:'project_transfer_failed')};
    }
   }
   try{
    const run=staged?.run??target.runner.run;
    const payload=staged?staged.command(command):command;
    const result=await run({kind:'exec',command:payload,reportStart:true,environment:environment==='posix'?undefined:environment,signal:deadline,
     ...(maintenance?{workdir:'login'}:workdir!=='configured'?{workdir}:{}),
     ...(staged?{inputPrefix:payload.length-command.length}:{})});
    const start=result.execution;
    if(start?.phase==='authentication'||start?.phase==='connection'){
     await release();
     return {...info,...start,state:'exited',dispatch:'not_sent',status:'error',code:result.code};
    }
    if(result.code===255||signal.aborted||!Number.isSafeInteger(result.code)||result.code<0||start?.businessStarted==='unknown'){
     // Keep the command fence and the original evidence on a lost response.
     const observed=active.route?.intent==='test'&&start?.businessStarted==='started'&&observedCase(result.stdout,result.stderr);
     return {...info,...start,...(observed?{testStarted:true}:{}),businessStarted:start?.businessStarted??'unknown',status:'error',state:'unknown',
      phase:start?.phase??'transport',reason:'remote_command_interrupted',dispatch:'unknown',effect:'unknown'};
    }
    await release();
    const cleanup=staged?await staged.cleanup().then(()=>'complete',()=>'incomplete'):undefined;
    const evidence=active.route?.intent==='test'?{testStarted:start?.businessStarted!=='not_started'&&observedCase(result.stdout,result.stderr)}:{};
    return {...info,...(start??{phase:'command',businessStarted:'started'}),...evidence,...(staged?{inputsDigest:staged.digest,inputsCount:inputs!.length,cleanup}:{}),state:'exited',dispatch:'sent',status:result.code===0?'verified':'error',code:result.code,
     stdout:result.stdout.slice(0,32768),stderr:result.stderr.slice(0,8192),truncated:result.stdout.length>32768||result.stderr.length>8192};
   }catch(error){
    if(error instanceof ProjectSourceUnavailable||error instanceof Error&&['local_target','runner_offline','testing_policy_unknown'].includes(error.message)){
     await staged?.cleanup().catch(()=>{});
     await release();
     return {...refused(error.message),phase:'connection',businessStarted:'not_started'};
    }
    return {...info,phase:'transport',businessStarted:'unknown',status:'error',state:'unknown',reason:'remote_command_interrupted',dispatch:'unknown',effect:'unknown'};
   }
  }})
 }];
}
