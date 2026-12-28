import {backupTimestamp,publicDiskBackupStatus,type BackupObservation} from './disk-backup-status.js';
import {publicPluginInventory} from './plugin-inventory.js';
import {isAgentEngine} from './protocol.js';

export interface NativeBackupHealth extends BackupObservation{
  observedAt:string|null;
  frozen?:boolean;
  qualificationAt?:string|null;
}

function sample(value:unknown,now:number){
  const time=backupTimestamp(value);
  return time&&Date.parse(time)<=now+30000?time:null;
}

export function publicHostHealth(value:unknown,admin:boolean,visible?:readonly string[]){
  const body=value as Record<string,unknown>;
  if(!body||typeof body!=='object')return;
  const now=Date.now(),observedAt=sample(body.observedAt,now);
  if(!observedAt)return;
  const inventory=publicPluginInventory(body.inventory);
  const host={observedAt,state:now-Date.parse(observedAt)>60000?'stale':'healthy',
    maintenance:body.maintenance===true,session:body.session==='attached'?'attached':'unknown'};
  const engines=(Array.isArray(body.engines)?body.engines:[]).slice(0,32).flatMap(row=>{
    if(!isAgentEngine(row?.id)||visible&&!visible.includes(row.id))return [];
    const at=sample(row.checkedAt,now);
    const state=!at?'unknown':now-Date.parse(at)>300000?'stale':
      row.status==='login_required'?'login_required':row.status==='not_configured'?'not_configured':
      row.available===false?'unavailable':row.available===true?'available':'unknown';
    return [{id:row.id,state,checkedAt:at,model:'unknown'}];
  });
  const status={host,engines,plugins:inventory?.plugins??[],pluginsAt:inventory?.observedAt??null};
  if(!admin||!body.backups||typeof body.backups!=='object')return status;
  const backups=body.backups as {native?:NativeBackupHealth;disk?:unknown;diskAt?:string};
  const native=publicDiskBackupStatus(backups.native),disk=publicDiskBackupStatus(backups.disk);
  const entry=(data?:BackupObservation)=>({state:data?.state??'unavailable',lastBackupAt:sample(data?.lastBackupAt,now)});
  const qualificationAt=sample(backups.native?.qualificationAt,now);
  return {...status,backups:{
    native:{...entry(native),observedAt:sample(backups.native?.observedAt,now),
      frozen:backups.native?.frozen===true?true:backups.native?.frozen===false&&qualificationAt&&
        now-Date.parse(qualificationAt)<120000?false:undefined,qualificationAt},
    disk:{...entry(disk),observedAt:sample(backups.diskAt,now)},
    gitea:{...entry(disk?.gitea),observedAt:sample(backups.diskAt,now)},
  }};
}

/** Host-wide numbers for an authenticated operator. Never pass through the
 * upstream object, including any identity fields or per-task metadata. */
export function publicHistoryPressure(value:unknown){
  const fields=['grants','shared','cached','detached','cancelled','capacity','queueTimeout',
    'slowRead','readTimeout','active','waiting','limit','waitingLimit','slowThresholdMs','deadlineMs','observedAt'];
  const numeric=(x:unknown)=>{
    if(typeof x!=='number'||!Number.isSafeInteger(x)||x<0)throw Error('Invalid history counter');
    return x;
  };
  const distribution=(item:unknown)=>{
    const row=item as Record<string,unknown>;
    const samples=numeric(row?.samples);
    return {samples,p50:samples?numeric(row.p50):null,p95:samples?numeric(row.p95):null,max:samples?numeric(row.max):null};
  };
  const data=value as Record<string,unknown>;
  return {...Object.fromEntries(fields.map(key=>[key,numeric(data?.[key])])),
    waitMs:distribution(data.waitMs),readMs:distribution(data.readMs)};
}
