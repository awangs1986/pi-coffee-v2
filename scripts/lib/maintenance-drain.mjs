export {queueEvidence} from '../../dist/src/host/maintenance-evidence.js';

export function blocker(state,pin){
 if(!state||state.devices!==false)return 'pending_device';
 const q=state.queues;
 if(!q||q.unknown!==0||typeof q.digest!=='string'||!/^[a-f0-9]{64}$/.test(q.digest)||
    (pin!==undefined&&pin!==q.digest))return 'unknown_delivery';
 if(!Number.isSafeInteger(q.pending)||q.pending<0)return 'unknown_delivery';
 if(q.pending!==0)return 'pending_queue';
 if(state.writes!==false)return 'pending_writes';
 if(!Number.isSafeInteger(state.busy)||state.busy<0)return 'pending_writes';
 if(state.busy)return 'active_tasks';
}

// The coordinator keeps one operator lock through waiting, escalation,
// admission freeze and final observation. Only the supervisor can escalate.
export async function drainWork(driver,mode){
 if(!['force','ordinary'].includes(mode))throw Error('authorization');
 const time=()=>{if(Date.now()>=driver.deadline)throw Error('deadline');};
 let pin;
 for(;;){
  time();
  const state=await driver.inspect();
  const reason=blocker(state);
  if(mode==='ordinary'&&await driver.force()===true)mode='force';
  if(!reason||(mode==='force'&&reason==='active_tasks')){pin=state.queues.digest;break;}
  // An ordinary restart can drain its queue under preflight. Cold changes
  // already block delivery, so release the fence if a new row raced the check.
  const canDrain=reason==='active_tasks'||reason==='pending_queue'&&!driver.admissionFrozen;
  if(mode==='force'||!canDrain)throw Error(reason);
  await driver.publish('preflight',reason);
  await driver.wait();
 }
 time();
 await driver.publish(mode==='force'?'interrupting':'draining');
 const frozen=await driver.inspect();
 const reason=blocker(frozen,pin);
 if(reason==='active_tasks'&&mode==='force'){
  time();
  await driver.interrupt();
 }else if(reason)throw Error(reason);
 for(;;){
  time();
  const after=blocker(await driver.inspect(),pin);
  if(!after)return pin;
  if(mode!=='force'||!['active_tasks','pending_writes'].includes(after))throw Error(after);
  await driver.wait();
 }
}
