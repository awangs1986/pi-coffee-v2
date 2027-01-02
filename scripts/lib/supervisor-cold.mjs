import {isAbsolute,join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {MaintenanceGate,readPrivate,replacePrivate} from '../../dist/src/shared/maintenance.js';
import {sha256} from './artifacts.mjs';
import {coldResult,coldTransition} from './cold-transition.mjs';
import {freezeImpact} from './release-impact.mjs';
import {migrationPreview} from './migration-protection.mjs';
import {inReleaseWindow} from './supervisor-releases.mjs';
import {blocker} from './maintenance-drain.mjs';
import {patchAllowed} from './supervisor-patch.mjs';
import {roleClient} from './supervisor-role.mjs';
import {acceptLocalRoles,verifyLocalRoles} from './supervisor-bootstrap.mjs';

const check=(ok,reason='verification')=>{if(!ok)throw Error(reason);};
const key=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
const digest=(s,n=64)=>typeof s==='string'&&s.length===n&&/^[a-f0-9]+$/.test(s);
const hash=value=>sha256(JSON.stringify(value));
const count=n=>Number.isSafeInteger(n)&&n>=0;
const pointer=c=>join(c.stateDir,'cold-selection.json');
const pick=(config,candidate)=>({...config,roles:{...config.roles,
 host:{...config.roles.host,unit:candidate.unit,commit:candidate.commit}}});
const allowed=(config,plan,commit,side)=>patchAllowed(config,'host',{commit,combination:plan.planSha256,side});

// Only installation-owned unit keys may be selected. The untrusted request
// cannot introduce a path, executable, service name, port or data reader.
export function selectInstalledHost(config){
 if(!isAbsolute(config.stateDir))throw Error('invalid_site');
 const plans=config.maintenance?.candidates??[];
 check(Array.isArray(plans)&&plans.length<=16&&new Set(plans.map(p=>p.key)).size===plans.length);
 for(const plan of plans)check(key(plan.key)&&digest(plan.commit,40)&&digest(plan.planSha256)&&
  (plan.notBefore===undefined||count(plan.notBefore))&&
  (plan.expiresAt===undefined||count(plan.expiresAt)&&plan.expiresAt>(plan.notBefore??0))&&
  /^pi-coffee-[a-z0-9-]{1,60}\.service$/.test(plan.unit)&&typeof plan.automaticRollback==='boolean'&&
  !['pi-coffee-supervisor.service','pi-coffee-restart.service',config.roles?.web?.unit,config.scheduler?.unit].includes(plan.unit));
 let chosen;
 try{chosen=JSON.parse(readPrivate(pointer(config),4096));}catch(e){if(e.code==='ENOENT')return;throw e;}
 const plan=plans.find(p=>p.key===chosen.key);
 check(plan&&chosen.schema===1&&chosen.binding===hash([plan.key,plan.commit,plan.unit,plan.planSha256]));
 config.roles=pick(config,plan).roles;
}

async function qualify(service,config,actor,request,deadline,cached){
 const plan=config.maintenance?.candidates?.find(p=>p.key===request.key);
 const before=config.roles.host.commit;
 check(plan&&inReleaseWindow(plan)&&plan.unit!==config.roles.host.unit&&plan.commit!==before&&
    (!request.planSha256||request.planSha256===plan.planSha256));
 const receipt=cached??await service.coldReady(config,plan,deadline);
 const {scope}=receipt;
 check(receipt.status==='READY'&&digest(receipt.recordSha256)&&receipt.commit===plan.commit&&
  receipt.combinationSha256===plan.planSha256&&hash(scope)===plan.planSha256&&
  scope.active.commit===before&&scope.target.commit===plan.commit);
 const impact=freezeImpact(scope.active,scope.target);
 check(impact.status==='maintenance'&&impact.level==='L4'&&impact.changed.every(id=>
  !scope.target.parts[id].irreversible&&(!scope.selection||scope.selection.target[id].role==='host')));
 check(allowed(config,plan,plan.commit,'target'),'patch_required');
 const data={from:scope.active.data,to:scope.target.data,rollback:scope.active.data};
 const migration=migrationPreview(data);
 check(!migration.reason,'backup');
 const rollback=plan.automaticRollback&&!request.noRollback&&config.operators.some(r=>r.actor===actor&&r.permissions.includes('rollback'))&&
  allowed(config,plan,before,'active');
 return {plan,before,target:plan.commit,data,rollback,migration,impact,record:receipt.recordSha256};
}

const ready=(row,commit)=>row?.state==='active'&&row.healthy===true&&row.commit===commit&&!!row.instanceId;
const business=s=>s?.identity===true&&s.release===true&&s.workspace===true;
function registration(config,op){
 return {root:config.stateDir,file:config.maintenance.file,shared:config.maintenance.shared===true,op};
}
function outcome(result,roles,primary){
 const restored=result.outcome==='rolled_back',success=result.outcome==='success';
 return {phase:success?'succeeded':result.outcome==='unknown'?'unknown':'failed',
  activation:success?'succeeded':result.outcome==='cancelled'?'cancelled':'failed',
  rollback:restored?'succeeded':result.outcome==='unknown'?'blocked':'not_needed',
  reason:primary??result.reasonCode,rollbackReason:result.outcome==='unknown'?result.reasonCode:null,
  affected:'host',actualRoles:roles,intent:result.outcome==='unknown'?'maintenance':null};
}

// A force grant is only usable for the exact cohort seen by the Host.
// No raw account, task, process or queue identity leaves the private channel.
function covers(operator,work,delegated){
 if(!operator?.permissions.includes('force')||delegated&&!operator.webPermissions?.includes('force')||
    work.interruptible!==true||!count(work.managed)||work.managed<work.busy||!Array.isArray(work.forceScopes)||
    !work.forceScopes.length||work.forceScopes.length>work.scopes)return false;
 const own=operator.actor.startsWith('login:')?operator.actor.slice(6):'gitea-'+operator.actor.slice(3);
 const names=operator.forceScopes??[own];
 if(!Array.isArray(names)||!names.every(n=>typeof n==='string'&&n.length<=128))return false;
 const grants=new Set(names.map(name=>sha256(name)));
 return work.forceScopes.every(id=>digest(id)&&grants.has(id));
}

// The private role folds scoped task identities, native owners and turn epochs
// into turns, and task identities plus held inputs into the queue digest.
async function snapshot(service,{actor,config,deadline,request},p,actual){
 const gate=new MaintenanceGate(config.maintenance.file,config.maintenance.shared===true);
 const prior=gate.read(),{host,web,scheduler}=actual;
 check(prior&&!gate.blocked()&&['ready','complete'].includes(prior.phase)&&ready(host,p.before)&&
  ready(web,config.roles.web.commit)&&scheduler?.state==='active'&&scheduler.instanceId,'owner');
 const command={action:'maintenance-work'};
 const work=service.maintenance?await service.maintenance(command,config,deadline):
  await roleClient(config,'host',deadline,host.instanceId,host.pid).command(command);
 const current=gate.read(),q=work.queues;
 check(current.generation===prior.generation&&work.generation===prior.generation&&
  current.operationId===prior.operationId&&work.operationId===prior.operationId&&digest(work.turns)&&
  digest(q?.digest)&&[work.scopes,work.tasks,work.busy,q.pending,q.held,q.unknown].every(count)&&
  work.scopes>0&&work.format===p.data.from.write,'owner');
 const limit=Date.now()+120000;
 const expiresAt=request.expiresAt??Math.min(limit,p.plan.expiresAt??limit);
 check(count(expiresAt)&&expiresAt>Date.now()&&expiresAt<=limit&&inReleaseWindow(p.plan),'preview_changed');
 const operator=config.operators.find(row=>row.actor===actor);
 const policy=hash([actor,operator,config.roles,config.requiredPatch,p.plan]);
 const pin={policy,record:p.record,instanceId:host.instanceId,pid:host.pid,web:web.instanceId,scheduler:scheduler.instanceId,
  generation:work.generation,scopes:work.scopes,turns:work.turns,cohort:hash(work.forceScopes??[]),continuity:work.continuity,queues:q.digest,expiresAt};
 const reason=blocker(work);
 const forceAvailable=reason==='active_tasks'&&digest(work.continuity)&&covers(operator,work,request.delegated);
 const preview={forceAvailable,level:'L4',role:'host',key:p.plan.key,before:p.before,target:p.target,planSha256:p.plan.planSha256,
  rollback:p.rollback,protection:p.migration.state,changed:p.impact.changed.length,mode:'ordinary',
  scopeCount:work.scopes,tasks:work.tasks,busy:work.busy,managed:count(work.managed)?work.managed:null,
  held:q.held,pending:q.pending,waitingLimitMs:config.deadlineMs,reason:reason??null,expiresAt};
 return {pin,preview:{...preview,fingerprint:hash([pin,preview])}};
}

function acknowledged(receipt,operationId,generation,turns,queues){
 return receipt?.phase==='acknowledged'&&receipt.operationId===operationId&&
  receipt.generation===generation&&receipt.turns===turns&&receipt.queues===queues&&digest(receipt.saved);
}

// Reconciliation may recover a late cancellation receipt, never a missing
// service exit. Only the still-pinned incumbent can report the former.
async function readInterrupted(service,config,operation,privateLink,deadline){
 const {op,maintenance:pin}=privateLink;
 if(!pin||operation.exitConfirmed||operation.saved||!operation.forceAuthorized||
   !operation.interruptGeneration||!digest(pin.continuity)||op.before!==config.roles.host.commit)return;
 const gate=new MaintenanceGate(config.maintenance.file,config.maintenance.shared===true);
 const row=gate.read();
 if(!['blocked','interrupting'].includes(row?.phase)||row.operationId!==op.operationId||
    row.generation<operation.interruptGeneration||row.old!==op.before||row.target!==op.target)return;
 const original=async()=>{
  const roles=await service.inspect(config,deadline);
  check(ready(roles.host,op.before)&&roles.host.instanceId===pin.instanceId&&roles.host.pid===pin.pid&&
   roles.web?.instanceId===pin.web&&roles.scheduler?.instanceId===pin.scheduler,'owner');
 };
 await original();
 const input={action:'maintenance-work'};
 const live=service.maintenance?await service.maintenance(input,config,deadline):
  await roleClient(config,'host',deadline,pin.instanceId,pin.pid).command(input);
 const receipt=live.interruptReceipt;
 if(live.operationId!==op.operationId||live.generation!==row.generation||live.continuity!==pin.continuity||
    blocker(live,pin.queues)||!acknowledged(receipt,op.operationId,operation.interruptGeneration,pin.turns,pin.queues))return;
 await original();
 if(hash(gate.read())!==hash(row))return;
 return {phase:'unknown',cancelStatus:'reconciled',saved:receipt.saved,exitConfirmed:false};
}

async function activate(service,context){
 const {actor,request,config,authorize,checkpoint,beginRecovery,isForced}=context;
 const {operationId}=request;
 let deadline=context.deadline;
 let approved;
 try{approved=await qualify(service,config,actor,request,deadline);}
 catch(error){return {phase:'failed',activation:'cancelled',reason:['backup','patch_required'].includes(error.message)?error.message:'qualification_changed'};}
 const {plan,before,target,data,rollback}=approved;
 const op={operationId,before,target,mode:request.mode??'ordinary',deadline};
 const settings=registration(config,op),gate=new MaintenanceGate(settings.file,settings.shared);
 const next=pick(config,plan),site=id=>id===target?next:config;
 let selected=before,paused=false,ambiguous=false,primary,observed,chosen,retired=false;
 let candidateStarted=false,observedNewFormat=false;
 let cancelStarted,cancelEnded,interruptPending=false,reconciled=false,continuity;
 let downSince,waitEnded,healthStarted,rollbackStarted,healthEnded;
 let work;
 const clock=()=>Date.now();
 const duration=(start,end)=>start&&end?Math.max(0,end-start):null;
 let actual=await service.inspect(config,deadline);
 const original=actual.host,web=actual.web,scheduler=actual.scheduler;
 // Admission freezes queue delivery too. Re-read the live owner even for
 // the legacy ordinary CLI, without granting that path a force capability.
 const assessment=await snapshot(service,context,approved,actual).catch(()=>null);
 const reason=assessment?.preview.reason;
 if(reason&&reason!=='active_tasks')return {phase:'failed',activation:'cancelled',reason};
 const proof=request.fingerprint?assessment:undefined;
 if(!assessment||request.fingerprint&&proof?.preview.fingerprint!==request.fingerprint||
    op.mode==='force'&&!proof?.preview.forceAvailable)
  return {phase:'failed',activation:'cancelled',reason:'preview_changed'};
 check(ready(original,before)&&ready(web,config.roles.web.commit)&&scheduler?.state==='active'&&scheduler.instanceId,'owner');
 check(await service.retiredHost(next,deadline),'owner');
 if(service.stopReady)check(await service.stopReady(config,original,deadline),'owner');
 const stable=rows=>ready(rows.web,config.roles.web.commit)&&rows.web.instanceId===web.instanceId&&
  rows.scheduler?.state==='active'&&rows.scheduler.instanceId===scheduler.instanceId&&
  rows.scheduler.generation===scheduler.generation;
 const remaining=()=>{authorize();check(Date.now()<deadline,'deadline');check(inReleaseWindow(plan),'authorization');};
 const sample=async()=>{
  const rows=await service.inspect(site(selected),deadline);
  check(stable(rows),'owner');
  return rows;
 };
 async function observe(input={action:'maintenance-work'}){
  remaining();
  actual=await sample();
  const host=actual.host,policy=site(selected);
  if(retired){
   check(observed&&await service.retiredHost(policy,deadline),'owner');
   return observed;
  }
  check(ready(host,selected)&&host.instanceId===expectedInstance,'owner');
  if(input.action==='interrupt-managed'){
   // Sampling the role is asynchronous. A revoke or deadline may have
   // occurred since recording intent. Recheck at the dispatch boundary.
   try{remaining();check(isForced(),'authorization');}catch(e){
    throw Error(e.message==='deadline'?'deadline':'authorization');
   }
   interruptPending=true;
  }
  const result=service.maintenance?await service.maintenance(input,policy,deadline):
   await roleClient(policy,'host',deadline,host.instanceId,host.pid).command(input);
  const row=gate.read();
  check(row?.operationId===operationId&&result.operationId===operationId&&result.generation===row.generation&&
   digest(result.turns)&&Number.isSafeInteger(result.scopes)&&result.scopes>0,'owner');
  check(Number.isSafeInteger(result.format)&&result.format===(selected===before?data.from.write:data.to.write),'backup');
  // Keep the persisted task, native binding, workspace and held-input
  // identities stable. Runtime IDs and the run state may legitimately change.
  if(cancelStarted)check(digest(result.continuity)&&result.continuity===proof?.pin.continuity,'owner');
  if(selected===target)observedNewFormat=true;
  if(!waitEnded&&row.phase==='draining'){
   if(!observed&&proof)check(result.turns===proof.pin.turns&&result.queues.digest===proof.pin.queues&&
    result.scopes===proof.pin.scopes&&row.generation===proof.pin.generation+1,'owner');
   chosen=result.turns;
   const latest={scopes:result.scopes,tasks:result.tasks,busy:result.busy,held:result.queues.held};
   if(hash(work??null)!==hash(latest)){
    work=latest;
    await checkpoint({step:'task-wait',work,waitingFor:blocker(result)??null});
   }
  }
  observed=result;
  return result;
 }
 let expectedInstance=original.instanceId;
 async function effect(step,run){
  remaining();
  await checkpoint({step,intent:step});
  remaining();
  ambiguous=true;
  await run();
  ambiguous=false;
  await checkpoint({step:'check-'+step,intent:null});
 }
 async function waitFor(id,predicate){
  for(;;){
   remaining();
   if(await predicate(site(id)))return true;
   await sleep(Math.max(0,Math.min(200,deadline-Date.now())));
  }
 }
 const adapter={
  qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true,data}),
  current:async()=>selected,
  async authorize(request){
   remaining();
   if(request.mode==='force'&&!isForced())return false;
   const recovering=request.phase==='rollback';
   return !ambiguous&&(!recovering||rollback)&&allowed(config,plan,recovering?before:target,recovering?'active':'target');
  },
  recoveryEvidence:async()=>{
   check(isAbsolute(plan.recoveryFile),'backup');
   const row=JSON.parse(readPrivate(plan.recoveryFile,8192));
   check(row.operationId===operationId&&row.planSha256===plan.planSha256&&row.expiresAt>Date.now(),'backup');
   return row;
  },
  async beginRecovery(until,reason){
   primary=reason;
   rollbackStarted=clock();
   await checkpoint({step:'rollback',activation:'failed',reason,recoveryDeadline:until,
    recoveryBlock:!allowed(config,plan,before,'active')?'patch_required':!rollback?'not_authorized':null});
   check(!ambiguous,'owner');
   check(rollback,'rollback');
   beginRecovery(until);
   deadline=until;
  },
  async canRecover(){
   remaining();
   return !ambiguous&&rollback&&allowed(config,plan,before,'active')&&
    (!candidateStarted||observedNewFormat||data.from.write===data.to.write)&&
    !migrationPreview(data).reason&&!!observed&&!observed.writes&&!observed.devices&&
    data.rollback.read[0]<=observed.format&&data.rollback.read[1]>=observed.format;
  },
  inspect:()=>observe(),
  escalated:()=>isForced(),
  interruptPending:()=>interruptPending,
  async interrupt(input){
   const operator=config.operators.find(row=>row.actor===actor);
   check(proof?.preview.forceAvailable&&chosen===observed?.turns&&chosen===proof.pin.turns&&
    hash(observed.forceScopes)===proof.pin.cohort&&proof.pin.queues===observed.queues.digest&&
    proof.pin.scopes===observed.scopes&&covers(operator,observed,request.delegated)&&isForced(),'authorization');
   remaining();
   cancelStarted=clock();
   await checkpoint({step:'interrupt-managed',intent:'interrupt-managed',mode:'force',cancelStarted,
    interruptGeneration:input.expectedGeneration,scopeDigest:proof.pin.cohort,turnDigest:chosen});
   remaining();
   let timer;
   const timeout=new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('deadline')),Math.max(1,deadline-clock()));
   });
   try{
    let saved;
    try{
     const report=await Promise.race([observe({action:'interrupt-managed',...input,
      expectedTurns:chosen,expectedQueues:proof.pin.queues}),timeout]);
     saved=report.saved;
    }catch(error){
     // Only query the current owner. There is no path back to interrupt.
     if(!interruptPending||clock()>=deadline)throw error;
     const live=await Promise.race([observe(),timeout]);
     const receipt=live.interruptReceipt;
     check(acknowledged(receipt,operationId,input.expectedGeneration,chosen,proof.pin.queues)&&
      live.generation===receipt.generation&&live.queues.digest===receipt.queues&&
      !blocker(live,receipt.queues),'unknown_delivery');
     saved=receipt.saved;
     reconciled=true;
    }
    check(digest(saved),'pending_writes');
    cancelEnded=clock();
    await checkpoint({step:'check-interrupt-managed',intent:null,saved,cancelReconciled:reconciled,
      cancelEnded,cancelMs:duration(cancelStarted,cancelEnded)});
   }finally{clearTimeout(timer);}

   return true;
  },
  async pause(){
   remaining();
   if(!waitEnded){
    waitEnded=clock();
    const fresh=await qualify(service,config,actor,request,deadline);
    check(fresh.record===approved.record,'verification');
    remaining();
   }
   interruptPending=false;
   paused=true;
   return true;
  },
  async resume(){remaining();paused=false;return true;},
  async stop(id){
   remaining();check(selected===id,'owner');
   if(retired)return await service.retiredHost(site(id),deadline);
   const rows=await sample();
   check(ready(rows.host,id)&&rows.host.instanceId===expectedInstance,'owner');
   if(service.stopReady)check(await service.stopReady(site(id),rows.host,deadline),'owner');
   if(id!==before){
    const fresh=await qualify(service,config,actor,request,deadline);
    check(fresh.record===approved.record,'verification');
   }else{
    const queuePin=observed.queues.digest,last=await observe();
    check(!blocker(last,queuePin),'owner');
   }
   await effect('stop-host',()=>service.change('host','stop',site(id),deadline));
   await waitFor(id,c=>service.retiredHost(c,deadline));
   retired=true;
   downSince??=clock();
   await checkpoint({downSince,...(id===before?{exitConfirmed:true,exitAt:clock(),
    exitMs:duration(cancelEnded??waitEnded,clock())}:{})});
   return true;
  },
  async quiescent(id){return retired&&await service.retiredHost(site(id),deadline);},
  async select(id){
   remaining();
   check(retired&&await service.retiredHost(site(id),deadline),'owner');
   selected=id;
   return true;
  },
  async start(id){
   check(selected===id&&retired&&await service.retiredHost(site(id),deadline),'owner');
   await effect('start-host',()=>service.change('host','start',site(id),deadline));
   if(id===target)candidateStarted=true;
   retired=false;
   return true;
  },
  async listen(id){
   return waitFor(id,async c=>{
    actual=await sample();
    const host=actual.host;
    if(host?.state==='failed'&&await service.retiredHost(c,deadline)){retired=true;throw Error('health');}
    if(!ready(host,id))return false;
    check(host.instanceId!==original.instanceId,'owner');
    expectedInstance=host.instanceId;
    healthStarted=clock();
    return true;
   });
  },
  business:async id=>business(await service.verify(site(id),deadline)),
  async check(id){
   actual=await sample();
   const current=site(id),signals=await service.verify(current,deadline);
   if(config.bootstrap&&id===target){
    const status=await roleClient(current,'host',deadline,actual.host.instanceId,actual.host.pid).command({action:'status'});
    check(!status.current?.pending&&status.startup?.commit===id&&status.startup?.combination===plan.hostCombination&&
      patchAllowed(config,'host',{...status.startup,side:'local'}));
   }
   const assets=await service.assetsReady(current,actual,deadline);
   const monitoring=!paused&&await service.monitoring(current,actual,deadline);
   healthEnded=clock();
   return {host:ready(actual.host,id)&&actual.host.instanceId===expectedInstance?id:null,
    web:stable(actual),workspace:business(signals),assets,schedulers:stable(actual)?1:0,
    monitoring};
  },
  async accept(id){
   remaining();
   if(cancelStarted){
    const restored=await observe();
    check(!blocker(restored,proof.pin.queues)&&restored.continuity===proof.pin.continuity,'owner');
    continuity='verified';
   }
   await checkpoint({step:'accept-cold',intent:'acceptance',...(continuity?{continuity}:{})});
   const current=site(id);
   if(config.bootstrap){
    if(id===target)await acceptLocalRoles(current,service,deadline,authorize);
    else await verifyLocalRoles(current,service,deadline,actual);
   }
   remaining();
   if(id===target)replacePrivate(pointer(config),JSON.stringify({schema:1,key:plan.key,
    binding:hash([plan.key,plan.commit,plan.unit,plan.planSha256])}));
  },
 };
 remaining();
 await checkpoint({step:'task-wait',level:'L4',
  ...(op.mode==='force'?{forceAuthorized:true,forceAuthorizedAt:clock(),forceChannel:request.delegated?'web':'cli'}:{}),
  forceAvailable:proof?.preview.forceAvailable??false,mode:op.mode,affected:'host',automaticRollback:rollback,
  fingerprint:proof?.preview.fingerprint,expiresAt:proof?.preview.expiresAt},
  {op,planSha256:plan.planSha256,maintenance:proof?.pin});
 const waitStarted=clock();
 const result=await coldTransition({...settings,adapter});
 const finished=clock();
 return {...outcome(result,actual,primary),waitMs:cancelStarted?duration(waitStarted,cancelStarted):result.timings?.taskWait?.elapsedMs??null,
  downtimeMs:['success','rolled_back'].includes(result.outcome)?duration(downSince,healthStarted):null,
  ...(cancelStarted?{cancelMs:duration(cancelStarted,cancelEnded??finished),
   cancelStatus:cancelEnded?(reconciled?'reconciled':'acknowledged'):interruptPending?'unknown':'not_sent'}:{}),
  waitStarted,waitEnded:cancelStarted??waitEnded??finished,downSince,healthyAt:healthStarted,healthEnded,healthMs:duration(healthStarted,healthEnded),rollbackStarted,
  rollbackMs:duration(rollbackStarted,finished),rollbackEnded:rollbackStarted?finished:null};
}

export function coldActions(service){
 let cache=new Map(),refreshing=false;
 const cacheKey=(config,plan)=>hash([config,plan]);
 return {
  'maintenance-preview':{
   web:true,
   // Browser reads never initiate an archive check. Reuse the supervisor's
   // guarded refresh loop. Execution always reopens the original proof.
   async refresh(config){
    if(refreshing||!config.operators.some(o=>o.webPermissions?.includes('maintenance-preview')))return;
    refreshing=true;
    try{
     const next=new Map();
     for(const plan of config.maintenance?.candidates??[]){
      if(!inReleaseWindow(plan)||plan.commit===config.roles.host.commit)continue;
      const at=Date.now();
      const receipt=await service.coldReady(config,plan,at+240000).catch(()=>null);
      if(receipt)next.set(cacheKey(config,plan),{receipt,at});
     }
     cache=next;
    }finally{refreshing=false;}
   },
   parse(input,{delegated,config,actor}){
    const optOut=delegated&&input.noRollback===true;
    check(key(input.key)&&Object.keys(input).sort().join(',')===(optOut?'action,key,noRollback':'action,key'));
    return {key:input.key,delegated,noRollback:optOut||delegated&&!config.operators.find(o=>o.actor===actor).webPermissions.includes('rollback')};
   },
   async read({config,actor,request,busy}){
    check(!busy,'lock');
    const plan=config.maintenance?.candidates?.find(row=>row.key===request.key);
    const prior=request.delegated&&cache.get(cacheKey(config,plan));
    if(request.delegated)check(prior&&prior.at<=Date.now()&&Date.now()-prior.at<300000,'preview_pending');
    const deadline=Date.now()+8000,p=await qualify(service,config,actor,request,deadline,prior?.receipt);
    check(await service.retiredHost(pick(config,p.plan),deadline),'owner');
    const actual=await service.inspect(config,deadline);
    const {preview}=await snapshot(service,{config,actor,request,deadline},p,actual);
    return {preview};
   },
  },
  maintenance:{
   web:true,
   parse(input,{delegated,config,actor}){
    const operator=config.operators.find(o=>o.actor===actor);
    if(delegated)check(operator.webPermissions.includes('maintenance-preview'));
    const optOut=delegated&&input.noRollback===true;
    const force=input.mode==='force';
    const fields=Object.keys(input).filter(name=>!(optOut&&name==='noRollback')&&!(force&&name==='mode')).sort().join(',');
    const pinned=fields==='action,confirmed,expiresAt,fingerprint,key,operationId,planSha256';
    check(key(input.key)&&digest(input.planSha256)&&input.confirmed===true&&
     (pinned?digest(input.fingerprint)&&count(input.expiresAt):
      !force&&!delegated&&fields==='action,confirmed,key,operationId,planSha256'));
    return {scope:'host',key:input.key,planSha256:input.planSha256,
     ...(optOut||delegated&&!operator.webPermissions.includes('rollback')?{noRollback:true}:{}),
     ...(pinned?{fingerprint:input.fingerprint,expiresAt:input.expiresAt,delegated}:{}),...(force?{mode:'force'}:{})};
   },
   run:ctx=>activate(service,ctx),
   async reconcile({config,privateLink,operation,deadline}){
    if(!privateLink?.op||privateLink.op.operationId!==operation.operationId)return;
    const result=await coldResult(registration(config,privateLink.op));
    if(result.outcome==='unknown')return readInterrupted(service,config,operation,privateLink,deadline);
    if(!['success','rolled_back','cancelled'].includes(result.outcome))return;
    if(operation.forceAuthorized&&operation.interruptGeneration&&result.outcome!=='cancelled'&&
       (!operation.exitConfirmed||!digest(operation.saved)||operation.continuity!=='verified'))return;
    const roles=await service.inspect(config,deadline);
    if(!ready(roles.host,result.actual)||!business(await service.verify(config,deadline)))return;
    return outcome(result,roles,operation.reason);
   },
  },
 };
}
