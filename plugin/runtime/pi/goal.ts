import type {RpcClient} from '@earendil-works/pi-coding-agent';
import {createRequire} from 'node:module';
import {dirname,resolve} from 'node:path';
import type {GoalCapability,NativeGoal} from '../../../src/host/agent-adapter.js';

function record(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value);
}

type Entries = Awaited<ReturnType<RpcClient['getEntries']>>['entries'];

export function configuredGoalRoot(configured:readonly string[]) {
  try {
    const root=dirname(createRequire(import.meta.url).resolve('pi-goalplus/package.json'));
    return configured.some(path=>resolve(path)===root)?root:undefined;
  } catch {return;}
}

// Pi's agent_start/agent_settled carry no run ID. GoalPlus appends a live
// queued → running record before starting, and the matching lastSettledId
// before settlement. A message, widget or historic goal cannot do that.
export function goalPlusDispatch(configured:readonly string[],sessionId:string|undefined,data:unknown) {
  if(!sessionId||!record(data)||data.schema!==1||!record(data.goal)||!configuredGoalRoot(configured))return;
  const goal=data.goal;
  if(goal.ownerSessionId!==sessionId||goal.needsReview||typeof goal.id!=='string'||!goal.id||
     typeof goal.revision!=='number'||!Number.isSafeInteger(goal.revision)||goal.revision<1)return;
  const key=JSON.stringify([sessionId,goal.id,goal.revision]);
  const previous=typeof goal.lastSettledId==='string'?goal.lastSettledId:undefined;
  const active=goal.status==='active';
  if(!goal.dispatch&&previous)return {key,id:previous,active,phase:'settled' as const};
  const dispatch=goal.dispatch;
  if(!record(dispatch)||dispatch.revision!==goal.revision||typeof dispatch.id!=='string'||!dispatch.id||
     (dispatch.phase!=='queued'&&dispatch.phase!=='running'))return;
  return {key,id:dispatch.id,previous,active,phase:dispatch.phase} as const;
}

// Inspect the active branch only. A cleared state on this branch supersedes
// old goals, and a command from some other extension must never be selected.
export async function goalPlusCapability(client:RpcClient,configured:readonly string[]):Promise<GoalCapability> {
  const commands=(await client.getCommands()).filter(c=>c.name==='goal');
  if (!commands.length) return 'single';
  if (commands.length!==1 || commands[0].source!=='extension') return 'unavailable';
  const root=configuredGoalRoot(configured);
  if (!root) return 'unavailable';
  const command=commands[0] as unknown as Record<string,unknown>;
  const path=record(command.sourceInfo) ? command.sourceInfo.path : command.path;
  if (typeof path==='string' && resolve(path)!==resolve(root,'src/index.ts')) return 'unavailable';
  const goal=branchGoal(await client.getEntries());
  if(goal===undefined)return 'unavailable';
  return goal===null||goal.status==='complete'?'goal':'conflict';
}

// Read-only evidence for an idle check, including restored sessions that
// emitted no live dispatch. This cannot identify or authorize a native run.
export function goalPlusBusy(configured:readonly string[],snapshot:Awaited<ReturnType<RpcClient['getEntries']>>){
  if(!configuredGoalRoot(configured))return false;
  const goal=branchGoal(snapshot);
  if(goal===null)return false;
  if(!goal)return;
  if(goal.status==='active'||goal.dispatch!==undefined)return true;
  if(['paused','blocked','complete','usageLimited','budgetLimited'].includes(String(goal.status)))return false;
}

function branchGoal({entries,leafId}:Awaited<ReturnType<RpcClient['getEntries']>>){
  const byId=new Map(entries.map(entry=>[entry.id,entry]));
  let id=leafId;
  while (id) {
    const entry=byId.get(id);
    if (!entry) return;
    byId.delete(id);
    if (entry.type==='custom' && entry.customType==='pi-goalplus:state') {
      const data=entry.data;
      if (!record(data) || data.schema!==1) return;
      return data.goal===null||record(data.goal)?data.goal:undefined;
    }
    id=entry.parentId;
  }
  return null;
}

// Operation identity travels in the native criterion ID, never in a command
// credential. Only GoalPlus's own running dispatch can confirm a first run.
function firstRun(entries:Entries,goal:NativeGoal,sessionId:string) {
  for (const entry of entries) {
    if (entry.type!=='custom' || entry.customType!=='pi-goalplus:state' || !record(entry.data)) continue;
    const saved=entry.data.goal;
    if (!record(saved) || saved.objective!==goal.objective || saved.revision!==1 ||
        saved.ownerSessionId!==sessionId || saved.status!=='active' ||
        !Array.isArray(saved.criteria) || saved.criteria.length!==1 || saved.criteria[0]?.id!==goal.operationId ||
        !record(saved.dispatch) || saved.dispatch.phase!=='running' || saved.dispatch.revision!==1 ||
        typeof saved.dispatch.id!=='string' || !saved.dispatch.id) continue;
    return {nativeRunId:saved.dispatch.id};
  }
}

export async function startGoalPlus(client:RpcClient,goal:NativeGoal,modelAllowed:(provider:unknown,id:unknown)=>boolean) {
  const state=await client.getState();
  if (state.sessionId!==goal.binding || state.isStreaming || state.isCompacting || state.pendingMessageCount ||
      !modelAllowed(state.model?.provider,state.model?.id)) throw Error('Pi is not ready for a goal');
  const definition={
    objective:goal.objective,
    constraints:['「授权执行」仅限原目标及其全部约束，审批由用户决定。遇到需用户决定的阻塞请停下说明。'],
    criteria:[{id:goal.operationId,requirement:'按原目标及全部约束完成工作。',verification:'核对每项原始要求，提供可以复核的实际验收证据。'}],
  };
  const since=(await client.getEntries()).entries.at(-1)?.id;
  let started!:()=>void;
  const firstStart=new Promise<void>(resolve=>{started=resolve;});
  const unsubscribe=client.onEvent(event=>{if (event.type==='agent_start') started();});
  let timer:NodeJS.Timeout|undefined;
  try {
    await goal.authorize();
    await client.prompt('/goal start '+JSON.stringify(definition));
    await Promise.race([firstStart,new Promise<void>(resolve=>{timer=setTimeout(resolve,3000);})]);
    const receipt=firstRun((await client.getEntries(since)).entries,goal,state.sessionId);
    if (!receipt || (await client.getState()).sessionId!==state.sessionId) throw Error('Pi goal start unconfirmed');
    return receipt;
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}
