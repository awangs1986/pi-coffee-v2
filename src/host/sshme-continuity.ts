import {createHash,randomUUID} from 'node:crypto';
import {access,constants,lstat,mkdir,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {relayReady} from './conversation-relay.js';
import type {Conversation,Workspaces} from './workspaces.js';

const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
type Context={workspace:string;generation:string;work:boolean;identity?:string};
// A native handoff changes the validity of a request, not the identity of
// the user's project. A restored checkout or switched repository changes both.
export function connectionIdentity(task:Conversation){
 return hash([task.id,task.createdAt,task.projectId,task.workspaceKind,task.cwd,task.repositoryRevision,
  task.recoveryReceipt?.operationId,task.repositories?.activeKey,task.githubAccountId]);
}
// null means a newly reserved task ID awaiting creation. Undefined means
// there is no valid workspace authority, including an archived task.
export type AssistanceWorkspace=()=>Promise<Context|null|undefined>;

// Supplied only by the Host. Neither the page nor historical tool calls can
// provide the workspace or the generation against which a ticket is issued.
export function assistanceWorkspace(ws:Workspaces|undefined,id:string):AssistanceWorkspace{
 return async()=>{
  if(!ws)return;
  const task=await ws.lookup(id);
  if(!task&&/^(?:[a-f0-9]{32}|[a-f0-9-]{36})$/.test(id))return null;
  if(!relayReady(task)||task.id!==id||!task.cwd)return;
  return {identity:connectionIdentity(task),workspace:hash(task.cwd),work:task.workspaceKind==='project',
   generation:hash([task.id,task.createdAt,task.projectId,task.workspaceKind,task.cwd,task.repositoryRevision,
    task.recoveryReceipt?.operationId,task.contextReset?.id,task.takeover?.id])};
 };
}

// An invalid page token is distinct from the end of a relationship.
// The caller can only renew through a separate, scoped resume_sshme.
export class ExpiredAssistancePage extends Error {
  constructor(){super('当前页面的协助凭据已失效');}
}
export class UnconfirmedAssistanceRevocation extends Error {
 constructor(){super('持续协助已在本进程停用，持久撤销未确认。请恢复存储写入后重试结束协助，确认前不要重启 Host。');}
}
const ttl=10*60*1000;
export class AssistancePages {
 readonly relation:string;
 private readonly pages=new Map<string,number>();
 readonly context:Context;
 constructor(context:Context|null,work:boolean,relation:string=randomUUID()){
  this.relation=relation;
  this.context=context??{work,generation:'',workspace:''};
 }
 bind(context:Context|null|undefined){
  if(!context||this.context.work!==context.work)return false;
  if(!this.context.generation)Object.assign(this.context,context);
  return this.context.generation===context.generation&&this.context.identity===context.identity;
 }
 issue(token:string=randomUUID()){
  const now=Date.now();
  for(const [key,until] of this.pages)if(until<=now)this.pages.delete(key);
  while(this.pages.size>=32)this.pages.delete(this.pages.keys().next().value!);
  this.pages.set(token,now+ttl);
  return {continuation:token,relation:this.relation,expiresInMs:ttl};
 }
 accepts(value:unknown){return typeof value==='string'&&(this.pages.get(value)??0)>Date.now();}
}

// Location is a routing constraint. It is deliberately separate from access.
// Persisting it prevents a restart or a revoked session from silently redirecting
// a personal project's tests to an unrelated checkout. No login material here.
export interface PersonalProject {
 version:1;workspace:string;generation:string;revision:string;workdir:string;
}
export function projectPath(root:string){return join(root,'sshme-project.json');}
export async function readProject(root:string,context?:Context|null):Promise<PersonalProject|undefined>{
 if(context===null)return;
 const file=projectPath(root);
 const info=await lstat(file).catch(e=>{
  if(e.code!=='ENOENT')throw Error('personal_project_unavailable');
 });
 if(!info)return;
 if(!info.isFile()||info.nlink!==1||info.size>8192)throw Error('personal_project_unavailable');
 const record=await readFile(file,'utf8').then(s=>JSON.parse(s)).catch(()=>undefined);
 if(record?.version!==1||![record.workspace,record.generation,record.revision].every(
   field=>typeof field==='string'&&/^[a-f0-9]{64}$/.test(field))||
   typeof record.workdir!=='string'||!record.workdir||record.workdir.length>1024||/[\x00-\x1f\x7f]/.test(record.workdir))
  throw Error('personal_project_unavailable');
 // Older project markers used the whole generation. Continue to honor it
 // for that generation only. New markers survive a native engine switch.
 if(context&&(!context.work||context.workspace!==record.workspace||
    context.generation!==record.generation&&context.identity!==record.generation))return;
 return record;
}
export const sameWorkspace=(record:PersonalProject,workspace:string)=>record.workspace===hash(workspace);

export type AssistanceMode='view'|'background'|'control';
// Retain only the upload validators. A steer can add files to an active
// request, never replace the original checks with a newer page proof.
export function mergeUploadChecks(first?:()=>Promise<void>,added?:()=>Promise<void>){
 if(!first||!added)return first??added;
 return async()=>{await first();await added();};
}
type SavedRelation={version:1;relation:string;binding:string;mode:AssistanceMode};

async function directory(path:string){
 const info=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw Error('无法读取协助目录');});
 if(info&&!info.isDirectory())throw Error('协助目录无效');
 return !!info;
}

// Only remove Host-generated files in this task's private directory. Never
// follow credential paths from an inventory or delete audit/operation records.
export async function deletePrivateConnections(root:string,only?:{id:string;keep?:string}){
 if(!await directory(dirname(root))||!await directory(root))return;
 for(const name of await readdir(root)){
  const path=join(root,name);
  const owner=/^([a-f0-9-]{36})\.[a-f0-9-]{36}\.password(?:\.[a-f0-9-]{36}\.tmp)?$/.exec(name)?.[1];
  if(only&&(!owner||owner!==only.id||only.keep===path))continue;
  if(name==='connections')await rm(path,{recursive:true,force:true});
  else if(owner||/^(?:runners\.json|sshme-project\.json|known_hosts)(?:\.[a-f0-9-]{36}\.tmp)?$/.test(name))
   await rm(path,{force:true});
 }
}

// The only listing index is the directory of live records. A workspace GET
// reads its names, never the inventory or any SSH credential.
export async function savedTasks(root:string){
 if(!await directory(join(root,'active')))return [];
 const entries=await readdir(join(root,'active'),{withFileTypes:true}).catch(error=>{
  if(error.code==='ENOENT')return [];
  throw Error('无法读取持续协助状态');
 });
 return entries.filter(e=>e.isFile()&&/^[a-zA-Z0-9_-]{1,128}\.json$/.test(e.name)).map(e=>e.name.slice(0,-5));
}

export class SavedAssistance {
 private readonly dir:string;
 private readonly file:string;
 constructor(root:string,id:string){
  this.dir=join(root,'active');
  this.file=join(this.dir,id+'.json');
 }
 // A relation identifier can request a refresh but is never a page ticket.
 // Pin it to this account, task, workspace, endpoint and credential version.
 binding(context:Context,route:string,credential:string){
  return hash([this.file,context.work,context.workspace,context.identity??context.generation,route,credential]);
 }
 // A cold Host must not recover a control grant when neither independent
 // revocation path is writable.
 async canRevoke(login:string){
  try{await access(this.dir,constants.W_OK);return true;}
  catch{return access(login,constants.W_OK).then(()=>true,()=>false);}
 }
 async read():Promise<SavedRelation|undefined>{
  if(!await directory(this.dir))return;
  const info=await lstat(this.file).catch(e=>{
   if(e.code!=='ENOENT')throw Error('无法读取持续协助状态');
  });
  if(!info)return;
  if(!info.isFile()||info.nlink!==1||info.size>1024||(info.mode&0o077))throw Error('持续协助状态无效');
  const data=await readFile(this.file,'utf8').then(s=>JSON.parse(s)).catch(()=>undefined);
  if(data?.version!==1||typeof data.relation!=='string'||!/^[a-f0-9-]{36}$/.test(data.relation)||
     typeof data.binding!=='string'||!/^[a-f0-9]{64}$/.test(data.binding)||!['view','background','control'].includes(data.mode))
   throw Error('持续协助状态无效');
  return data;
 }
 async save(value:SavedRelation){
  const tmp=this.file+'.'+randomUUID()+'.tmp';
  try{
   await mkdir(this.dir,{recursive:true,mode:0o700});
   if(!await directory(this.dir))throw Error();
   try{
    await writeFile(tmp,JSON.stringify(value),{mode:0o600,flag:'wx',flush:true});
    await rename(tmp,this.file);
   }finally{await rm(tmp,{force:true});}
  }catch{throw Error('无法保存持续协助状态');}
 }
 async forget(){
  if(await directory(this.dir))await rm(this.file,{force:true}).catch(()=>{throw Error('无法清理持续协助状态');});
 }
}
