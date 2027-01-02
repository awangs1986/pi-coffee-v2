import type {GoalState} from '../../../src/shared/protocol.js';
import type {GoalCapability,NativeGoal} from '../../../src/host/agent-adapter.js';
import {UnsupportedRpcMethod,type CodexAppServer,type Obj} from './rpc.js';

/** Bounded engine-neutral display data; never exposes native thread IDs. */
export function codexGoal(value:unknown):GoalState|null {
  if(value===null)return null;
  if(!value||typeof value!=='object')throw Error('Native goal state is unavailable');
  const goal=value as Record<string,unknown>;
  if(typeof goal.objective!=='string'||goal.objective.length>4000||!['active','paused','blocked','usageLimited','budgetLimited','complete'].includes(String(goal.status)))throw Error('Native goal state is unavailable');
  const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
  return {objective:goal.objective,status:goal.status as GoalState['status'],
    ...(count(goal.tokensUsed)===undefined?{}:{tokensUsed:count(goal.tokensUsed)}),
    ...(count(goal.timeUsedSeconds)===undefined?{}:{timeUsedSeconds:count(goal.timeUsedSeconds)}),
    ...(goal.tokenBudget===null?{tokenBudget:null}:count(goal.tokenBudget)===undefined?{}:{tokenBudget:count(goal.tokenBudget)})};
}

async function readGoal(server:CodexAppServer,threadId:string) {
  const read=await server.request('thread/goal/get',{threadId},6000) as Obj;
  return codexGoal(read?.goal);
}

export async function goalCapability(server:CodexAppServer,threadId:string,check:'new-goal'|'idle'='new-goal'):Promise<GoalCapability> {
  try {
    const goal=await readGoal(server,threadId);
    return goal&&(check==='new-goal'||goal.status==='active') ? 'conflict' : 'goal';
  } catch (error) {
    // Only a method-not-found response to the read-only probe proves absence.
    return error instanceof UnsupportedRpcMethod ? 'single' : 'unavailable';
  }
}

// An already connected thread can start advancing as soon as a goal is
// set. Compare the live turn sequence and fresh native history before a
// client-supplied first turn. Any missing evidence leaves delivery unknown.
async function idleHead(server:CodexAppServer,threadId:string) {
  const result=await server.request('thread/read',{threadId,includeTurns:false},6000) as Obj;
  const thread=result.thread as Obj;
  if (thread?.id!==threadId || (thread.status as Obj)?.type!=='idle') throw Error('Thread is not idle');
  const page=await server.request('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'full'},6000) as Obj;
  if (!Array.isArray(page?.data)) throw Error('Missing thread history');
  if (!page.data.length) return null;
  const turn=page.data[0] as Obj;
  if (typeof turn?.id!=='string' || !turn.id || !['completed','failed','interrupted'].includes(String(turn.status)))
    throw Error('Unconfirmed thread history');
  return turn.id;
}

export async function activateGoal(server:CodexAppServer,goal:NativeGoal,now:()=>{thread:string;revision:number;
  idle:boolean;started?:string},observe:(value:GoalState)=>void) {
  const {binding:threadId,objective}=goal;
  const before=now();
  if (before.thread!==threadId || !before.idle) throw Error('Codex session changed');
  const head=await idleHead(server,threadId);
  if (await readGoal(server,threadId)) throw Error('Codex already has a goal');
  const unchanged=()=>{
    const current=now();
    return current.thread===threadId && current.idle && current.revision===before.revision;
  };
  await goal.authorize();
  if (!unchanged()) throw Error('Codex session changed');
  // Use the structured objective field. A work string such as "clear"
  // cannot be interpreted as a native control command.
  const set=await server.request('thread/goal/set',{threadId,objective,origin:'user'},10000) as Obj;
  const accepted=codexGoal(set?.goal);
  if (accepted?.objective!==objective) throw Error('Unconfirmed Codex objective');
  const read=await readGoal(server,threadId);
  if (read?.objective!==objective || now().thread!==threadId) throw Error('Unconfirmed Codex objective');
  observe(read);
  const started=now().started;
  if (started) return {nativeRunId:started};
  if (!unchanged() || read.status!=='active' || accepted.status!=='active' || await idleHead(server,threadId)!==head)
    throw Error('First goal turn unconfirmed');
  await goal.authorize();
  if (!unchanged()) throw Error('First goal turn unconfirmed');
}
