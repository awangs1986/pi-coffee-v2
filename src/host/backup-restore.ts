import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {backupOperationId} from './backup-plugin.js';
import {BackupSiteRestore,type SiteOptions,type SiteRequest} from './backup-site-restore.js';
import {AccountRecoveryCoordinator} from './account-recovery.js';
import {openMaterial,materialSource,type Material,type Extraction,type MaterialSource} from './backup-material.js';
import {RestoreCoordinator,type RestoreCoordinatorOptions} from './restore.js';
import {durableJson,exists,privateDir,readJson,restoreFail,restoreLock} from './restore-files.js';

type Safety=Omit<Material,'manifestSha256'>&{taskId:string;extractionId:string};
export type Options=Pick<RestoreCoordinatorOptions,'root'|'scope'|'authorize'>&{
 site?:SiteOptions;
 completeRestore?:(extractionId:string,operationId:string)=>Promise<void>;
 assertOwner:()=>void;
 safety?:(input:Safety)=>Promise<Material>;
 acquire?:(input:Material)=>Promise<Extraction&{release():void}>;
 account:(scope:string)=>Promise<Uint8Array>;
 withExtraction:<T>(input:Material,run:(pin:Extraction)=>Promise<T>)=>Promise<T>;
};
type Request=Material&{actor:string;operationId:string;mode:'missing-only'|'replace'};
export type Link={request:Request;extractionId:string;snapshotId:string;
 safety?:Array<Safety&{snapshotId?:string;manifestSha256?:string}>};
type Row=Awaited<ReturnType<RestoreCoordinator['status']>>[number]|Awaited<ReturnType<AccountRecoveryCoordinator['status']>>[number];
const keys=(value:unknown,expected:string[]):value is Record<string,any>=>
 !!value&&typeof value==='object'&&!Array.isArray(value)&&isDeepStrictEqual(Object.keys(value).sort(),expected.sort());
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);

function parse(actor:string,input:any):Request|SiteRequest{
 if(!keys(input,['schemaVersion','operationId','jobId','materialDirectory','manifestSha256','selection',
   ...(input&&Object.hasOwn(input,'mode')?['mode']:[])])||input.schemaVersion!==1||
   !backupOperationId(input.operationId)||!backupOperationId(input.jobId)||!hash(input.manifestSha256)||
   typeof input.materialDirectory!=='string'||resolve(input.materialDirectory)!==input.materialDirectory||
   (input.mode!==undefined&&!['missing-only','replace'].includes(input.mode)))throw restoreFail('invalid_request');
 const {selection,operationId,jobId,materialDirectory,manifestSha256,mode='missing-only'}=input;
 if(keys(selection,['kind'])&&selection.kind==='all')return {site:true,actor,operationId,jobId,materialDirectory,manifestSha256,mode};
 if(keys(selection,['kind','scope'])&&selection.kind==='account'&&typeof selection.scope==='string'&&selection.scope)
  return {actor,scope:selection.scope,operationId,jobId,materialDirectory,manifestSha256,mode};
 if(!keys(selection,['kind','tasks'])||selection.kind!=='tasks'||!Array.isArray(selection.tasks)||selection.tasks.length!==1||
    !keys(selection.tasks[0],['scope','taskId']))throw restoreFail('invalid_selection');
 const {scope,taskId}=selection.tasks[0];
 if(typeof scope!=='string'||!scope||typeof taskId!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(taskId))
  throw restoreFail('invalid_selection');
 return {actor,scope,taskId,operationId,jobId,materialDirectory,manifestSha256,mode};
}
function result(row:Row){
 if('jobIds' in row){
  const {scope,id:operationId,state,revision,digest,mode,rows,vector,blocked,planComplete,scopeComplete,
   errorCode,cancelRequested}=row;
  return {schemaVersion:1,operationId,scope,jobId:row.jobIds[0],state,revision,digest,mode,rows,vector,blocked,
   planComplete,scopeComplete,errorCode,cancelRequested,authenticationRestored:false,automaticReplay:false};
 }
 const {scope,taskId,jobId,id:operationId,state,phase,revision,digest,mode,checkpointId,safetyCheckpoint,
  errorCode,cancelRequested,nativeBindings,checkpointGroup}=row;
 return {schemaVersion:1,operationId,scope,taskId,jobId,state,phase,revision,digest,mode,checkpointId,
  safetyCheckpoint,errorCode,cancelRequested,nativeBindings,checkpointGroup,automaticReplay:false};
}

// Only the authenticated local service can attach an extraction. The durable
// selector points at the existing Data Owner journal. No copy of its state is
// authoritative and confirmation cannot choose another scope or material.
export class BackupRestore {
 private readonly links:string;
 constructor(private readonly o:Options){this.links=join(o.root,'restore-links-v1');}
 private path(id:string){
  if(!backupOperationId(id))throw restoreFail('invalid_operation');
  return join(this.links,id+'.json');
 }
 private async allowed(actor:string,request:Request){
  if(request.actor!==actor||!await this.o.authorize(actor,request.scope,true))throw restoreFail('forbidden');
 }
 private async link(actor:string,id:string):Promise<Link>{
  const link=await readJson(this.path(id)) as Link;
  if(link.request.operationId!==id)throw restoreFail('operation_conflict');
  await this.allowed(actor,link.request);
  return link;
 }
 private coordinator(repository?:ReturnType<typeof materialSource>,safetyCheckpoint?:RestoreCoordinatorOptions['safetyCheckpoint']){
  return new RestoreCoordinator({root:join(this.o.root,'restore-runtime'),scope:this.o.scope,
   authorize:this.o.authorize,repository,safetyCheckpoint});
 }
 private accounts(restore:RestoreCoordinator,repository?:MaterialSource){
  return new AccountRecoveryCoordinator({root:join(this.o.root,'account-restore-runtime'),
   restore,authorize:this.o.authorize,scope:this.o.scope,
   ...(repository?{materialSource:async()=>repository,pins:async()=>repository}:{})});
 }
 async withMaterials<T>(link:Link,pin:Extraction,run:(coordinator:RestoreCoordinator,repository:MaterialSource,
  safety:NonNullable<RestoreCoordinatorOptions['safetyCheckpoint']>)=>Promise<T>,
  save=()=>durableJson(this.path(link.request.operationId),link)){
  const {request}=link;
  const opened=await openMaterial(request,pin,this.o.account);
  const sets=new Map([[request.jobId,opened]]);
  const held:Array<Extraction&{release():void}>=[];
  const bind=async(input:Material)=>{
   if(!this.o.acquire)throw restoreFail('replacement_safety_unavailable');
   const grant=await this.o.acquire(input);
   held.push(grant);
   const source=await openMaterial(input,grant,this.o.account);
   await grant.protect?.(request.operationId);
   sets.set(input.jobId,source);
   return source;
  };
  try{
   for(const item of link.safety??[]){
    if(!item.manifestSha256)throw restoreFail('replacement_safety_unavailable');
    const {pin}=await bind({...item,manifestSha256:item.manifestSha256});
    if(pin.extractionId!==item.extractionId||pin.snapshotId!==item.snapshotId)throw restoreFail('recovery_pin_changed');
   }
   const safety:RestoreCoordinatorOptions['safetyCheckpoint']=async({actor,scope,taskId})=>{
    if(!this.o.safety||request.mode!=='replace'||actor!==request.actor||scope!==request.scope||
       request.taskId&&taskId!==request.taskId)throw restoreFail('replacement_safety_unavailable');
    const extractionId=randomUUID();
    const path=join(this.o.root,'restore-safety-v1');
    await privateDir(path,true);
    const intent={scope,taskId,jobId:randomUUID(),extractionId,materialDirectory:join(path,extractionId)};
    const list=link.safety??=[];
    list.push(intent);
    await save();
    const input=await this.o.safety(intent);
    if(input.jobId!==intent.jobId||input.scope!==scope||input.taskId!==taskId)throw restoreFail('replacement_safety_invalid');
    const source=await bind(input);
    list[list.length-1]={...intent,...input,extractionId:source.pin.extractionId,snapshotId:source.pin.snapshotId};
    await save();
    return {jobId:input.jobId,checkpointId:source.manifest.checkpointId};
   };
   const repository=materialSource(sets);
   const response=await run(this.coordinator(repository,safety),repository,safety);
   if(response && typeof response==='object' && 'operationId' in response &&
      response.operationId===request.operationId && 'state' in response && response.state==='completed'){
    for(const grant of [...held,pin])await grant.complete?.(request.operationId);
   }
   return response;
  }finally{for(const grant of held)grant.release();}
 }
 private async row(request:Request):Promise<Row>{
  if(!request.taskId){
   const rows=await this.accounts(this.coordinator()).status(request.actor,request.scope);
   const row=rows.find(r=>r.id===request.operationId);
   if(!row||row.requestedBy!==request.actor||!isDeepStrictEqual(row.jobIds,[request.jobId])||row.mode!==request.mode)
    throw restoreFail('restore_operation_unknown');
   return row;
  }
  const row=(await this.coordinator().status(request.actor,request.scope)).find(r=>r.id===request.operationId);
  if(!row||row.requestedBy!==request.actor||row.jobId!==request.jobId||row.taskId!==request.taskId||row.mode!==request.mode)
   throw restoreFail('restore_operation_unknown');
  return row;
 }
 // A crash can leave the reference in place after the owner committed.
 // Only a repeated, authenticated confirmation can finish that cleanup.
 async completeReferences(links:Link[]){
  for(const link of links)for(const ref of [link,...link.safety??[]])
   await this.o.completeRestore?.(ref.extractionId,link.request.operationId);
 }

 async status(actor:string,id:string){
  await privateDir(this.links);
  if((await readJson(this.path(id))).site===true)return new BackupSiteRestore(this.o,this,this.path(id)).status(actor,id);
  return result(await this.row((await this.link(actor,id)).request));
 }
 async preview(actor:string,input:unknown){
  const request=parse(actor,input);
  if('site' in request)return restoreLock(this.links,()=>new BackupSiteRestore(this.o,this,this.path(request.operationId)).preview(request));
  const {scope,operationId,jobId,taskId,mode}=request;
  await this.allowed(actor,request);
  this.o.assertOwner();
  return restoreLock(this.links,async lock=>{
   const path=this.path(operationId);
   if(await exists(path)){
    const old=await this.link(actor,operationId);
    if(!isDeepStrictEqual(old.request,request))throw restoreFail('operation_conflict');
    return result(await this.row(request));
   }
   return this.o.withExtraction(request,async pin=>{
    const link={request,extractionId:pin.extractionId,snapshotId:pin.snapshotId};
    return this.withMaterials(link,pin,async(coordinator,repository)=>{
     this.o.assertOwner();lock.assertHeld();pin.assertHeld();
     await durableJson(path,link);
     await pin.protect?.(operationId);
     if(!taskId){
      const accounts=this.accounts(coordinator,repository);
      await accounts.request(actor,scope,{jobIds:[jobId],mode},operationId);
      return result(await accounts.operate(actor,operationId,{action:'plan',revision:1}));
     }
     await coordinator.request(actor,scope,{taskId,jobId,mode},operationId);
     return result(await coordinator.operate(actor,operationId,{action:'plan',revision:1}));
    });
   });
  });
 }
 async confirm(actor:string,input:unknown){
  if(!keys(input,['schemaVersion','operationId','revision','digest'])||input.schemaVersion!==1||
    !Number.isSafeInteger(input.revision)||!hash(input.digest))throw restoreFail('invalid_request');
  const {operationId,revision,digest}=input;
  return restoreLock(this.links,async lock=>{
   if((await readJson(this.path(operationId))).site===true)
    return new BackupSiteRestore(this.o,this,this.path(operationId)).confirm(actor,operationId,revision,digest);
   const link=await this.link(actor,operationId),{request,extractionId,snapshotId}=link;
   const row=await this.row(request);
   if(row.revision!==revision||row.digest!==digest)throw restoreFail('stale_approval');
   // A lost acknowledgement is a read of the previous operation. Never
   // dispatch publication twice, even if the final release already ran.
   if(row.state==='completed')await this.completeReferences([link]);
   if(row.state!=='staged')return result(row);
   this.o.assertOwner();
   return this.o.withExtraction(request,async pin=>{
    if(pin.extractionId!==extractionId||pin.snapshotId!==snapshotId)throw restoreFail('recovery_pin_changed');
    return this.withMaterials(link,pin,async(coordinator,repository)=>{
     await this.allowed(actor,request);this.o.assertOwner();lock.assertHeld();pin.assertHeld();
     await pin.protect?.(operationId);
     const owner=request.taskId?coordinator:this.accounts(coordinator,repository);
     return result(await owner.operate(actor,operationId,{action:'confirm',revision,digest}));
    });
   });
  });
 }
}
