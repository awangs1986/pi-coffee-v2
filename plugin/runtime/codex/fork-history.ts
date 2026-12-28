import {resolve} from 'node:path';
import {checkPreparation} from '../../../src/host/preparation-execution.js';
import {FORK_NATIVE_METADATA_BYTES,FORK_NATIVE_PAGE_TURNS,FORK_NATIVE_PAGE_TARGET,FORK_NATIVE_READ_BYTES} from '../../../src/host/fork-evidence.js';
import type {CodexAppServer,Obj} from './rpc.js';

// Direct cold reads also need a deadline even outside a preparation operation.
const FORK_PAGE_MS=60_000;
const MAX_CURSOR_BYTES=16*1024;

/** Cold source inspection may see an unloaded thread. A live preparation
 * session must be verifiably idle before accepting its final answer. */
export async function scanForkTurns(server:CodexAppServer,id:string,cwd:string,phase:'source'|'preparation',visit?:(turn:Obj)=>void){
  const statuses=phase==='source'?['idle','notLoaded']:['idle'];
  const result=await server.request('thread/read',{threadId:id,includeTurns:false},FORK_PAGE_MS) as Obj;
  const thread=result.thread as Obj|undefined;
  if(!thread||thread.id!==id||typeof thread.cwd!=='string'||resolve(thread.cwd)!==resolve(cwd)||!statuses.includes(String((thread.status as Obj)?.type)))throw Error('Fork source is not provably idle and owned');
  if(Buffer.byteLength(JSON.stringify(thread))>FORK_NATIVE_METADATA_BYTES)throw Error('Native Fork metadata exceeds its 32 MiB read budget');
  const seen=new Set<string>(),turnIds=new Set<string>(),meter={bytes:0};
  let cursor:string|undefined,remaining=10_000,limit=FORK_NATIVE_PAGE_TURNS;
  while(remaining>0){
    checkPreparation();
    const before=meter.bytes;
    const result=await server.request('thread/turns/list',{threadId:id,limit:Math.min(limit,remaining),sortDirection:'asc',itemsView:'full',...(cursor?{cursor}:{})},FORK_PAGE_MS,meter) as Obj;
    if(meter.bytes>FORK_NATIVE_READ_BYTES)throw Error('Native Fork exceeded the 1 GiB cumulative read budget; original history is retained');
    if(!Array.isArray(result?.data)||result.data.length>Math.min(limit,remaining)||(!result.data.length&&result.nextCursor!=null))throw Error('Native Fork history is unavailable');
    const turns=result.data as Obj[];
    remaining-=turns.length;
    // A single turn may exceed the target. Process it once, then adapt the
    // next request without replaying a cursor or dropping any evidence.
    const size=meter.bytes-before;
    if(size>FORK_NATIVE_PAGE_TARGET)limit=Math.max(1,Math.floor(turns.length*FORK_NATIVE_PAGE_TARGET/size));
    else if(size<FORK_NATIVE_PAGE_TARGET/2)limit=Math.min(FORK_NATIVE_PAGE_TURNS,limit+1);
    for(const turn of turns){
      checkPreparation();
      // Distinct opaque cursors can still point to overlapping history.
      // Never silently duplicate tool results or discard a conflicting turn.
      if(typeof turn?.id!=='string'||!turn.id||turn.id.length>1024||turnIds.has(turn.id))
        throw Error('Native Fork turn identity missing or repeated; original history is retained');
      turnIds.add(turn.id);
      if(!Array.isArray(turn?.items)||turn.itemsView==='notLoaded'||turn.itemsView==='summary')throw Error('Native Fork history items are unavailable');
      if(!['completed','failed','interrupted'].includes(String(turn.status)))throw Error('Source has running work');
      for(const item of turn.items as Obj[]){
        checkPreparation();
        if(item.status==='inProgress')throw Error('Source tool work is active');
        if(item.type==='commandExecution'&&item.processId&&item.exitCode==null)throw Error('Source background work is active');
        if(item.type==='collabAgentToolCall'&&Object.values((item.agentsStates??{}) as Obj).some(child=>!['completed','shutdown'].includes(String((child as Obj)?.status))))throw Error('Source child work is active or unknown');
      }
      visit?.(turn);
    }
    if(result.nextCursor==null){cursor=undefined;break;}
    if(typeof result.nextCursor!=='string'||!result.nextCursor||Buffer.byteLength(result.nextCursor)>MAX_CURSOR_BYTES||seen.has(result.nextCursor))throw Error('Native Fork history cursor did not advance');
    cursor=result.nextCursor;seen.add(cursor);
  }
  if(cursor)throw Error('Native Fork history exceeds its page budget');
  checkPreparation();
  const after=(await server.request('thread/read',{threadId:id,includeTurns:false},FORK_PAGE_MS) as Obj).thread as Obj;
  checkPreparation();
  if(!after||after.id!==id||after.cwd!==thread.cwd||after.updatedAt!==thread.updatedAt||!statuses.includes(String((after.status as Obj)?.type)))throw Error('Source changed during Fork snapshot');
  return thread;
}
