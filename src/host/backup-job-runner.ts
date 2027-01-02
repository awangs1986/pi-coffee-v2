import {lstatSync} from 'node:fs';
import type {ScheduledProtection} from './release-data.js';
import {backupTimestamp} from '../shared/disk-backup-status.js';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,open,lstat,realpath,readFile,rename} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {BackupCoordinator,BackupError,DEFERRED_BACKUP_ENGINES,LEGACY_BACKUP_SCOPE} from './backup.js';
import {BackupRepository,type RepositoryJob,type BackupSelection} from './backup-repository.js';
import {GiteaBackupJob} from './gitea-backup.js';
import {SERVICE_BACKUP_SCOPES} from './backup.js';
import {normalizeUsername} from '../shared/identity.js';
import {isAgentEngine,isExtensionId,type AgentEngine} from '../shared/protocol.js';
import {acquireFileLease,type FileLease} from './linux-file-lease.js';

/** The offline CLI and the scheduler must agree on legacy task identities. */
export function inventoryDisposition(engine:unknown):'eligible'|'excluded'|'invalid'{
 if(!isAgentEngine(engine)&&!isExtensionId(engine))return 'invalid';
 return engine==='pi'||engine==='codex'?'eligible':'excluded';
}

export interface BackupInventoryTask {taskId:string;engine:AgentEngine;archived?:boolean;}
export interface BackupInventoryConnection {url:string;tokenFile:string;actor:string;}
interface Policy {giteaProfile?:string;automaticRetention?:boolean;schema:1;revision:string;scopes:string[];timeZone:string;hour:number;minute:number;startDate:string;host?:BackupInventoryConnection;}
interface Coverage {state:'complete'|'partial'|'stale'|'unknown';inventoryAvailable:boolean;repositoryAvailable:boolean;unprotected:string[];stale:string[];excluded:BackupInventoryTask[];points:{taskId:string;captureAt:string;checkpointId:string}[];}
interface Attempt {dispatchVersion?:1;selection?:BackupSelection[];number:number;id:string;startedAt:string;finishedAt?:string;state:'running'|'succeeded'|'partial'|'failed'|'uncertain';errorCode?:string;scopeStates?:Record<string,Attempt['state']>;}
interface ScheduledRun {giteaProfile?:string;nativeState?:Attempt['state'];gitea?:{state:Attempt['state'];attempts:number;id:string;startedAt:string;finishedAt?:string;retryAt?:string;errorCode?:string};retention?:{id?:string;revision?:number;digest?:string;state:'pending'|'completed'|'failed';attempts:number;retryAt?:string;errorCode?:string};id:string;date:string;revision:string;scopes?:string[];startedAt:string;finishedAt?:string;state:Attempt['state'];attempts:Attempt[];scopeStates?:Record<string,Attempt['state']>;}
interface Alert {id:string;scope:string;kind:'job-failed'|'point-stale'|'unprotected'|'inventory-unavailable'|'repository-unavailable';openedAt:string;lastObservedAt:string;resolvedAt?:string;occurrences:number;message:string;}
interface Journal {schema:1;lastCheckedAt?:string;runs:ScheduledRun[];alerts:Alert[];}
const validScope=(v:string)=>v===LEGACY_BACKUP_SCOPE||normalizeUsername(v)===v;
const taskId=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

/** Independent scheduled-job seam. Inventories are Host-owned publications, not
 * discovered native directories or a list of whichever points happen to exist. */
export class BackupJobRunner {
 readonly root:string;private now:()=>number;private lease?:FileLease;
 constructor(private options:{root:string;repository:Pick<BackupRepository,'backup'|'jobs'|'status'|'recoverInterruptedOperation'>&Partial<Pick<BackupRepository,'previewRetention'|'executeRetention'|'retentionPlans'|'backupArchive'|'archivePoints'|'extractArchive'>>;coordinator:Pick<BackupCoordinator,'status'|'refreshStatusInventory'>;now?:()=>number}){this.root=resolve(options.root);this.now=options.now??Date.now;}
 private async initialize(){await mkdir(this.root,{recursive:true,mode:0o700});await checkedDirectory(this.root);await mkdir(join(this.root,'inventory'),{recursive:true,mode:0o700});await checkedDirectory(join(this.root,'inventory'));}
 async configure(input:{giteaProfile?:string;revision:string;scopes:string[];timeZone?:string;hour?:number;minute?:number;host?:BackupInventoryConnection;automaticRetention?:boolean}):Promise<void>{
  if(input.automaticRetention!==undefined&&typeof input.automaticRetention!=='boolean')throw new BackupError('invalid_schedule','Invalid retention policy');
  if(input.giteaProfile!==undefined&&(!input.giteaProfile.startsWith('/')||!(this.options.repository instanceof BackupRepository)))throw new BackupError('invalid_schedule','Gitea requires a personal local repository');
  await this.initialize();const timeZone=input.timeZone??'America/Toronto',hour=input.hour??4,minute=input.minute??0;
  if(typeof input.revision!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(input.revision)||!Array.isArray(input.scopes)||!input.scopes.length||input.scopes.length>256||new Set(input.scopes).size!==input.scopes.length||input.scopes.some(s=>typeof s!=='string'||!validScope(s))||!Number.isInteger(hour)||hour<0||hour>23||!Number.isInteger(minute)||minute<0||minute>59)throw new BackupError('invalid_schedule','Invalid backup schedule');
  const startDate=localTime(this.now(),timeZone).date;
  if(input.host){const url=new URL(input.host.url);if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||!input.host.tokenFile.startsWith('/')||normalizeUsername(input.host.actor)!==input.host.actor)throw new BackupError('invalid_schedule','Invalid trusted inventory connection');}
  await this.locked(async()=>{
   const old=await this.policy();
   const policy:Policy={...(input.giteaProfile?{giteaProfile:input.giteaProfile}:{}),schema:1,revision:input.revision,scopes:[...input.scopes].sort(),timeZone,hour,minute,startDate,...(input.automaticRetention?{automaticRetention:true}:{}),...(input.host?{host:input.host}:{})};
   if(old?.revision===policy.revision){if(JSON.stringify({...old,startDate:''})!==JSON.stringify({...policy,startDate:''}))throw new BackupError('schedule_revision_conflict','Use a new revision for schedule changes');return;}
   await atomic(this.root,'policy.json',policy);
  });
 }
 /** Trusted Host/CLI publication. Ordinary Browser callers cannot supply this. */
 async updateInventory(scope:string,tasks:BackupInventoryTask[]):Promise<void>{
  await this.initialize();const policy=await this.policy();
  if(!policy?.scopes.includes(scope)||!Array.isArray(tasks)||tasks.length>100000||new Set(tasks.map(t=>t.taskId)).size!==tasks.length||tasks.some(t=>!taskId.test(t.taskId)||inventoryDisposition(t.engine)==='invalid'))throw new BackupError('invalid_inventory','Backup inventory is outside the configured scope');
  await atomic(join(this.root,'inventory'),inventoryName(scope),{schema:1,scope,observedAt:this.time(),source:'publication',available:true,tasks:tasks.map(({taskId,engine,archived})=>({taskId,engine,...(archived===undefined?{}:{archived})}))});
 }
 async status(scope:string){
  await this.initialize();const policy=await this.policy();if(!validScope(scope))throw new BackupError('invalid_scope','Backup schedule scope unavailable');
  if(policy&&!policy.scopes.includes(scope))return {schemaVersion:1,configured:false,lastCheckedAt:null,workerState:'not-observed',schedule:null,coverage:{state:'unknown',inventoryAvailable:false,repositoryAvailable:false,unprotected:[],stale:[],excluded:[],points:[]},runs:[],alerts:[],excludedEngines:DEFERRED_BACKUP_ENGINES};
  const journal=await this.journal();const coverage=await this.coverage(scope);
  return {schemaVersion:1,configured:Boolean(policy),lastCheckedAt:journal.lastCheckedAt??null,workerState:!journal.lastCheckedAt?'not-observed':this.now()-Date.parse(journal.lastCheckedAt)>120000?'overdue':'recent',schedule:policy?{revision:policy.revision,timeZone:policy.timeZone,hour:policy.hour,minute:policy.minute}:null,coverage,
   runs:journal.runs.filter(run=>!run.scopes||run.scopes.includes(scope)).slice().reverse().slice(0,30).map(({id,date,revision,startedAt,finishedAt,state,attempts,scopeStates,retention,gitea})=>({id,date,revision,startedAt,finishedAt,...(gitea?{gitea}:{}),...(retention?{retention}:{}),state:gitea&&gitea.state!=='succeeded'&&(scopeStates?.[scope]??state)==='succeeded'?'partial':scopeStates?.[scope]??state,attempts:attempts.map(({scopeStates:states,selection:_selection,dispatchVersion:_dispatchVersion,...a})=>({...a,state:states?.[scope]??a.state}))})),alerts:journal.alerts.filter(a=>a.scope===scope).map(a=>({...a})),excludedEngines:DEFERRED_BACKUP_ENGINES};
 }
 async tick():Promise<{dispatched:boolean;run?:ScheduledRun}>{
  await this.initialize();return this.locked(async()=>{
   const policy=await this.policy();if(!policy)return {dispatched:false};
   const journal=await this.journal(),now=this.now();journal.lastCheckedAt=this.time();
   if(policy.host)for(const scope of policy.scopes)await this.refreshHostInventory(policy.host,scope);
   const coverage=new Map<string,Coverage>();for(const scope of policy.scopes)coverage.set(scope,await this.coverage(scope,true,true));
   this.updateCoverageAlerts(journal,coverage);
   // A persisted in-flight attempt always reconciles before considering a new date.
   const pending=journal.runs.find(r=>(r.nativeState??r.state)==='running'||(r.nativeState??r.state)==='uncertain');
   if(pending){const pendingCoverage=new Map<string,Coverage>();for(const scope of pending.scopes??policy.scopes)pendingCoverage.set(scope,await this.coverage(scope,true,true));await this.execute(journal,pending,pendingCoverage,true);await this.finishRun(policy,journal,pending);return {dispatched:false,run:pending};}
   const local=localTime(now,policy.timeZone),date=local.minutes>=policy.hour*60+policy.minute?local.date:previousDate(local.date);
   if(date<policy.startDate){await this.save(journal);return {dispatched:false};}
   const id=policy.revision+':'+date;let run=journal.runs.find(r=>r.id===id);
   if(run){
    run.state=run.nativeState??run.state;
    if(run.state==='succeeded'||run.attempts.length>=3){await this.finishRun(policy,journal,run);return {dispatched:false,run};}
    const offset=run.attempts.length===1?15*60000:60*60000;
    if(now<Date.parse(run.startedAt)+offset){await this.finishRun(policy,journal,run);return {dispatched:false,run};}
   }else{
    run={id,date,revision:policy.revision,...(policy.giteaProfile?{giteaProfile:policy.giteaProfile}:{}),scopes:[...policy.scopes],startedAt:this.time(),state:'running',attempts:[]};journal.runs.push(run);
   }
   const number=run.attempts.length+1,attempt:Attempt={dispatchVersion:1,number,id:operationId(run.id+':'+number),startedAt:this.time(),state:'running'};
   run.attempts.push(attempt);run.state='running';delete run.finishedAt;await this.save(journal);
   await this.execute(journal,run,coverage,false);await this.finishRun(policy,journal,run);return {dispatched:true,run};
  });
 }
 private async finishRun(policy:Policy,journal:Journal,run:ScheduledRun){
  run.nativeState=run.state;
  if(run.giteaProfile&&run.gitea?.state!=='succeeded'){
   const current=run.gitea,reconciling=current?.state==='running'||current?.state==='uncertain';
   if(reconciling||(!current||current.attempts<3&&(!current.retryAt||this.now()>=Date.parse(current.retryAt)))){
    const attempt=reconciling?current!:{state:'running' as const,attempts:(current?.attempts??0)+1,id:operationId(run.id+':gitea:'+((current?.attempts??0)+1)),startedAt:this.time()};
    run.gitea=attempt;await this.save(journal);
    try{
     const repository=this.options.repository;if(!(repository instanceof BackupRepository))throw new BackupError('gitea_unavailable','Local repository required');
     if(reconciling)await repository.recoverInterruptedOperation();
     const service=new GiteaBackupJob({root:join(this.root,'..','gitea'),repository,profile:run.giteaProfile});
     const result=await service.backup(attempt.id);if(result.state!=='succeeded')throw new BackupError('gitea_backup_failed','Gitea backup failed');
     attempt.state='succeeded';attempt.finishedAt=this.time();delete attempt.errorCode;delete attempt.retryAt;
     // Include a newly successful independent service in a fresh retention plan.
     if(run.retention?.state==='completed')delete run.retention;
    }catch(error){
     attempt.errorCode=error instanceof BackupError?error.code:'gitea_backup_failed';
     attempt.state=['repository_busy','operation_uncertain'].includes(attempt.errorCode)?'uncertain':'failed';
     attempt.finishedAt=this.time();attempt.retryAt=new Date(this.now()+(attempt.attempts===1?15:60)*60000).toISOString();
    }
   }
  }
  const scopes=[...(run.nativeState==='succeeded'?(run.scopes??policy.scopes):[]),...(run.gitea?.state==='succeeded'?[SERVICE_BACKUP_SCOPES.gitea]:[])];
  if(scopes.length)await this.retain({...policy,scopes},journal,run);
  if(run.gitea&&run.gitea.state!=='succeeded'&&run.state==='succeeded')run.state='partial';
  await this.save(journal);
 }
 private async retain(policy:Policy,journal:Journal,run:ScheduledRun){
  if(!policy.automaticRetention||run.retention?.state==='completed'||(run.retention?.attempts??0)>=3||run.retention?.retryAt&&this.now()<Date.parse(run.retention.retryAt))return;
  const repository=this.options.repository;
  run.retention={...run.retention,state:'pending',attempts:(run.retention?.attempts??0)+1};await this.save(journal);
  try{
   if(!repository.previewRetention||!repository.executeRetention||!repository.retentionPlans)throw new BackupError('retention_unavailable','Automatic retention unavailable');
   if(!run.retention.id){
    // Resume an interrupted deletion before planning another one. A mere old
    // preview may be discarded because it has not removed any material.
    const pending=(await repository.retentionPlans()).find(p=>p.state!=='completed'&&p.phase!=='preview'&&p.scopes.every(scope=>policy.scopes.includes(scope)));
    const plan=pending??await repository.previewRetention({scopes:policy.scopes,timeZone:policy.timeZone});
    Object.assign(run.retention,{id:plan.id,revision:plan.revision,digest:plan.digest});await this.save(journal);
   }
   await repository.executeRetention(run.retention.id!,run.retention.revision!,run.retention.digest!);
   run.retention.state='completed';delete run.retention.errorCode;delete run.retention.retryAt;
  }catch(error){
   run.retention.state='failed';run.retention.errorCode=error instanceof BackupError?error.code:'retention_failed';
   run.retention.retryAt=new Date(this.now()+(run.retention.attempts===1?15:60)*60000).toISOString();
   if(run.retention.errorCode==='retention_plan_stale'){delete run.retention.id;delete run.retention.revision;delete run.retention.digest;}
  }
  await this.save(journal);
 }
 private async execute(journal:Journal,run:ScheduledRun,coverage:Map<string,Coverage>,reconciling:boolean){
  const attempt=run.attempts.at(-1)!;let job:RepositoryJob|undefined,submitted=false;
  try{
   if(reconciling){
    job=(await this.options.repository.jobs()).find(j=>j.id===attempt.id);
    if(job?.state==='running'){await this.options.repository.recoverInterruptedOperation();job=(await this.options.repository.jobs()).find(j=>j.id===attempt.id);}
    if(job?.state==='running')throw new BackupError('operation_uncertain','Backup operation is still being reconciled');
    if(job?.state==='failed')throw new BackupError(job.errorCode??'repository_failed','Previous attempt failed');
   }
   if(!job){
    if(!attempt.selection){
     // Version 1 persists selection before any transport call. Older journals
     // cannot prove that an unrecorded selection was never submitted.
     if(reconciling&&attempt.dispatchVersion!==1)throw new BackupError('operation_uncertain','Previous dispatch has no durable checkpoint selection');
     const selection:BackupSelection[]=[];for(const scope of coverage.keys())for(const p of (await this.coverage(scope,false)).points)selection.push({scope,taskId:p.taskId,expectedCheckpointId:p.checkpointId});
     if(!selection.length)throw new BackupError('coverage_incomplete','No protected task checkpoint is available');
     attempt.selection=selection;await this.save(journal);
    }
    submitted=true;job=await this.options.repository.backup(attempt.selection,undefined,attempt.id);
   }
   for(const scope of coverage.keys())coverage.set(scope,await this.coverage(scope,true,true));
   this.updateCoverageAlerts(journal,coverage);
   const complete=[...coverage.values()].every(c=>c.state==='complete');
   attempt.state=complete?'succeeded':'partial';if(complete&&run.nativeState!=='succeeded'&&run.retention?.state==='completed')delete run.retention;run.state=attempt.state;
   run.scopeStates=Object.fromEntries([...coverage].map(([scope,c])=>[scope,c.state==='complete'?'succeeded':'partial']));
   for(const [scope,c] of coverage)if(c.state==='complete')this.resolveAlert(journal,scope,'job-failed');
  }catch(error){
   const code=error&&typeof error==='object'&&'code' in error&&typeof error.code==='string'&&/^[a-z_]{1,64}$/.test(error.code)?error.code:'repository_failed';
   const uncertain=['repository_busy','operation_uncertain','broker_timeout','transport_unavailable','invalid_response'].includes(code)||(!(error instanceof BackupError)&&(submitted||reconciling));
   attempt.state=uncertain?'uncertain':'failed';run.state=attempt.state;attempt.errorCode=code;
   run.scopeStates=Object.fromEntries([...coverage.keys()].map(scope=>[scope,attempt.state]));
   for(const scope of coverage.keys())this.observeAlert(journal,scope,'job-failed',uncertain?'Backup write state is being reconciled':'Scheduled backup failed; earlier recovery points retained');
  }
  attempt.scopeStates={...run.scopeStates};
  if(run.state!=='uncertain'){attempt.finishedAt=this.time();run.finishedAt=this.time();}
  await this.save(journal);
 }
 private async coverage(scope:string,stored=true,persist=false):Promise<Coverage>{
  const result:Coverage={state:'complete',inventoryAvailable:false,repositoryAvailable:false,unprotected:[],stale:[],excluded:[],points:[]};
  let inventory:{schema:number;scope:string;observedAt:string;tasks:BackupInventoryTask[];source?:string;available?:boolean};
  try{inventory=await json(join(this.root,'inventory',inventoryName(scope)));if(inventory.schema!==1||inventory.scope!==scope||!Array.isArray(inventory.tasks)||!Number.isFinite(Date.parse(inventory.observedAt)))throw Error();}catch{return {...result,state:'unknown'};}
  this.options.coordinator.refreshStatusInventory();
  const saved=stored?await this.repositoryPoints(scope,persist):{available:true,points:[]};result.repositoryAvailable=saved.available;
  for(const task of inventory.tasks){
   if(inventoryDisposition(task.engine)!=='eligible'){result.excluded.push(task);continue;}
   const status=stored?saved.points.find(p=>p.taskId===task.taskId&&p.engine===task.engine):await this.options.coordinator.status(scope,task.taskId,task.engine);
   if(!status?.checkpointId||!status.captureAt||('coverage' in status&&status.coverage!=='complete')){result.unprotected.push(task.taskId);continue;}
   result.points.push({taskId:task.taskId,captureAt:status.captureAt,checkpointId:status.checkpointId});if(this.now()-Date.parse(status.captureAt)>86400000)result.stale.push(task.taskId);
  }
  result.inventoryAvailable=inventory.available===true&&inventory.source==='authenticated-host';
  result.state=result.unprotected.length?'partial':!result.repositoryAvailable||!result.inventoryAvailable?'unknown':result.stale.length?'stale':'complete';return result;
 }
 private async repositoryPoints(scope:string,persist:boolean){
  const name='saved-'+inventoryName(scope);type Point=Awaited<ReturnType<BackupRepository['status']>>['points'][number];
  let cached:Point[]=[];try{const value=await json(join(this.root,'inventory',name));if(value.schema===1&&value.scope===scope&&Array.isArray(value.points))cached=value.points;}catch{/* Only confirmed bounded metadata may survive outages. */}
  try{
   const status=await this.options.repository.status(scope);
   if(!status.configured||!status.enabled)return {available:false,points:cached};
   const points=new Map<string,Point>();
   for(const point of status.points){if(point.scope!==scope||!taskId.test(point.taskId)||inventoryDisposition(point.engine)!=='eligible'||!Number.isFinite(Date.parse(point.captureAt)))throw Error('Invalid saved recovery point');const previous=points.get(point.taskId);if(!previous||point.captureAt>previous.captureAt)points.set(point.taskId,point);}
   const merged=[...points.values()];if(persist)await atomic(join(this.root,'inventory'),name,{schema:1,scope,points:merged});
   return {available:true,points:merged};
  }catch{return {available:false,points:cached};}
 }
 private async refreshHostInventory(connection:BackupInventoryConnection,scope:string){
  const file=join(this.root,'inventory',inventoryName(scope));
  try{
   const info=await lstat(connection.tokenFile);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o077)!==0||info.size>8192)throw Error('Unavailable inventory credential');
   const token=(await readFile(connection.tokenFile,'utf8')).trim();if(!token||/[\r\n]/.test(token))throw Error('Unavailable inventory credential');
   const response=await fetch(new URL('/api/backup',connection.url),{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-pi-coffee-actor':connection.actor,...(scope===LEGACY_BACKUP_SCOPE?{}:{'x-pi-coffee-user':scope})},body:JSON.stringify({action:'status',scope}),signal:AbortSignal.timeout(5000),redirect:'error'});
   if(!response.ok||Number(response.headers.get('content-length'))>32*1024*1024)throw Error('Inventory unavailable');
   const reader=response.body!.getReader();let bytes=0;const chunks:Uint8Array[]=[];for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>32*1024*1024){await reader.cancel();throw Error('Inventory exceeds limit');}chunks.push(part.value);}
   const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(data.schemaVersion!==1||data.scope!==scope||!Array.isArray(data.tasks))throw Error('Inventory identity mismatch');
   await this.updateInventory(scope,data.tasks.map((t:BackupInventoryTask)=>({taskId:t.taskId,engine:t.engine})));
   const inventory=await json(file);await atomic(join(this.root,'inventory'),inventoryName(scope),{...inventory,source:'authenticated-host',available:true});
  }catch{
   let old;try{old=await json(file);}catch{old={schema:1,scope,observedAt:this.time(),tasks:[]};}
   await atomic(join(this.root,'inventory'),inventoryName(scope),{...old,available:false});
  }
 }
 private updateCoverageAlerts(journal:Journal,coverage:Map<string,Coverage>){for(const [scope,c] of coverage){for(const [kind,active,message] of [['repository-unavailable',!c.repositoryAvailable,'Repository service is unavailable; saved recovery point metadata is from the last confirmed check'],['inventory-unavailable',!c.inventoryAvailable,'Task inventory is unavailable; coverage cannot be established'],['unprotected',c.unprotected.length>0,'Some Pi/Codex tasks have no complete checkpoint'],['point-stale',c.stale.length>0,'Required checkpoint age exceeds 24 hours']] as const){if(active)this.observeAlert(journal,scope,kind,message);else this.resolveAlert(journal,scope,kind);}}}
 private observeAlert(journal:Journal,scope:string,kind:Alert['kind'],message:string){const old=journal.alerts.find(a=>a.scope===scope&&a.kind===kind&&!a.resolvedAt);if(old){old.lastObservedAt=this.time();old.occurrences++;return;}journal.alerts.push({id:randomUUID(),scope,kind,message,openedAt:this.time(),lastObservedAt:this.time(),occurrences:1});}
 private resolveAlert(journal:Journal,scope:string,kind:Alert['kind']){const old=journal.alerts.find(a=>a.scope===scope&&a.kind===kind&&!a.resolvedAt);if(old)old.resolvedAt=this.time();}
 private async policy():Promise<Policy|undefined>{try{return await json(join(this.root,'policy.json'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}}
 private async journal():Promise<Journal>{try{const value=await json(join(this.root,'state.json'));if(value.schema!==1||!Array.isArray(value.runs)||!Array.isArray(value.alerts))throw Error('Invalid schedule journal');return value;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {schema:1,runs:[],alerts:[]};throw error;}}
 private async save(journal:Journal){this.lease?.assertHeld();if(journal.runs.length>4096||journal.alerts.length>16384)throw new BackupError('schedule_capacity','Schedule journal requires administrative archival');await atomic(this.root,'state.json',journal,()=>this.lease!.assertHeld());}
 private time(){return new Date(this.now()).toISOString();}
 private async locked<T>(run:()=>Promise<T>):Promise<T>{
  const lease=acquireFileLease(join(this.root,'runner.lock'),'exclusive');if(!lease)throw new BackupError('schedule_busy','Another schedule worker owns the kernel lease');this.lease=lease;
  try{await atomic(this.root,'owner.json',{pid:process.pid,identity:await identity(process.pid),nonce:randomUUID()},()=>lease.assertHeld());return await run();}finally{this.lease=undefined;lease.release();}
 }
}
function localTime(now:number,timeZone:string){const parts=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now),get=(name:string)=>parts.find(p=>p.type===name)!.value;return {date:get('year')+'-'+get('month')+'-'+get('day'),minutes:Number(get('hour'))*60+Number(get('minute'))};}
function previousDate(date:string){return new Date(Date.parse(date+'T12:00:00Z')-86400000).toISOString().slice(0,10);}
function inventoryName(scope:string){return createHash('sha256').update(scope).digest('hex')+'.json';}
function operationId(value:string){const h=createHash('sha256').update(value).digest('hex');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20,32);}
async function checkedDirectory(path:string){const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink()||await realpath(path)!==resolve(path)||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)throw new BackupError('schedule_unavailable','Schedule storage unavailable');return info;}
async function json(path:string):Promise<any>{const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o077)!==0||info.uid!==process.getuid?.()||info.size>32*1024*1024)throw new BackupError('schedule_unavailable','Schedule record unavailable');return JSON.parse(await readFile(path,'utf8'));}
async function atomic(dir:string,name:string,value:unknown,assert=()=>{}){const temp=join(dir,randomUUID()+'.tmp'),file=await open(temp,'wx',0o600);try{await file.writeFile(JSON.stringify(value));await file.sync();}finally{await file.close();}assert();await rename(temp,join(dir,name));await sync(dir);}
async function sync(path:string){const handle=await open(path,'r');try{await handle.sync();}finally{await handle.close();}}
async function identity(pid:number):Promise<string|undefined>{try{const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),stat=await readFile('/proc/'+pid+'/stat','utf8');const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');if(fields[0]==='Z'||fields[0]==='X')return undefined;return boot+':'+fields[19];}catch{try{process.kill(pid,0);return 'unknown';}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return undefined;return 'unknown';}}}

/** Passive, scoped projection. Never initialize the scheduler or ask it to
 * refresh coverage. A Gitea success cannot stand in for a native backup. */
export async function readNativeScheduleHealth(root:string,scope:string):Promise<import('../shared/service-health.js').NativeBackupHealth>{
 const unavailable={state:'unavailable' as const,lastBackupAt:null,observedAt:null};
 try{
  await checkedDirectory(root);
  const journal:Journal=await json(join(root,'state.json'));
  if(journal?.schema!==1||!Array.isArray(journal.runs)||journal.runs.length>4096||!validScope(scope))return unavailable;
  const now=Date.now(),at=backupTimestamp(journal.lastCheckedAt);
  const runs=journal.runs.filter(run=>run.scopes?.includes(scope)&&Object.hasOwn(run.scopeStates??{},scope));
  const valid=runs.flatMap(run=>{
   const time=backupTimestamp(run.finishedAt);
   return run.scopeStates?.[scope]==='succeeded'&&time&&Date.parse(time)<=now?[time]:[];
  });
  const lastBackupAt=valid.sort().at(-1)??null;
  const latest=runs.at(-1)?.scopeStates?.[scope];
  const state=!at||Date.parse(at)>now?'unavailable':now-Date.parse(at)>120000?'stale':
    latest==='running'?'running':!latest?'waiting':
    latest!=='succeeded'||!lastBackupAt?'warning':now-Date.parse(lastBackupAt)>86400000?'stale':'healthy';
  return {state,lastBackupAt,observedAt:at};
 }catch{return unavailable;}
}

type ReleaseRepository=Pick<BackupRepository,'recoveryJob'|'status'>&Partial<Pick<BackupRepository,'releasePoint'>>;

/** Read the scheduler's authenticated inventory and its exact verified job.
 * The scheduler keeps running. A concurrent update invalidates this short
 * window instead of taking its lock or requesting a new backup. */
export async function scheduledBackupWindow(root:string,requiredScopes:string[],
 repositoryFor:(scope:string)=>ReleaseRepository,now=Date.now):Promise<ScheduledProtection>{
 let reason='backup_schedule';
 const refused=(releaseCode=reason)=>Object.assign(Error('Scheduled backup protection unavailable'),{releaseCode});
 const checkedAt=now();
 let validUntil=Infinity;
 const fresh=(value:unknown,limit:number)=>{
  const at=Date.parse(backupTimestamp(value)??'');
  if(!Number.isFinite(at)||at>checkedAt||checkedAt-at>limit){reason='backup_expired';throw refused();}
  validUntil=Math.min(validUntil,at+limit);
 };
 const watched=new Map<string,string>();
 const stamp=(path:string)=>{
  const s=lstatSync(path,{bigint:true});
  return [s.dev,s.ino,s.ctimeNs,s.size].join(':');
 };
 const watch=(path:string)=>{if(!watched.has(path))watched.set(path,stamp(path));};
 const assertHeld=()=>{
  try{
   const at=now();
   if(at>validUntil||at<checkedAt)throw refused();
   for(const [path,value] of watched)if(stamp(path)!==value)throw refused();
  }catch{throw refused('backup_changed');}
 };
 try{
  await checkedDirectory(root);
  const read=(path:string)=>{watch(path);return json(path);};
  const policy:Policy=await read(join(root,'policy.json'));
  const journal:Journal=await read(join(root,'state.json'));
  const run=journal.runs.at(-1),attempt=run?.attempts.at(-1);
  if(policy.schema!==1||journal.schema!==1||!policy.host||!Array.isArray(policy.scopes)||!policy.scopes.length)throw refused();
  if(requiredScopes.some(scope=>!policy.scopes.includes(scope))){reason='backup_scope';throw refused();}
  if(!run||run.revision!==policy.revision||
     JSON.stringify(run.scopes)!==JSON.stringify(policy.scopes)||(run.nativeState??run.state)!=='succeeded'||
     attempt?.state!=='succeeded'||attempt.id!==operationId(run.id+':'+attempt.number)||!attempt.selection?.length||
     journal.alerts.some(alert=>!alert.resolvedAt&&policy.scopes.includes(alert.scope)))throw refused();
  fresh(journal.lastCheckedAt,120000);
  fresh(run.finishedAt,86400000);
  const digest=createHash('sha256').update(JSON.stringify([policy.revision,run.id,attempt.id]));
  const inventory=join(root,'inventory');
  await checkedDirectory(inventory);
  let count=0;
  for(const scope of policy.scopes){
   reason='backup_coverage';
   if(!validScope(scope)||run.scopeStates?.[scope]!=='succeeded')throw refused();
   const list=await read(join(inventory,inventoryName(scope)));
   if(list.schema!==1||list.scope!==scope||list.available!==true||list.source!=='authenticated-host'||!Array.isArray(list.tasks))
    throw refused();
   fresh(list.observedAt,120000);
   if(list.tasks.some((task:BackupInventoryTask)=>!taskId.test(task.taskId)||inventoryDisposition(task.engine)==='invalid'))throw refused();
   const tasks:BackupInventoryTask[]=list.tasks.filter((task:BackupInventoryTask)=>inventoryDisposition(task.engine)==='eligible');
   if(!tasks.length)continue;
   reason='backup_repository';
   const repository=repositoryFor(scope);
   // A scoped broker owns its storage. Never read its files from the Host.
   if(!repository.releasePoint){
    const status=await repository.status(scope);
    if(!status.configured||!status.enabled)throw refused();
   }
   const job=repository.releasePoint?await repository.releasePoint(attempt.id,scope,watch):await repository.recoveryJob(attempt.id,scope);
   if(job?.id!==attempt.id||job.kind==='service'||job.state!=='succeeded'||job.verification!=='repository-read'||job.retiredAt||
      !job.snapshotId||!/^[a-f0-9]{64}$/.test(job.snapshotId))throw refused();
   reason='backup_coverage';
   const selected=new Map(attempt.selection.filter(p=>p.scope===scope).map(p=>[p.taskId,p.expectedCheckpointId]));
   const points=new Map(job.points.filter(p=>p.scope===scope&&selected.get(p.taskId)===p.checkpointId).map(p=>[p.taskId,p]));
   digest.update(JSON.stringify([scope,job.snapshotId]));
   for(const task of tasks){
    const point=points.get(task.taskId);
    if(!point?.checkpointId||point.engine!==task.engine||!/^[0-9a-f]{64}$/.test(point.manifestSha256))throw refused();
    fresh(point.captureAt,86400000);
    digest.update(JSON.stringify([point.taskId,point.checkpointId,point.manifestSha256]));
    count++;
   }
  }
  if(!count)throw refused();
  reason='backup_changed';
  assertHeld();
  return {assertHeld,evidence:{kind:'scheduled',job:attempt.id,digest:digest.digest('hex')}};
 }catch{throw refused();}
}
