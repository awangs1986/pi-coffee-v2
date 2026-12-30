// Launches and retain decisions share the existing Work ledger. Never let a
// tool caller supply process identifiers, ownership, or a probe command.
export function resourceBridge({work,binding,resources,options={},authorized}){
 async function collect(launches=[]){
  if(!Array.isArray(launches))throw Error('invalid_launch');
  for(const row of launches){
   if(!await authorized())throw Error('binding_changed');
   if(row?.source!=='desktop'||typeof row.launchId!=='string'||!row.launchId||
      row.retention!==undefined&&row.retention!=='unknown')throw Error('invalid_launch');
   const {source,launchId,retention,pid,createdAt,sessionId}=row;
   await work.register({source,launchId,retention,pid,createdAt,sessionId});
  }
 }
 async function sample(client,stage='finish',unresolved=false){
  if(!await authorized())throw Error('binding_changed');
  if(!resources?.pids){
   const summary=await client.request('resources',{});
   if(summary?.reminder&&options.onReminder&&await authorized()){
    try{await options.onReminder(binding,summary.reminder)}catch{summary.notificationFailed=true}
   }
   return summary;
  }
  const pids=await resources.pids(binding);
  if(!await authorized())throw Error('binding_changed');
  const snapshot=pids.length?await client.request('resources',{pids}):undefined;
  if(!await authorized())throw Error('binding_changed');
  // work.check already delivers the final reminder through options.onReminder.
  return work.check({stage,snapshot,...(unresolved?{unresolved:true}:{})});
 }
 return {collect,sample};
}
