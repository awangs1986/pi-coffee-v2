import {readPrivate} from '../../dist/src/shared/maintenance.js';
import {join} from 'node:path';
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
const code=s=>typeof s==='string'&&/^[a-z0-9_-]{1,64}$/.test(s)?s:null;

// Optional, separately owned site observer. Never infer zero from a missing
// event stream or from a process's inability to reach its provider.
function observation(root,op){
 try{
  const sample=JSON.parse(readPrivate(join(root,'observations',op.operationId+'.json'),8192));
  if(sample.operationId===op.operationId&&sample.createdAt===op.createdAt&&
    sample.until>=op.updatedAt&&Number.isSafeInteger(sample.until)&&sample.complete===true&&
    ['failed','succeeded'].includes(op.phase))return sample;
 }catch{/* Unknown observations are not an action failure. */}
 return {};
}
export function summarize(root,op){
 const metric=observation(root,op);
 const roles={};
 for(const key of ['host','web','browser','scheduler']){
  const r=op.actualRoles?.[key];
  if(r)roles[key]={generation:count(r.generation),commit:typeof r.commit==='string'&&/^[a-f0-9]{40}$/.test(r.commit)?r.commit:null};
 }
 const next=op.phase==='unknown'?'reconcile_original':op.phase==='failed'?'inspect_last_stage':
  op.phase==='succeeded'?'complete':'read_same_operation';
 return {operationId:op.operationId,action:op.action,phase:op.phase,reason:code(op.reason),
  lastStep:code(op.step),elapsedMs:count(op.elapsedMs),durations:op.durations??null,
  downtimeMs:count(metric.downtimeMs??op.downtimeMs),modelCalls:count(metric.modelCalls),
  modelTokens:count(metric.modelTokens),duplicateWork:count(metric.duplicateWork),
  fullBackups:count(metric.fullBackups),generation:count(op.generation),roles,
  rollback:code(op.rollback),next,evidence:'result '+op.operationId};
}
