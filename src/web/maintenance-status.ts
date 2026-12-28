import {createHmac,randomBytes} from 'node:crypto';
import {MaintenanceGate,maintenanceError,type MaintenanceRecord} from '../shared/maintenance.js';

const aliases=randomBytes(32);
const reasons=new Set(['active_tasks','pending_queue','pending_writes','unknown_delivery','pending_device',
  'backup','owner','health','rollback','authorization','lock','verification','deadline']);

/** Never serialize the operator's original record, even to a privileged
 * browser. History cannot be used to infer an active deployment decision. */
export function maintenanceStatus(gate:MaintenanceGate,userScope:string|null,operator:boolean){
  let active:MaintenanceRecord|undefined;
  try{active=gate.read();}
  catch{return {userScope,blocked:true,error:'maintenance_unknown'};}
  const now=Date.now(),error=maintenanceError(active,now);
  const availability={userScope,blocked:Boolean(error),error};
  if(!active||active.phase==='ready'||!userScope)return availability;
  let history:MaintenanceRecord[]=[],historyUnavailable=false;
  const current=active;
  try{history=gate.history().filter(row=>row.generation<current.generation);}
  catch{historyUnavailable=true;}
  const rows=[...history,current];
  const project=(row:MaintenanceRecord,index:number)=>{
    const sameOperation=rows.slice(0,index+1).filter(prior=>prior.operationId===row.operationId);
    const start=sameOperation[0].observedAt;
    let phaseStart=row.observedAt;
    for(const prior of sameOperation.reverse()){
      if(prior.phase!==row.phase)break;
      phaseStart=prior.observedAt;
    }
    const next=rows[index+1];
    const end=row.phase==='complete'||(next&&next.operationId!==row.operationId)
      ? row.observedAt : next?.observedAt??now;
    return {
      operationId:operator?row.operationId:createHmac('sha256',aliases)
        .update(JSON.stringify([userScope,row.operationId])).digest('hex').slice(0,24),
      generation:row.generation,phase:row.phase,outcome:row.outcome,
      stale:row.phase!=='complete' && row.deadline<=end,
      elapsedMs:Math.max(0,end-start),phaseElapsedMs:Math.max(0,end-phaseStart),
      ...(operator&&row.reasonCode?{reasonCode:reasons.has(row.reasonCode)?row.reasonCode:'other'}:{}),
    };
  };
  // The ordinary alias is intentionally ephemeral. Distinguish a new
  // projection (Web boot or access change) from two conflicting decisions.
  const projection=createHmac('sha256',aliases).update(JSON.stringify(['visibility',userScope,operator])).digest('hex').slice(0,24);
  return {...availability,projection,progress:project(current,history.length),
    ...(operator?{history:history.map(project),historyUnavailable}:{})};
}
