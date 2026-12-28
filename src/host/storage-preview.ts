import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {sha} from './restore-files.js';
import type {Conversation,Workspaces} from './workspaces.js';

type Reason='unsettled'|'source'|'input'|'cache'|'shared'|'keep'|'duplicate'|'unknown';
type Entry={id:string;kind:string;ageDays:number;reason:Reason;files:number;allocatedBytes:number};
type Copy = {path:string; identity:string};
const identity=(s:BigIntStats)=>[s.dev,s.ino,s.uid,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join('/');
const unchanged=async(copy:Copy)=>await realpath(copy.path)===copy.path &&
  identity(await lstat(copy.path,{bigint:true}))===copy.identity;

/** Only top-level artifacts in a settled bundle can be compared. Never
 * interpret repository contents, cache names or a matching size as proof
 * of a second copy. This reader has no removal or publication operation. */
export class StoragePreview {
  private readonly entries=new Map<string,Entry>();
  private readonly retained=new Map<string,Copy>();
  private readonly duplicates:Array<{item:Entry;kept:Copy;extra:Copy}>=[];
  private readonly eligible=new Map<string,boolean>();
  private remainingBytes=32*1024*1024;
  private remainingFiles=512;
  private readonly now=Date.now();
  constructor(private store:Workspaces,private inactive:(id:string)=>boolean){}

  private async idle(id:string) {
    if (!this.inactive(id)) return false;
    // Presence of even an unreadable queue must protect the task. Do not
    // deserialize pending input, refresh it, or wake a session to inspect it.
    const root=join(this.store.root,'.coffee','input-queues');
    const directory=await lstat(root).catch(error=>error.code==='ENOENT'?undefined:null);
    if (directory===undefined) return true;
    if (!directory?.isDirectory() || await realpath(root)!==root) return false;
    return lstat(join(root,sha(id)+'.json')).then(()=>false,error=>error.code==='ENOENT');
  }

  async task(task:Conversation) {
    const settled=task.quiesced || task.runState==='idle' && task.nativeBinding?.writers==='idle' ||
      !task.runState && !task.lastRunStatus && !task.nativeBinding && !task.acceptedRequestIds?.length;
    if (task.taskRoot && task.archived && settled && task.creationState==='ready' && !task.cleanupStarted &&
        !task.recoveryReceipt && (!task.nativeBinding || task.nativeBinding.state==='bound' && task.nativeBinding.writers==='idle') &&
        !['running','interrupted'].includes(task.runState??'') && !['running','interrupted'].includes(task.lastRunStatus??'') &&
        (!task.fork || task.fork.status==='completed') && !task.forking && !task.takeover && await this.idle(task.id)) {
      this.eligible.set(task.id,true);
    }
  }

  private add(item:Entry) {
    const key=[item.id,item.kind,item.ageDays,item.reason].join('/');
    let entry=this.entries.get(key);
    if (!entry) this.entries.set(key,entry={...item,files:0,allocatedBytes:0});
    entry.files+=item.files;
    entry.allocatedBytes+=item.allocatedBytes;
  }

  async file(id:string,kind:string,root:string,name:string,path:string,info:BigIntStats,allocatedBytes:number) {
    const ageDays=[90,30,7].find(days=>Number(info.mtimeMs)<=this.now-days*86400000)??0;
    const item:Entry={id,kind,ageDays,files:1,allocatedBytes,reason:'keep'};
    if (kind==='repository'||kind==='workspace'||kind==='task') item.reason='source';
    else if (kind==='attachments') item.reason='input';
    else if (kind==='cache') item.reason='cache';
    else if (info.nlink!==1n) item.reason='shared';
    else if (!this.eligible.has(id)) item.reason='unsettled';
    else if (!/^artifacts\/[^/]+$/.test(name) || !ageDays || !info.size ||
        info.size>4194304n || Number(info.size)>this.remainingBytes || this.remainingFiles<1 || !constants.O_NOATIME) {
      item.reason='unknown';
    } else {
      this.remainingFiles--;
      this.remainingBytes-=Number(info.size);
      try {
        const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NOATIME|constants.O_NONBLOCK);
        try {
          const copy={path:join(root,name),identity:identity(info)};
          if (identity(await file.stat({bigint:true}))!==copy.identity) throw Error('Changed');
          const data=Buffer.alloc(Number(info.size));
          const {bytesRead}=await file.read(data,0,data.length,0);
          if (bytesRead!==data.length || identity(await file.stat({bigint:true}))!==copy.identity) throw Error('Changed');
          const key=id+'/'+sha(data);
          const kept=this.retained.get(key);
          if (kept) {this.duplicates.push({item,kept,extra:copy});return;}
          this.retained.set(key,copy);
        } finally {await file.close();}
      } catch {item.reason='unknown';}
    }
    this.add(item);
  }

  async finish(valid:()=>boolean) {
    for (const {item,kept,extra} of this.duplicates) {
      try {
        item.reason=valid() && await this.idle(item.id) && await unchanged(kept) && await unchanged(extra) &&
          this.inactive(item.id) ? 'duplicate' : 'unknown';
      } catch {item.reason='unknown';}
      this.add(item);
    }
    const complete=valid();
    return [...this.entries.values()].map(item=>item.reason==='duplicate' && (!complete || !this.inactive(item.id))
      ? {...item,reason:'unknown'} : item);
  }
}
