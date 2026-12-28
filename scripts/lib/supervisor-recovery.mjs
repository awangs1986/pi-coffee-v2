import {localPatchAllowed} from './supervisor-patch.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {initialWaitProof,restartLiveHost} from './supervisor-maintenance.mjs';
import {readAcceptance} from './resident-startup.mjs';
import {reconcileRecovery,recoveryWitness} from './supervisor-bootstrap.mjs';
import {MaintenanceGate} from '../../dist/src/shared/maintenance.js';

// Restart is a bounded recovery of registered roles only. The maintenance
// adapter owns live Host drain/handoff. Never bypass it with "restart host".
export function restartAction(service){
 return {
  beforeDispatch:['inspect','preflight'],
  async reconcile(context){
   const {request,operation,privateLink,config}=context;
   if(operation.step==='task-wait'&&operation.reason==='interrupted_attempt'&&!operation.intent&&
     !operation.work&&privateLink?.initialWait&&config.maintenance?.file){
    const gate=new MaintenanceGate(config.maintenance.file,config.maintenance.shared===true);
    const actual=await service.inspect(config,context.deadline);
    if(!gate.blocked()&&initialWaitProof(config,request.operationId,gate.read(),actual)===privateLink.initialWait)
     return {phase:'failed',reason:'interrupted_attempt',actualRoles:actual};
    return;
   }
   if(request.scope==='web'||operation.before?.host?.state!=='active')return reconcileRecovery(service,context);
   // An active Host was under an admission freeze. Its two live processes
   // cannot by themselves prove that the original gate was safely released.
   if(!privateLink?.completion||!config.maintenance?.file)return;
   const gate=new MaintenanceGate(config.maintenance.file,config.maintenance.shared===true);
   const signed=()=>{
    const row=gate.read();
    return row?.operationId===request.operationId&&row.generation===privateLink.completion&&
     row.phase==='complete'&&row.outcome==='success'&&row.actual===config.roles.host.commit;
   };
   if(!signed())return;
   const outcome=await reconcileRecovery(service,context);
   if(signed())return outcome;
  },
  parse(input){
   if(Object.keys(input).sort().join(',')!=='action,confirmed,operationId,scope'||
     input.confirmed!==true||!['host','web','both'].includes(input.scope))throw Error('invalid_request');
   return {scope:input.scope};
  },
  async run(context){
   const {request,config,authorize,checkpoint,deadline}=context;
   const roles=request.scope==='both'?['web','host']:[request.scope];
   for(const role of roles)if(!await localPatchAllowed(config,role))
    return {phase:'failed',reason:'patch_required',affected:role};
   const before=await service.inspect(config,deadline);
   const changes={};
   for(const role of roles){
    const row=before[role];
    if(!row||!['active','inactive','failed'].includes(row.state)||row.state==='active'&&
      (!row.instanceId||row.commit!==config.roles[role].commit))
     return {phase:'failed',reason:'role_unverified',actualRoles:before};
    if(role==='host'&&row.state==='active'){
     if(!config.maintenance?.file)return {phase:'failed',reason:'host_drain_required',actualRoles:before};
     return restartLiveHost(service,context,before);
    }
    changes[role]=row.state==='active'?'restart':'start';
   }
   const pins=config.bootstrap?(await readAcceptance({approval:config.bootstrap.approval,uid:process.getuid()})).pins:undefined;
   await checkpoint({step:'preflight',before,changes});
   for(const role of roles){
    const current=(await service.inspect(config,deadline))[role];
    if(current?.state!==before[role].state||current?.instanceId!==before[role].instanceId)
     return {phase:'failed',reason:'role_changed'};
    authorize();
    await checkpoint({step:changes[role]+'-'+role,intent:role},
     role===roles.at(-1)?recoveryWitness(config,request.operationId,roles,pins):undefined);
    authorize();
    await service.change(role,changes[role],config,deadline);
    await checkpoint({step:'check-'+role,intent:null});
   }
   let actualRoles;
   do{
    actualRoles=await service.inspect(config,deadline);
    if(roles.every(role=>{
     const row=actualRoles[role];
     return row?.state==='active'&&row.healthy===true&&row.commit===config.roles[role].commit&&
       row.instanceId&&row.instanceId!==before[role].instanceId;
    })){
     await checkpoint({step:'business',actualRoles});
     const signals=await service.verify(config,deadline);
     const after=await service.inspect(config,deadline);
     if(!['host','web'].every(role=>after[role]?.instanceId&&after[role].instanceId===actualRoles[role]?.instanceId&&
       after[role].healthy&&after[role].commit===config.roles[role].commit))
      return {phase:'failed',reason:'role_unverified',actualRoles:after};
     if(signals.identity!==true||signals.release!==true||signals.workspace!==true)
      return {phase:'failed',reason:'workspace_unverified',actualRoles:after,signals};
     return {phase:'succeeded',actualRoles:after,signals};
    }
    if(roles.some(role=>actualRoles[role]?.state==='failed'))break;
    await sleep(Math.max(0,Math.min(250,deadline-Date.now())));
   }while(Date.now()<deadline);
   return {phase:'failed',reason:Date.now()>=deadline?'deadline':'role_failed',actualRoles};
  },
 };
}
