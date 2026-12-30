import {randomUUID} from 'node:crypto';
import {freemem,totalmem} from 'node:os';

const validPid=x=>Number.isInteger(x)&&x>0&&x<=0x7fffffff;
// The Windows guard uses FILETIME for windows. The R12 Work ledger stores
// .NET UTC ticks for both SSH command and desktop processes.
const epoch=504911232000000000n;

export function createTracker({guard}){
 const launches=[];
 async function inspect(pid,parent){
  try{
   const row=await guard.processInfo(pid,parent);
   if(row===null)return null;
   if(row.pid===pid&&Number.isSafeInteger(row.sessionId)&&row.sessionId>=0&&
      typeof row.createdAt==='string'&&/^\d{18}$/.test(row.createdAt)&&BigInt(row.createdAt)>epoch&&
      Number.isSafeInteger(row.workingSetMB)&&row.workingSetMB>=0){
    return {pid,sessionId:row.sessionId,createdAt:row.createdAt,workingSetMB:row.workingSetMB};
   }
  }catch{}
  return {pid,error:'unreadable'};
 }
 async function register(pid){
  if(!validPid(pid))throw Error('invalid_process');
  const entry=await inspect(pid,process.pid);
  const ref=randomUUID(),record={source:'desktop',launchId:ref};
  if(!entry||entry.error){
   launches.push({...record,retention:'unknown'});
   return {pid,birth:null,ref};
  }
  launches.push({...record,pid,sessionId:entry.sessionId,createdAt:entry.createdAt});
  return {pid,birth:String(BigInt(entry.createdAt)-epoch),ref};
 }
 async function snapshot(pids=[]){
  if(!Array.isArray(pids)||!pids.every(validPid))throw Error('invalid_pid');
  const queried=[...new Set(pids)],processes=[];
  for(const pid of queried){
   const row=await inspect(pid);
   if(row)processes.push(row);
  }
  return {complete:true,queried,observedAt:Date.now(),processes,
   availableMB:Math.floor(freemem()/1048576),totalMB:Math.ceil(totalmem()/1048576)};
 }
 return {register,drain:()=>launches.splice(0),snapshot};
}
