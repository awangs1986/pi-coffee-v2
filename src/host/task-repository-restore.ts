import {lstat,readFile,readdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {Conversation,Workspaces} from './workspaces.js';
import type {TaskRepositoryState} from './task-repositories.js';
import {exists,restoreFail} from './restore-files.js';
import type {RestoreAction} from './restore.js';

const validKey=(value:unknown):value is string=>typeof value==='string'&&
 (value==='primary'||/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value));
const text=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=512&&
 value.trim()===value&&!/[\x00-\x1f\x7f]/.test(value);
const branch=(name:unknown)=>text(name)&&!name.startsWith('-')&&!name.startsWith('/')&&!name.endsWith('/')&&
 !name.includes('..')&&!name.includes('@{')&&!/[ ~^:?*\[\\]/.test(name);
const sha=(value:unknown)=>typeof value==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
async function directory(path:string){
 const stat=await lstat(path);
 if(!stat.isDirectory()||await realpath(path)!==path)throw restoreFail('repository_directory');
 return stat;
}
async function control(path:string){
 const stat=await lstat(path);
 if(!stat.isFile()||stat.nlink!==1||stat.size>1024*1024)throw restoreFail('repository_metadata');
 return readFile(path,'utf8');
}

// Never invoke Git, hooks or credentials while staging a restored tree. Accept
// only the plain origin configuration produced by our independent clones.
// The normal Work route checks Git's effective URLs again before any publication.
async function checkout(path:string,branchName:string,url:string){
 await directory(path);
 const git=join(path,'.git');
 await directory(git);
 for(const name of ['gitdir','commondir','worktrees','index.lock','config.lock','HEAD.lock','packed-refs.lock'])
  if(await exists(join(git,name)))throw restoreFail('repository_external_or_busy');
 for(const name of ['objects','objects/info','refs'])if(await exists(join(git,name)))await directory(join(git,name));
 for(const name of ['alternates','http-alternates'])
  if(await exists(join(git,'objects','info',name)))throw restoreFail('repository_external_or_busy');
 if((await control(join(git,'HEAD'))).trim()!=='ref: refs/heads/'+branchName)throw restoreFail('repository_branch');
 let origin=false,fetch=0;
 for(const line of (await control(join(git,'config'))).split(/\r?\n/)){
  if(/^\s*\[/.test(line)){
   if(/^\s*\[(?:include(?:if)?|url)\b/i.test(line))throw restoreFail('repository_origin');
   origin=/^\s*\[remote\s+"origin"\]\s*$/i.test(line);
  }else if(origin){
   const match=line.match(/^\s*(url|pushurl)\s*=\s*(.*?)\s*$/i);
   if(!match)continue;
   if(match[2]!==url)throw restoreFail('repository_origin');
   if(match[1].toLowerCase()==='url')fetch++;
  }
 }
 if(fetch!==1)throw restoreFail('repository_origin');
}

type Selection=Pick<Conversation,'repositories'|'repositoryRevision'|'githubAccountId'|'startBranch'>;

/** Rebuild only routing and recoverability data from an authenticated snapshot.
 * The task-data tree is staged as one directory, preserving all parked files.
 * No historical permissions, in-flight operations, paths or diff caches are copied. */
export async function restoreTaskRepositories(workspaces:Workspaces,original:Conversation,stagedTask:string):Promise<Selection>{
 const live=await workspaces.lookup(original.id);
 if(!original.repositories&&original.repositoryRevision===undefined){
  if(live?.repositories||live?.repositoryRevision)throw restoreFail('repository_downgrade');
  return {};
 }
 const snapshot=original.repositories,revision=original.repositoryRevision,prior=live?.repositoryRevision??0;
 if(!original.taskRoot||original.workspaceKind!=='project'||!snapshot||!Array.isArray(snapshot.slots)||
    !validKey(snapshot.activeKey)||revision===undefined||!Number.isSafeInteger(revision)||revision<1||
    !Number.isSafeInteger(prior)||prior<0)throw restoreFail('repository_registry');
 const repositoryRevision=Math.max(revision,prior)+1;
 if(!Number.isSafeInteger(repositoryRevision))throw restoreFail('repository_revision');
 const projects=new Map((await workspaces.list()).projects.map(p=>[p.id,p]));
 const repositories:TaskRepositoryState={activeKey:snapshot.activeKey,slots:[]};
 const keys=new Set<string>();
 const result:Selection={repositories,repositoryRevision};
 try{
  await directory(stagedTask);
  const dir=join(stagedTask,'repositories');
  await directory(dir);
  const remaining=new Set(await readdir(dir));
  for(const slot of snapshot.slots){
   if(!slot||!validKey(slot.key)||keys.has(slot.key)||!text(slot.projectId)||!branch(slot.branch)||
      !branch(slot.baseBranch)||!text(slot.lastUsedAt))throw restoreFail('repository_slot');
   const {key,projectId,baseBranch,lastUsedAt}=slot;
   keys.add(key);
   const active=key===snapshot.activeKey;
   if(active?(slot.parked!==undefined||original.branch!==slot.branch||original.projectId!==projectId):
     (!remaining.delete(key)||!slot.parked||typeof slot.parked!=='object'||Array.isArray(slot.parked)))
     throw restoreFail('repository_slot');
   const project=projects.get(projectId);
   if(!project?.repoUrl)throw restoreFail('repository_project_missing');
   const source=active?original:slot.parked!;
   if(project.forge==='github'&&(!project.githubAccountId||source.githubAccountId!==project.githubAccountId))
     throw restoreFail('repository_account_changed');
   await checkout(active?join(stagedTask,'workspace'):join(dir,key),slot.branch,project.repoUrl);
   const metadata={
    ...(project.forge==='github'?{githubAccountId:project.githubAccountId}:{}),
    ...(text(source.startBranch)?{startBranch:source.startBranch}:{}),
    ...(sha(source.startSha)?{startSha:source.startSha}:{}),
   };
   if(active)Object.assign(result,metadata);
   repositories.slots.push({key,projectId,branch:slot.branch,baseBranch,lastUsedAt,...(active?{}:{parked:metadata})});
  }
  // Includes unfinished .switch.json, abandoned temporary clones, extra
  // directories and an unexpected duplicate of the active checkout.
  if(!keys.has('primary')||!keys.has(snapshot.activeKey)||remaining.size)throw restoreFail('repository_layout');
 }catch(error){
  if(error instanceof Error&&error.message.startsWith('Recovery refused: repository_'))throw error;
  throw restoreFail('repository_material_missing');
 }
 return result;
}

// A mixed Pi/Codex recovery stages both native projections, compares them and
// selects one actual task tree. Bind its inode only after that selection.
export function bindRestoredRepositoryRoot(task:Conversation,current:Conversation|undefined,
 actions:Pick<RestoreAction,'phase'|'target'|'dev'|'ino'>[]){
 if(!task.repositories){
  if(current?.repositories||current?.repositoryRevision)throw restoreFail('repository_downgrade');
  return;
 }
 if(!task.repositoryRevision||task.repositoryRevision<=(current?.repositoryRevision??0))throw restoreFail('repository_revision');
 const selected=actions.filter(a=>a.phase==='task');
 if(selected.length!==1||!task.taskRoot||selected[0].target!==task.taskRoot)throw restoreFail('repository_target');
 const {dev,ino}=selected[0];
 task.rootReservation={dev,ino};
}
