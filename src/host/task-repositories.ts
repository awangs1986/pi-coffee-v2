import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath,rename,rm,unlink} from 'node:fs/promises';
import {basename,isAbsolute,join,resolve} from 'node:path';
import type {Conversation,Project} from './workspaces.js';
import {syncDir} from './restore-files.js';
import {markRepositoryWrite,protectRepositoryState} from './repository-rollback-fence.js';

// The Agent stays attached to <taskRoot>/workspace. Only a parked checkout
// owns a snapshot; the active values always come from the live Conversation.
const metadataFields=[
  'githubAccountId','startBranch','startSha','publishStarted','lastRemoteSha','lastRemoteAt',
  'syncError','pullRequest','gitEmailRepair','baseline','artifacts','turnSnapshot','lastChange'
] as const;
type Metadata=Pick<Conversation,typeof metadataFields[number]>;
interface Slot {
  key:string; projectId:string; branch:string; baseBranch:string; lastUsedAt:string;
  parked?:Metadata;
}
export interface TaskRepositoryState {activeKey:string;slots:Slot[]}
export interface TaskRepositoryChange {
  operation:'add'|'switch'|'branch';expectedRevision:number;
  key?:string;projectId?:string;branch?:string;
}
export interface TaskRepositoryPorts {
  ownerId:string;
  project:(id:string)=>Project;
  git:(cwd:string,args:string[],accountId?:string)=>Promise<string>;
  clone:(project:Project,branch:string,cwd:string)=>Promise<void>;
  save:()=>Promise<void>;
}

const primary='primary';
const validKey=(value:unknown):value is string=>typeof value==='string'&&
  (value===primary||/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value));
const text=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=512&&
  value.trim()===value&&!/[\x00-\x1f\x7f]/.test(value);
function rootOf(c:Conversation){
  if(!c.taskRoot||!isAbsolute(c.taskRoot)||resolve(c.taskRoot)!==c.taskRoot||
     basename(c.taskRoot)!==c.id||c.cwd!==join(c.taskRoot,'workspace')||c.workspaceKind!=='project'||!c.projectId)
    throw Error('Only a Work task with its own project directory can manage repositories');
  return c.taskRoot;
}
function parkedPath(c:Conversation,key:string){
  if(!validKey(key))throw Error('Invalid repository key');
  return join(rootOf(c),'repositories',key);
}
function stateOf(c:Conversation,ports:TaskRepositoryPorts):TaskRepositoryState{
  const state=c.repositories??{activeKey:primary,slots:[{
    key:primary,projectId:c.projectId!,branch:c.branch,baseBranch:ports.project(c.projectId!).branch,lastUsedAt:c.createdAt
  }]};
  const keys=new Set<string>();
  for(const slot of state.slots){
    if(!validKey(slot.key)||keys.has(slot.key)||!text(slot.branch)||!text(slot.baseBranch)||!text(slot.projectId)||!text(slot.lastUsedAt))
      throw Error('Invalid task repository record');
    keys.add(slot.key);
  }
  const current=state.slots.find(slot=>slot.key===state.activeKey);
  if(!keys.has(primary)||!current||current.projectId!==c.projectId||current.branch!==c.branch)
    throw Error('Active repository metadata changed');
  return state;
}
function describe(c:Conversation,state:TaskRepositoryState){
  return state.slots.map(({key,projectId,branch,baseBranch,lastUsedAt})=>{
    const active=state.activeKey===key;
    return {key,projectId,branch,baseBranch,lastUsedAt,active,cwd:active?c.cwd:parkedPath(c,key)};
  });
}

/** For Host consumers only. No repository path comes from a client request. */
export function taskRepositoryPaths(c:Conversation){
  return c.repositories?describe(c,c.repositories):[];
}

const optional=async(path:string)=>lstat(path).catch((e:NodeJS.ErrnoException)=>{
  if(e.code!=='ENOENT')throw e;
  return undefined;
});
const owned=(s:{uid:number})=>!process.getuid||s.uid===process.getuid();
async function directory(path:string){
  const info=await lstat(path);
  if(!info.isDirectory()||!owned(info)||await realpath(path)!==path)throw Error('Unsafe repository directory');
  return {dev:info.dev,ino:info.ino};
}
async function store(c:Conversation,create=false){
  const root=rootOf(c),dir=join(root,'repositories');
  const actual=await directory(root);
  if(c.rootReservation&&!same(actual,c.rootReservation))throw Error('Task directory identity changed');
  if(!await optional(dir)){
    if(!create)return;
    await mkdir(dir,{mode:0o700});
    await sync(root);
  }
  if((await directory(dir)).dev!==actual.dev)throw Error('Repository storage must share the task filesystem');
  return dir;
}
async function checkout(path:string,moving:boolean){
  const identity=await directory(path),git=join(path,'.git');
  try{await directory(git)}catch{throw Error('Repository must have an independent .git directory, not a linked worktree')}
  for(const name of ['HEAD','config','index','packed-refs']){
    const info=await optional(join(git,name));
    if(info?(!info.isFile()||!owned(info)||info.nlink!==1):name==='HEAD'||name==='config')
      throw Error('Unsafe repository metadata');
  }
  for(const name of ['refs','objects','objects/info']){
    if(await optional(join(git,name)))await directory(join(git,name));
  }
  for(const name of ['commondir','gitdir','objects/info/alternates','objects/info/http-alternates']){
    if(await optional(join(git,name)))throw Error('Shared Git storage cannot be moved');
  }
  if(moving){
    for(const name of ['index.lock','HEAD.lock','config.lock','packed-refs.lock']){
      if(await optional(join(git,name)))throw Error('Git is busy; finish the current Git operation before switching repositories');
    }
    const linked=join(git,'worktrees');
    if(await optional(linked)){
      await directory(linked);
      if((await readdir(linked)).length)throw Error('请先处理关联的 Git worktree，再切换主仓库。所有工作目录均已保留。');
    }
  }
  return identity;
}
function metadata(c:Conversation):Metadata{
  return Object.fromEntries(metadataFields.filter(key=>c[key]!==undefined).map(key=>[key,c[key]]));
}
function activate(c:Conversation,slot:Slot,values:Metadata){
  c.projectId=slot.projectId;c.branch=slot.branch;
  for(const key of metadataFields){
    delete c[key];
    if(values[key]!==undefined)Object.assign(c,{[key]:values[key]});
  }
}
// Only checkout-owned fields may change. A concurrent read receipt, queue
// acknowledgement or native binding belongs to the conversation, not the slot.
export function applyRepositorySelection(live:Conversation,draft:Conversation){
  const state=draft.repositories;
  const active=state?.slots.find(slot=>slot.key===state.activeKey);
  if(live.id!==draft.id||live.cwd!==draft.cwd||!active||active.projectId!==draft.projectId||active.branch!==draft.branch)
    throw Error('Task changed during repository publication');
  activate(live,active,metadata(draft));
  live.repositories=state;
  live.repositoryRevision=draft.repositoryRevision;
}
async function verifyOrigin(ports:TaskRepositoryPorts,project:Project,path:string,account?:string){
  if(!project.repoUrl||project.forge==='github'&&account!==project.githubAccountId)throw Error('Repository authorization changed');
  const git=(...args:string[])=>ports.git(path,args,account);
  if(resolve(await git('rev-parse','--show-toplevel'))!==path)throw Error('Unexpected Git working directory');
  const matches=(url:string)=>url===project.repoUrl||process.platform==='win32'&&isAbsolute(project.repoUrl!)&&
    isAbsolute(url)&&resolve(url)===resolve(project.repoUrl!);
  if(!matches(await git('remote','get-url','--all','origin'))||!matches(await git('remote','get-url','--push','--all','origin')))
    throw Error('Repository origin changed; verify the project before continuing');
}
/** Guard any subsequent fetch, diff or publication after a switch. The
 * project may have been rebound or the active checkout modified externally. */
export async function verifyTaskRepositoryOrigin(c:Conversation,ports:TaskRepositoryPorts){
  if(!c.repositories)return;
  const dir=await store(c);
  if(!dir||await optional(journal(dir)))throw Error('Repository switch requires recovery');
  stateOf(c,ports);
  await checkout(c.cwd,false);
  await verifyOrigin(ports,ports.project(c.projectId!),c.cwd,c.githubAccountId);
}

async function inspect(ports:TaskRepositoryPorts,c:Conversation,slot:Slot,active:boolean,moving:boolean){
  const path=active?c.cwd:parkedPath(c,slot.key),binding=active?c:slot.parked;
  if(!binding)throw Error('Missing repository metadata');
  const identity=await checkout(path,moving);
  await verifyOrigin(ports,ports.project(slot.projectId),path,binding.githubAccountId);
  const lines=(await ports.git(path,['--no-optional-locks','status','--porcelain=v2','--branch','--untracked-files=normal'],binding.githubAccountId)).split(/\r?\n/);
  const head=lines.find(line=>line.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
  const branch=lines.find(line=>line.startsWith('# branch.head '))?.slice('# branch.head '.length);
  if(!head||!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head)||!branch)throw Error('Invalid Git checkout');
  const dirty=lines.some(line=>line&&!line.startsWith('# '));
  let state='unknown';
  if(branch!==slot.branch)state='branch_mismatch';
  else if(lines.includes('# branch.upstream origin/'+branch)){
    const ab=lines.find(line=>line.startsWith('# branch.ab '))?.match(/^# branch\.ab \+(\d+) -(\d+)$/);
    if(ab)state=Number(ab[1])?(Number(ab[2])?'diverged':'ahead'):(Number(ab[2])?'behind':'synced');
  }else if(!binding.lastRemoteSha)state='unpublished';
  else if(head===binding.lastRemoteSha)state='synced';
  if(moving&&state==='branch_mismatch')throw Error('Checkout is not on its assigned task branch');
  return {identity,dirty,state,head};
}
export async function listTaskRepositories(c:Conversation,ports:TaskRepositoryPorts){
  await store(c);
  const state=stateOf(c,ports),items=[];
  for(const item of describe(c,state)){
    const slot=state.slots.find(s=>s.key===item.key)!;
    try{
      const {dirty,state:status,head}=await inspect(ports,c,slot,item.active,false);
      items.push({...item,dirty,state:status,head});
    }catch{items.push({...item,dirty:true,state:'unknown'});}
  }
  items.sort((a,b)=>Number(b.active)-Number(a.active)||b.lastUsedAt.localeCompare(a.lastUsedAt));
  return {revision:c.repositoryRevision??0,activeKey:state.activeKey,items};
}

// The durable registry is the commit point. Between the two renames and the
// registry save, either checkout can be identified by its directory inode.
// No filename or path stored in this journal is used as a destination.
interface Identity {dev:number;ino:number}
interface Switch {
  task:string;revision:number;fromKey:string;toKey:string;
  from:Identity;to:Identity;
}
const same=(a:Identity|undefined,b:Identity|undefined)=>!!a&&!!b&&a.dev===b.dev&&a.ino===b.ino;
const sync=async(path:string)=>{if(process.platform!=='win32')await syncDir(path)};
const journal=(dir:string)=>join(dir,'.switch.json');
async function intent(dir:string,record:Switch){
  const path=join(dir,'.switch-'+randomUUID()),file=await open(path,'wx',0o600);
  try{await file.writeFile(JSON.stringify(record));await file.sync();}finally{await file.close();}
  if(await optional(journal(dir)))throw Error('Repository switch already in progress');
  await rename(path,journal(dir));await sync(dir);
}
async function move(from:string,to:string,expected:Identity){
  if(!same(await directory(from),expected)||await optional(to))throw Error('Checkout changed during repository switch');
  await rename(from,to);
}
async function finalize(c:Conversation,dir:string){
  await sync(rootOf(c));await sync(dir);
  await unlink(journal(dir));await sync(dir);
}

export async function recoverTaskRepositories(c:Conversation){
  await protectRepositoryState(c);
  if(!c.taskRoot||!c.projectId||c.workspaceKind!=='project'||c.workspaceRemoved||c.cleanupStarted)return;
  // Legacy, deleted and not-yet-allocated tasks have no switch log.
  if(!await optional(c.taskRoot))return;
  const dir=join(c.taskRoot,'repositories');
  // A previous release may have a user folder named repositories. An
  // unallocated task or a task with no pending intent needs no recovery.
  const existing=await optional(dir);
  if(!existing?.isDirectory())return;
  const path=journal(dir),info=await optional(path);
  if(!info)return;
  await store(c);
  if(!info.isFile()||!owned(info)||info.nlink!==1||info.size>4096)throw Error('Unsafe repository switch journal');
  const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  let record:Switch;
  try{
    if(!same(info,await file.stat()))throw Error('Repository switch journal changed');
    record=JSON.parse(await file.readFile('utf8'));
  }finally{await file.close()}
  const {task,revision,fromKey,toKey,from,to}=record;
  const current=c.repositories?.activeKey??primary,version=c.repositoryRevision??0;
  const committed=version===revision+1&&current===toKey;
  if(task!==c.id||!Number.isSafeInteger(revision)||!validKey(fromKey)||!validKey(toKey)||fromKey===toKey||
     !from||!to||same(from,to)||!committed&&(version!==revision||current!==fromKey))
    throw Error('Repository switch journal does not match the task');
  const oldPath=parkedPath(c,fromKey),newPath=parkedPath(c,toKey);
  const identity=async(path:string)=>await optional(path)?directory(path):undefined;
  const [active,oldSlot,newSlot]=await Promise.all([identity(c.cwd),identity(oldPath),identity(newPath)]);
  const before=same(active,from)&&!oldSlot&&same(newSlot,to);
  const between=!active&&same(oldSlot,from)&&same(newSlot,to);
  const after=same(active,to)&&same(oldSlot,from)&&!newSlot;
  if(committed?!after:!before&&!between&&!after)throw Error('Checkout identity changed; retained all directories for inspection');
  // A first switch can leave a durable journal before the registry has a revision.
  if(!c.repositories&&!c.repositoryRevision)await markRepositoryWrite();
  if(!committed){
    if(after)await move(c.cwd,newPath,to);
    if(after||between)await move(oldPath,c.cwd,from);
  }
  await finalize(c,dir);
}

function request(c:Conversation,input:TaskRepositoryChange,state:TaskRepositoryState,ports:TaskRepositoryPorts){
  const {operation,key,projectId,branch,expectedRevision}=input;
  if(!Number.isSafeInteger(expectedRevision)||expectedRevision!==(c.repositoryRevision??0))
    throw Error('Repository selection changed; refresh the task and try again');
  if(key!==undefined){
    const slot=state.slots.find(s=>s.key===key);
    if(operation!=='switch'||projectId!==undefined||branch!==undefined||!slot)throw Error('Invalid task repository selection');
    return {slot,project:ports.project(slot.projectId),base:slot.baseBranch};
  }
  if(operation==='branch'){
    if(projectId!==undefined||!text(branch))throw Error('Choose a remote branch for the current repository');
  }else if(!['switch','add'].includes(operation)||!text(projectId))throw Error('Choose a registered project');
  const project=ports.project(operation==='branch'?c.projectId!:projectId!),base=branch??project.branch;
  if(!project.repoUrl||!text(base)||base.startsWith('-')||base.includes('@{')||base==='HEAD'||branch===null)
    throw Error('Invalid remote project or branch');
  const slot=state.slots.find(s=>s.projectId===project.id&&s.baseBranch===base);
  return {slot,project,base};
}

// Keep existing previews out of the task's generated-artifact list. NUL
// delimiters preserve non-ASCII paths independently of Git's quotePath policy.
async function previewBaseline(cwd:string,git:(...args:string[])=>Promise<string>){
  const files=(await git('ls-files','-z')).split('\0').filter(Boolean).slice(0,5000);
  const baseline:Record<string,string>={};
  for(const name of files){
    if(!/\.(png|jpe?g|gif|webp|svg|md|pdf)$/i.test(name)||isAbsolute(name)||name.split('/').includes('..'))continue;
    const path=join(cwd,name),info=await optional(path);
    if(info?.isFile()&&await realpath(path)===path)baseline[name]=info.mtimeMs+':'+info.size;
  }
  return baseline;
}

async function prepare(c:Conversation,ports:TaskRepositoryPorts,project:Project,base:string):Promise<Slot>{
  const key=randomUUID(),path=parkedPath(c,key),branch='coffee/'+ports.ownerId+'/'+c.id+'-'+key;
  const account=project.id===c.projectId?c.githubAccountId:project.githubAccountId;
  await ports.git(c.cwd,['check-ref-format','refs/heads/'+base],c.githubAccountId);
  // The temporary clone has a private, never-published name. A failed transfer
  // may leave files or an incomplete .git directory; never adopt either.
  const dir=join(rootOf(c),'repositories'),temporary=join(dir,'.clone-'+key);
  await mkdir(temporary,{mode:0o700});
  const reserved=await directory(temporary);
  try{
    await ports.clone(project,base,temporary);
    if(!same(reserved,await checkout(temporary,true)))throw Error('Clone directory identity changed');
    await verifyOrigin(ports,project,temporary,account);
    const git=(...args:string[])=>ports.git(temporary,args,account);
    const ref='refs/remotes/origin/'+base;
    const head=await git('rev-parse','--verify',ref+'^{commit}');
    if(!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head)||await git('rev-parse','HEAD')!==head)
      throw Error('The requested remote branch could not be verified');
    await git('checkout','--no-track','-b',branch,ref);
    const slot:Slot={key,projectId:project.id,baseBranch:base,branch,lastUsedAt:new Date().toISOString(),
      parked:{githubAccountId:account,startBranch:base,startSha:head,baseline:await previewBaseline(temporary,git)}};
    if(await git('rev-parse','HEAD')!==head||await git('status','--porcelain=v1'))
      throw Error('Unexpected changes during repository checkout');
    await move(temporary,path,reserved);
    await sync(dir);
    return slot;
  }catch(error){
    // Cleanup is restricted to this call's exact, unregistered private inode
    // after a settled child exit. Preserve ambiguous or externally moved data.
    const e=error as {signal?:string;code?:string;killed?:boolean;cleanupUncertain?:boolean};
    if(!e.signal&&!e.killed&&!e.cleanupUncertain&&e.code!=='ETIMEDOUT'&&e.code!=='ABORT_ERR'){
      try{if(same(reserved,await directory(temporary)))await rm(temporary,{recursive:true})}catch{/* leave it unregistered */}
    }
    throw error;
  }
}

/** Call only while holding the task lifecycle and workspace writer leases. */
export async function changeTaskRepository(c:Conversation,input:TaskRepositoryChange,ports:TaskRepositoryPorts){
  rootOf(c);
  if(c.archived||c.workspaceRemoved||c.cleanupStarted||c.creationState!=='ready'||c.runState==='running'||
     c.forking?.status==='preparing'||c.takeover?.status==='preparing'||c.fork&&c.fork.status!=='completed')
    throw Error('Wait for an idle, ready Work task before changing repositories');
  await recoverTaskRepositories(c);
  const state=structuredClone(stateOf(c,ports)),source=state.slots.find(s=>s.key===state.activeKey)!;
  const {slot,project,base}=request(c,input,state,ports);
  const switching=input.operation!=='add';
  if(slot&&(!switching||slot.key===source.key))return listTaskRepositories(c,ports);
  await markRepositoryWrite();
  const dir=(await store(c,true))!;
  const prior=await inspect(ports,c,source,true,switching);
  const target=slot??await prepare(c,ports,project,base);
  if(!slot)state.slots.push(target);
  const revision=c.repositoryRevision,previous=c.repositories,values=metadata(c);
  if(switching){
    const next=await inspect(ports,c,target,false,true);
    // A network clone can take a while. Re-check for Git locks and linked
    // worktrees immediately before moving the original checkout.
    if(!same(prior.identity,await checkout(c.cwd,true)))throw Error('Source checkout identity changed');
    const record:Switch={task:c.id,revision:revision??0,fromKey:source.key,toKey:target.key,from:prior.identity,to:next.identity};
    if(await optional(parkedPath(c,source.key)))throw Error('Parking path is already occupied; retained both checkouts');
    await intent(dir,record);
    try{
      await move(c.cwd,parkedPath(c,source.key),record.from);
      await move(parkedPath(c,target.key),c.cwd,record.to);
      await sync(dir);await sync(rootOf(c));
    }catch(error){await recoverTaskRepositories(c);throw error;}
    source.parked=values;
    activate(c,target,target.parked!);
    delete target.parked;
    source.lastUsedAt=target.lastUsedAt=new Date().toISOString();
    state.activeKey=target.key;
  }
  c.repositories=state;c.repositoryRevision=(revision??0)+1;
  try{await ports.save();}
  catch(error){
    if(previous)c.repositories=previous;else delete c.repositories;
    if(revision===undefined)delete c.repositoryRevision;else c.repositoryRevision=revision;
    if(switching){activate(c,source,values);await recoverTaskRepositories(c);}
    throw error;
  }
  // A crash after the save is finalized from the committed registry on startup.
  if(switching)await finalize(c,dir);
  return listTaskRepositories(c,ports);
}
