import {setTimeout as sleep} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {MaintenanceGate} from '../../dist/src/shared/maintenance.js';
import {roleClient} from './supervisor-role.mjs';
import {blocker,drainWork} from './maintenance-drain.mjs';
import {approveOfflineWeb,recoveryWitness,verifyLocalRoles} from './supervisor-bootstrap.mjs';
import {sha256} from './artifacts.mjs';

const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const must=(condition,reason)=>{if(!condition)throw Error(reason);};
const blocked=new Set(['active_tasks','pending_writes','unknown_delivery','pending_device','pending_queue',
 'deadline','role_changed','owner','revoked','maintenance_changed','workspace_unverified','host_group_unverified']);

// The initial wait record precedes publication. Compare the exact gate
// and original pair on readback, never just the generic task-wait label.
export function initialWaitProof(config,operationId,gate,roles){
 return sha256(JSON.stringify([operationId,config.maintenance,config.roles,gate,roles]));
}

export function maintenanceSite(service,context,before){
 const {request,config,deadline,authorize,checkpoint,isForced}=context;
 const {operationId}=request;
 const gate=new MaintenanceGate(config.maintenance.file,config.maintenance.shared===true);
 const initial=gate.read();
 must(initial&&!gate.blocked()&&['ready','complete'].includes(initial.phase)&&initial.operationId!==operationId,'maintenance_changed');
 let generation=initial.generation,phase,observed,pin,uncertain=false,dispatched=false;
 const check=()=>{
  const current=gate.read();
  must(current?.generation===generation&&(!phase||current.operationId===operationId&&current.phase===phase),'maintenance_changed');
 };
 function publish(next,reasonCode,outcome,actual){
  check();
  const now=Date.now();
  gate.publish({operationId,scope:'host',generation:generation+1,phase:next,
   old:before.host.commit,target:config.roles.host.commit,observedAt:now,deadline:Math.max(now,deadline),reasonCode,outcome,actual});
  generation++;phase=next;
 }
 async function sameRole(name,row){
  const now=(await service.inspect(config,deadline))[name];
  must(now?.state===row.state&&now.instanceId===row.instanceId&&now.commit===row.commit&&now.pid===row.pid&&
   now.registration===row.registration,'role_changed');
  return now;
 }
 async function command(host,input){
  const reply=service.maintenance?await service.maintenance(input,config,deadline):
   await roleClient(config,'host',deadline,host.instanceId,host.pid).command(input);
  check();
  must(reply?.generation===generation&&reply.operationId===(phase?operationId:initial.operationId)&&
   digest(reply.turns)&&Number.isSafeInteger(reply.scopes)&&reply.scopes>0&&Number.isSafeInteger(reply.tasks)&&reply.tasks>=0,'maintenance_changed');
  return reply;
 }
 async function observe(host=before.host){
  authorize();check();
  const actual=await sameRole('host',host);
  must(actual.healthy===true&&actual.instanceId&&actual.pid,'owner');
  const state=await command(actual,{action:'maintenance-work'});
  authorize();
  return state;
 }
 async function quiet(host=before.host){
  const state=await observe(host),reason=blocker(state,pin);
  if(reason)throw Error(reason);
  return state;
 }
 async function effect(step,action,preflight){
  authorize();check();
  await checkpoint({step,intent:step});
  if(preflight)await preflight();
  authorize();check();
  dispatched=true;
  uncertain=true;
  await action();
  uncertain=false;
  await checkpoint({step:'check-'+step,intent:null});
 }
 async function drain(){
  authorize();
  await checkpoint({step:'task-wait',impact:['host',...(request.scope==='both'?['web']:[])],level:'L4'},
   dispatched?undefined:{initialWait:initialWaitProof(config,operationId,initial,before)});
  publish('preflight');
  let chosen;
  pin=await drainWork({
   deadline,
   inspect:async()=>{
    observed=await observe();
    if(phase==='preflight')chosen=observed.turns;
    return observed;
   },
   publish:async(next,reason)=>{
    authorize();
    await checkpoint({step:next==='preflight'?'task-wait':next,waitingFor:reason??null,
      work:{scopes:observed.scopes,tasks:observed.tasks,busy:observed.busy,held:observed.queues.held}});
    publish(next,reason);
   },
   wait:()=>sleep(Math.min(200,Math.max(0,deadline-Date.now()))),
   force:()=>isForced(),
   interrupt:async()=>{
    must(chosen===observed.turns,'role_changed');
    await effect('interrupt-managed',()=>command(before.host,{action:'interrupt-managed',operationId,
      expectedGeneration:generation,expectedTurns:chosen,expectedQueues:observed.queues.digest}));
   }
  },request.scope==='both'?'force':'ordinary');
  await quiet();
  return pin;
 }
 return {gate,drain,observe,quiet,effect,sameRole,publish,check,
  get phase(){return phase;},get uncertain(){return uncertain;}};
}

// The explicit two-role restart has already disclosed interruption of running
// Agents. Ordinary maintenance waits unless this exact operation is escalated.
export async function restartLiveHost(service,context,before){
 const {request,config,deadline,authorize,checkpoint}=context;
 const site=maintenanceSite(service,context,before);
 const start=performance.now();
 let stopped=false,actualRoles=before,web=before.web;
 const restoreWeb=config.bootstrap&&request.scope==='both'&&['inactive','failed'].includes(web?.state);
 try{
  if(service.stopReady)must(await service.stopReady(config,before.host,deadline),'owner');
  if(restoreWeb){
   // Verify the old Host and both package registrations before starting Web.
   // Do not interrupt any work until the actual Web can prove its own pin.
   const approved=await approveOfflineWeb(config,service,deadline,before);
   await site.effect('start-web',()=>service.change('web','start',config,deadline),async()=>{
    await site.sameRole('host',before.host);
    await site.sameRole('web',web);
   });
   for(;;){
    actualRoles=await service.inspect(config,deadline);
    web=actualRoles.web;
    if(web?.state==='active'&&web.healthy===true)break;
    if(web?.state==='failed'||Date.now()>=deadline)throw Error('owner');
    await sleep(Math.min(250,Math.max(0,deadline-Date.now())));
   }
   must(isDeepStrictEqual(approved,await verifyLocalRoles(config,service,deadline,actualRoles)),'role_changed');
   await site.sameRole('host',before.host);
  }else if(config.bootstrap)await verifyLocalRoles(config,service,deadline,before);
  await site.drain();
  if(request.scope==='both')await site.sameRole('web',web);
  await checkpoint({step:'freeze',waitMs:Math.round(performance.now()-start)});
  site.publish('stopping');
  await site.quiet();
  const unavailable=performance.now();
  await site.effect('stop-host',async()=>{
   stopped=true;
   await service.change('host','stop',config,deadline);
  },async()=>{
   if(config.bootstrap)await verifyLocalRoles(config,service,deadline,await service.inspect(config,deadline));
   if(restoreWeb)await site.sameRole('web',web);
   if(service.stopReady)must(await service.stopReady(config,before.host,deadline),'owner');
   await site.quiet();
  });
  while(!await service.retiredHost(config,deadline)){
   if(Date.now()>=deadline)throw Error('host_group_unverified');
   await sleep(Math.min(200,Math.max(0,deadline-Date.now())));
  }
  site.publish('switching');
  // Bring back the independent Web entry before attempting the new Host.
  if(request.scope==='both'&&!restoreWeb){
   await site.sameRole('web',web);
   await site.effect('restart-web',()=>service.change('web',web.state==='active'?'restart':'start',config,deadline));
  }
  await site.effect('start-host',()=>service.change('host','start',config,deadline));
  site.publish('verifying');
  for(;;){
   actualRoles=await service.inspect(config,deadline);
   const ready=['host','web'].every(name=>{
    const row=actualRoles[name];
    return row?.state==='active'&&row.healthy&&row.commit===config.roles[name].commit&&row.instanceId&&
     (name==='web'&&(request.scope==='host'||restoreWeb)?row.instanceId===web.instanceId:row.instanceId!==before[name].instanceId);
   });
   if(ready)break;
   if(Date.now()>=deadline||actualRoles.host?.state==='failed'||actualRoles.web?.state==='failed')throw Error('owner');
   await sleep(Math.min(250,Math.max(0,deadline-Date.now())));
  }
  await site.quiet(actualRoles.host);
  const pins=config.bootstrap?await verifyLocalRoles(config,service,deadline,actualRoles):undefined;
  const changed=request.scope==='both'?['web','host']:['host'];
  site.check();
  await checkpoint({step:'business',actualRoles,before},{
   ...recoveryWitness(config,request.operationId,changed,pins),completion:site.gate.read().generation+1});
  const signals=await service.verify(config,deadline,pins);
  must(signals?.identity===true&&signals.release===true&&signals.workspace===true,'workspace_unverified');
  await site.sameRole('web',actualRoles.web);
  await site.quiet(actualRoles.host);
  authorize();
  site.publish('complete',undefined,'success',actualRoles.host.commit);
  return {phase:'succeeded',actualRoles,signals,downtimeMs:Math.round(performance.now()-unavailable)};
 }catch(error){
  const reason=blocked.has(error.message)?error.message:'maintenance_unverified';
  if(stopped||site.uncertain){
   const after=await service.inspect(config,Date.now()+2000).catch(()=>undefined);
   if(site.phase)site.publish('blocked',reason,'unknown');
   return {phase:'unknown',reason,actualRoles:after??null};
  }
  if(site.phase)site.publish('complete',reason,'cancelled',before.host.commit);
  return {phase:'failed',reason,actualRoles,intent:null};
 }
}
