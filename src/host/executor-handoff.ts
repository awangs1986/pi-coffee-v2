import {randomUUID} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {durableJson, exists, privateDir, readJson, sha, syncDir} from './restore-files.js';
import type {AgentHistory, AgentModels, AgentSession} from './agent-adapter.js';
import type {SessionState} from '../shared/protocol.js';

/** A manager-only request. Neither the target nor a replacement comes from
 * an HTTP body, a native tool or a browser-supplied path. */
export interface HandoffTarget {
  user?: string;
  taskId: string;
  engine: 'pi' | 'codex';
  expectedOwnerEpoch: string;
  expectedNativeId: string;
}

export interface ExecutorRelease {
  engine:'pi'|'codex';
  version:string;
  cli:{path:string;sha256:string};
  extensions?:readonly {path:string;sha256:string;commands?:readonly string[]}[];
}

export interface HandoffBinding extends HandoffTarget {
  cwd: string;
  workspaceKind: 'chat' | 'project';
  recoveryGeneration?: string;
}
export interface HandoffContext extends HandoffBinding {
  models: AgentModels;
  history: AgentHistory;
}

export interface ExecutorReplacement {
  engine: 'pi' | 'codex';
  version: string;
  /** A trusted, package-backed replacement retains its task-specific route
   * across idle retirement. No executable paths enter the durable journal. */
  readonly route?:{digest:string;sourceDigest():string;commit():void};
  readonly rollbackRoute?:ExecutorReplacement['route'];
  /** Read-only validation. Must not launch the replacement. */
  preflight(context: HandoffContext, matches?:AgentSession['matchesExecutor']): Promise<void>;
  writers(context: HandoffContext, phase: 'source'|'candidate'): Promise<'quiescent'|'active'|'unknown'>;
  /** Resume the exact binding and verify its history and settings before returning. */
  resume(context: HandoffContext): Promise<AgentSession>;
  /** Only a pinned, compatible predecessor may reopen the binding. Before
   * starting it, prove no candidate writes or effects, no pending operations,
   * and quiescence of every involved writer group. Refuse if in doubt. */
  readonly rollbackVersion?: string;
  rollback?(context: HandoffContext): Promise<AgentSession | undefined>;
}

export interface HandoffResult {
  status: 'ready' | 'blocked' | 'switched' | 'unknown' | 'rolled_back';
  reason?: string;
  ownerEpoch?: string;
  version?: string;
}

export async function requireIdleExecution(session: AgentSession, target: HandoffTarget, mode:'probe'|'transfer'='transfer'): Promise<SessionState> {
  const state = await session.getState();
  if (state.isStreaming !== false || state.isCompacting || state.pendingMessageCount || state.runningSubagents)
    throw Error('Native task busy');
  const background = mode==='probe' ? session.probeBackgroundState?.() : await session.backgroundState?.();
  const owner = session.executionIdentity?.();
  if (background?.known !== true || background.active !== 0 || owner?.state !== 'connected'
      || owner.engine !== target.engine || owner.nativeId !== target.expectedNativeId)
    throw Error('Native ownership or activity unknown');
  return state;
}

/** An unfinished release is not proof that either side owns the native
 * writer. Keep its lifecycle gate closed even across a manager restart. */
const bindingDigest=(ctx:Omit<HandoffBinding,'expectedOwnerEpoch'>)=>
  sha(JSON.stringify([ctx.user,ctx.taskId,ctx.engine,ctx.expectedNativeId,ctx.cwd,ctx.recoveryGeneration]));
async function* records(root:string){
  const dir = join(root,'.coffee','executor-handoffs');
  if (!await exists(dir)) return;
  await privateDir(dir);
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.json')) continue;
    const row = await readJson(join(dir,name));
    if (row.schema !== 1 || row.id + '.json' !== name || typeof row.taskId !== 'string' ||
        !['releasing','cancelled','switched','rolled_back'].includes(row.phase)) throw Error('Invalid executor handoff record');
    yield row;
  }
}
export async function unresolvedHandoffs(root: string) {
  const tasks=new Set<string>();
  const routes=join(root,'.coffee','executor-routes');
  if(await exists(routes)){
    await privateDir(routes);
    for(const name of await readdir(routes)){
      if(!name.endsWith('.json'))continue;
      const row=await readJson(join(routes,name));
      if(typeof row.taskId!=='string'||sha(row.taskId)+'.json'!==name)throw Error('Invalid executor route');
      tasks.add(row.taskId);
    }
  }
  for await(const row of records(root)){
    // A cold owner does not have the resident's verified release capability.
    // Keep the task fenced until a compatible route is explicitly requalified.
    if (row.phase === 'releasing' || (['switched','rolled_back'].includes(row.phase) && row.routeDigest!==undefined)) tasks.add(row.taskId);
  }
  return tasks;
}

// A route head is written first. A crash before the matching handoff result
// remains unresolved. Neither a lone old success nor a missing history entry
// can authorize the previous factory to open this task.
export async function coldRoute(root:string,binding:Omit<HandoffBinding,'expectedOwnerEpoch'>,release:ExecutorRelease){
  const dir=join(root,'.coffee','executor-routes');
  await privateDir(dir);
  const head=await readJson(join(dir,sha(binding.taskId)+'.json'));
  let found=false;
  for await(const row of records(root)){
    if(row.taskId!==binding.taskId)continue;
    if(row.phase==='releasing')throw Error('Unresolved executor handoff');
    if(row.id===head.id&&['switched','rolled_back'].includes(row.phase)&&sha(JSON.stringify(row))===sha(JSON.stringify(head)))found=true;
  }
  if(!found||!head.ownerEpoch||head.engine!==binding.engine||head.binding!==bindingDigest(binding)||
     head.version!==release.version||head.routeDigest!==sha(JSON.stringify(release))||
     typeof head.sourceDigest!=='string'||!/^([a-f0-9]{64})$/.test(head.sourceDigest))
    throw Error('Executor route proof unavailable');
  return {binding:{...binding,expectedOwnerEpoch:String(head.ownerEpoch)},sourceDigest:String(head.sourceDigest)};
}

export async function releasing(root: string, context: HandoffContext, version: string, rollbackVersion?: string, routeDigest?:string, rollbackDigest?:string) {
  const dir = join(root,'.coffee','executor-handoffs');
  await privateDir(dir,true);
  await syncDir(join(root,'.coffee'));
  const {taskId,engine,expectedOwnerEpoch} = context;
  const binding = bindingDigest(context);
  const row = {schema:1,id:randomUUID(),taskId,engine,expectedOwnerEpoch,binding,version,routeDigest};
  const file = join(dir,row.id+'.json');
  const commit = async (phase:'releasing'|'cancelled'|'switched'|'rolled_back',ownerEpoch?:string,sourceDigest?:string) => {
    const receipt={...row,phase,ownerEpoch,sourceDigest,
      ...(phase==='releasing'?{rollbackVersion,rollbackDigest}:{}),
      ...(phase==='rolled_back'?{candidateVersion:version,candidateDigest:routeDigest,version:rollbackVersion,routeDigest:rollbackDigest}:{})};
    if((phase==='switched'||phase==='rolled_back')&&receipt.routeDigest){
      const routes=join(root,'.coffee','executor-routes');
      await privateDir(routes,true);
      await syncDir(join(root,'.coffee'));
      await durableJson(join(routes,sha(taskId)+'.json'),receipt);
    }
    await durableJson(file,receipt);
  };
  await commit('releasing');
  return commit;
}
