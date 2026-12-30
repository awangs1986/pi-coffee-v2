import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {rollbackSnapshot} from '../../../src/host/executor-rollback.js';
import {treeDigest} from '../../../src/host/restore-files.js';
import {isDeepStrictEqual} from 'node:util';
import {isNativeWriterCustody,type NativeWriterCustody} from '../../../src/host/native-custody.js';
import {parseSourceLines,readStableSource,sourceHash} from '../../../src/host/native/history-source.js';
import {priorHistory,withPriorHistory,visibleContextEntries} from '../../../src/host/takeover.js';
import {projectHistory,verifyPiExtensions,RpcPiSessionFactory,type RpcPiSessionFactoryOptions} from './pi-adapter.js';
import type {AgentSession} from '../../../src/host/agent-adapter.js';
import type {ExecutorReplacement,HandoffBinding,HandoffContext} from '../../../src/host/executor-handoff.js';
import type {Workspaces} from '../../../src/host/workspaces.js';

interface PiModule {path:string; sha256:string}
export interface PiExecutorOptions {
  version: string;
  user?: string;
  taskId: string;
  workspaces: Workspaces;
  sessionDir: string;
  agentDir: string;
  cli: PiModule;
  extensions: readonly (PiModule & {commands?: readonly string[]})[];
  policy?: Pick<RpcPiSessionFactoryOptions,'writerFence'|'instructions'|'env'|'envForSession'|'runtimeIdForSession'|'allowedModels'|'providerOnly'|'coffeeTools'|'workStatus'|'skills'>;
  nativeCustody: NativeWriterCustody;
  writers: ExecutorReplacement['writers'];
  fallback?: PiExecutorReplacement;
}

async function directory(path:string) {
  const info = await lstat(path,{bigint:true});
  if (!info.isDirectory() || info.uid!==BigInt(process.getuid!()) || await realpath(path)!==path)
    throw Error('Invalid Pi directory');
  return info.dev+':'+info.ino;
}

/** Inspect bounded headers first. A second file with the same ID is ambiguous
 * even if it has a different filename, cwd or modification time. */
async function nativeFile(root:string,id:string) {
  let match:string|undefined;
  const buffer = Buffer.alloc(64*1024);
  for (const name of await readdir(root)) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(root,name), info = await lstat(path);
    if (!info.isFile() || info.nlink!==1 || info.uid!==process.getuid?.() || await realpath(path)!==path)
      throw Error('Untrusted Pi history');
    const file = await open(path,'r');
    try {
      const opened = await file.stat();
      if (opened.dev!==info.dev || opened.ino!==info.ino) throw Error('Pi history replaced');
      const {bytesRead} = await file.read(buffer,0,buffer.length,0);
      const end = buffer.subarray(0,bytesRead).indexOf(10);
      if (end<0) throw Error('Incomplete Pi header');
      if (JSON.parse(buffer.toString('utf8',0,end)).id!==id) continue;
      if (match) throw Error('Duplicate Pi history');
      match = path;
    } finally { await file.close(); }
  }
  if (!match) throw Error('Missing Pi history');
  return match;
}

async function verifyModule(module:PiModule) {
  if (!module.path || module.path.trim()!==module.path || await realpath(module.path)!==module.path ||
      await treeDigest(module.path)!==module.sha256) throw Error('Pi release content changed');
}

function settings({current,thinkingLevel,context,speed}:HandoffContext['models']) {
  return {current,thinkingLevel,context,speed};
}

interface Snapshot {
  binding:string;
  path:string;
  generation:string;
  changedAt:bigint;
  length:number;
  leaf:string|null;
}

interface Attempt {
  source: Snapshot;
  rollback?:string;
  state: 'prepared'|'checking'|'granted'|'resuming'|'started'|'closed'|'denied';
}

/** One task-scoped contract between the trusted owner and a pinned Pi release.
 * No request payload, prompt or native RPC handle crosses this boundary. */
export class PiExecutorReplacement implements ExecutorReplacement {
  readonly engine = 'pi';
  readonly version: string;
  readonly rollbackVersion?: string;
  private pinned?:Pick<Snapshot,'binding'|'path'>;
  private readonly prepared = new WeakMap<HandoffContext,Attempt>();

  constructor(private readonly options:PiExecutorOptions) {
    this.version = options.version;
    this.rollbackVersion = options.fallback?.version;
    this.options = {...options, cli:{...options.cli}, extensions:structuredClone(options.extensions)};
  }

  private async binding(ctx:HandoffBinding) {
    const {workspaces,taskId,user,sessionDir,agentDir,policy} = this.options;
    if (ctx.engine!=='pi' || ctx.taskId!==taskId || ctx.user!==user || !ctx.expectedOwnerEpoch || !ctx.expectedNativeId ||
        !isNativeWriterCustody(this.options.nativeCustody) || typeof this.options.writers!=='function' ||
        workspaces.backupWriterFence && policy?.writerFence!==workspaces.backupWriterFence)
      throw Error('Invalid Pi owner');
    const task = await workspaces.lookup(taskId);
    if (!task || task.archived || (task.engine??'pi')!=='pi' || (task.workspaceKind??'chat')!==ctx.workspaceKind ||
        task.nativeBinding && (task.nativeBinding.state!=='bound' || task.nativeBinding.writers==='unknown') ||
        (task.nativeBinding?.id??task.id)!==ctx.expectedNativeId || task.recoveryReceipt?.operationId!==ctx.recoveryGeneration ||
        task.cwd!==ctx.cwd || await workspaces.file(taskId,'')!==ctx.cwd) throw Error('Pi binding changed');
    const roots = await Promise.all([sessionDir,agentDir,ctx.cwd,this.options.nativeCustody.root].map(directory));
    const segment = task.takeoverSegments?.at(-1);
    const binding = JSON.stringify([roots,task.nativeBinding,task.contextReset?.id,task.repositoryRevision,segment?.id]);
    return {binding,segment,root:task.taskRoot??(ctx.workspaceKind==='chat'?ctx.cwd:join(ctx.cwd,'.pi-coffee'))};
  }

  private async inspect(ctx:HandoffContext|HandoffBinding, previous?:Snapshot, phase:'release'|'candidate'|'exact'='exact') {
    const {binding,segment,root} = await this.binding(ctx);
    const path = await nativeFile(this.options.sessionDir,ctx.expectedNativeId);
    const {text,identity,generation} = await readStableSource(path);
    const [header,...entries] = await parseSourceLines(text);
    if (header?.type!=='session' || header.version!==3 || header.id!==ctx.expectedNativeId || header.cwd!==ctx.cwd ||
        !text.endsWith('\n')) throw Error('Invalid Pi history identity');
    const ids = new Set<string>();
    for (const entry of entries) {
      if (!entry.id || typeof entry.id!=='string' || ids.has(entry.id) || entry.parentId!=null && !ids.has(entry.parentId))
        throw Error('Invalid Pi history tree');
      ids.add(entry.id);
    }
    const leaf = entries.at(-1)?.id??null;
    const history = projectHistory(entries,leaf);
    const visible = segment ? [...await priorHistory(root,segment),...visibleContextEntries(history.entries)] : history.entries;
    if ('history' in ctx && !isDeepStrictEqual(visible,ctx.history.entries)) throw Error('Pi history changed');
    const changedAt = (await lstat(path,{bigint:true})).ctimeNs;
    const source:Snapshot = {binding:binding+identity,path,generation,leaf,length:text.length,changedAt};
    if (!previous) {
      if ('history' in ctx && ctx.history.leafId!==leaf) throw Error('Unconfirmed Pi leaf');
    } else if (!isDeepStrictEqual(source,previous)) {
      if (phase==='exact' || previous.binding!==source.binding || path!==previous.path ||
          sourceHash(text.slice(0,previous.length))!==previous.generation)
        throw Error('Pi source replaced');
      const tail = await parseSourceLines(text.slice(previous.length));
      if (!tail.length || tail.some((row,i)=>row.parentId!==(i?tail[i-1].id:previous.leaf)))
        throw Error('Pi branch changed');
      if (phase==='release') {
        // The original owner can append only its final background receipt.
        const [row] = tail;
        if (tail.length!==1 || row.type!=='custom' || row.customType!=='coffee-workspace-jobs' ||
            !row.data?.nonce || row.data.known!==true || row.data.active!==0)
          throw Error('Unexpected Pi write');
      } else {
        // On an empty branch Pi records its defaults, then the adapter restores
        // the saved selections. Require the exact final settings, no other
        // writes and no branch change. These appends still preclude rollback.
        if (!('models' in ctx) || history.entries.length || tail.some(row=>row.type!=='model_change' &&
            row.type!=='thinking_level_change' && !(row.type==='custom' && row.customType==='coffee-context-window')))
          throw Error('Unexpected Pi startup write');
        const model = tail.filter(row=>row.type==='model_change').at(-1);
        const level = tail.filter(row=>row.type==='thinking_level_change').at(-1);
        const context = tail.filter(row=>row.customType==='coffee-context-window').at(-1);
        if (model && (model.provider!==ctx.models.current?.provider || model.modelId!==ctx.models.current?.id) ||
            level && level.thinkingLevel!==ctx.models.thinkingLevel ||
            context && context.data?.preset!==ctx.models.context?.preset)
          throw Error('Unexpected Pi settings');
      }
    }
    return {source,segment,root,visible};
  }

  private async release(ctx:HandoffContext|HandoffBinding) {
    const {cli,extensions,policy} = this.options;
    const selected = 'models' in ctx ? ctx.models.current : null;
    if (!this.version?.trim() || ('models' in ctx && (!selected || !ctx.models.thinkingLevel ||
        policy?.providerOnly && policy.providerOnly!==selected.provider ||
        policy?.allowedModels && !policy.allowedModels.includes(selected.provider+'/'+selected.id))) ||
        !extensions.some(entry=>entry.commands?.includes('coffee-workspace-jobs')))
      throw Error('Incompatible Pi release');
    if (!(await lstat(cli.path)).isFile()) throw Error('Invalid Pi executable');
    for (const entry of [cli,...extensions]) await verifyModule(entry);
  }

  async preflight(ctx:HandoffContext) {
    if (this.prepared.has(ctx)) throw Error('Pi release already in progress');
    await this.release(ctx);
    const {source} = await this.inspect(ctx);
    this.prepared.set(ctx,{source,state:'prepared'});
  }

  private async rollbackEvidence(ctx:HandoffContext){
    const {sessionDir,agentDir,taskId,workspaces}=this.options;
    const task=await workspaces.lookup(taskId);
    return task&&rollbackSnapshot([ctx.cwd,task.taskRoot??ctx.cwd,agentDir,sessionDir],agentDir);
  }

  async writers(ctx:HandoffContext, phase:'source'|'candidate') {
    const attempt = this.prepared.get(ctx);
    if (!attempt) return 'unknown';
    // Once a candidate exists, a writer query can only inform rollback.
    // A later positive result can never grant a second resume.
    if (attempt.state==='closed') {
      const state = await this.options.writers(ctx,phase);
      if (state!=='quiescent') attempt.state = 'denied';
      return state;
    }
    if (phase!=='source' || attempt.state!=='prepared') return 'unknown';
    attempt.state = 'checking';
    const state = await this.options.writers(ctx,phase);
    if (state==='quiescent') {
      const {source} = await this.inspect(ctx,attempt.source,'release');
      attempt.source = source;
      if(this.options.fallback)attempt.rollback=await this.rollbackEvidence(ctx);
      attempt.state = 'granted';
    } else attempt.state = 'denied';
    return state;
  }

  async resume(ctx:HandoffContext):Promise<AgentSession> {
    const attempt = this.prepared.get(ctx);
    if (attempt?.state!=='granted') throw Error('Pi writer not released');
    attempt.state = 'resuming';
    try { return await this.open(ctx,attempt.source,attempt); }
    catch (error) {
      // Before launch the original store remains eligible for inspection.
      // A failed startup without a proven close stays in the started state.
      if (attempt.state==='resuming') attempt.state = 'closed';
      throw error;
    }
  }

  async rollback(ctx:HandoffContext):Promise<AgentSession|undefined> {
    const attempt = this.prepared.get(ctx), fallback = this.options.fallback;
    if (!fallback || attempt?.state!=='closed' || fallback.options.workspaces!==this.options.workspaces) return;
    this.prepared.delete(ctx);
    if (await this.options.writers(ctx,'candidate')!=='quiescent' ||
        await this.options.writers(ctx,'source')!=='quiescent' ||
        await fallback.options.writers(ctx,'source')!=='quiescent') return;
    // No exception for probe appends after candidate startup. Any changed
    // native bytes make automatic return to the old release unsafe.
    if(!attempt.rollback||attempt.rollback!==await this.rollbackEvidence(ctx))return;
    return fallback.open(ctx,attempt.source);
  }

  sourceDigest(){
    if(!this.pinned)throw Error('Pi route unavailable');
    return sourceHash(JSON.stringify(this.pinned));
  }
  async restore(ctx:HandoffBinding){
    await this.release(ctx);
    const {source}=await this.inspect(ctx);
    this.pinned={binding:source.binding,path:source.path};
  }
  async reopen(ctx:HandoffBinding){
    const {source}=await this.inspect(ctx);
    if(!this.pinned||source.binding!==this.pinned.binding||source.path!==this.pinned.path)
      throw Error('Pinned Pi source changed');
    return this.open(ctx,source);
  }

  private async open(ctx:HandoffContext|HandoffBinding,previous:Snapshot,attempt?:Attempt) {
    const {workspaces,taskId,agentDir,sessionDir,cli,extensions,nativeCustody,policy} = this.options;
    await this.release(ctx);
    const {source,segment,root,visible} = await this.inspect(ctx,previous);
    const env = {...policy?.env,...await policy?.envForSession?.(taskId),...await workspaces.runtimeEnvironment(taskId),
      PI_CODING_AGENT_DIR:agentDir};
    const factory = new RpcPiSessionFactory({
      nativeCustody,agentDir,sessionDir,cwd:ctx.cwd,cliPath:cli.path,
      env,args:['--no-extensions'],extensions:extensions.map(entry=>entry.path),
      instructions:policy?.instructions,writerFence:policy?.writerFence,coffeeTools:policy?.coffeeTools,workStatus:policy?.workStatus,
      allowedModels:policy?.allowedModels,providerOnly:policy?.providerOnly,
      runtimeIdForSession:policy?.runtimeIdForSession,skills:policy?.skills,
    });
    if (attempt) attempt.state = 'started';
    const raw = await factory.resumeExact(ctx.expectedNativeId,taskId,source.path);
    if (attempt) {
      const stop = raw.stop.bind(raw);
      let stopping:Promise<void>|undefined;
      raw.stop = ()=> stopping ??= stop().then(()=>{attempt.state='closed';});
    }
    try {
      const session = segment ? withPriorHistory(raw,()=>priorHistory(root,segment)) : raw;
      await session.getState();
      const owner = session.executionIdentity?.();
      if (owner?.state!=='connected' || owner.nativeId!==ctx.expectedNativeId || owner.engine!=='pi' ||
          ('models' in ctx && !isDeepStrictEqual(settings(await session.getModels()),settings(ctx.models))) ||
          !isDeepStrictEqual((await session.getHistory()).entries,visible))
        throw Error('Pi session could not resume');
      await verifyPiExtensions(session,extensions);
      await this.inspect(ctx,source,'candidate');
      this.pinned={binding:source.binding,path:source.path};
      return session;
    } catch(error) {
      await raw.stop();
      throw error;
    }
  }
}
