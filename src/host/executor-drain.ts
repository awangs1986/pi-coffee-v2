import type {ExecutorReplacement,HandoffResult,HandoffTarget} from './executor-handoff.js';
import type {HostSession} from './session.js';

type Waiting='control'|'native'|'children'|'goal'|'queue'|'tools'|'activity_unknown';
interface Hooks {
 session:(target:HandoffTarget)=>Promise<HostSession|undefined>;
 tools:(target:HandoffTarget)=>Promise<{inFlight:number;unresolved:number;revoked:boolean;revoking:boolean;unknown:boolean}>;
 handoff:(target:HandoffTarget,next:ExecutorReplacement)=>Promise<HandoffResult>;
}
export interface Observed {
 // The requested version is known before handoff. Only a committed owner
 // can establish which version actually serves the task afterwards.
 engine:string;candidateVersion:string;version?:string;
 status:'draining'|'retired'|'unknown'|'blocked'|'rolled_back'|'cancelled';
 reason?:string;since:number;
}

// Observe cheap local counters first, then ask the existing handoff gate for
// native evidence. Never retry an uncertain transfer or reissue a command.
export class ExecutorDrains {
 private readonly waiting=new Map<string,{observe:()=>Observed;cancel:()=>void}>();
 constructor(private readonly hooks:Hooks){}
 observe(){return [...this.waiting.values()].map(job=>job.observe());}
 close(){for(const job of this.waiting.values())job.cancel();this.waiting.clear();}

 start(input:HandoffTarget,next:ExecutorReplacement,{intervalMs=1500,deadline,authorize}:{
  intervalMs?:number;deadline?:number;authorize?:()=>Promise<boolean>}={}){
  if(!Number.isSafeInteger(intervalMs)||intervalMs<25||intervalMs>60000)throw Error('Invalid drain interval');
  const target=Object.freeze({...input});
  const key=JSON.stringify([target.user??'',target.taskId]);
  if(this.waiting.has(key))throw Error('Executor already draining');
  const row:Observed={engine:target.engine,candidateVersion:next.version,status:'draining',since:Date.now()};
  const observe=()=>({...row});
  let cancelled=false,transferring=false,timer:NodeJS.Timeout|undefined;
  let unpin:(()=>void)|undefined;
  let delay=intervalMs;
  const finish=(status:Observed['status'],reason?:string)=>{
   row.status=status;row.reason=reason;clearTimeout(timer);
   if(status==='unknown')return; // explicit stop or maintenance, never assume exit
   unpin?.();this.waiting.delete(key);
  };
  const cancel=()=>{
   if(row.status!=='draining'||transferring)return;
   cancelled=true;finish('cancelled');
  };
  const wait=(reason:Waiting)=>{
   if(cancelled)return;
   row.reason=reason;
   timer=setTimeout(tick,deadline===undefined?delay:Math.min(delay,Math.max(0,deadline-Date.now())));timer.unref();
  };
  const check=async()=>{
   if(deadline!==undefined&&Date.now()>=deadline)return finish('blocked','deadline');
   const session=await this.hooks.session(target);
   if(cancelled)return;
   if(!session||session.execution()?.ownerEpoch!==target.expectedOwnerEpoch)
    return finish('blocked','owner_changed');
   unpin??=session.holdRetirement();
   const controls=session.controlHandoff();
   if(controls.dialogs||controls.sending||controls.uncertain)return wait('control');
   if(session.hasActiveRun||session.isTransitioning)return wait('native');
   const background=session.backgroundHandoff();
   if(!background.known)return wait('activity_unknown');
   if(background.children)return wait('children');
   if(background.goal)return wait('goal');
   if(!session.queueHandoff().ready)return wait('queue');
   const tools=await this.hooks.tools(target);
   if(cancelled)return;
   if(tools.revoked||tools.revoking||tools.unknown||tools.inFlight||tools.unresolved)return wait('tools');
   if(authorize&&!await authorize().catch(()=>false))return finish('blocked','authorization_changed');
   if(cancelled)return;
   if(deadline!==undefined&&Date.now()>=deadline)return finish('blocked','deadline');
   transferring=true;
   const result=await this.hooks.handoff(target,next);
   transferring=false;
   if(result.status==='switched'||result.status==='rolled_back'){
    row.version=result.version;
    return finish(result.status==='switched'?'retired':'rolled_back',result.reason);
   }
   if(result.status==='unknown')return finish('unknown',result.reason);
   if(result.reason==='task_busy'||result.reason==='task_not_idle'){
    delay=Math.min(60000,delay*2);
    return wait('native');
   }
   finish('blocked',result.reason);
  };
  const tick=()=>void check().catch(()=>{if(!cancelled)finish('unknown','observation_failed');});
  this.waiting.set(key,{observe,cancel});
  tick();
  return {observe,cancel};
 }
}
