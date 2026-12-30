import {createHash,randomUUID} from 'node:crypto';
import {mkdir,writeFile,readFile,rename} from 'node:fs/promises';
import {join} from 'node:path';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ticks=value=>typeof value==='string'&&/^\d{18}$/.test(value);
const pendingUpdates=new Map();
const epoch=62135596800000;
const validKey=value=>typeof value==='string'&&value.trim().length>0&&value.length<=512;
const retentions=['shared','requested','active','unsaved','pending','unknown'];
const validPid=id=>Number.isInteger(id)&&id>0&&id<=0x7fffffff;

function validateLaunch(record){
  const {source,launchId,pid,createdAt,sessionId,parentRef,scheduleId,label,retention}=record;
  const untracked=pid===undefined&&sessionId===undefined&&createdAt===undefined&&retention==='unknown';
  if(!['desktop','runner','verifier','scheduled','child'].includes(source)||!validKey(launchId)||
     (!untracked&&(!validPid(pid)||!ticks(createdAt)||!Number.isSafeInteger(sessionId)||sessionId<0))||
     (source==='child'?!validKey(parentRef):parentRef!==undefined)||
     (source==='scheduled'?!validKey(scheduleId):scheduleId!==undefined)||
     (label!==undefined&&(typeof label!=='string'||!/^[-\p{L}\p{N}_. ()]{1,48}$/u.test(label)))||
     (retention!==undefined&&!retentions.includes(retention)))throw Error('invalid_launch');
}

function inspect(row,snapshot) {
  const {ref,label,source,pid}=row;
  const uncertain={ref,label,source,status:'unknown',reason:'probe_unavailable'};
  if(!pid)return {...uncertain,reason:'untracked'};
  const start=Number(BigInt(row.createdAt)/10000n)-epoch;
  if(snapshot?.complete!==true||!Number.isSafeInteger(snapshot.observedAt)||snapshot.observedAt<start||
     !Array.isArray(snapshot.processes)||snapshot.processes.some(item=>!validPid(item?.pid))||snapshot.queried!==undefined&&
     (!Array.isArray(snapshot.queried)||!snapshot.queried.includes(pid)))return uncertain;
  const matched=snapshot.processes.filter(item=>item?.pid===pid);
  const process=matched[0];
  if(process&&(matched.length!==1||process.sessionId!==row.sessionId||
     !ticks(process.createdAt)||!Number.isFinite(process.workingSetMB)||process.workingSetMB<0))return uncertain;
  if(!process||process.createdAt!==row.createdAt)return {ref,label,source,status:'exited'};
  const measured={ref,label,source,workingSetMB:process.workingSetMB,runtimeMs:snapshot.observedAt-start};
  if(row.retention)return {...measured,status:'retained',reason:row.retention};
  return {...measured,status:'running'};
}

// Only the trusted Host can provide a launch receipt. Never expose process
// handles to a model or turn a reminder into permission to terminate a task.
export function createProcessTracker(root) {
  const dir=join(root,'process-tracker');
  async function update(binding,action){
    const {scope,task,target}=binding??{};
    if(![scope,task,target?.revision,target?.purpose].every(validKey))throw Error('invalid_binding');
    const path=join(dir,digest([scope,task,target.purpose,target.revision]));
    const previous=pendingUpdates.get(path)??Promise.resolve();
    const next=previous.then(()=>transact(path,action));
    const done=next.then(()=>{},()=>{});
    pendingUpdates.set(path,done);
    try{return await next;}finally{if(pendingUpdates.get(path)===done)pendingUpdates.delete(path);}
  }
  async function transact(path,action){
    let state;
    try{state=JSON.parse(await readFile(path,'utf8'));}
    catch(error){if(error.code!=='ENOENT')throw error;state={rows:[]};}
    const original=JSON.stringify(state);
    const result=action(state);
    if(JSON.stringify(state)===original)return result;
    await mkdir(dir,{recursive:true,mode:0o700});
    const tmp=path+'.'+randomUUID();
    await writeFile(tmp,JSON.stringify(state),{flag:'wx',mode:0o600,flush:true});
    await rename(tmp,path);
    return result;
  }
  return {
    pids(binding){
      return update(binding,state=>{
        const pids=state.rows.map(row=>row.pid).filter(validPid);
        return [...new Set(pids)];
      });
    },
    retain(binding,ref,reason){
      return update(binding,state=>{
        if(reason!==null&&!retentions.includes(reason))throw Error('invalid_retention');
        const row=state.rows.find(item=>item.ref===ref);
        if(!row)throw Error('unknown_resource');
        if(row.retention!==reason)delete state.alert;
        row.retention=reason;
      });
    },
    async register(binding,record){
      record={...record};
      validateLaunch(record);
      return update(binding,state=>{
        const {pid,sessionId,createdAt,source,label,parentRef}=record;
        const receipt=digest(record.launchId);
        const schedule=record.scheduleId?digest(record.scheduleId):undefined;
        const previous=state.rows.find(item=>item.receipt===receipt);
        if(previous){
          if(previous.pid!==pid||previous.sessionId!==sessionId||previous.createdAt!==createdAt||
             previous.source!==source||previous.schedule!==schedule||previous.parentRef!==parentRef)throw Error('launch_conflict');
          return {ref:previous.ref};
        }
        if(pid&&state.rows.some(item=>item.pid===pid&&item.sessionId===sessionId&&item.createdAt===createdAt))
          throw Error('launch_conflict');
        if(source==='child'&&!state.rows.some(item=>item.ref===parentRef&&item.pid&&
          item.sessionId===sessionId&&item.createdAt<=createdAt))throw Error('unknown_parent');
        const ref=randomUUID();
        state.rows.push({ref,pid,sessionId,createdAt,source,label,receipt,schedule,parentRef,retention:record.retention});
        return {ref};
      });
    },
    check(binding,{stage,snapshot,pressure,unresolved}){
      return update(binding,state=>{
        const items=state.rows.map(row=>({...inspect(row,snapshot),...(row.parentRef?{parentRef:row.parentRef}:{})}));
        if(unresolved)for(const item of items){
          if(item.status==='running')Object.assign(item,{status:'retained',reason:'pending'});
        }
        const counts={running:0,retained:0,exited:0,unknown:0};
        for(const item of items)counts[item.status]++;
        state.rows=state.rows.filter((_,i)=>items[i].status!=='exited');
        const {availableMB,totalMB}=snapshot??{};
        const ratio=availableMB>=0&&totalMB>0?availableMB/totalMB:1;
        pressure??=ratio<0.05?'critical':ratio<0.1?'low':'normal';
        const rank=['normal','low','critical'].indexOf(pressure);
        const summary={items,counts,availableMB,pressure};
        const pending=items.filter(item=>item.status==='running');
        const fingerprint=digest([stage,pending.map(item=>item.ref)]);
        const due=['before_batch','finish'].includes(stage)||stage==='pressure'&&rank>0;
        if(pending.length&&due&&(state.alert?.fingerprint!==fingerprint||rank>state.alert.rank)){
          const total=Math.ceil(pending.reduce((sum,item)=>sum+item.workingSetMB,0));
          const names=pending.sort((a,b)=>b.workingSetMB-a.workingSetMB).slice(0,4)
            .map(item=>`${item.label||item.source} (${item.workingSetMB} MB)`).join('、');
          summary.reminder=`${rank>0?'可用内存不足。':''}本任务有 ${pending.length} 个临时进程，约占 ${total} MB，包括 ${names}。请正常退出不再使用的实例，核实退出并说明保留原因。`;
          state.alert={fingerprint,rank};
        }
        if(!state.rows.length)delete state.alert;
        return summary;
      });
    },
  };
}
