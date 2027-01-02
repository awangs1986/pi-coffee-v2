import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {BackupError} from './backup.js';
import type {BackupSource} from './backup-source.js';
import {isAbsolute,join} from 'node:path';
import {mkdir,unlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {sha,restoreFail,durableJson,syncDir} from './restore-files.js';
import {acquireFileLease} from './linux-file-lease.js';
import type {Material,Extraction} from './backup-material.js';
import {promisify} from 'node:util';
import {lstatSync} from 'node:fs';
import type {GroupedRecoveryMember} from './grouped-recovery.js';
import type {ScheduledProtection} from './release-data.js';

const execute=promisify(execFile);
const operation=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const states=new Set(['unknown','pending','waiting','running','succeeded','failed','cancelled']);
export function backupOperationId(id:unknown):id is string{
 return typeof id==='string'&&operation.test(id)&&!/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(id);
}

// The operator selects the executable and its private state root. Neither is a request parameter.
// Even an incomplete configuration selects the external path; never fall back to a second writer.
export function configuredBackupPlugin(env:NodeJS.ProcessEnv=process.env){
 const binary=env.PI_COFFEE_BACKUP_CLI,root=env.PI_COFFEE_BACKUP_PLUGIN_ROOT;
 return binary||root?new BackupPlugin(binary??'',root??''):undefined;
}

export class BackupPlugin {
 constructor(private readonly binary:string,private readonly root:string){}
 private async query(args:string[]){
  if(!isAbsolute(this.binary)||!isAbsolute(this.root))throw Error('backup_unavailable');
  const {stdout}=await execute(this.binary,args,{
   env:{PATH:process.env.PATH,LANG:'C.UTF-8'},timeout:5000,killSignal:'SIGKILL',maxBuffer:256*1024
  });
  return JSON.parse(stdout);
 }

 async describe(){
  const d=await this.query(['describe']);
  if(d?.name!=='@pi-coffee/backup'||d.apiVersion!==1||typeof d.version!=='string'||!d.version||
   d.capabilities?.operationLookup!==true||!Array.isArray(d.capabilities.hostBundleFormats)||
   !d.capabilities.hostBundleFormats.includes('coffee-source-bundle-v1'))throw Error('backup_incompatible');
  return {available:true,version:d.version,apiVersion:1,operationLookup:true,manualAll:d.capabilities.manualAll===true,...(d.capabilities.durableRestorePins===true&&{durableRestorePins:true}),
    hostBundleFormats:['coffee-source-bundle-v1']};
 }

 async retentionStatus(operationId:string,scope:string){
  if(!backupOperationId(operationId)||!scope)throw Error('invalid_operation');
  await this.describe();
  const reply=await this.query(['retention-status','--root',this.root,'--scope',scope]);
  if(!Array.isArray(reply?.plans))throw Error('receipt_mismatch');
  const rows=reply.plans.filter((p:any)=>p?.id===operationId);
  if(!rows.length)return {operationId,scope,state:'unknown'};
  const [row]=rows;
  if(rows.length!==1||!Array.isArray(row.scopes)||!row.scopes.includes(scope)||
     !['previewed','executing','unknown','completed'].includes(row.state)||
     !['preview','forgetting','pruning','journal','complete'].includes(row.phase)||
     row.state==='completed' && row.phase!=='complete'||!Array.isArray(row.keep)||!Array.isArray(row.remove)||
     row.deletedSnapshotIds!==undefined&&!Array.isArray(row.deletedSnapshotIds))throw Error('receipt_mismatch');
  return {operationId,scope,state:row.state,phase:row.phase,keep:row.keep.length,remove:row.remove.length,
    deleted:row.deletedSnapshotIds?.length??0};
 }

 async scheduleStatus(scope:string){
  await this.describe();
  const raw=await this.query(['schedule-status','--root',this.root,'--scope',scope]);
  if(!raw?.configured)return {configured:false,coverage:{state:'unknown',points:[]},runs:[]};
  if(raw.schemaVersion!==1||!Array.isArray(raw.runs)||!Array.isArray(raw.coverage?.points)||
    typeof raw.schedule?.revision!=='string')throw Error('schedule_unavailable');
  const {hour,minute,timeZone,revision}=raw.schedule;
  const runs=raw.runs.map((run:any)=>{
   if(!backupOperationId(run.id)||!states.has(run.state))throw Error('receipt_mismatch');
   const {id,date,state,revision,startedAt,finishedAt,serviceCovered,serviceRequired}=run;
   const chat=run.chat&&{operationId:run.chat.operationId,state:run.chat.state,verification:run.chat.verification,
    bundleId:run.chat.bundleId,snapshotId:run.chat.snapshotId,manifestSha256:run.chat.manifestSha256,
    bytesAdded:run.chat.bytesAdded};
   const gitea=run.gitea&&{operationId:run.gitea.operationId,state:run.gitea.state,verification:run.gitea.verification,
    serviceVersion:run.gitea.serviceVersion,serviceCovered:run.gitea.serviceCovered,manifestSha256:run.gitea.manifestSha256};
   return {id,date,state,revision,startedAt,finishedAt,serviceCovered,serviceRequired,chat,gitea};
  });
  const points=raw.coverage.points.map((p:any)=>{
   if(p.scope!==scope||!backupOperationId(p.jobId))throw Error('scope_mismatch');
   const {taskId,kind,engine,jobId,checkpointId,manifestSha256,captureAt,verification,ageMs,stale}=p;
   return {scope,taskId,kind,engine,jobId,checkpointId,manifestSha256,captureAt,verification,ageMs,stale};
  });
  const checked=Date.parse(raw.lastCheckedAt),age=Date.now()-checked;
  const enabled=raw.enabled===true;
  const workerState=!enabled?'disabled':!Number.isFinite(age)||age<0?'unknown':age>120000?'overdue':'recent';
  const state=workerState==='recent'&&['complete','stale','partial'].includes(raw.coverage.state)?raw.coverage.state:'unknown';
  return {configured:true,enabled,workerState,lastCheckedAt:raw.lastCheckedAt,schedule:{hour,minute,timeZone,revision},
    runs,coverage:{state,points}};
 }

 // Same-format releases retain the original freshness and coverage gates.
 // The repository owner supplies observations. Never parse its private journal.
 async scheduledProtection(scopes:string[],members:GroupedRecoveryMember[],now=Date.now):Promise<ScheduledProtection>{
  const refuse=():never=>{throw Object.assign(Error('Scheduled backup protection unavailable'),{releaseCode:'backup_coverage'});};
  if(!scopes.length||members.some(m=>!scopes.includes(m.scope)))return refuse();
  const checked=now();
  let until=Infinity,job='',revision='';
  const evidence:string[]=[];
  const fresh=(value:string,limit:number)=>{
   const at=Date.parse(value);
   if(!Number.isFinite(at)||at>checked||checked-at>limit)refuse();
   until=Math.min(until,at+limit);
  };
  const stamp=()=>[this.binary,this.root].map(path=>{
   const s=lstatSync(path,{bigint:true});
   return [s.dev,s.ino,s.ctimeNs].join(':');
  }).join('/');
  const original=stamp();
  for(const scope of scopes){
   const data=await this.scheduleStatus(scope),run=data.runs[0],chat=run?.chat;
   if(!data.configured||!data.enabled||data.coverage.state!=='complete'||run?.state!=='succeeded'||
     run.revision!==data.schedule?.revision||!run.revision||job&&job!==run.id||revision&&revision!==run.revision||
     chat?.operationId!==run.id||chat.state!=='succeeded'||chat.verification!=='snapshot-read'||
     !backupOperationId(chat.bundleId)||!/^[a-f0-9]{64}$/.test(chat.snapshotId)||!/^[a-f0-9]{64}$/.test(chat.manifestSha256))
     return refuse();
   if((run.serviceRequired||run.gitea)&&(run.serviceCovered!==true||run.gitea?.serviceCovered!==true||
     run.gitea.state!=='succeeded'||run.gitea.verification!=='snapshot-read'))return refuse();
   fresh(data.lastCheckedAt,120000);fresh(run.finishedAt,86400000);
   job=run.id;revision=run.revision;
   const tasks=members.filter(m=>m.scope===scope);
   const points=data.coverage.points.filter((p:any)=>p.jobId===job&&p.checkpointId===chat.bundleId&&
    p.manifestSha256===chat.manifestSha256&&p.verification==='snapshot-read'&&!p.stale);
   if(!tasks.length&&!points.some((p:any)=>p.kind==='account'))return refuse();
   for(const task of tasks)if(!points.some((p:any)=>p.taskId===task.taskId&&p.engine===task.engine))return refuse();
   for(const point of points)fresh(point.captureAt,86400000);
   evidence.push(JSON.stringify([scope,revision,job,chat.snapshotId,chat.manifestSha256,run.gitea?.manifestSha256]));
  }
  const assertHeld=()=>{const at=now();if(at<checked||at>until||stamp()!==original)refuse();};
  assertHeld();
  return {evidence:{kind:'scheduled',job,digest:sha(JSON.stringify(evidence))},assertHeld};
 }

 async status(operationId:string){
  return (await this.readReceipt(operationId,false)).receipt;
 }
 async sourceReceipt(operationId:string){
  // Daily jobs release a verified source cut before the unrelated service
  // archive runs. The public status remains the actual parent job.
  return (await this.readReceipt(operationId,true)).receipt;
 }
 private async readReceipt(operationId:string,sourceOnly:boolean){
  if(!backupOperationId(operationId))throw Error('invalid_operation');
  await this.describe();
  const original=await this.query(['status','--root',this.root,'--operation-id',operationId]);
  if(original?.schedule&&(original.schedule.id!==operationId||original.operationId!==operationId))throw Error('receipt_mismatch');
  const r=sourceOnly&&original?.schedule?original.chat:original;
  if(r?.schemaVersion!==1||r.operationId!==operationId||!states.has(r.state)||
     (r.jobId!==undefined&&r.jobId!==operationId))throw Error('receipt_mismatch');
  const result:Record<string,unknown>={schemaVersion:1,operationId,state:r.state};
  for(const key of ['jobId','snapshotId','bundleId','manifestSha256','verification']){
   if(typeof r[key]==='string')result[key]=r[key];
  }
  if(r.bytesAdded===null||Number.isSafeInteger(r.bytesAdded)&&r.bytesAdded>=0)result.bytesAdded=r.bytesAdded;
  if(typeof r.releaseEligible==='boolean')result.releaseEligible=r.releaseEligible;
  // Preserve an explicit negative on single jobs. Only the verified
  // service/parent pair below may assert positive coverage.
  if(r.serviceCovered===false)result.serviceCovered=false;
  if(r.gitea||r.chat&&(!r.schedule||r.schedule.serviceRequired)){
   const service=r.gitea;
   if(r.state==='succeeded'&&(r.serviceCovered!==true||service?.state!=='succeeded'||
     service.serviceCovered!==true||!service.snapshotId||!service.manifestSha256||
     !service.serviceVersion||!backupOperationId(service.operationId)||r.chat?.operationId!==operationId||
     r.chat?.state!=='succeeded'||r.chat?.verification!=='snapshot-read'||
     r.chat?.bundleId!==r.bundleId||r.chat?.manifestSha256!==r.manifestSha256))throw Error('receipt_mismatch');
   result.serviceCovered=r.serviceCovered===true;
   if(service&&backupOperationId(service.operationId)&&states.has(service.state)){
    const gitea:Record<string,string>={operationId:service.operationId,state:service.state};
    for(const key of ['snapshotId','manifestSha256','verification','serviceVersion']){
     if(typeof service[key]==='string')gitea[key]=service[key];
    }
    result.gitea=gitea;
   }
  }
  if(typeof r.error?.code==='string'&&/^[a-z_]{1,64}$/.test(r.error.code))result.error={code:r.error.code};
  // In v1 only a missing lookup returns exactly these three fields. A
  // persisted job may also be unknown. Inspect before redacting its details.
  return {receipt:result,absent:r.state==='unknown'&&Object.keys(original).length===3};
 }

 // A Gitea plan has its own operator and publication boundary. This entry
 // can only observe the approved profile, never stop or publish a service.
 async servicePlan(id:string,profile:string){
  if(!backupOperationId(id)||!isAbsolute(profile))throw restoreFail('invalid_service_plan');
  await this.describe();
  const r=await this.query(['gitea-status','--root',this.root,'--profile',profile,'--operation-id',id]);
  if(r?.id!==id||!backupOperationId(r.jobId)||r.serviceCovered!==true||!r.serviceVersion||
    !['staged','publishing','completed'].includes(r.state)||!['missing-only','replace'].includes(r.mode)||
    ![r.digest,r.manifestSha256,r.snapshotId,r.repositoryId].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))||
    !Array.isArray(r.scopes)||!r.scopes.length||new Set(r.scopes).size!==r.scopes.length||
    !Array.isArray(r.actions)||!r.actions.length)throw restoreFail('invalid_service_plan');
  return {id,jobId:r.jobId as string,state:r.state as string,mode:r.mode as string,digest:r.digest as string,
   repositoryId:r.repositoryId as string,snapshotId:r.snapshotId as string,manifestSha256:r.manifestSha256 as string,
   serviceCovered:true,serviceVersion:r.serviceVersion as string,scopes:[...r.scopes].sort() as string[],
   conflicts:r.actions.filter((a:any)=>a?.conflict!==false).length,
   publicationComplete:r.publicationComplete===true,serviceState:r.serviceState==='healthy'?'healthy':'unconfirmed'};
 }

 // The caller cannot select a lock or extraction ID. A released, ambiguous
 // or still-running extraction cannot become an input to live publication.
 private activePath(extractionId:string,operationId:string){
  if(!backupOperationId(extractionId)||!backupOperationId(operationId))throw restoreFail('invalid_operation');
  const dir=join(this.root,'repository-runtime','recovery-pin-locks');
  return {dir,file:join(dir,extractionId+'.'+operationId+'.active')};
 }
 // Never release the actual extraction here. The original CLI still owns
 // that decision and must also check every other referencing operation.
 async completeRestore(extractionId:string,operationId:string){
  const {dir,file}=this.activePath(extractionId,operationId);
  await unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
  await syncDir(dir);
 }

 async acquireExtraction(input:Material):Promise<Extraction&{release():void}>{
  if(!(await this.describe()).durableRestorePins)throw restoreFail('durable_restore_pins_unavailable');
  const find=async()=>{
   const status=await this.query(['retention-status','--root',this.root,'--scope',input.scope]);
   const matches=Array.isArray(status?.pins)?status.pins.filter((p:any)=>
    p?.jobId===input.jobId&&p.manifestSha256===input.manifestSha256&&p.outputSha256===sha(input.materialDirectory)&&
    p.state==='succeeded'&&p.extracted===true&&p.released===false&&p.releasedAt==null&&
    Array.isArray(p.scopes)&&p.scopes.includes(input.scope)&&backupOperationId(p.extractionId)&&
    p.operationId===p.extractionId&&typeof p.snapshotId==='string'&&/^[a-f0-9]{64}$/.test(p.snapshotId)):[];
   if(matches.length!==1)throw restoreFail('recovery_pin_invalid');
   return matches[0];
  };
  const {extractionId,snapshotId}=await find();
  const lock=acquireFileLease(join(this.root,'repository-runtime','recovery-pin-locks',extractionId+'.lock'),'shared',false);
  if(!lock)throw restoreFail('recovery_pin_busy');
  try{
   const current=await find();
   if(current.extractionId!==extractionId||current.snapshotId!==snapshotId)throw restoreFail('recovery_pin_changed');
   lock.assertHeld();
   return {extractionId,snapshotId,repositoryId:current.repositoryId,createdAt:current.createdAt,scopes:[...new Set<string>(current.scopes)].sort(),
    protect:async operationId=>{
     lock.assertHeld();
     await durableJson(this.activePath(extractionId,operationId).file,{operationId,extractionId});
     lock.assertHeld();
    },
    complete:operationId=>this.completeRestore(extractionId,operationId),
    assertHeld:()=>lock.assertHeld(),release:()=>lock.release()};
  }catch(error){lock.release();throw error;}
 }

 async withExtraction<T>(input:Material,run:(pin:Extraction)=>Promise<T>):Promise<T>{
  const pin=await this.acquireExtraction(input);
  try{return await run(pin);}finally{pin.release();}
 }

 // Existing replacement policy requires a verified, post-request recovery
 // point. Both job IDs are durable before dispatch. The plugin alone runs Restic.
 async replacementPoint(source:BackupSource,input:Omit<Material,'manifestSha256'>&{taskId:string;extractionId:string}){
  const {scope,taskId,jobId,materialDirectory,extractionId}=input;
  let receipt:Record<string,unknown>=await this.run(source,jobId,{kind:'tasks',tasks:[{scope,taskId}]});
  const deadline=Date.now()+60000;
  while(['unknown','waiting','pending','running'].includes(String(receipt.state))&&Date.now()<deadline){
   await delay(500);
   receipt=await this.manualStatus(jobId,source);
  }
  if(receipt.state!=='succeeded'||receipt.jobId!==jobId||receipt.verification!=='snapshot-read'||
    typeof receipt.manifestSha256!=='string'||!/^[a-f0-9]{64}$/.test(receipt.manifestSha256))
   throw restoreFail('replacement_safety_unavailable');
  await mkdir(materialDirectory,{mode:0o700});
  const {stdout}=await execute(this.binary,['offline-extract','--root',this.root,'--job',jobId,
   '--operation-id',extractionId,'--output',materialDirectory],{env:{PATH:process.env.PATH,LANG:'C.UTF-8'},maxBuffer:256*1024});
  const result=JSON.parse(stdout);
  if(result.state!=='succeeded'||result.extractionId!==extractionId||result.jobId!==jobId||
    result.snapshotId!==receipt.snapshotId||result.manifestSha256!==receipt.manifestSha256)
   throw restoreFail('replacement_safety_invalid');
  return {scope,taskId,jobId,materialDirectory,manifestSha256:receipt.manifestSha256};
 }

 async manualStatus(operationId:string,source?:BackupSource):Promise<Record<string,unknown>>{
  return (await this.manualLookup(operationId,source)).receipt;
 }

 private async manualLookup(operationId:string,source?:BackupSource,fresh=false){
  const local=await source?.status(operationId);
  if(local?.state==='failed'||local?.state==='running')return {receipt:{...local} as Record<string,unknown>};
  const unsent=local?.state==='succeeded'&&local.dispatch==='not_sent'?local.result:undefined;
  const pending:Record<string,unknown>={schemaVersion:1,operationId,state:'pending',dispatch:'not_sent',canResume:true};
  const observed=await this.readReceipt(operationId,false).catch(error=>{
   if(!unsent||error.message==='receipt_mismatch')throw error;
   return undefined;
  });
  // A failed lookup allows the operator to retry the check, never a write.
  if(!observed)return {receipt:pending};
  if(unsent){
   if(observed.absent)return {receipt:pending,ready:unsent};
   const consumed=await source!.consumeManual(operationId,unsent);
   if(fresh&&consumed)throw new BackupError('operation_conflict','Operation already exists');
  }
  const {receipt}=observed;
  if(local?.manualAll&&receipt.state==='succeeded'&&receipt.serviceCovered!==true)throw Error('missing_service_coverage');
  if(local?.result&&receipt.state==='succeeded'&&(receipt.bundleId!==local.result.bundleId||
    receipt.manifestSha256!==local.result.manifestSha256||receipt.verification!=='snapshot-read'))
    throw Error('receipt_mismatch');
  if(local?.result&&receipt.state==='succeeded')receipt.releasePending=true;
  return {receipt};
 }

 async run(source:BackupSource,operationId:string,selection:unknown){
  const all=(selection as {kind?:unknown})?.kind==='all';
  const capabilities=await this.describe();
  if(all&&!capabilities.manualAll)throw Error('backup_incompatible');
  const {reply,fresh}=await source.claim({schemaVersion:1,operationId,format:capabilities.hostBundleFormats[0],selection},true);
  if(reply.state==='unknown')return this.manualStatus(operationId,source);
  if(reply.state!=='succeeded')return reply;
  const {receipt,ready}=await this.manualLookup(operationId,source,fresh);
  if(!ready)return receipt;
  const args=['run','--root',this.root,'--bundle',ready.bundleDirectory,'--operation-id',operationId];
  if(all)args.push('--manual-all','true');
  // A lost HTTP connection or slow plugin cannot cancel an already accepted
  // repository write. Query the same persisted job even after an abnormal exit.
  let exited:Promise<unknown>|undefined;
  const consumed=await source.consumeManual(operationId,ready,async()=>{
   let child;
   try{child=spawn(this.binary,args,{env:{PATH:process.env.PATH,LANG:'C.UTF-8'},stdio:'ignore'});}
   catch{return false;}
   const closed=once(child,'close').catch(()=>{});
   try{await once(child,'spawn');}catch(error){
    if(child.pid!==undefined)throw error;
    return false;
   }
   exited=closed;
   return true;
  });
  if(!consumed)return this.manualStatus(operationId,source);
  if(!exited)return receipt;
  const finish=async()=>{
   await exited;
   const receipt=await this.manualStatus(operationId,source);
   if(receipt.state==='succeeded'){
    if(all&&receipt.serviceCovered!==true)throw Error('missing_service_coverage');
    if(receipt.releaseEligible===true){
     const released=await source.release(operationId).catch(()=>undefined);
     if(released?.released)delete receipt.releasePending;
    }
   }
   return receipt;
  };
  let timer:NodeJS.Timeout|undefined;
  try{
   return await Promise.race([finish(),new Promise<Record<string,unknown>>((resolve,reject)=>{
    timer=setTimeout(()=>this.manualStatus(operationId,source).then(resolve,reject),5000);
   })]);
  }finally{clearTimeout(timer);}
 }
}
