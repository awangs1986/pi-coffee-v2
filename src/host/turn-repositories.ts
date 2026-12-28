import {createHash} from 'node:crypto';
import {constants, type Stats} from 'node:fs';
import {lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {checkedTaskRoot} from './task-storage.js';

export type ExtraRepository = {id:string; label:string; identity:string; attached?:true; displayName?:string};
type Git = (cwd:string, args:string[], options:{
  env:NodeJS.ProcessEnv; timeout:number; maxBuffer:number; input?:Buffer;
})=>Promise<{stdout:Buffer;stderr:Buffer}>;

const MAX_REPOSITORIES=3, MAX_ENTRIES=512, MAX_FILES=4096;
const MiB=1024*1024, MAX_FILE=8*MiB, MAX_TOTAL=48*MiB, MAX_INDEX=2*MiB;
const RESERVED=/^(?:attachments|artifacts|history|images|research|fork|node_modules|sessions|secrets|credentials(?:\..*)?|auth(?:\.json)?|workspace)$/i;
const safeName=(s:string)=>/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,127}$/u.test(s)&&!RESERVED.test(s);
const digest=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const repositoryId=(identity:string)=>'repo-'+identity.slice(0,24);
function requireSafe(value:unknown):asserts value {
  if(!value)throw Error('Additional repository unavailable');
}
// Stores are request-scoped. Keep only a bounded set of opaque checkout
// identities, never paths or file contents, between live Diff polls.
const overBudget=new Map<string,{until:number;activity:number}>();
class SnapshotLimit extends Error {
  constructor(){super('Additional repository exceeds snapshot budget');}
}
function limit(value:boolean){if(!value)throw new SnapshotLimit();}
function missing(error:unknown){return (error as NodeJS.ErrnoException).code==='ENOENT';}
async function metadata(path:string){
  try{return await lstat(path);}catch(error){if(!missing(error))throw error;}
}
function owned(stat:Stats) {
  return !process.getuid || stat.uid===process.getuid();
}
async function directoryInfo(path:string){
  const stat=await lstat(path);
  requireSafe(stat.isDirectory() && owned(stat) && await realpath(path)===path);
  return stat;
}
// Validate the nearest existing ancestor before creation. Recursive mkdir would
// otherwise follow an existing symlink and create a directory outside the store.
async function createPrivateRoot(path:string){
  if(!await metadata(path)){
    const parent=dirname(path);
    if(!await metadata(parent))await createPrivateRoot(parent);
    await checkedTaskRoot(parent);
    try{await mkdir(path,{mode:0o700});}
    catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  }
  requireSafe(!((await directoryInfo(path)).mode&0o077));
}
async function readControl(path:string,limit=4096){
  const stat=await lstat(path);
  requireSafe(stat.isFile() && owned(stat) && stat.nlink===1 && stat.size<=limit && await realpath(path)===path);
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const actual=await file.stat();
    requireSafe(actual.ino===stat.ino && actual.dev===stat.dev && actual.isFile());
    const data=Buffer.alloc(stat.size+1);
    let length=0;
    while(length<data.length){
      const {bytesRead}=await file.read(data,length,data.length-length);
      if(!bytesRead)break;
      length+=bytesRead;
    }
    requireSafe(length===stat.size);
    return data.subarray(0,length);
  } finally {await file.close();}
}
async function pointer(path:string){
  const line=(await readControl(path)).toString('utf8').trimEnd();
  requireSafe(line && ![...line].some(ch=>ch.charCodeAt(0)<32));
  return line;
}

// A gitfile must point to a *reciprocal* linked worktree inside this task.
// Never follow an arbitrary gitdir, including another task owned by the same uid.
async function inspect(root:string,label:string){
  requireSafe(safeName(label));
  const cwd=join(root,label),marker=join(cwd,'.git');
  const checkout=await directoryInfo(cwd);
  const entry=await lstat(marker);
  let gitdir=marker, common=marker;
  if(entry.isFile()){
    const line=await pointer(marker);
    requireSafe(line.startsWith('gitdir: '));
    gitdir=resolve(cwd,line.slice(8));
    const parts=relative(root,gitdir).split(sep);
    requireSafe(parts.length===4 && (safeName(parts[0])||parts[0]==='workspace') &&
      parts[1]==='.git' && parts[2]==='worktrees' && parts[3].length>0);
    common=join(root,parts[0],'.git');
    await directoryInfo(gitdir);
    requireSafe(resolve(gitdir,await pointer(join(gitdir,'commondir')))===common &&
      resolve(gitdir,await pointer(join(gitdir,'gitdir')))===marker);
  } else requireSafe(entry.isDirectory());
  const shared=await directoryInfo(common);
  requireSafe(!await metadata(join(common,'commondir')));
  await directoryInfo(join(common,'objects'));
  const head=await lstat(join(gitdir,'HEAD'));
  const index=await metadata(join(gitdir,'index'));
  requireSafe(head.isFile() && (!index||index.isFile()));
  const identity=digest([cwd,checkout.dev,checkout.ino,marker,entry.ino,gitdir,shared.dev,shared.ino]);
  const repo:ExtraRepository={id:repositoryId(identity),label,identity};
  return {repo,cwd,common,gitdir,index,activity:Math.max(checkout.mtimeMs,head.mtimeMs,index?.mtimeMs??0)};
}

/** Only the Host's validated per-task directory is a discovery boundary. */
export interface AttachedRepository {key:string;label:string}
export async function discoverTurnRepositories(taskRoot:string,attached:AttachedRepository[]=[]):Promise<{repositories:ExtraRepository[];limited:boolean}>{
  const root=await checkedTaskRoot(taskRoot);
  const candidates:Awaited<ReturnType<typeof inspect>>[]=[];
  let visited=0,limited=false;
  // Registered companions have priority. Only Host-owned slot keys can name
  // a checkout in the nested directory. Display labels are never used as paths.
  if(attached.length){
    const nested=join(root,'repositories');
    try{
      await directoryInfo(nested);
      for(const {key,label} of attached){
        try{
          const candidate=await inspect(nested,key);
          candidate.repo={...candidate.repo,attached:true,displayName:label};
          candidates.push(candidate);
        }catch{limited=true;}
      }
    }catch{limited=true;}
  }
  for await(const child of await opendir(root)){
    if(++visited>MAX_ENTRIES){limited=true;break;}
    if(!child.isDirectory()||!safeName(child.name)||(attached.length&&child.name==='repositories'))continue;
    try {
      if(await metadata(join(root,child.name,'.git')))candidates.push(await inspect(root,child.name));
    } catch {limited=true;}
  }
  candidates.sort((a,b)=>Number(!!b.repo.attached)-Number(!!a.repo.attached)||b.activity-a.activity||a.repo.label.localeCompare(b.repo.label));
  return {repositories:candidates.slice(0,MAX_REPOSITORIES).map(c=>c.repo),limited:limited||candidates.length>MAX_REPOSITORIES};
}

// These commands never run in the candidate repository or use its config,
// hooks, filters, object database or credentials.
function environment(cwd:string):NodeJS.ProcessEnv{
  return {
    PATH:process.platform==='win32'?process.env.PATH:'/usr/bin:/bin', HOME:cwd, LANG:'C.UTF-8',
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_ATTR_NOSYSTEM:'1',
    GIT_TERMINAL_PROMPT:'0', GIT_LITERAL_PATHSPECS:'1', GIT_CEILING_DIRECTORIES:dirname(cwd)
  };
}

export class TurnRepositoryStore {
  constructor(private root:string,private git:Git,private displayPath:(path:string)=>boolean){}

  private path(repo:ExtraRepository){
    requireSafe(safeName(repo.label) && /^[a-f0-9]{64}$/.test(repo.identity) && repo.id===repositoryId(repo.identity));
    return join(this.root,repo.id);
  }

  /** Frozen changes remain readable after the source is renamed or removed. */
  async directory(repo:ExtraRepository):Promise<string>{
    const cwd=this.path(repo);
    for(const path of [this.root,cwd,join(cwd,'.git'),join(cwd,'.git','objects')]){
      const stat=await directoryInfo(path);
      if(path===cwd||path===this.root)requireSafe(!(stat.mode&0o077));
    }
    return cwd;
  }

  private async prepare(repo:ExtraRepository){
    const path=this.path(repo);
    if(!await metadata(path)){
      await createPrivateRoot(this.root);
      const temp=await mkdtemp(join(this.root,'.init-'));
      try {
        await this.git(temp,['init','--quiet','--template='],{env:environment(temp),timeout:5000,maxBuffer:65536});
        try{await rename(temp,path);}catch(e){if(!['ENOTEMPTY','EEXIST'].includes((e as NodeJS.ErrnoException).code??''))throw e;}
      } finally {await rm(temp,{recursive:true,force:true});}
    }
    return this.directory(repo);
  }

  async snapshot(taskRoot:string,repo:ExtraRepository):Promise<string>{
    const base=await checkedTaskRoot(taskRoot);
    const root=repo.attached?await checkedTaskRoot(join(base,'repositories')):base;
    const source=await inspect(root,repo.label);
    requireSafe(source.repo.identity===repo.identity);
    const cooldown=overBudget.get(repo.identity);
    if(cooldown && cooldown.activity===source.activity && Date.now()<cooldown.until)throw new SnapshotLimit();
    overBudget.delete(repo.identity);
    const cwd=await this.prepare(repo);
    const temp=await mkdtemp(join(cwd,'.git','snapshot-'));
    try {
      const env={...environment(cwd),GIT_DIR:join(cwd,'.git'),GIT_WORK_TREE:source.cwd,GIT_INDEX_FILE:join(temp,'index')};
      const run=(args:string[],input?:Buffer)=>this.git(cwd,args,{env,input,timeout:8000,maxBuffer:MiB});
      // A tracked file stays visible when an ignore rule starts matching it.
      // Use the worktree's own index copy ONLY to enumerate paths. Never
      // import its object IDs, index flags or staged content into the review.
      const listingIndex=join(temp,'listing');
      if(source.index){
        limit(source.index.size<=MAX_INDEX);
        const copy=await readControl(join(source.gitdir,'index'),MAX_INDEX);
        await writeFile(listingIndex,copy,{flag:'wx',mode:0o400});
      }
      const list=['ls-files','--cached','--others','--exclude-standard','--full-name','-z'];
      const exclude=join(source.common,'info','exclude');
      if(await metadata(dirname(exclude)))await directoryInfo(dirname(exclude));
      if(await metadata(exclude)){
        const local=join(temp,'exclude');
        await writeFile(local,await readControl(exclude,64*1024),{flag:'wx',mode:0o600});
        list.push('--exclude-from='+local);
      }
      const {stdout}=await this.git(cwd,list,{
        env:{...env,GIT_INDEX_FILE:listingIndex,GIT_OPTIONAL_LOCKS:'0'},timeout:8000,maxBuffer:MiB
      });
      const names=new Set(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(stdout).split('\0').filter(Boolean));
      limit(names.size<=MAX_FILES);
      const files:string[]=[];
      let total=0;
      for(const name of names){
        if(!this.displayPath(name) || name.includes('\\') || name.endsWith('/') ||
          /(^|\/)(?:\.codex|\.gnupg|\.config|\.secrets?|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|pfx|key)$/i.test(name))continue;
        const path=join(source.cwd,name);
        requireSafe(path.startsWith(source.cwd+sep));
        // Deleted tracked files (including a directory replaced by a file)
        // are absent from this tree. A gitlink directory is not a file.
        const stat=await metadata(path).catch(error=>{
          if((error as NodeJS.ErrnoException).code!=='ENOTDIR')throw error;
          return undefined;
        });
        if(!stat?.isFile() || stat.nlink!==1 || !owned(stat))continue;
        total+=stat.size;
        limit(stat.size<=MAX_FILE && total<=MAX_TOTAL);
        requireSafe(await realpath(path)===path);
        files.push(name);
      }
      // A fresh index handles deletions without touching the real checkout.
      // Git's content-addressed objects are shared by every snapshot of this repository.
      if(files.length)await run(['update-index','--add','-z','--stdin'],Buffer.from(files.join('\0')+'\0'));
      const tree=(await run(['write-tree'])).stdout.toString().trim();
      requireSafe(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(tree) && (await inspect(root,repo.label)).repo.identity===repo.identity);
      return tree;
    } catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(error instanceof SnapshotLimit || code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || code==='ETIMEDOUT'){
        if(overBudget.size>=128)overBudget.delete(overBudget.keys().next().value!);
        overBudget.set(repo.identity,{until:Date.now()+20_000,activity:source.activity});
      }
      throw error;
    } finally {await rm(temp,{recursive:true,force:true});}
  }
}
