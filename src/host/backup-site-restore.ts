import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {PersonalRecoveryCollection} from './personal-recovery-collection.js';
import {AccountRecoveryCoordinator} from './account-recovery.js';
import {RestoreCoordinator,type RestoreCoordinatorOptions} from './restore.js';
import type {BackupPlugin} from './backup-plugin.js';
import type {BackupRestore,Link,Options} from './backup-restore.js';
import type {Extraction,MaterialSource} from './backup-material.js';
import {durableJson,exists,readJson,restoreFail,sha} from './restore-files.js';

type Service=Awaited<ReturnType<BackupPlugin['servicePlan']>>;
export type SiteOptions={scope?:RestoreCoordinatorOptions['scope'];scopes:string[];service:(id:string)=>Promise<Service>};
export type SiteRequest=Omit<Link['request'],'scope'|'taskId'>&{site:true};
type SiteLink={site:true;request:SiteRequest;proof:ReturnType<typeof serviceProof>;links:Link[]};
type Collection=Awaited<ReturnType<PersonalRecoveryCollection['preview']>>;
type Materials={repository:MaterialSource;safety:NonNullable<RestoreCoordinatorOptions['safetyCheckpoint']>};

function serviceProof(s:Service){
 const {id,jobId,mode,digest,repositoryId,snapshotId,manifestSha256,scopes,serviceVersion}=s;
 return {id,jobId,mode,digest,repositoryId,snapshotId,manifestSha256,scopes,serviceVersion};
}
function approval(link:SiteLink,row:Collection){
 return row.digest&&sha(JSON.stringify([link.request,link.proof,
  link.links.map(({request,extractionId,snapshotId})=>[request.scope,extractionId,snapshotId]),row.digest]));
}

// Bind the existing account collection to the independently approved Gitea
// plan. Service changes remain exclusively with its own maintenance command.
export class BackupSiteRestore {
 private readonly site:SiteOptions;
 constructor(private readonly o:Options,private readonly owner:BackupRestore,private readonly file:string){
  if(!o.site)throw restoreFail('site_restore_unavailable');
  this.site=o.site;
 }
 private async authorize(actor:string,request:SiteRequest,scopes:string[]){
  if(actor!==request.actor||!scopes.length||!isDeepStrictEqual(scopes,[...new Set(this.site.scopes)].sort()))
   throw restoreFail('restore_scope_changed');
  for(const scope of scopes)if(!await this.o.authorize(actor,scope,true))throw restoreFail('forbidden');
 }
 private async service(request:SiteRequest){
  const current=await this.site.service(request.operationId);
  if(current.id!==request.operationId||!current.serviceCovered||current.mode!==request.mode||
    current.jobId===request.jobId)throw restoreFail('invalid_service_plan');
  return current;
 }
 private async link(actor:string,id:string){
  const value=await readJson(this.file) as SiteLink;
  if(!value.site||value.request.operationId!==id||value.proof.id!==id)throw restoreFail('operation_conflict');
  await this.authorize(actor,value.request,value.proof.scopes);
  return value;
 }
 private owners(materials=new Map<string,Materials>()){
  const {root,authorize}=this.o,scope=this.site.scope??this.o.scope;
  const get=(key:string)=>{
   const set=materials.get(key);
   if(!set)throw restoreFail('checkpoint_scope_mismatch');
   return set;
  };
  const restore=new RestoreCoordinator({root:join(root,'restore-runtime'),scope,authorize,
   materialSource:async c=>get(c.scope).repository,safetyCheckpoint:c=>get(c.scope).safety(c)});
  const accounts=new AccountRecoveryCoordinator({root:join(root,'account-restore-runtime'),scope,authorize,restore,
   personal:true,materialSource:async(_,s)=>get(s).repository,pins:async(_,s)=>get(s).repository});
  const collection=new PersonalRecoveryCollection({root:join(root,'collection-restore-runtime'),accounts,authorize});
  return {accounts,collection};
 }
 private async withCollection<T>(link:SiteLink,creating:boolean,run:(collection:PersonalRecoveryCollection)=>Promise<T>){
  const {request,proof}=link;
  const byScope=new Map<string,Materials>();
  let sharedPin:Extraction|undefined;
  const save=()=>durableJson(this.file,link);
  // Each scoped read rechecks its pin under a shared lock. Keep all locks
  // until the last account operation returns, including any replacement pins.
  const enter=async(index:number):Promise<T>=>{
   if(index===proof.scopes.length){
    await this.authorize(request.actor,request,proof.scopes);
    this.o.assertOwner();
    // Keep the shared flock while validating the entire selection. A
    // rejected second account must not orphan a reference for the first.
    if(!sharedPin)throw restoreFail('recovery_pin_changed');
    sharedPin.assertHeld();
    if(creating)await save();
    await sharedPin.protect?.(request.operationId);
    return run(this.owners(byScope).collection);
   }
   const scope=proof.scopes[index];
   const {site,...common}=request;
   const input={...common,scope};
   return this.o.withExtraction(input,async pin=>{
    pin.assertHeld();
    if(pin.repositoryId!==proof.repositoryId||pin.snapshotId===proof.snapshotId||
       !isDeepStrictEqual(pin.scopes,proof.scopes))throw restoreFail('recovery_pin_changed');
    sharedPin??=pin;
    const record=link.links[index];
    if(creating)link.links.push({request:input,extractionId:pin.extractionId,snapshotId:pin.snapshotId});
    else if(!record||record.extractionId!==pin.extractionId||record.snapshotId!==pin.snapshotId||
       !isDeepStrictEqual(record.request,input))throw restoreFail('recovery_pin_changed');
    if(pin.extractionId!==link.links[0].extractionId||pin.snapshotId!==link.links[0].snapshotId)
     throw restoreFail('recovery_pin_changed');
    return this.owner.withMaterials(link.links[index],pin,async(_,repository,safety)=>{
     byScope.set(scope,{repository,safety});
     return enter(index+1);
    },save);
   });
  };
  return enter(0);
 }
 private async row(link:SiteLink){
  const {accounts,collection}=this.owners(),{request,proof}=link;
  const row=(await collection.status(request.actor)).find(r=>r.id===request.operationId);
  if(!row||row.mode!==request.mode||!isDeepStrictEqual(row.selections,
    proof.scopes.map(scope=>({scope,jobIds:[request.jobId]}))))throw restoreFail('restore_operation_unknown');
  // After interruption a child journal can be newer than its parent.
  if(row.state==='publishing'||row.state==='partial'){
   for(const [i,item] of row.accounts.entries()){
    const child=(await accounts.status(request.actor,item.scope)).find(a=>a.id===item.id);
    if(child)row.accounts[i]=child;
   }
  }
  return row;
 }
 private async view(link:SiteLink,row:Collection){
  let service:Service|undefined;
  try{
   const current=await this.service(link.request);
   if(isDeepStrictEqual(serviceProof(current),link.proof))service=current;
  }catch{/* Keep account progress visible if the service receipt is unavailable. */}
  const healthy=service?.state==='completed'&&service.serviceState==='healthy'&&service.publicationComplete;
  return {schemaVersion:1,operationId:row.id,jobId:link.request.jobId,revision:1,digest:approval(link,row),
   state:row.state==='completed'&&!healthy?'unknown':row.state,mode:row.mode,errorCode:row.errorCode,automaticReplay:false,
   service:service??{id:row.id,state:'unknown'},accounts:row.accounts.map(account=>({
    scope:account.scope,id:account.id,state:account.state,errorCode:account.errorCode,
    rows:account.rows?.map(({taskId,engine,state,nativeBindings,errorCode})=>({taskId,engine,state,nativeBindings,errorCode})),
   }))};
 }
 async status(actor:string,id:string){
  const link=await this.link(actor,id);
  return this.view(link,await this.row(link));
 }
 async preview(request:SiteRequest){
  const {actor,operationId,jobId,mode}=request;
  if(await exists(this.file)){
   const link=await this.link(actor,operationId);
   if(!isDeepStrictEqual(link.request,request))throw restoreFail('operation_conflict');
   return this.view(link,await this.row(link));
  }
  await this.authorize(actor,request,[...this.site.scopes].sort());
  this.o.assertOwner();
  const service=await this.service(request);
  await this.authorize(actor,request,service.scopes);
  const link:SiteLink={site:true,request,proof:serviceProof(service),links:[]};
  return this.withCollection(link,true,async collection=>{
   const selections=link.proof.scopes.map(scope=>({scope,jobIds:[jobId]}));
   const row=await collection.preview(actor,{selections,mode},operationId);
   return this.view(link,row);
  });
 }
 async confirm(actor:string,id:string,revision:number,digest:string){
  const link=await this.link(actor,id),row=await this.row(link);
  if(revision!==1||approval(link,row)!==digest)throw restoreFail('stale_approval');
  if(row.state!=='staged'){
   const result=await this.view(link,row);
   if(result.state==='completed')await this.owner.completeReferences(link.links);
   return result;
  }
  return this.withCollection(link,false,async collection=>{
   const service=await this.service(link.request);
   if(!isDeepStrictEqual(serviceProof(service),link.proof)||service.conflicts||
     service.state!=='completed'||service.serviceState!=='healthy'||!service.publicationComplete)
    throw restoreFail('service_publication_unconfirmed');
   this.o.assertOwner();
   return this.view(link,await collection.confirm(actor,id,row.digest!));
  });
 }
}
