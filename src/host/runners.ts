import {remoteInput} from '../shared/runner-input.js';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,rm,chmod,lstat} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {WorkConnections,validSshHost,type ConnectionStore} from './work-connections.js';
import {equivalentEvidence,readAvailability,type EquivalentRequest} from './testing-availability.js';
import {runRunner, type RunnerOperation,type TestDestination} from './runner-ssh.js';
import {AssistancePages,SavedAssistance,savedTasks,deletePrivateConnections,mergeUploadChecks,type AssistanceMode,ExpiredAssistancePage,UnconfirmedAssistanceRevocation,projectPath,readProject,sameWorkspace,type AssistanceWorkspace,type PersonalProject} from './sshme-continuity.js';
import {consumeProjectRead,type RunnerEndpoint} from './tool-registry/project-inputs.js';

export interface Runner {generation?:string;id:string;name:string;host:string;port:number;username:string;platform:'linux'|'macos'|'wsl'|'windows';workdir:string;credentialFile?:string;}
type RunnerView=Omit<Runner,'credentialFile'>&{hasPassword:boolean};
type DesktopDecision={id:string;revision:string;allowed:boolean;credential:string};
type AssistanceConfirmation={id:string;revision:string;credential:string;desktopAuthorized?:boolean};
type PersonalSession={token:string;device:string;confirmation:AssistanceConfirmation;mode:AssistanceMode;pages?:AssistancePages};
function ownsPage(session:PersonalSession,token:unknown){return session.pages?.accepts(token)??(session.token===token);}
type PreparedRequest={
 id:string;digest:string;until:number;target:string;generation:number;admitted?:boolean;queued?:boolean;
 recheck?:()=>Promise<void>;command?:AssistanceConfirmation;desktop?:AssistanceConfirmation;session?:PersonalSession;
 project?:PersonalProject|null;
};
// The page deadline bounds admission, not the time a model takes to
// reach a tool. Only an admitted, resumable input can outlive that timer.
function expiredRequest(item:PreparedRequest){
 return item.until<=Date.now()&&!(item.session?.pages&&(item.queued||item.admitted));
}
type BindUploads=(files:unknown,manifest:string)=>Promise<()=>Promise<void>>;
const idPattern=/^[a-f0-9-]{36}$/;
const taskPattern=/^[a-zA-Z0-9_-]{1,128}$/;
const text=(value:unknown,max:number)=>typeof value==='string' && value.length<=max && !/[\x00-\x1f\x7f]/.test(value);
function validate(input:unknown):Omit<Runner,'id'|'credentialFile'>{
 if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Invalid runner');
 const r=input as Record<string,unknown>;
 if(!text(r.name,80)||!(r.name as string).trim())throw new Error('Enter a server name');
 if(!validSshHost(r.host))throw new Error('Invalid SSH host');
 if(typeof r.username!=='string'||! /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(r.username))throw new Error('Invalid SSH username');
 if(!Number.isInteger(r.port)||Number(r.port)<1||Number(r.port)>65535)throw new Error('Invalid SSH port');
 if(!['linux','macos','wsl','windows'].includes(String(r.platform)))throw new Error('Invalid platform');
 if(!text(r.workdir,1024))throw new Error('Invalid working directory');
 if(r.workdir && !(r.platform==='windows'? /^(?:[a-zA-Z]:[\\/]|\\\\)/ : /^\//).test(String(r.workdir)))throw new Error('Use an absolute working directory');
 return {name:(r.name as string).trim(),host:r.host,username:r.username,port:Number(r.port),platform:r.platform as Runner['platform'],workdir:r.workdir as string};
}
const view=({id,name,host,port,username,platform,workdir,credentialFile}:Runner):RunnerView=>
 ({id,name,host,port,username,platform,workdir,hasPassword:Boolean(credentialFile)});

function assistanceDigest(text:string,images:unknown=[]){
 if(!Array.isArray(images)||images.length>8)throw new Error('协助图片格式无效');
 return createHash('sha256').update(JSON.stringify([text,images.map(image=>{
  if(image?.type!=='image'||typeof image.data!=='string'||typeof image.mimeType!=='string')throw new Error('协助图片格式无效');
  return [image.mimeType,image.data];
 })])).digest('hex');
}

/** Private per-user state, outside every task's checkout and file-transfer root. */
export class RunnerManager {
 readonly root:string;
 readonly configPath:string;
 private writes:Promise<unknown>=Promise.resolve();
 private testing=false;
 private lastOffline?:{revision:string;until:number};
 private changes=0;
 private permissionEpoch=0;
 // Read synchronously before admission. An older input must never acquire
 // a replacement endpoint or a grant first made available in a later turn.
 get targetVersion(){return this.changes;}
 get permissionVersion(){return this.permissionEpoch;}
 // SSHME consent lives only in this conversation. A browser confirms the
 // endpoint returned by save, never a mutable runner ID on its own.
 private confirmation?:AssistanceConfirmation;
 private activeAssistance?:AssistanceConfirmation;
 private prepared?:PreparedRequest;
 // A new Web page may receive a fresh ticket for the same live relationship.
 // Old clients only know their original page token. Neither persists to disk.
 private lookupWorkspace?:AssistanceWorkspace;
 private relationStore?:SavedAssistance;
 private revocation?:'pending'|'retired';
 private personalTurn?:string;
 private pendingSession?:string;
 private session?:PersonalSession;
 // An admitted input must not switch between a personal checkout and
 // the Work directory while queued. No credential or disk read on input.
 private projectEpoch:symbol|null=Symbol();
 projectVersion(id:string){return this.forConversation(id).projectEpoch;}
 private readonly followups=new Map<string,PreparedRequest>();
 // Message integrity is independent of the optional personal grant.
 // No credentials, session, device or replayable copy of the text/images.
 private readonly ordinaryMessages=new Map<string,string>();
 private clearSession(){
  this.pendingSession=undefined;
  this.personalTurn=undefined;
  this.session=undefined;
  this.followups.clear();
 }
 private expiry?:ReturnType<typeof setTimeout>;
 private clearPrepared(){
  clearTimeout(this.expiry);
  this.expiry=undefined;
  this.prepared=undefined;
 }
 private revision(row:Runner|undefined){return createHash('sha256').update(JSON.stringify(row??null)).digest('hex');}
 resumableTasks(){
  return [...this.conversations].filter(([,manager])=>manager.session?.pages).map(([id])=>id);
 }
 async savedTasks(){return savedTasks(this.root);}
 // Called only inside this conversation's serial queue. Restoring a connection
 // never reconstructs a request, a desktop control lease or a page token.
 private async resumeSession(){
  if(this.revocation==='pending')await this.invalidateSession();
  if(this.revocation||this.prepared||!this.relationStore)return this.session;
  if(this.session){
   const current=this.session;
   if(!current.pages||current.pages.bind(await this.lookupWorkspace?.()))return this.session;
   if(this.session!==current)return;
   this.retireSession();
  }
  const version=this.changes,saved=await this.relationStore.read();
  if(!saved)return;
  const context=await this.lookupWorkspace?.(),route=await this.route();
  if(!context||!route?.row)return;
  const row=route.row;
  const {credential}=await this.assistanceCredential(row);
  if(version!==this.changes)return;
  if(saved.binding!==this.relationStore.binding(context,route.token,credential)){
   // A previous revocation can leave an obsolete, read-only record.
   this.revocation='retired';
   await this.relationStore.forget().catch(()=>undefined);
   return;
  }
  if(!await this.relationStore.canRevoke(this.root)){
   this.revocation='pending';
   throw new UnconfirmedAssistanceRevocation();
  }
  if(version!==this.changes)return;
  const confirmation={id:randomUUID(),revision:this.revision(row),credential};
  const pages=new AssistancePages(context,context.work,saved.relation);
  return this.session={token:randomUUID(),device:row.id,confirmation,pages,mode:saved.mode};
 }
 async hasLiveWorkSession(id:string){
  const manager=this.conversations.get(id);
  if(!manager)return false;
  return manager.serial(async()=>{
   const session=await manager.resumeSession();
   return !!session?.pages?.context.work&&manager.validSession(session);
  });
 }
 // For a new authenticated input only. The identifier alone grants no
 // access. Hold onto it at admission instead of switching targets later.
 async relationVersion(id:string){
  const manager=this.forConversation(id);
  if(manager.revocation)return;
  // This is a read-only hint from an atomically replaced record. Do not
  // occupy the task's write lane while storage is slow. A concurrent
  // revocation or replacement invalidates even a late successful read.
  const version=manager.changes;
  const saved=await manager.relationStore!.read();
  if(!manager.revocation&&manager.changes===version&&this.conversations.get(id)===manager)return saved?.relation;
 }
 // A pending receipt on a fresh goal turn needs the old endpoint identity,
 // never an active grant. Check only an existing continuous relationship.
 // No session restoration, page issue, password read or device connection.
 async personalReceiptRoute(id:string,relation:string){
  const manager=this.conversations.get(id),session=manager?.session;
  const pages=session?.pages,store=manager?.relationStore;
  if(!manager||!session||!store||!pages?.context.work||pages.relation!==relation)return;
  const version=manager.changes;
  const current=()=>this.conversations.get(id)===manager&&manager.session===session&&
   !manager.revocation&&manager.changes===version;
  return manager.serial(async()=>{
   if(!current())return;
   const context=await manager.lookupWorkspace?.(),saved=await store.read(),route=await manager.route();
   const row:Runner|undefined=route?.row,{revision,credential}=session.confirmation;
   if(!context?.work||!pages.bind(context)||saved?.relation!==relation||!route||!row||
      row.id!==session.device||manager.revision(row)!==revision||
      store.binding(context,route.token,credential)!==saved.binding||
      !credential.startsWith(await manager.credentialStamp(row)+'/')||!current())return;
   return {purpose:'sshme' as const,revision,workVersion:relation,host:row.host,platform:row.platform,current};
  });
 }
 // The ordinary input was already received by the Host. Revalidate the
 // pinned relationship only on a personal lookup. Never create a page
 // ticket, turn an attachment into plain text or replay the input here.
 async workInput(id:string,requestId:string,relation:string,mode:AssistanceMode){
  const manager=this.conversations.get(id);
  if(!manager)return;
  return manager.serial(async()=>{
   const session=await manager.resumeSession();
   if(!session?.pages?.context.work||session.pages.relation!==relation)return;
   const row=(await manager.route())?.row;
   if(!row||!await manager.validSession(session))return;
   await manager.narrow(session,mode);
   if(session!==manager.session)return;
   return manager.activate(row,session.confirmation,requestId,session);
  });
 }
 // Plain steering can only narrow an existing or deferred binding. It
 // cannot add a device to a turn that did not have one at admission.
 async restrictInput(id:string,original:string,pinned:string|undefined,relation:string,mode:AssistanceMode){
  const manager=this.conversations.get(id);
  if(!manager)return;
  return manager.serial(async()=>{
   if(pinned!==relation&&manager.personalTurn!==original&&!this.hasAssociation(id,original))return;
   const session=await manager.resumeSession();
   if(!session?.pages?.context.work||session.pages.relation!==relation)return;
   await manager.narrow(session,mode);
   if(session===manager.session)return session.mode;
  });
 }
 retireConversation(id:string){
  const manager=this.conversations.get(id);
  manager?.workConnections?.retireEditors();
  manager?.retireSession();
 }
 revokeConversation(id:string){
  if(!taskPattern.test(id))return;
  const manager=this.forConversation(id);
  manager.workConnections?.retireEditors();
  return manager.revokeAssistance();
 }
 async deleteConversation(id:string){
  if(!taskPattern.test(id))return;
  const manager=this.forConversation(id);
  // The archived task remains retryable. Even if unlinking the first
  // credential fails, no outstanding tool may use its private logins.
  manager.connections.retire();
  manager.retireSession();
  await manager.serial(async()=>{
   await manager.relationStore?.forget();
   await deletePrivateConnections(manager.root);
   manager.ordinaryMessages.clear();
  }).catch(()=>{throw Error('未能清理此对话的连接，请重试删除');});
  this.conversations.delete(id);
 }
 private async validSession(session:PersonalSession,workdir?:string){
  if(this.session!==session)return false;
  try{
   const row=(await this.route())?.row;
   if(session.pages&&!session.pages.bind(await this.lookupWorkspace?.())){
    if(this.session===session)this.retireSession();
    return false;
   }
   if(!row||row.id!==session.device||workdir!==undefined&&row.workdir!==workdir)throw Error('target_changed');
   await this.assistanceCredential(row,session.confirmation);
   return this.session===session;
  }catch{
   if(this.session===session)await this.invalidateSession();
   return false;
  }
 }
 // Ownership outlives a connection. Losing the capability must never redirect
 // a test to an unrelated copy on the dedicated runner.
 async projectSource(id:string,requestId:string,workspace?:string){
  const manager=this.forConversation(id);
  const linked=()=>manager.personalTurn===requestId&&!!manager.activeAssistance||this.hasAssociation(id,requestId);
  const read=async(checkAccess:boolean)=>{
   const context=await manager.lookupWorkspace?.();
   const project=await readProject(manager.root,context);
   if(!project||workspace!==undefined&&!sameWorkspace(project,workspace))return;
   const {revision,workdir}=project,session=manager.session;
   const available=!!(checkAccess&&linked()&&session?.pages&&context&&
    session.confirmation.revision===revision&&await manager.validSession(session,workdir));
   return {revision,workdir,available};
  };
  // A normal input only needs the project marker for routing. In particular,
  // it must not queue behind a page trying to restore its personal login.
  return linked()?manager.serial(()=>read(true)):read(false);
 }
 // Pin only an already loaded relationship. Acquiring this value performs
 // no I/O and cannot restore a session while an unrelated input is admitted.
 projectReadRelation(id:string){
  const pages=this.conversations.get(id)?.session?.pages;
  return pages?.context.work?pages.relation:undefined;
 }
 // A third machine can run a test against selected files from the confirmed
 // personal checkout. No tool handle, SSH login or desktop lease is exported.
 async projectReader(id:string,workspace:string,relation:string){
  const manager=this.conversations.get(id),session=manager?.session;
  if(!manager||!session?.pages?.context.work||session.pages.relation!==relation)return;
  const context=session.pages.context;
  const project=await readProject(manager.root,context).catch(()=>undefined);
  if(!project||project.revision!==session.confirmation.revision||!sameWorkspace(project,workspace))return;
  const check=()=>manager.serial(async()=>{
   if(manager.session!==session||!session.pages!.bind(await manager.lookupWorkspace?.()))return;
   const latest=await readProject(manager.root,context);
   if(latest?.revision!==project.revision||latest.workdir!==project.workdir)return;
   const row=(await manager.route())?.row;
   if(!row||row.id!==session.device||row.workdir!==project.workdir)return;
   const {password}=await manager.assistanceCredential(row,session.confirmation);
   if(manager.session!==session)return;
   return {row:{...row,...validate(row)},password};
  }).catch(()=>undefined);
  const row=(await check())?.row;
  if(!row)return;
  const valid=async()=>!!await check();
  const read:RunnerEndpoint['runner']['run']=async operation=>{
   if(!consumeProjectRead(reader,operation))throw Error('project_read_only');
   const login=await check();
   if(!login||manager.session!==session)throw Error('project_connection_unavailable');
   return runRunner(login.row,login.password,join(manager.root,'known_hosts'),operation);
  };
  const reader=Object.freeze({purpose:'sshme' as const,revision:project.revision,alias:row.id.slice(0,8),
   windows:row.platform==='windows',platform:row.platform,valid,
   runner:Object.freeze({stateRoot:manager.decisionRoot,workdir:project.workdir,run:read})});
  return reader;
 }
 discardAssociation(id:string,requestId:string){
  if(!remoteInput(requestId).sshme)return;
  const manager=this.conversations.get(id);
  manager?.followups.delete(requestId);
  manager?.ordinaryMessages.delete(requestId);
  if(manager?.prepared?.id===requestId)manager.clearPrepared();
 }
 // Called after durable queue admission, before the ACK. Never extend a
 // draft, a one-shot grant, an expired proof or a replacement relationship.
 holdQueuedAssociation(id:string,requestId:string){
  if(!remoteInput(requestId).sshme)return;
  const manager=this.conversations.get(id),item=manager?.followups.get(requestId);
  if(manager&&item?.session?.pages&&item.session===manager.session&&
     item.generation===manager.changes&&!item.admitted&&item.until>Date.now())item.queued=true;
 }
 hasAssociation(id:string,requestId:string){return !!this.associationPin(id,requestId);}
 // A native goal can retain the admitted file validator, never the page,
 // input body or login. The relationship is checked again at each access.
 associationPin(id:string,requestId:string){
  const manager=this.conversations.get(id),proof=manager?.followups.get(requestId);
  if(manager&&proof?.admitted&&proof.session&&proof.session===manager.session&&
     proof.generation===manager.changes&&!expiredRequest(proof))
   return {relation:proof.session.pages?.relation,recheck:proof.recheck};
 }
 // A same-page insertion can narrow an unconsumed grant, never introduce
 // a different connection or extend the first request's lifetime.
 async mergeAssociation(id:string,original:string,insertion:string,mode:AssistanceMode){
  const manager=this.conversations.get(id);
  if(!manager)throw Error('target_changed');
  return manager.serial(async()=>{
   const first=manager.followups.get(original),next=manager.followups.get(insertion);
   if(!first?.admitted||!next?.admitted||!first.session||first.session!==next.session||
      first.session!==manager.session||expiredRequest(first)||expiredRequest(next))throw Error('target_changed');
   manager.followups.delete(insertion);
   await manager.narrow(first.session,mode);
   if(manager.followups.get(original)!==first||first.session!==manager.session)throw Error('target_changed');
   first.recheck=mergeUploadChecks(first.recheck,next.recheck);
   return first.recheck;
  });
 }
 // Apply a restriction before creating any new grant. Never write a stale
 // restriction back over a revoked or replaced relationship.
 private async narrow(session:PersonalSession,requested:AssistanceMode){
  const mode=session.mode==='view'||requested==='view'?'view':
   session.mode==='background'||requested==='background'?'background':'control';
  if(mode===session.mode)return;
  if(session===this.session&&session.pages&&this.relationStore){
   // Atomic replacement preserves the old, broader grant on write failure.
   // Retire it before the next queued access or a new Host can resume it.
   const failClosed=async(error:unknown):Promise<never>=>{
    await this.invalidateSession();
    throw error;
   };
   const saved=await this.relationStore.read().catch(failClosed);
   if(saved?.relation!==session.pages.relation){
    // A different saved relationship does not belong to this restriction.
    if(session===this.session)this.retireSession();
    throw Error('target_changed');
   }
   if(session!==this.session)return failClosed(Error('target_changed'));
   await this.relationStore.save({...saved,mode}).catch(failClosed);
   if(session!==this.session)throw Error('target_changed');
  }
  session.mode=mode;
 }
 // Authenticate the exact Web input before native delivery. This neither
 // opens the connection nor consumes the optional operation grant.
 async claimAssociation(id:string,text:string,requestId:string,images?:unknown,queued=false){
  const manager=this.conversations.get(id),item=manager?.followups.get(requestId);
  const expired=()=>Error('协助请求已过期或目标已变，请重新确认 /sshme');
  if(!remoteInput(requestId).associated||!manager||item?.admitted)throw expired();
  const ordinary=manager.ordinaryMessages.get(requestId);
  manager.ordinaryMessages.delete(requestId);
  if(!item||expiredRequest(item)){
   manager.followups.delete(requestId);
   if(queued&&ordinary&&ordinary===assistanceDigest(text,images))return false;
   throw expired();
  }
  item.admitted=true;
  try{
   if(item.digest!==assistanceDigest(text,images))throw expired();
   if(item.recheck)await item.recheck().catch(()=>{throw Error('协助附件已变更或上传凭据已过期，请重新上传');});
   if(manager.followups.get(requestId)!==item||!item.session||manager.session!==item.session||
      manager.changes!==item.generation||expiredRequest(item))throw expired();
   return true;
  }catch(error){
   manager.followups.delete(requestId);
   throw error;
  }
 }
 async assistance(id:string,text:string,requestId?:string,images?:unknown,steer=false,mode:AssistanceMode='control'){
  if(!requestId||!remoteInput(requestId).sshme)return;
  const manager=this.conversations.get(id);
  const followup=manager?.followups.get(requestId);
  const prepared=followup??manager?.prepared;
  const expired=()=>Error('协助请求已过期或目标已变，请重新确认 /sshme');
  if(!manager||!prepared||prepared.id!==requestId||expiredRequest(prepared)||steer&&!followup)throw expired();
  if(remoteInput(requestId).associated&&!followup?.admitted)throw expired();
  if(prepared.digest!==assistanceDigest(text,images))throw expired();
  if(prepared.recheck){
   try{await prepared.recheck();}
   catch{
    if(manager.prepared===prepared)manager.clearPrepared();
    manager.followups.delete(requestId);
    throw Error('协助附件已变更或上传凭据已过期，请重新上传');
   }
  }
  return manager.serial(async()=>{
   const session=prepared.session;
   if(followup){
    if(!session||manager.session!==session||!manager.followups.delete(requestId))throw expired();
   }else{
    if(manager.prepared!==prepared)throw expired();
    manager.clearPrepared();
   }
   const rows=await manager.rows(),row=rows[0];
   if(rows.length!==1||prepared.generation!==manager.changes||manager.revision(row)!==prepared.target)throw expired();
   const authority=session?.confirmation??prepared.desktop??prepared.command;
   if(!authority)throw expired();
   if(session?.pages&&!session.pages.bind(await manager.lookupWorkspace?.()))throw expired();
   await manager.assistanceCredential(row,authority);
   if(prepared.generation!==manager.changes||expiredRequest(prepared))throw expired();
   if(session)await manager.narrow(session,mode);
   const recheckAttachment=session?.pages?.context.work?prepared.recheck:undefined;
   if(steer){
    // Insertion shares the active grant. It cannot create one or retire it.
    if(!manager.activeAssistance||session!==manager.session)throw expired();
    return {...manager.target(row,manager.activeAssistance,session),recheckAttachment};
   }
   // A command-only one-shot also needs revocation and credential pinning.
   // A continuous Windows session requires the desktop revision at creation.
   if(prepared.project!==undefined){
    const path=projectPath(manager.root);
    manager.projectEpoch=null;
    try{
     if(prepared.project&&session?.pages){
      const {workspace,generation,identity}=session.pages.context;
      await manager.atomic(path,JSON.stringify({...prepared.project,workspace,generation:identity??generation}));
     }
     else await rm(path,{force:true});
    }finally{manager.projectEpoch=Symbol();}
    if(prepared.generation!==manager.changes||expiredRequest(prepared))throw expired();
   }
   if(!followup&&session?.pages&&manager.relationStore){
    const route=await manager.route();
    if(!route?.row||manager.revision(route.row)!==authority.revision)throw expired();
    const {context,relation}=session.pages;
    await manager.relationStore.save({version:1,relation,mode:session.mode,
     binding:manager.relationStore.binding(context,route.token,authority.credential)});
    if(prepared.generation!==manager.changes||expiredRequest(prepared)){
     await manager.invalidateSession();
     throw expired();
    }
    manager.revocation=undefined;
   }
   const target=manager.activate(row,authority,requestId,session,!!prepared.desktop);
   return {...target,recheckAttachment,confirmDelivery:async()=>{
    if(prepared.recheck)await prepared.recheck().catch(()=>{throw Error('协助附件已变更或上传凭据已过期，请重新上传');});
    if(expiredRequest(prepared)||!await target.valid())throw expired();
   }};
  });
 }
 private activate(row:Runner,authority:AssistanceConfirmation,requestId:string,session?:PersonalSession,desktop=false){
  const grant={...authority,id:randomUUID(),desktopAuthorized:desktop||!!session&&row.platform==='windows'};
  this.activeAssistance=grant;
  this.personalTurn=requestId;
  this.session=session;
  return this.target(row,grant,session);
 }
 // A staging deployment may share a read-only SSH inventory. It never
 // inherits the dedicated machine policy from the installed Host.
 private permissionPath(row:Runner){return join(this.decisionRoot,'desktop-'+this.revision(row)+'.json');}
 private async credentialStamp(row:Runner){
  if(!row.credentialFile)return 'ssh-key';
  if(dirname(row.credentialFile)!==this.root)throw Error('无法核对 SSH 凭据');
  const file=await lstat(row.credentialFile,{bigint:true});
  if(!file.isFile()||file.nlink!==1n)throw Error('无法核对 SSH 凭据');
  return [file.dev,file.ino,file.ctimeNs,file.mtimeNs].join('/');
 }
 private async assistanceCredential(row:Runner,expected?:AssistanceConfirmation){
  const changed=()=>Error('连接配置或凭据已改变，请重新确认 /sshme');
  if(this.purpose!=='sshme'||(expected&&expected.revision!==this.revision(row)))throw changed();
  const stamp=await this.credentialStamp(row).catch(()=>{throw changed();});
  const password=row.credentialFile?await readFile(row.credentialFile,'utf8').catch(()=>{throw changed();}):undefined;
  const credential=stamp+'/'+createHash('sha256').update(password??'').digest('hex');
  if((expected&&expected.credential!==credential)||stamp!==await this.credentialStamp(row).catch(()=>''))throw changed();
  return {credential,password};
 }
 private async activePassword(row:Runner,id:string){
  const active=this.activeAssistance;
  if(!active||active.id!==id)throw Error('target_changed');
  const result=await this.assistanceCredential(row,active).catch(()=>undefined);
  if(!result||this.activeAssistance!==active){
   if(this.activeAssistance===active)this.activeAssistance=undefined;
   throw Error('target_changed');
  }
  return result.password;
 }
 private async decision(row:Runner):Promise<DesktopDecision|undefined>{
  if(this.purpose!=='testing'||row.platform==='wsl')return;
  // A dedicated runner is configured once. Ignore legacy checkbox files,
  // including an old 'off', without rewriting the inventory during upgrade.
  // A pre-existing POSIX login is not a desktop grant. It must have been
  // explicitly saved as the dedicated target from the authenticated form.
  if(this.decisionRoot===this.root&&row.platform==='windows'){
   try{
    if(typeof row.id!=='string'||!idPattern.test(row.id))return;
    validate(row);
    const revision=this.revision(row),credential=await this.credentialStamp(row);
    const id=createHash('sha256').update(JSON.stringify(['dedicated',this.root,revision,credential])).digest('hex');
    return {id,revision,credential,allowed:true};
   }catch{return;}
  }
  const path=this.permissionPath(row);
  try{
   const info=await lstat(path);
   if(!info.isFile()||info.nlink!==1||info.size>1024)return;
   const data=JSON.parse(await readFile(path,'utf8'));
   if(typeof data.id!=='string'||!idPattern.test(data.id)||data.revision!==this.revision(row)||
      typeof data.allowed!=='boolean'||data.credential!==(data.allowed?await this.credentialStamp(row):''))return;
   return data;
  }catch{return;}
 }
 private async webView(row:Runner,unique=true){
  if(!unique||this.purpose!=='testing'||row.platform==='wsl')return view(row);
  const decision=await this.decision(row);
  // Older clients use this opaque edit tag. It cannot enable or disable a dedicated target.
  const desktopVersion=createHash('sha256').update(this.revision(row)+(decision?.id??'')).digest('hex');
  return {...view(row),desktopAllowed:decision?.allowed===true,desktopVersion};
 }
 private async decide(row:Runner,allowed:boolean){
  try{
   const decision:DesktopDecision={id:randomUUID(),revision:this.revision(row),allowed,
    credential:allowed?await this.credentialStamp(row):''};
   await this.atomic(this.permissionPath(row),JSON.stringify(decision));
   this.permissionEpoch++;
  }catch{throw Error('未能保存桌面授权，请重新核对设置');}
 }
 // A new Host must never turn "continue" into consent for foreground input.
 // Store only a restriction under an opaque task key, outside the checkout.
 async desktopLimit(key:string,requested:'view'|'background'|'control',release:boolean){
  return this.serial(async()=>{
   const path=join(this.decisionRoot,'limit-'+createHash('sha256').update(key).digest('hex')+'.json');
   const old=await readFile(path,'utf8').then(raw=>JSON.parse(raw),err=>{
    if(err.code==='ENOENT')return 'control';
    throw err;
   });
   if(!['view','background','control'].includes(old))throw Error('Invalid task restriction');
   const mode=release?'control':old==='view'||requested==='view'?'view':
    old==='background'||requested==='background'?'background':'control';
   if(old!==mode){
    await mkdir(this.decisionRoot,{recursive:true,mode:0o700});
    await this.atomic(path,JSON.stringify(mode));
   }
   return mode;
  });
 }
 async desktopPermission():Promise<{id:string;revision:string;current:()=>Promise<boolean>}|undefined>{
  if(this.purpose!=='testing')return;
  const read=async()=>{
   const rows=await this.rows();
   return rows.length===1?this.decision(rows[0]):undefined;
  };
  const grant=await this.serial(read).catch(()=>undefined);
  if(!grant?.allowed)return;
  let ended=false;
  return {id:grant.id,revision:grant.revision,current:async()=>{
   if(ended)return false;
   const now=await this.serial(read).catch(()=>undefined);
   if(!now?.allowed||now.id!==grant.id||now.revision!==grant.revision)ended=true;
   return !ended;
  }};
 }
 private target(row:Runner,grant?:AssistanceConfirmation,session?:PersonalSession,task?:string){
  const revision=this.revision(row), generation=this.changes;
  const revoke=()=>{if(grant&&this.activeAssistance===grant)this.activeAssistance=undefined;};
  const checkRow=async()=>{
   if(this.purpose==='testing'&&await this.testingRestriction(task,'dedicated',revision))throw Error('target_changed');
   if(session&&(session!==this.session||!await this.route()||
      session.pages&&!session.pages.bind(await this.lookupWorkspace?.())))throw Error('target_changed');
   const rows=await this.rows();
   if(generation!==this.changes||rows.length!==1||this.revision(rows[0])!==revision)throw Error('target_changed');
  };
  const valid=()=>this.serial(async()=>{
   await checkRow();
   if(grant)await this.activePassword(row,grant.id);
   return !grant||this.activeAssistance===grant;
  }).catch(()=>{revoke();return false;});
  return {purpose:this.purpose,revision,alias:row.id.slice(0,8),platform:row.platform,windows:row.platform==='windows',valid,
   // Read-only routing metadata for an independently authenticated client.
   // In particular this never calls withConnection or exposes its password.
   nativeRoute:()=>({host:row.host,port:row.port,username:row.username,managed:!!row.credentialFile}),
   // Bind receipts to this relationship, including through a page refresh.
   // Reconfirming an identical saved login must never revive one-shot work.
   ...(grant?{endPersonalTurn:revoke,workVersion:session?.pages?.relation??session?.confirmation.id??grant.id}:{}),
   ...(session?{assistanceMode:session.mode}:{}),
   ...(grant?.desktopAuthorized&&row.platform==='windows'?{assistanceGrant:{id:grant.id,revision,runnerRoot:this.root,current:valid,revoke}}:{}),
   withConnection:async<T>(open:(r:Runner,knownHosts:string,password?:string)=>T)=>{
    return this.serial(async()=>{
     await checkRow().catch(()=>{revoke();throw Error('target_changed');});
     const password=grant?await this.activePassword(row,grant.id):row.credentialFile?await readFile(row.credentialFile,'utf8'):undefined;
     if(generation!==this.changes||grant&&this.activeAssistance!==grant)throw Error('target_changed');
     return open({...row,...validate(row)},join(this.root,'known_hosts'),password);
    });
   },
   runner:{stateRoot:this.decisionRoot,workdir:row.workdir,run:async(operation:RunnerOperation,current?:TestDestination['current'])=>{
    if(!await valid())throw Error('target_changed');
    return this.run(row.id,operation,revision,grant?.id,task,current?{row,current}:undefined);
   }}};
 }
 async boundTarget(task?:string){
  if(this.purpose!=='testing')return;
  return this.serial(async()=>{
   const rows=await this.rows();
   if(!rows.length)return;
   if(rows.length!==1||typeof rows[0]?.id!=='string'||!idPattern.test(rows[0].id))throw Error('Invalid testing inventory');
   validate(rows[0]);
   return this.target(rows[0],undefined,undefined,task);
  });
 }
 private readonly conversations=new Map<string,RunnerManager>();
 private workConnections?:WorkConnections;
 private readonly sharedConnections=new Map<string,WorkConnections>();
 get connections(){
  if(!this.relationStore)throw Error('A conversation is required');
  return this.workConnections??=new WorkConnections(this.root,fn=>this.serial(fn),(p,s)=>this.atomic(p,s),validate);
 }
 // Only the authenticated manager can resolve these stores. Project IDs
 // come from the active workspace, never from the browser or an Agent.
 connectionStores(task:string,identity:string,projectId?:string):ConnectionStore[]{
  const local=this.forConversation(task);
  const stores:ConnectionStore[]=[{scope:'conversation',project:identity,store:local.connections}];
  for(const scope of ['project','account'] as const){
   if(scope==='project'&&!projectId)continue;
   const project=createHash('sha256').update(JSON.stringify([scope,scope==='project'?projectId:null])).digest('hex');
   let store=this.sharedConnections.get(project);
   if(!store){
    store=new WorkConnections(this.root,fn=>this.serial(fn),(p,s)=>this.atomic(p,s),validate);
    this.sharedConnections.set(project,store);
   }
   stores.push({scope,project,store});
  }
  return stores;
 }
 constructor(root:string,private readonly purpose:'testing'|'sshme'='testing',private readonly decisionRoot=resolve(root)){this.root=resolve(root);this.configPath=join(this.root,'runners.json');}
 forConversation(id:unknown,lookup?:AssistanceWorkspace):RunnerManager {
  if(this.purpose!=='sshme'||typeof id!=='string'||!taskPattern.test(id))throw new Error('A valid conversation is required for SSHME');
  let manager=this.conversations.get(id);if(!manager){manager=new RunnerManager(join(this.root,'conversations',id),'sshme');this.conversations.set(id,manager);}
  manager.relationStore??=new SavedAssistance(this.root,id);
  if(lookup)manager.lookupWorkspace=lookup;
  return manager;
 }
 // Retire active and queued access immediately. No I/O can prolong a grant.
 private retireSession(){
  this.changes++;
  this.clearPrepared();this.clearSession();
  this.confirmation=this.activeAssistance=undefined;
 }
 private async invalidateSession(){
  this.retireSession();
  if(!this.relationStore)return;
  this.revocation='pending';
  try{await this.relationStore.forget();}
  catch{
   // The active directory can be read-only even when this task's private
   // login directory is writable. Rotate only the binding nonce, so that
   // a new process cannot redeem the old record. Keep the login intact.
   try{
    const [parent,root,file]=await Promise.all([dirname(this.root),this.root,this.configPath].map(p=>lstat(p)));
    if(!parent.isDirectory()||!root.isDirectory()||!file.isFile()||file.nlink!==1)throw Error();
    const route=await this.route();
    if(!route?.row)throw Error();
    await this.atomic(this.configPath,JSON.stringify({...route.inventory,routeRevision:randomUUID()},null,2)+'\n',true);
   }catch{
    console.warn('[pi-coffee] sshme_revocation_pending');
    throw new UnconfirmedAssistanceRevocation();
   }
  }
  this.revocation='retired';
 }
 async revokeAssistance(){
  if(this.purpose!=='sshme')return;
  this.retireSession();
  if(this.relationStore)return this.serial(async()=>{await this.invalidateSession();});
  // A logout must also cover dormant relationships not opened since boot.
  for(const id of this.conversations.keys())this.retireConversation(id);
  const ids=new Set([...await this.savedTasks(),...this.conversations.keys()]);
  await Promise.all([...ids].map(id=>this.revokeConversation(id)));
 }
 private testingInstruction():string {
  return `Read ${this.configPath} only when the current request requires remote execution or testing. Do not run tests on this Linux host.`;
 }
 // Compatibility token for an old page's resume_testing request. Neither
 // this preference nor the existence of a login controls testing policy.
 private async route(){
  const value=await readFile(this.configPath,'utf8').then(s=>JSON.parse(s),error=>{
   if(error.code==='ENOENT')return;
   throw error;
  });
  if(value===undefined)return;
  if(value?.version!==1||!Array.isArray(value.runners)||value.runners.length>1)throw Error('Invalid SSHME inventory');
  const row=value.runners[0];
  if(value.useTesting===true||(!row&&!value.routeRevision))return;
  return {row,inventory:value,token:createHash('sha256').update(JSON.stringify([this.root,this.revision(row),value.routeRevision])).digest('hex')};
 }
 // Operator-owned policy, read afresh for the authenticated scope. SSHME
 // cannot update this file. A task exception cannot relax an account pause.
 async testingRestriction(task?:string,destination:'dedicated'|'personal'='dedicated',revision?:string){
  const policy=await this.pauseReason(task,destination);
  if(policy||!revision)return policy;
  // Negative observations expire. Never open SSH during discovery or infer a
  // machine reservation from an unrelated task or a stale account setting.
  try{
   const status=await readAvailability(this.decisionRoot);
   if(status?.revision===revision)
    return status.state==='busy'?'runner_busy' as const:'runner_offline' as const;
  }catch{return 'testing_policy_unknown' as const;}
  if(this.lastOffline?.revision===revision&&this.lastOffline.until>Date.now())return 'runner_offline' as const;
 }
 async equivalentTest(task:string,request:EquivalentRequest){
  if(this.purpose!=='testing'||await this.pauseReason(task,request.from==='testing'?'dedicated':'personal'))return;
  return equivalentEvidence(this.decisionRoot,request).catch(()=>undefined);
 }
 private async pauseReason(task?:string,destination:'dedicated'|'personal'='dedicated'):Promise<'testing_paused'|'testing_policy_unknown'|undefined>{
  if(this.purpose!=='testing')throw Error('Invalid testing scope');
  const path=join(this.decisionRoot,'testing-policy.json');
  try{
   const info=await lstat(path).catch(error=>{
    if(error.code!=='ENOENT')throw error;
   });
   if(!info)return;
   if(!info.isFile()||info.nlink!==1||info.size>65536)return 'testing_policy_unknown';
   const data=JSON.parse(await readFile(path,'utf8'));
   if(data?.version!==1||Object.keys(data).some(k=>!['version','pause','tasks'].includes(k))||
      data.tasks!==undefined&&(!data.tasks||typeof data.tasks!=='object'||Array.isArray(data.tasks)))return 'testing_policy_unknown';
   const local=task&&data.tasks&&Object.hasOwn(data.tasks,task)?data.tasks[task]:undefined;
   const scopes=[data.pause,local];
   if(scopes.includes('all')||destination==='dedicated'&&scopes.includes('dedicated'))return 'testing_paused';
   if(scopes.some(s=>s!==undefined&&s!=='dedicated'))return 'testing_policy_unknown';
  }catch{return 'testing_policy_unknown';}
 }
 // An older usage.command can point to an unguarded, retired release.
 // Update the entrypoint only, with a private backup, never the device rows.
 async refreshCli(){
  if(this.purpose!=='testing'||this.decisionRoot!==this.root)return;
  return this.serial(async()=>{
   const source=await readFile(this.configPath,'utf8').catch(error=>{
    if(error.code!=='ENOENT')throw error;
   });
   if(!source)return;
   const data=JSON.parse(source),command=data.usage?.command;
   const cli=fileURLToPath(new URL('./runner-cli.js',import.meta.url));
   if(!Array.isArray(command)||command[1]===cli)return;
   if(data.version!==1||!Array.isArray(data.runners)||command.length!==4||command[2]!=='--config'||
      command[3]!==this.configPath||typeof command[1]!=='string'||!command[1].endsWith('/runner-cli.js'))throw Error('Unknown runner CLI entrypoint');
   const info=await lstat(this.configPath);
   if(!info.isFile()||info.nlink!==1)throw Error('Invalid runner configuration file');
   await writeFile(this.configPath+'.before-'+randomUUID(),source,{mode:0o600,flag:'wx',flush:true});
   if(await readFile(this.configPath,'utf8')!==source)throw Error('Runner inventory changed');
   command[0]=process.execPath;command[1]=cli;
   await this.atomic(this.configPath,JSON.stringify(data,null,2)+'\n');
  });
 }
 private async rows():Promise<Runner[]>{
  try {const value=JSON.parse(await readFile(this.configPath,'utf8'));if(value.version!==1||!Array.isArray(value.runners))throw new Error('Unsupported runner configuration');return value.runners;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 }
 private async atomic(path:string,content:string,flush=false){
  const temp=path+'.'+randomUUID()+'.tmp';
  try{await writeFile(temp,content,{mode:0o600,flag:'wx',flush});await rename(temp,path);}finally{await rm(temp,{force:true});}
 }
 private async persist(runners:Runner[],useTesting=false){
  const cli=fileURLToPath(new URL('./runner-cli.js',import.meta.url));
  await this.atomic(this.configPath,JSON.stringify({version:1,
   ...(this.purpose==='sshme'?{routeRevision:randomUUID(),useTesting}:{}),
   usage:{command:[process.execPath,cli,'--config',this.configPath],operations:['list','exec <id> [--env windows|wsl] -- <shell command>','upload <id> <local path> <absolute remote path>','download <id> <absolute remote path> <local path>'],notes:this.purpose==='sshme'
    ? 'This connection is exclusively for explicit assistance on the Web user computer; it is independent of test servers. Use the command array without concatenating unquoted shell arguments. Use the CLI to keep credentials out of command arguments. Match the confirmed endpoint and platform before each operation. Linux and macOS exec use the native POSIX shell; omit --env. Windows exec uses PowerShell; optionally use --env wsl for its default WSL distribution. WSL has no separate SSH endpoint. Upload/download use absolute native SFTP paths. Remote changes persist. Existing SSH agent/default keys are used when no password is stored.'
    : 'Read this file when remote testing is needed. Execute the command array without concatenating unquoted shell arguments. Use the CLI so credentials stay out of command arguments. One Windows computer provides both environments through the same Windows SSH connection. exec defaults to PowerShell; for Linux use exec <id> --env wsl -- <command>, which invokes wsl.exe and sh in the Windows SSH user’s default distribution. WSL needs no separate IP, credentials or SSH daemon. Test WSL readiness before Linux work. Upload/download use Windows SFTP paths; WSL accesses them through /mnt/c. Remote changes persist. Existing SSH agent/default keys are used when no password is stored.'},
   runners},null,2)+'\n');
  if(this.relationStore){
   // Publishing a fresh route already invalidates every older binding.
   this.revocation='retired';
   await this.relationStore.forget().catch(()=>undefined);
  }
 }
 private serial<T>(operation:()=>Promise<T>):Promise<T>{const next=this.writes.then(operation);this.writes=next.catch(()=>undefined);return next;}
 async instruction():Promise<string|undefined>{return this.serial(async()=>{
  if(this.purpose!=='testing')return undefined;
  const rows=await this.rows();if(!rows.length)return undefined;
  // A newly started native session resolves the CLI in the current Host release.
  await this.persist(rows);
  return this.testingInstruction();
 });}
 async list(){await this.writes;return {runners:(await this.rows()).map(view)};}
 async handle(input:Record<string,unknown>,bindUploads?:BindUploads):Promise<unknown>{
  return this.manage(input,false,bindUploads);
 }
 // Only the authenticated /api/runners route calls this entrypoint. CLI,
 // SSHME and registry requests cannot opt into it via their request body.
 async handleWeb(input:Record<string,unknown>,platforms?:ReadonlySet<string>):Promise<unknown>{
  if(this.purpose!=='testing')throw Error('仅支持 Windows 测试机');
  return this.manage(input,true,undefined,platforms);
 }
 private async manage(input:Record<string,unknown>,web:boolean,bindUploads?:BindUploads,platforms?:ReadonlySet<string>):Promise<unknown>{
  if(this.decisionRoot!==this.root&&!['list','desktop'].includes(String(input.action)))
   throw Error('共享的连接清单只允许读取设备及管理本实例的桌面授权');
  const continuous=Object.hasOwn(input,'continuous');
  const extend=Object.hasOwn(input,'continuation');
  const sessionRequest=Object.hasOwn(input,'sessionRevision');
  const resume=input.resumable===true;
  const explicitlyContinue=input.action==='continue_sshme';
  const projectRequested=Object.hasOwn(input,'projectDirectory');
  if(Object.hasOwn(input,'resumable')&&(!resume||!sessionRequest)||
     explicitlyContinue&&!extend||projectRequested&&(!resume||input.multiResource!==true||
      input.temporaryTest===true||typeof input.projectDirectory!=='string'))throw Error('无效的连续协助请求');
  if((continuous||extend||sessionRequest)&&(this.purpose!=='sshme'||
    continuous&&(input.action!=='save'||input.continuous!==true)||
    extend&&(!['sshme','end_sshme','associate','continue_sshme'].includes(String(input.action))||typeof input.continuation!=='string'||!idPattern.test(input.continuation))||
    sessionRequest&&(extend||input.action!=='sshme'||typeof input.sessionRevision!=='string'||!idPattern.test(input.sessionRevision))))
   throw Error('无效的连续协助请求');
  const asked=Object.hasOwn(input,'desktopAllowed');
  const desktopRequest=Object.hasOwn(input,'desktopForTurn')||Object.hasOwn(input,'desktopRevision');
  if(desktopRequest&&(this.purpose!=='sshme'||input.action!=='sshme'||input.desktopForTurn!==true||
     typeof input.desktopRevision!=='string'||!idPattern.test(input.desktopRevision)))throw Error('无效的本轮桌面授权请求');
  if((asked||input.action==='desktop')&&(!web||typeof input.desktopAllowed!=='boolean'||
      !['desktop','save'].includes(String(input.action))))throw Error('无效的桌面授权请求');
  // Older Web clients echo the complete runner view on edits. validate()
  // ignores those display fields.
  if(!web&&input.runner&&typeof input.runner==='object'&&Object.hasOwn(input.runner,'desktopAllowed'))
   throw Error('不支持桌面授权字段');
  if(input.action==='list'&&web)return this.serial(async()=>{
   const rows=await this.rows();
   return {runners:await Promise.all(rows.map(row=>this.webView(row,rows.length===1)))};
  });
  if(this.purpose==='sshme'&&input.action==='list')return this.serial(async()=>{
   const route=await this.route();
   const context=await this.lookupWorkspace?.();
   const project=context?.work?await readProject(this.root,context):undefined;
   return {supportsContinuous:true,supportsResources:true,...(context!==undefined?{supportsResume:true}:{}),
    ...(context===null?{pendingTask:true}:{}),
    ...(project?{projectDirectory:project.workdir,projectMatches:project.revision===this.revision(route?.row)}:{}),
    runners:(await this.rows()).map(view),...(route?{resumeToken:route.token,...(!route.row?{pausedWithoutLogin:true}:{})}:{})};
  });
  if(input.action==='list')return this.list();
  if(this.purpose==='sshme'&&input.action==='resume_sshme')return this.serial(async()=>{
   const active=await this.resumeSession();
   if(!active?.pages||Object.hasOwn(input,'relation')&&active.pages.relation!==input.relation||
      !await this.validSession(active))return {active:false};
   return {active:true,id:active.device,multiResource:active.pages.context.work,...active.pages.issue()};
  });
  if(this.purpose==='sshme'&&input.action==='end_sshme')return this.serial(async()=>{
   if(!extend)throw Error('请确认结束本页协助');
   const active=this.prepared?.session??await this.resumeSession();
   if(!active)return {ok:true,inactive:true};
   if(!ownsPage(active,input.continuation))throw Error('协助已改变，请重新打开 /sshme');
   await this.invalidateSession();
   return {ok:true};
  });
  if(this.purpose==='sshme'&&input.action==='resume_testing')return this.serial(async()=>{
   const route=await this.route();
   if(!route||(route.row?.id??null)!==input.id||route.token!==input.resumeToken)throw Error('连接配置已改变，请重新打开 /sshme');
   await this.persist(route.row?[route.row]:[],true);
   this.changes++;this.clearPrepared();this.clearSession();this.confirmation=this.activeAssistance=undefined;
   return {ok:true};
  });

  const borrow=input.temporaryTest===true;
  if(Object.hasOwn(input,'temporaryTest')&&(!borrow||input.action!=='sshme'||input.multiResource!==true||extend))
   throw Error('仅可为本次明确确认的协助指定临时测试');
  const optional=input.action==='associate';
  if(optional&&!extend)throw Error('连续协助失效');
  if(input.action==='sshme'||optional||explicitlyContinue){
   if(this.purpose!=='sshme')throw new Error('Use the separate SSHME connection');
   if(typeof input.request!=='string'||!input.request.trim()||input.request.length>65536||input.request.includes('\0'))throw new Error('请输入 /sshme 后需要协助的内容');
   if(/^\/[\w-]+(?:\s|$)/u.test(input.request.trim()))throw Error('请用一句话描述远程操作，不能在 /sshme 中嵌套命令');
   const started=this.changes;
   const prompt=input.request,manifest=input.manifest??'';
   if(typeof manifest!=='string'||manifest.length>65536||/(?:^|\n)\[已上传到工作目录的文件\](?:\r?\n|$)/u.test(prompt))throw Error('协助附件清单无效');
   let recheck:(()=>Promise<void>)|undefined;
   if(manifest||input.files!==undefined){
    if(!manifest||!bindUploads||!Array.isArray(input.files)||!input.files.length)throw Error('缺少协助附件上传凭据，请刷新后重新上传');
    try{recheck=await bindUploads(input.files,manifest);}
    catch{throw Error('协助附件已变更或上传凭据已过期，请重新上传');}
   }
   const digest=assistanceDigest(prompt+manifest,input.images);
   const changed=()=>Error('连接配置已改变，请重新确认 /sshme');
   if(extend)return this.serial(async()=>{
    const session=this.session;
    if(this.prepared?.session?.token===input.continuation)throw Error('首条协助请求尚未确认，请稍后发送');
    if(optional&&session?.pages?.context.work&&input.id===session.device&&!ownsPage(session,input.continuation))
     throw new ExpiredAssistancePage();
    if(!session||!ownsPage(session,input.continuation)||desktopRequest||explicitlyContinue&&!session.pages||
       optional&&session.pages&&!session.pages.context.work)throw changed();
    // Associating a page is not an SSH request. Resolve the account,
    // credentials and exact content only if the model requests this resource.
    if(optional){
     if(input.id!==session.device)throw changed();
     for(const [key,item] of this.followups)if(expiredRequest(item))this.followups.delete(key);
     if(this.followups.size>=100)throw Error('协助队列已满');
     const requestId='web-sshme-continue-'+randomUUID();
     for(const key of this.ordinaryMessages.keys()){
      if(this.ordinaryMessages.size<200)break;
      this.ordinaryMessages.delete(key);
     }
     // A legacy queued plain message may survive losing optional access.
     // Never allow a file or image to follow that fallback.
     if(!manifest&&(!Array.isArray(input.images)||!input.images.length))this.ordinaryMessages.set(requestId,digest);
     this.followups.set(requestId,{id:requestId,generation:started,digest,until:Date.now()+600000,
      target:session.confirmation.revision,recheck,session});
     return {requestId};
    }
    const route=await this.route(),row=route?.row;
    if(!row||session.confirmation.revision!==this.revision(row)){
     if(session===this.session)await this.invalidateSession();
     throw changed();
    }
    if(row.id!==input.id)throw changed();
    try{await this.assistanceCredential(row,session.confirmation);}
    catch{if(session===this.session)await this.invalidateSession();throw changed();}
    if(session!==this.session||started!==this.changes)throw changed();
    for(const [key,item] of this.followups)if(expiredRequest(item))this.followups.delete(key);
    if(this.followups.size>=100)throw Error('协助队列已满，请等待现有请求处理完成');
    if(session.pages&&!session.pages.bind(await this.lookupWorkspace?.()))throw changed();
    if(session!==this.session||started!==this.changes)throw changed();
    const requestId=(explicitlyContinue&&session.pages?.context.work?'web-sshme-work-':'web-sshme-')+randomUUID();
    this.followups.set(requestId,{id:requestId,generation:started,digest,until:Date.now()+600000,
     target:session.confirmation.revision,recheck,session});
    return {prompt,requestId};
   });
   const {row,desktop,command,generation,session,project}=await this.serial(async()=>{
    const rows=await this.rows(),row=rows[0];
    if(rows.length!==1||row.id!==input.id||!['windows','linux','macos'].includes(row.platform))throw Error('请先配置你的电脑 SSH 连接');
    if(sessionRequest&&(input.sessionRevision!==this.pendingSession||!this.confirmation||desktopRequest!==(row.platform==='windows')))throw changed();
    const session:PersonalSession|undefined=sessionRequest?{token:randomUUID(),device:row.id,confirmation:this.confirmation!,mode:'control'}:undefined;
    let project:PersonalProject|null|undefined;
    if(resume){
     const context=await this.lookupWorkspace?.();
     const work=input.multiResource===true;
     if(context===undefined||!session||context&&context.work!==work||started!==this.changes)throw changed();
     session.pages=new AssistancePages(context,work);
     if(projectRequested){
      if(input.projectDirectory!==row.workdir)throw Error('个人工程目录与已保存的路径不一致');
      project=row.workdir?{version:1,workspace:session.pages.context.workspace,generation:session.pages.context.generation,
       revision:this.revision(row),workdir:row.workdir}:null;
     }
    }
    const desktop=desktopRequest&&row.platform==='windows'?this.confirmation:undefined;
    if(session&&!desktop)await this.assistanceCredential(row,session.confirmation);
    if(desktopRequest){
     if(!desktop||desktop.id!==input.desktopRevision)throw changed();
     await this.assistanceCredential(row,desktop);
    }
    if(started!==this.changes)throw changed();
    const command=session||desktop?undefined:{id:randomUUID(),revision:this.revision(row),
     credential:(await this.assistanceCredential(row)).credential};
    return {row,desktop,command,generation:this.changes,session,project};
   });
   const tested=await this.handle({action:'test',id:row.id}) as {ok:boolean;message:string;wslReady?:boolean};
   if(!tested.ok)throw new Error(tested.message);
   return this.serial(async()=>{
    const current=await this.rows();
    if(generation!==this.changes||current.length!==1||this.revision(current[0])!==this.revision(row))throw changed();
    const authority=desktop??session?.confirmation;
    if(authority){
     if(this.confirmation!==authority)throw changed();
     await this.assistanceCredential(row,authority);
    }
    if(command)await this.assistanceCredential(row,command);
    await this.persist(current);
    if(generation!==this.changes)throw changed();
    const requestId=(borrow?'web-sshme-work-test-':input.multiResource===true?'web-sshme-work-':'web-sshme-')+randomUUID();
    this.clearPrepared();this.clearSession();
    this.activeAssistance=undefined;
    this.confirmation=undefined;
    this.prepared={id:requestId,generation,digest,until:Date.now()+600000,target:this.revision(row),recheck,desktop,command,session,project};
    this.expiry=setTimeout(()=>this.clearPrepared(),600000);
    this.expiry.unref();
    return {prompt,requestId,message:tested.message,...(session?session.pages?.issue(session.token)??{continuation:session.token}:{})};
   });
  }
  if(input.action==='test'){
   if(this.testing)throw new Error('A connection test is already running');this.testing=true;
   try{
    const ready=(result:{code:number;stdout:string})=>result.code===0&&result.stdout.split(/\r?\n/).includes('coffee-runner-ready');
    const probe=this.purpose==='testing'?(await this.rows()).find(r=>r.id===input.id):undefined;
    const result=await this.run(String(input.id),{kind:'test'});
    if(probe)this.lastOffline=ready(result)?undefined:{revision:this.revision(probe),until:Date.now()+15000};
    if(!ready(result))return {ok:false,code:result.code,message:'SSH 连接检查未通过，请核对地址、认证和主机密钥。本次检查不依赖工作目录。'};
    const row=(await this.rows()).find(r=>r.id===input.id);
    if(row?.platform!=='windows')return {ok:true,message:'SSH 连接正常。'};
    let wslReady=false;
    try{wslReady=ready(await this.run(String(input.id),{kind:'test',environment:'wsl'}));}catch{}
    return {ok:true,wslReady,message:wslReady?'Windows 连接正常；WSL 可用。':'Windows 连接正常；WSL 未就绪，请检查该 Windows 用户的默认发行版。'};
   }
   finally{this.testing=false;}
  }
  if(input.action!=='save'&&input.action!=='delete'&&input.action!=='desktop')throw new Error('Unknown runner action');
  return this.serial(async()=>{
   const rows=await this.rows();
   const verifyEdit=async(row:Runner)=>{
    const state=await this.webView(row,rows.length===1);
    if(!('desktopVersion' in state)||input.desktopVersion!==state.desktopVersion)
     throw Error('测试机或授权已改变，请重新打开设置后确认');
   };
   if(input.action==='desktop'){
    const row=rows[0];
    if(!row||row.id!==input.id)throw Error('请确认当前 Windows 测试机');
    await verifyEdit(row);
    if(this.decisionRoot!==this.root)await this.decide(row,input.desktopAllowed===true);
    else if(!input.desktopAllowed)throw Error('专用测试机随配置启用，清除配置即可停止使用。');
    return {runner:await this.webView(row)};
   }
   if(input.action==='delete'){
    const row=rows.find(r=>r.id===input.id);if(!row)throw new Error('Unknown runner');
    // Retain the inventory row until cleanup succeeds. A failure can then
    // be retried against exactly the same device without reviving access.
    if(this.purpose==='sshme')await this.invalidateSession();
    await deletePrivateConnections(this.root,{id:row.id}).catch(()=>{throw Error('未能清理登录凭据，请重试删除');});
    await this.persist(rows.filter(r=>r.id!==row.id));
    if(this.purpose==='testing'){this.changes++;await rm(this.permissionPath(row),{force:true});}
    return {ok:true};
   }
   const value=validate(input.runner),r=input.runner as Record<string,unknown>;
   if(this.purpose==='sshme'&&!['windows','linux','macos'].includes(value.platform))throw new Error('Choose Windows, Linux or macOS');
   if(r.password!==undefined&&(!text(r.password,4096)))throw new Error('Invalid SSH password');
   if(r.clearPassword!==undefined&&typeof r.clearPassword!=='boolean')throw new Error('Invalid password option');
   const existing=r.id===undefined?undefined:rows.find(row=>row.id===r.id);
   if(r.id!==undefined&&(!idPattern.test(String(r.id))||!existing))throw new Error('Unknown runner');
   const posix=this.purpose==='testing'&&value.platform!=='windows';
   const supported=web&&platforms?.has(value.platform);
   if(posix&&(value.platform==='wsl'||!supported&&existing?.platform!==value.platform))
    throw new Error('请配置 Windows 电脑；Linux 通过这台电脑的 WSL 运行');
   if(asked&&existing)await verifyEdit(existing);
   if(existing?.credentialFile && !r.password && !r.clearPassword && ['host','port','username','platform'].some(key=>existing[key as keyof Runner]!==value[key as keyof typeof value]))throw new Error('SSH 地址或用户已改变，请重新输入密码或明确选择 SSH 密钥');
   if(!existing&&rows.length>=1)throw new Error('请编辑现有连接配置');
   await mkdir(this.root,{recursive:true,mode:0o700});await chmod(this.root,0o700);
   const id=existing?.id??randomUUID();
   // A replacement gets its own file so a failed config write cannot change the old credential.
   const replacement=typeof r.password==='string'&&r.password.length>0?join(this.root,`${id}.${randomUUID()}.password`):undefined;
   const credentialFile=replacement??(r.clearPassword?undefined:existing?.credentialFile);
   const row:Runner={id,...value,...(credentialFile?{credentialFile}:{})};
   if(existing?.generation)row.generation=existing.generation;
   if(this.revision(row)!==this.revision(existing))row.generation=randomUUID();
   const changed=this.revision(row)!==this.revision(existing);
   let confirmation:AssistanceConfirmation|undefined;
   try{
    if(replacement)await this.atomic(replacement,String(r.password));
    if(this.purpose==='sshme'&&(continuous||row.platform==='windows')){
     const {credential}=await this.assistanceCredential(row);
     confirmation={id:randomUUID(),revision:this.revision(row),credential};
    }
    await this.persist([...rows.filter(item=>item.id!==id),row]);
    if(changed||this.purpose==='sshme')this.changes++;
    if(this.purpose==='sshme'){
     this.clearPrepared();this.clearSession();this.activeAssistance=undefined;
     this.pendingSession=continuous?randomUUID():undefined;
     this.confirmation=confirmation;
    }
   }catch(error){
    if(replacement)await rm(replacement,{force:true});
    throw error;
   }
   if(existing&&changed&&this.purpose==='testing')await rm(this.permissionPath(existing),{force:true});
   if(posix&&supported)await this.decide(row,true);
   if(existing)await deletePrivateConnections(this.root,{id,keep:credentialFile})
    .catch(()=>{throw Error('登录已更新，但旧凭据未能清理，请重试保存');});
   return {runner:web?await this.webView(row,rows.length===1||!existing):view(row),
    ...(this.pendingSession?{sessionRevision:this.pendingSession}:{}),
    ...(confirmation&&row.platform==='windows'?{desktopRevision:confirmation.id}:{})};
  });
 }
 async run(id:string,operation:RunnerOperation,expectedRevision?:string,assistanceId?:string,task?:string,testTarget?:TestDestination){
  // Serialize credential reads against replacement/deletion; execution itself does not block saves.
  const {runner,password}=await this.serial(async()=>{
   const rows=await this.rows(),row=rows.find(r=>r.id===id);if(!row)throw new Error('Unknown runner');
   if(expectedRevision&&(rows.length!==1||this.revision(row)!==expectedRevision))throw Error('target_changed');
   const password=assistanceId?await this.activePassword(row,assistanceId):row.credentialFile?await readFile(row.credentialFile,'utf8'):undefined;
   if(this.purpose==='testing'&&operation.kind!=='test'){
    const restriction=await this.testingRestriction(task,'dedicated',this.revision(row));
    if(restriction)throw Error(restriction);
   }
   return {runner:{...row,...validate(row)},password};
  });
  if(assistanceId&&this.activeAssistance?.id!==assistanceId)throw Error('target_changed');
  return runRunner(runner,password,join(this.root,'known_hosts'),operation,testTarget);
 }
}
