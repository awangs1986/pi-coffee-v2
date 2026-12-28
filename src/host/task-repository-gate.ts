import {bounded} from './preparation-execution.js';
import type {Conversation,Workspaces} from './workspaces.js';

// Like the lifecycle lock, this gate belongs to the workspace authority, not to
// a particular socket or user alias. Ordinary reads still run concurrently with
// prompts. Only a directory change needs the old, path-dependent work to drain.
class RepositoryGate {
  private readonly handingOff=new Map<string,Promise<void>>();
  private readonly changing=new Set<string>();
  private readonly uses=new Map<string,Set<Promise<void>>>();

  enter(id:string):()=>void {
    if(this.changing.has(id))throw Error('Task repository change in progress');
    const reads=this.uses.get(id)??new Set<Promise<void>>();
    let done!:()=>void;
    const pending=new Promise<void>(resolve=>{done=resolve;});
    reads.add(pending);
    this.uses.set(id,reads);
    return ()=>{
      if(!reads.delete(pending))return;
      if(!reads.size)this.uses.delete(id);
      done();
    };
  }

  blockUnresolved(id:string) { this.changing.add(id);return ()=>{this.changing.delete(id);}; }

  // The browser refreshes files and repository status when a turn settles.
  // Wait only for an in-process executor handoff, never a directory change
  // or an unresolved owner. Re-enter the ordinary gate after the wait.
  async enterRead(id:string){
    const pending=this.handingOff.get(id);
    if(pending)await bounded(()=>pending,10_000);
    return this.enter(id);
  }

  tryHoldIdle(id:string) {
    if(this.changing.has(id))throw Error('Task repository change in progress');
    if(this.uses.get(id)?.size)return;
    let resolve!:()=>void;
    const promise=new Promise<void>(done=>{resolve=done;});
    this.changing.add(id);
    this.handingOff.set(id,promise);
    const finish=(confirmed:boolean)=>{
      if(this.handingOff.get(id)!==promise)return;
      this.handingOff.delete(id);
      if(confirmed)this.changing.delete(id);
      resolve();
    };
    return {release:()=>finish(true),unresolved:()=>finish(false)};
  }

  /** The caller holds the lifecycle lock across this entire operation. */
  async change<T>(id:string,run:()=>Promise<T>):Promise<T>{
    if(this.changing.has(id))throw Error('Task repository change in progress');
    this.changing.add(id);
    try{
      const reads=this.uses.get(id);
      if(reads?.size){
        try{await bounded(()=>Promise.all([...reads]),15_000);}
        catch{throw Error('Repository operations are still running. Wait for them to finish before switching.');}
      }
      return await run();
    }finally{this.changing.delete(id);}
  }
}

const gates=new WeakMap<Workspaces,RepositoryGate>();
export function taskRepositoryGate(workspaces:Workspaces){
  let gate=gates.get(workspaces);
  if(!gate){gate=new RepositoryGate();gates.set(workspaces,gate);}
  return gate;
}

export function checkRepositoryRevision(task:Conversation|undefined,expected:unknown,required=false):asserts task is Conversation {
  if(!task)throw Error('Unknown workspace');
  const revision=task.repositoryRevision??0;
  // Legacy callers can only act on tasks that never changed their repository.
  if(!required&&expected===undefined&&revision===0)return;
  if(!Number.isSafeInteger(expected)||expected!==revision)throw Error('Repository changed. Refresh the task before continuing.');
}

// A failed clone can include Git command arguments, credential-bearing URLs
// or remote stderr. Return actionable local validation messages only.
export function repositoryError(error:unknown):string{
  if(!(error instanceof Error)||'cmd' in error||'stderr' in error||'stdout' in error||
     /(?:https?|ssh):\/\/|[\r\n]|\b(?:token|authorization|password)\s*[:=]/i.test(error.message)){
    return 'Repository operation failed. Check the remote, branch and account permissions.';
  }
  return error.message.slice(0,500);
}

/** Older workspace endpoints can also return a Conversation, either directly
 * or in a preparation receipt. Keep parked checkout metadata Host-private.
 * A diff's repositories array is a separate, public data structure. */
export function workspaceResult(value:unknown):unknown{
  if(!value||typeof value!=='object'||Array.isArray(value))return value;
  if('task' in value&&value.task)return {...value,task:workspaceResult(value.task)};
  if('repositories' in value&&'cwd' in value&&'id' in value&&!Array.isArray(value.repositories)){
    const {repositories:_private,...visible}=value;
    return visible;
  }
  return value;
}
