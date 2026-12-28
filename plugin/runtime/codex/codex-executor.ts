import {createHash} from 'node:crypto';
import {lstat,open,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import type {AgentModels,AgentSession} from '../../../src/host/agent-adapter.js';
import {isNativeWriterCustody,type NativeWriterCustody} from '../../../src/host/native-custody.js';
import {priorHistory,withPriorHistory} from '../../../src/host/takeover.js';
import type {Workspaces} from '../../../src/host/workspaces.js';
import type {ExecutorReplacement,HandoffBinding,HandoffContext} from '../../../src/host/executor-handoff.js';
import {CodexSessionFactory,type CodexSessionFactoryOptions} from './codex-adapter.js';

export interface CodexExecutorOptions {
 version:string;
 user?:string;
 taskId:string;
 workspaces:Workspaces;
 cli:{path:string;sha256:string};
 nativeCustody:NativeWriterCustody;
 runtime:Omit<CodexSessionFactoryOptions,'cliPath'|'commandArgs'|'nativeCustody'|'preparation'|'cwd'|'onBound'|'allowEmptyRecovery'> & {codexHome:string};
 writers:ExecutorReplacement['writers'];
 fallback?:CodexExecutorReplacement;
 /** Issued by the owner from the protected native store and pending-operation ledger. */
 verifyRollback?:(ctx:HandoffContext)=>Promise<{compatible:boolean;unchanged:boolean;pending:boolean}>;
}

function selection({current,thinkingLevel,context,speed}:AgentModels){
 return {current,thinkingLevel,context,speed:speed?.mode};
}

async function directory(path:string){
 const info=await lstat(path,{bigint:true});
 if(!info.isDirectory()||await realpath(path)!==path||info.uid!==BigInt(process.getuid!()))throw Error('Unknown Codex directory');
 return String(info.dev)+':'+info.ino;
}

async function executable({path,sha256}:CodexExecutorOptions['cli']){
 if(await realpath(path)!==path)throw Error('Untrusted Codex CLI');
 const file=await open(path,'r');
 try{
  const info=await file.stat();
  if(!info.isFile()||!(info.mode&0o111))throw Error('Invalid Codex CLI');
  const digest=createHash('sha256');
  for await(const chunk of file.createReadStream({autoClose:false}))digest.update(chunk);
  const seen=await lstat(path);
  if(info.dev!==seen.dev||info.ino!==seen.ino||info.ctimeMs!==seen.ctimeMs||digest.digest('hex')!==sha256)
   throw Error('Codex CLI release changed');
 }finally{await file.close();}
}
export {executable as verifyCodexExecutable};

type Snapshot={identity:string;state:'prepared'|'checking'|'granted'|'resuming'|'started'|'closed'|'denied'|'restoring'};
export class CodexExecutorReplacement implements ExecutorReplacement {
 readonly engine='codex';
 readonly version:string;
 readonly rollbackVersion?:string;
 private pinned?:string;
 private readonly prepared=new WeakMap<HandoffContext,Snapshot>();
 constructor(private readonly options:CodexExecutorOptions){
  this.version=options.version;
  this.rollbackVersion=options.fallback?.version;
  const {runtime}=options;
  this.options={...options,cli:{...options.cli},runtime:{...runtime,env:{...runtime.env},args:runtime.args?.slice(),
   allowedModels:runtime.allowedModels?.slice()}};
 }
 private async inspect(ctx:HandoffContext|HandoffBinding){
  const {user,taskId,workspaces,nativeCustody,cli,runtime}=this.options;
  if(!this.version||!ctx.expectedOwnerEpoch||ctx.engine!=='codex'||ctx.taskId!==taskId||ctx.user!==user||
     !isNativeWriterCustody(nativeCustody)||typeof this.options.writers!=='function'||
     !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ctx.expectedNativeId))throw Error('Invalid Codex owner');
  const task=await workspaces.lookup(taskId);
  if(!task||task.archived||task.engine!=='codex'||task.nativeBinding?.state!=='bound'||task.nativeBinding.writers==='unknown'||
     task.nativeBinding.id!==ctx.expectedNativeId||task.recoveryReceipt?.operationId!==ctx.recoveryGeneration||
     task.cwd!==ctx.cwd||await workspaces.file(taskId,'')!==ctx.cwd||task.workspaceKind!==ctx.workspaceKind)
   throw Error('Codex binding changed');
  if('models' in ctx && (!ctx.models.current||!ctx.models.thinkingLevel||!ctx.models.context||!ctx.models.speed||
     !ctx.history.entries.length||ctx.history.leafId!==ctx.history.entries.at(-1)?.id||
     runtime.allowedModels&&!runtime.allowedModels.includes(ctx.models.current.id))||
     ctx.workspaceKind==='project'&&!runtime.coffeeTools)throw Error('Codex context unavailable');
  await executable(cli);
  const roots=await Promise.all([ctx.cwd,runtime.codexHome,nativeCustody.root].map(directory));
  const segment=task.takeoverSegments?.at(-1);
  const root=task.taskRoot??(ctx.workspaceKind==='chat'?ctx.cwd:join(ctx.cwd,'.pi-coffee'));
  return {root,segment,identity:JSON.stringify([roots,task.nativeBinding,task.contextReset?.id,segment?.id,task.repositoryRevision])};
 }
 async preflight(ctx:HandoffContext){
  const {identity}=await this.inspect(ctx);
  if(this.prepared.has(ctx))throw Error('Codex handoff in progress');
  this.prepared.set(ctx,{identity,state:'prepared'});
 }
 async writers(ctx:HandoffContext,phase:'source'|'candidate'){
  const checked=this.prepared.get(ctx);
  if(!checked)return 'unknown';
  if(checked.state==='closed'){
   const result=await this.options.writers(ctx,phase);
   if(result!=='quiescent')checked.state='denied';
   return result;
  }
  if(phase!=='source'||checked.state!=='prepared')return 'unknown';
  checked.state='checking';
  const result=await this.options.writers(ctx,phase);
  checked.state=result==='quiescent'?'granted':'denied';
  return result;
 }
 async resume(ctx:HandoffContext):Promise<AgentSession>{
  const checked=this.prepared.get(ctx);
  if(checked?.state!=='granted')throw Error('Codex writer not released');
  checked.state='resuming';
  try{return await this.open(ctx,checked.identity,checked);}
  catch(error){
   if(checked.state==='resuming')checked.state='closed';
   throw error;
  }
 }
 async rollback(ctx:HandoffContext):Promise<AgentSession|undefined>{
  const checked=this.prepared.get(ctx);
  const {fallback,verifyRollback,workspaces}=this.options;
  if(checked?.state!=='closed'||!fallback||!verifyRollback||fallback.options.workspaces!==workspaces)return;
  checked.state='restoring';
  if(await this.options.writers(ctx,'candidate')!=='quiescent'||
     await this.options.writers(ctx,'source')!=='quiescent'||
     await fallback.options.writers(ctx,'source')!=='quiescent')return;
  const proof=await verifyRollback(ctx);
  if(proof?.compatible!==true||proof.unchanged!==true||proof.pending!==false)return;
  return fallback.open(ctx,checked.identity);
 }
 sourceDigest(){
  if(!this.pinned)throw Error('Codex route unavailable');
  return createHash('sha256').update(this.pinned).digest('hex');
 }
 async restore(ctx:HandoffBinding){
  this.pinned=(await this.inspect(ctx)).identity;
 }
 async reopen(ctx:HandoffBinding){
  if(!this.pinned)throw Error('Codex route unavailable');
  return this.open(ctx,this.pinned);
 }
 private async open(ctx:HandoffContext|HandoffBinding,original:string,checked?:Snapshot):Promise<AgentSession>{
  const {identity,root,segment}=await this.inspect(ctx);
  if(identity!==original)throw Error('Codex source changed');
  const {runtime,cli,workspaces,nativeCustody}=this.options;
  const factory=new CodexSessionFactory({...runtime,cliPath:cli.path,commandArgs:undefined,
   cwd:ctx.cwd,nativeCustody,preparation:false,onBound:undefined,allowEmptyRecovery:async()=>false,
   envForSession:async()=>({...await runtime.envForSession?.(),...await workspaces.runtimeEnvironment(ctx.taskId)})});
  let raw:AgentSession|undefined;
  try{
   if(checked)checked.state='started';
   raw=await factory.resumeExact(ctx.expectedNativeId,ctx.workspaceKind,'models' in ctx?ctx.models:undefined);
   const session=segment?withPriorHistory(raw,()=>priorHistory(root,segment)):raw;
   const history=await session.getHistory(),models=await session.getModels();
   if(session.getHistoryBinding?.()!==ctx.expectedNativeId||!history.entries.length||
      'history' in ctx&&!isDeepStrictEqual(ctx.history,history))throw Error('Codex history changed');
   if(!models.current||runtime.allowedModels&&!runtime.allowedModels.includes(models.current.id)||
      'models' in ctx&&!isDeepStrictEqual(selection(ctx.models),selection(models)))
    throw Error('Codex settings changed');
   // One app-server per replacement. Closing this session also retires its
   // command process and tool endpoint on subsequent handoff and shutdown.
   const stop=raw.stop.bind(raw);
   let closing:Promise<void>|undefined;
   raw.stop=()=>closing??=stop().finally(()=>factory.close()).then(()=>{if(checked)checked.state='closed';});
   this.pinned=identity;
   return session;
  }catch(error){
   try{await raw?.stop();}finally{await factory.close();}
   if(checked)checked.state='closed';
   throw error;
  }
 }
}
