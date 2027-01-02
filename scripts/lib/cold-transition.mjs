// Called by the private service supervisor. No browser or model chooses
// executables, the data roots, the classifying guard, or rollback proofs.
import {join} from 'node:path';
import {recoveryGuard} from './migration-protection.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {MaintenanceGate} from '../../dist/src/shared/maintenance.js';
import {acquireFileLease} from '../../dist/src/host/linux-file-lease.js';
import {durableJson,privateDir,exists,readJson} from '../../dist/src/host/restore-files.js';
import {maintenanceTiming} from './maintenance-timing.mjs';
import {blocker,drainWork} from './maintenance-drain.mjs';
import {sha256} from './artifacts.mjs';

const valid=id=>typeof id==='string'&&/^[a-f0-9]{40}$/.test(id);
const must=(ok,reason)=>{if(ok!==true)throw Error(reason);};
const recoveryWindowMs=60_000;
const reasons=new Set(['active_tasks','pending_queue','unknown_delivery','pending_device','pending_writes',
 'owner','health','verification','authorization','rollback','lock','backup','deadline']);
const failureCode=error=>reasons.has(error?.message)?error.message:'verification';

function identify(root,op){
 const {before,target,operationId,mode,deadline}=op;
 must(valid(before)&&valid(target)&&before!==target&&['ordinary','force'].includes(mode)&&
  typeof operationId==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(operationId)&&Number.isSafeInteger(deadline),'invalid_operation');
 return {path:join(root,'maintenance-'+operationId+'.json'),
  binding:sha256(JSON.stringify([operationId,before,target,mode,deadline]))};
}

// Read-only supervisor query. The admission decision commits before the
// secondary timing receipt. No observer may issue a second service action.
export async function coldResult({root,file,op,shared}){
 const {path,binding}=identify(root,op);
 const {operationId,before,target}=op;
 await privateDir(root);
 if(!await exists(path))return {operationId,outcome:'not_found'};
 const prior=await readJson(path);
 must(prior.binding===binding,'conflict');
 if(prior.result){
  must(prior.result.operationId===operationId,'conflict');
  return prior.result;
 }
 const uncertain={operationId,outcome:'unknown'};
 if(prior.operationId!==operationId)return uncertain;
 const gate=new MaintenanceGate(file,shared);
 let row;
 try{row=gate.read();}catch{return uncertain;}
 if(!row||row.operationId!==operationId||row.old!==before||row.target!==target||
    row.phase!=='complete'||!['success','cancelled','rolled_back'].includes(row.outcome)||
    row.actual!==(row.outcome==='success'?target:before))return uncertain;
 return {operationId,outcome:row.outcome,actual:row.actual,reasonCode:row.reasonCode??null,
  timings:null,source:'admission'};
}

export async function coldTransition({root,file,op,adapter,shared}){
 const {path,binding}=identify(root,op);
 const {before,target,operationId,mode,deadline}=op;
 await privateDir(root);
 const lease=acquireFileLease(join(root,'deploy.lock'),'exclusive');
 must(Boolean(lease),'lock');
 try{
  const gate=new MaintenanceGate(file,shared);
  if(await exists(path))return await coldResult({root,file,op,shared});
  const original=gate.read();
  must(!gate.blocked()&&['ready','complete'].includes(original?.phase)&&original.operationId!==operationId,'lock');
  let stageDeadline=deadline;
  const checkTime=()=>{lease.assertHeld();must(Date.now()<stageDeadline,'deadline');};
  await authorize(op);
  const approved=await adapter.qualify(op);
  must(approved.status==='READY'&&approved.commit===target&&approved.previous===before&&
   approved.compatible===true&&await adapter.current()===before,'verification');
  const checkRecovery=await recoveryGuard(approved.data,op,adapter.recoveryEvidence?.bind(adapter));
  let generation=original.generation,paused=false,changed=false,signedOff=false,pin;
  const publish=(phase,reasonCode,outcome,actual)=>{
   lease.assertHeld();
   must(gate.read()?.generation===generation,'lock');
   const observedAt=Date.now();
   gate.publish({operationId,generation:++generation,scope:'host',phase,old:before,target,
    actual,reasonCode,outcome,observedAt,deadline:Math.max(stageDeadline,observedAt)});
  };
  const timing=maintenanceTiming(async event=>{
   lease.assertHeld();
   await durableJson(join(root,'timing-'+operationId+'.json'),{operationId,...event});
  });
  const finish=async(outcome,actual,reasonCode)=>{
   const result={operationId,outcome,actual:actual??null,reasonCode:reasonCode??null,timings:timing.snapshot()};
   publish(outcome==='unknown'?'blocked':'complete',reasonCode,outcome,actual);
   await durableJson(path,{binding,result});
   return result;
  };
  async function quiet(){
   checkTime();
   const reason=blocker(await adapter.inspect(),pin);
   if(reason)throw Error(reason);
   checkTime();
  }
  async function authorize(request){
   checkTime();
   must(await adapter.authorize(request),'authorization');
   checkTime();
  }
  async function start(id,request){
   checkTime();
   const step=async(stage,run,reason)=>timing.measure(stage,async()=>{
    checkTime();
    must(await run(),reason);
    checkTime();
   });
   await step('firstCheck',async()=>{
    await authorize(request);
    await checkRecovery();
    checkTime();
    return adapter.start(id,timing);
   },'owner');
   await step('listen',()=>adapter.listen(id),'health');
   await step('businessReady',()=>adapter.business(id),'health');
   checkTime();
  }
  async function confirm(id){
   await timing.measure('finalVerification',async()=>{
    await quiet();
    const observation=await adapter.check(id);
    must(observation.host===id&&observation.web===true&&observation.assets===true&&observation.workspace===true&&
     observation.schedulers===1&&observation.monitoring===true&&await adapter.current()===id,'verification');
    checkTime();
   });
   checkTime();
  }
  await durableJson(path,{binding,operationId});
  try{
   // A confirmed cold deployment freezes admission before waiting. The
   // legacy preflight gate only observes and would still allow new work.
   publish('draining');
   pin=await timing.measure('taskWait',()=>drainWork({
    admissionFrozen:true,
    publish:(phase,reason)=>publish(phase==='preflight'?'draining':phase,reason),
    deadline,inspect:()=>adapter.inspect(),wait:()=>delay(250),
    force:async()=>adapter.escalated?await adapter.escalated(op)===true&&
      await adapter.authorize({...op,mode:'force'})===true:false,
    interrupt:async()=>{
     await authorize({...op,mode:'force'});
     must(await adapter.interrupt({operationId,expectedGeneration:generation}),'pending_writes');
    }
   },mode));
   await quiet();
   must(await adapter.current()===before,'owner');
   await authorize(op);
   publish('stopping');
   paused=true;
   must(await adapter.pause(),'lock');
   await timing.measure('hostExit',async()=>{
    // The timing writer may have failed before any stop was attempted.
    // Once dispatch starts, even a lost reply requires recovery checks.
    await quiet();
    must(await adapter.current()===before,'owner');
    await authorize(op);
    await checkRecovery();
    checkTime();
    changed=true;
    must(await adapter.stop(before),'owner');
   });
   await quiet();
   must(await adapter.quiescent(before),'owner');
   await authorize(op);
   publish('switching');
   checkTime();
   await checkRecovery();
   checkTime();
   must(await adapter.select(target),'verification');
   await start(target,op);
   publish('verifying');
   await quiet();
   await authorize(op);
   must(await adapter.resume(),'health');paused=false;
   await confirm(target);
   await checkRecovery();
   await authorize(op);
   // Publication is a durable decision. Losing its acknowledgement must
   // never dispatch a rollback against a possibly committed generation.
   if(adapter.accept){
    signedOff=true;
    await adapter.accept(target);
   }
   signedOff=true;
   return await finish('success',target);
  }catch(error){
   // Publication may have reopened admission already. A missing secondary
   // receipt is grounds for reconciliation, never a second stop.
   if(signedOff)throw error;
   const reason=failureCode(error);
   try{
    lease.assertHeld();
    // An interrupt can already have reached the Host before a service stop.
    // Never reopen admission or call that an unstarted cancellation.
    if(!changed&&adapter.interruptPending?.())return await finish('unknown',before,reason);
    if(!changed){
     if(paused)must(await adapter.resume(),'health');
     must(await adapter.current()===before,'owner');
     return await finish('cancelled',before,reason);
    }
    // The activation budget may already be exhausted. Give this one
    // recovery attempt its own fixed window, never renewed between steps.
    stageDeadline=Date.now()+recoveryWindowMs;
    publish('rollback',reason);
    await adapter.beginRecovery?.(stageDeadline,reason);
    await quiet();
    const current=await adapter.current();
    must([before,target].includes(current),'owner');
    const recovery={...op,phase:'rollback',current,activationDeadline:deadline,deadline:stageDeadline};
    const verifyRecovery=async()=>{
     checkTime();
     await checkRecovery();
     must(await adapter.canRecover({before,target,current,operationId,deadline:stageDeadline}),'rollback');
     await quiet();
     must(await adapter.current()===current,'owner');
     await authorize(recovery);
    };
    await verifyRecovery();
    if(!paused)must(await adapter.pause(),'lock');
    await quiet();
    // A stop was already dispatched to the original Host. A missing
    // reply permits a quiescence check, never a second stop of that Host.
    if(current===target){
     await authorize(recovery);
     must(await adapter.stop(current),'owner');
    }
    checkTime();
    must(await adapter.quiescent(current),'owner');
    await quiet();
    await verifyRecovery();
    if(current===target)must(await adapter.select(before),'rollback');
    await start(before,recovery);
    // Startup, health checks and their progress writes can outlive the
    // operator decision. Do not resume supervision or reopen admission on
    // approval that only covered the preceding step.
    await authorize(recovery);
    must(await adapter.resume(),'health');
    await confirm(before);
    await checkRecovery();
    await authorize(recovery);
    if(adapter.accept){
     signedOff=true;
     await adapter.accept(before);
    }
    signedOff=true;
    return await finish('rolled_back',before,reason);
   }catch(recoveryError){
    if(signedOff)throw recoveryError;
    return await finish('unknown',undefined,failureCode(recoveryError));
   }
  }
 }finally{lease.release();}
}
