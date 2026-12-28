import {constants,type Stats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {restoreFail,syncDir} from './restore-files.js';
import type {Conversation} from './workspaces.js';

// The release manager arms a private directory for one immutable candidate.
// Only that manager decides if downgrade is safe. Host can only close the gate.
const pending=new Map<string,Promise<void>>();
const marker='used\n';
const isPrivate=(s:Stats)=>!process.getuid||(s.uid===process.getuid()&&(s.mode&0o077)===0);
const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino;
const refused=()=>restoreFail('repository_rollback_fence');

async function verifyFile(path:string,expected:string){
  const before=await lstat(path);
  if(!before.isFile()||before.nlink!==1||!isPrivate(before)||before.size!==expected.length)throw refused();
  const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    if(!same(before,await file.stat())||await file.readFile('utf8')!==expected)throw refused();
    // A previous writer may have stopped after writing but before syncing.
    if(expected===marker&&process.platform!=='win32')await file.sync();
  }finally{await file.close()}
}

async function mark(path:string){
  const dir=dirname(path),commit=basename(dirname(dir));
  if(!isAbsolute(path)||resolve(path)!==path||basename(path)!=='used'||
     basename(dir)!=='rollback'||!/^[a-f0-9]{40}$/.test(commit))throw refused();
  const before=await lstat(dir);
  if(!before.isDirectory()||!isPrivate(before)||await realpath(dir)!==dir)throw refused();
  await verifyFile(join(dir,'armed'),commit);
  const file=await open(path,'wx',0o600).catch((error:NodeJS.ErrnoException)=>{
    if(error.code!=='EEXIST')throw error;
    return undefined;
  });
  if(file){
    try{await file.writeFile(marker);await file.sync()}finally{await file.close()}
  }else await verifyFile(path,marker);
  if(process.platform!=='win32')await syncDir(dir);
  if(!same(before,await lstat(dir)))throw refused();
}

/** Never remove a partial marker or cache a successful check across operations. */
export async function markRepositoryWrite(){
  const path=process.env.PI_COFFEE_REPOSITORY_ROLLBACK_FENCE;
  if(path===undefined)return;
  const active=pending.get(path);
  if(active)return active;
  const writing=mark(path).catch(()=>{throw refused()}).finally(()=>pending.delete(path));
  pending.set(path,writing);
  await writing;
}

export async function protectRepositoryState(task:Pick<Conversation,'repositories'|'repositoryRevision'>){
  if(task.repositories||task.repositoryRevision)await markRepositoryWrite();
}
