import {isAbsolute,join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {MaintenanceGate,readPrivate,replacePrivate} from '../../dist/src/shared/maintenance.js';
import {sha256} from './artifacts.mjs';
import {coldResult,coldTransition} from './cold-transition.mjs';
import {freezeImpact} from './release-impact.mjs';
import {migrationPreview} from './migration-protection.mjs';
import {patchAllowed} from './supervisor-patch.mjs';
import {roleClient} from './supervisor-role.mjs';
import {acceptLocalRoles,verifyLocalRoles} from './supervisor-bootstrap.mjs';

const check=(ok,reason='verification')=>{if(!ok)throw Error(reason);};
const key=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value);
const digest=(s,n=64)=>typeof s==='string'&&s.length===n&&/^[a-f0-9]+$/.test(s);
const hash=value=>sha256(JSON.stringify(value));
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
  /^pi-coffee-[a-z0-9-]{1,60}\.service$/.test(plan.unit)&&typeof plan.automaticRollback==='boolean'&&
  !['pi-coffee-supervisor.service','pi-coffee-restart.service',config.roles?.web?.unit,config.scheduler?.unit].includes(plan.unit));
 let chosen;
 try{chosen=JSON.parse(readPrivate(pointer(config),4096));}catch(e){if(e.code==='ENOENT')return;throw e;}
 const plan=plans.find(p=>p.key===chosen.key);
 check(plan&&chosen.schema===1&&chosen.binding===hash([plan.key,plan.commit,plan.unit,plan.planSha256]));
 config.roles=pick(config,plan).roles;
}

async function qualify(service,config,actor,request,deadline){
 const plan=config.maintenance?.candidates?.find(p=>p.key===request.key);
 const before=config.roles.host.commit;
 check(plan&&plan.unit!==config.roles.host.unit&&plan.commit!==before&&
    (!request.planSha256||request.planSha256===plan.planSha256));
 const receipt=await service.coldReady(config,plan,deadline);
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
 const rollback=plan.automaticRollback&&config.operators.some(r=>r.actor===actor&&r.permissions.includes('rollback'))&&
  allowed(config,plan,before,'active');
 return {plan,before,target:plan.commit,data,rollback,migration,impact};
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

async function activate(service,context){
 const {actor,request,config,authorize,checkpoint,beginRecovery,isForced}=context;
 const {operationId}=request;
 let deadline=context.deadline;
 let approved;
 try{approved=await qualify(service,config,actor,request,deadline);}
 catch(error){return {phase:'failed',activation:'cancelled',reason:['backup','patch_required'].includes(error.message)?error.message:'qualification_changed'};}
 const {plan,before,target,data,rollback}=approved;
 const op={operationId,before,target,mode:'ordinary',deadline};
 const settings=registration(config,op),gate=new MaintenanceGate(settings.file,settings.shared);
 const next=pick(config,plan),site=id=>id===target?next:config;
 let selected=before,paused=false,ambiguous=false,primary,observed,chosen,retired=false;
 let candidateStarted=false,observedNewFormat=false;
 let actual=await service.inspect(config,deadline);
 const original=actual.host,web=actual.web,scheduler=actual.scheduler;
 check(ready(original,before)&&ready(web,config.roles.web.commit)&&scheduler?.state==='active'&&scheduler.instanceId,'owner');
 check(await service.retiredHost(next,deadline),'owner');
 if(service.stopReady)check(await service.stopReady(config,original,deadline),'owner');
 const stable=rows=>ready(rows.web,config.roles.web.commit)&&rows.web.instanceId===web.instanceId&&
  rows.scheduler?.state==='active'&&rows.scheduler.instanceId===scheduler.instanceId;
 const remaining=()=>{authorize();check(Date.now()<deadline,'deadline');};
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
  const result=service.maintenance?await service.maintenance(input,policy,deadline):
   await roleClient(policy,'host',deadline,host.instanceId,host.pid).command(input);
  const row=gate.read();
  check(row?.operationId===operationId&&result.operationId===operationId&&result.generation===row.generation&&
   digest(result.turns)&&Number.isSafeInteger(result.scopes)&&result.scopes>0,'owner');
  check(Number.isSafeInteger(result.format)&&result.format===(selected===before?data.from.write:data.to.write),'backup');
  if(selected===target)observedNewFormat=true;
  if(row.phase==='preflight')chosen=result.turns;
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
  async interrupt(input){
   check(chosen===observed?.turns,'active_tasks');
   await effect('interrupt-managed',()=>observe({action:'interrupt-managed',...input,
    expectedTurns:chosen,expectedQueues:observed.queues.digest}));
   return true;
  },
  async pause(){remaining();paused=true;return true;},
  async resume(){remaining();paused=false;return true;},
  async stop(id){
   remaining();check(selected===id,'owner');
   if(retired)return await service.retiredHost(site(id),deadline);
   const rows=await sample();
   check(ready(rows.host,id)&&rows.host.instanceId===expectedInstance,'owner');
   if(service.stopReady)check(await service.stopReady(site(id),rows.host,deadline),'owner');
   await effect('stop-host',()=>service.change('host','stop',site(id),deadline));
   await waitFor(id,c=>service.retiredHost(c,deadline));
   retired=true;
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
   return {host:ready(actual.host,id)&&actual.host.instanceId===expectedInstance?id:null,
    web:stable(actual),workspace:business(signals),assets,schedulers:stable(actual)?1:0,
    monitoring:!paused&&await service.monitoring(current,actual,deadline)};
  },
  async accept(id){
   remaining();
   await checkpoint({step:'accept-cold',intent:'acceptance'});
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
 await checkpoint({step:'task-wait',level:'L4',affected:'host',automaticRollback:rollback},
  {op,planSha256:plan.planSha256});
 const result=await coldTransition({...settings,adapter});
 return {...outcome(result,actual,primary),waitMs:result.timings?.taskWait?.elapsedMs??null};
}

export function coldActions(service){
 return {
  'maintenance-preview':{
   parse(input){check(key(input.key)&&Object.keys(input).sort().join(',')==='action,key');return {key:input.key};},
   async read({config,actor,request}){
    const p=await qualify(service,config,actor,request,Date.now()+30000);
    return {preview:{level:'L4',role:'host',before:p.before,target:p.target,planSha256:p.plan.planSha256,
     rollback:p.rollback,protection:p.migration.state,changed:p.impact.changed.length}};
   },
  },
  maintenance:{
   parse(input){
    check(key(input.key)&&digest(input.planSha256)&&input.confirmed===true&&
     Object.keys(input).sort().join(',')==='action,confirmed,key,operationId,planSha256');
    return {scope:'host',key:input.key,planSha256:input.planSha256};
   },
   run:ctx=>activate(service,ctx),
   async reconcile({config,privateLink,operation,deadline}){
    if(!privateLink?.op||privateLink.op.operationId!==operation.operationId)return;
    const result=await coldResult(registration(config,privateLink.op));
    if(!['success','rolled_back','cancelled'].includes(result.outcome))return;
    const roles=await service.inspect(config,deadline);
    if(!ready(roles.host,result.actual)||!business(await service.verify(config,deadline)))return;
    return outcome(result,roles,operation.reason);
   },
  },
 };
}
