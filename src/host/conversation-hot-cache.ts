import {createHmac,randomBytes} from 'node:crypto';
import {hotMemoryPressure,type HotPressure} from './hot-cache-pressure.js';
import {projectPreview,advancePreview,type HotPage,type Mode,type Preview,type Source} from './hot-preview-projection.js';
import type {Conversation} from './workspaces.js';
import type {ConversationMeta,HotIndexCache} from './conversation-index.js';

export type HotCacheMode='off'|'preview'|'indexed';
export function hotCacheMode(value:unknown):HotCacheMode{
  return value==='preview'||value==='indexed'?value:'off';
}
interface Options {
  now?:()=>number;
  timer?:boolean;
  maxBytes?:number;
  maxTasks?:number;
  accountBytes?:number;
  accountTasks?:number;
  taskBytes?:number;
}
const KiB=1024,MiB=1024*KiB,minute=60_000;
const modes:Mode[]=['compact','detailed'];
interface Window {
  preview?:Preview;
  indexed?:Buffer;
  indexedAt?:number;
  read?:symbol;
  minimum?:{epoch:string;revision:string};
}
interface Account {tasks:Map<string,Task>;bytes:number}
interface Task {
  account:Account;
  id:string;
  viewKey:string;
  generation:symbol;
  compact:Window;
  detailed:Window;
  visited:number;
  hot:boolean;
  bytes:number;
}
interface ReadLease { id:string;mode:Mode;generation:symbol;read:symbol;viewKey:string }
type Removal='evicted'|'invalidated'|'expired';
const taskBase=(id:string)=>1536+Buffer.byteLength(id)*2;
const charged=(window:Window)=>(window.preview?.weight??0)+(window.indexed?window.indexed.length+128:0);
const weight=(task:Task)=>taskBase(task.id)+charged(task.compact)+charged(task.detailed);

/** One instance on the Host, shared across its authenticated account slots.
 * Only bounded display data can pass in; no API here can call an adapter. */
export class ConversationHotCache {
  private readonly tasks=new Set<Task>();
  private accounts=0;
  private bytes=0;
  private protectedBytes=0;
  private closed=false;
  private pressure:'normal'|'high'|'critical'='normal';
  private elevated=0;
  private recoveredAt?:number;
  private readonly max:number;
  private limit:number;
  private sampling=false;
  private timer?:ReturnType<typeof setInterval>;
  private lastSweep=0;
  readonly now:()=>number;
  readonly counts={hits:0,misses:0,rejected:0,published:0,evicted:0,expired:0,invalidated:0,reused:0,built:0,
    incremental:0,indexHits:0,nativeHits:0};
  constructor(readonly mode:Exclude<HotCacheMode,'off'>,private readonly options:Options={}){
    this.max=options.maxBytes??256*MiB;
    this.limit=options.timer===false?this.max:Math.min(this.max,32*MiB);
    this.now=options.now??(()=>performance.now());
  }

  scope(){
    if(!this.closed&&this.options.timer!==false&&!this.timer){
      this.timer=setInterval(()=>{
        if(this.now()-this.lastSweep>=30_000)this.sweep();
        void this.sample();
      },5000);
      this.timer.unref();
      void this.sample();
    }
    return new HotPreviewScope(this);
  }
  stats(){
    return {mode:this.mode,...this.counts,tasks:this.tasks.size,bytes:this.bytes,limit:this.limit,pressure:this.pressure};
  }
  private async sample(){
    if(this.sampling||this.closed)return;
    this.sampling=true;
    try {this.observe(await hotMemoryPressure());}
    catch {this.observe({incomplete:true});}
    finally {this.sampling=false;}
  }
  observe({used,available,ceiling,incomplete}:HotPressure){
    if(this.closed)return;
    const known=used!==undefined&&available!==undefined&&Number.isFinite(used)&&Number.isFinite(available);
    const safe=known&&!incomplete;
    this.limit=Math.min(this.max,Math.max(0,Math.floor(ceiling??this.max)),safe?this.max:32*MiB);
    if((used??0)>=0.9||(available??1)<0.08){
      this.pressure='critical';
      this.recoveredAt=undefined;
    }else if((used??0)>0.8||(available??1)<0.15){
      if(++this.elevated>=2&&this.pressure==='normal')this.pressure='high';
      this.recoveredAt=undefined;
    }else{
      this.elevated=0;
      if(safe&&used<0.7&&available>0.2){
        this.recoveredAt??=this.now();
        if(this.now()-this.recoveredAt>=30_000)this.pressure='normal';
      }else this.recoveredAt=undefined;
    }
    const budget=this.pressure==='critical'?0:this.pressure==='high'?this.limit/2:this.limit;
    if(this.bytes>budget)this.trimTo(budget);
  }
  private trimTo(limit:number){
    // One cold-to-hot traversal, including emergency reclamation. No sort or
    // scan of native history, no per-task timers, no repeated full sweeps.
    for(const hot of [false,true]){
      for(const task of this.tasks){
        if(this.bytes<=limit)return;
        if(task.hot===hot)this.remove(task,'evicted');
      }
    }
  }
  private addBytes(task:Task,change:number){
    task.bytes+=change;
    task.account.bytes+=change;
    this.bytes+=change;
    if(task.hot)this.protectedBytes+=change;
  }
  private remove(task:Task,reason:Removal){
    if(!this.tasks.delete(task))return;
    task.account.tasks.delete(task.id);
    if(!task.account.tasks.size)this.accounts--;
    this.addBytes(task,-task.bytes);
    task.compact={};task.detailed={};
    this.counts[reason]++;
  }
  clear(account:Account){
    for(const task of account.tasks.values())this.remove(task,'invalidated');
  }
  close(){
    this.closed=true;
    clearInterval(this.timer);
    for(const task of this.tasks)this.remove(task,'invalidated');
  }
  sweep(){
    this.lastSweep=this.now();
    for(const task of this.tasks)this.find(task.account,task.id);
  }
  find(account:Account,id:string){
    const task=account.tasks.get(id);
    if(!task||this.closed)return;
    const now=this.now();
    if(now-task.visited>=(task.hot?30:5)*minute){
      this.remove(task,'expired');return;
    }
    for(const mode of modes){
      const window=task[mode];
      const expired=window.preview&&now-window.preview.created>=60*minute;
      const expiredIndex=window.indexedAt!==undefined&&now-window.indexedAt>=60*minute;
      if(expired||expiredIndex){
        if(expired)delete window.preview;
        if(expiredIndex){delete window.indexed;delete window.indexedAt;}
        this.addBytes(task,weight(task)-task.bytes);
        this.counts.expired++;
      }
    }
    return task;
  }
  private victim(owner?:Account,except?:Task){
    let cold:Task|undefined,warm:Task|undefined;
    const fairBytes=this.limit/Math.max(1,this.accounts);
    for(const task of owner?owner.tasks.values():this.tasks){
      if(task===except)continue;
      if(task.hot){warm??=task;continue;}
      if(owner||task.account.bytes>fairBytes)return task;
      cold??=task;
    }
    return cold??warm;
  }
  private allow(account:Account,size:number,current?:Task){
    const accountLimit=Math.min(this.options.accountBytes??32*MiB,this.limit);
    if(this.closed||this.pressure!=='normal'||size>Math.min(accountLimit,this.options.taskBytes??512*KiB))return false;
    const delta=size-(current?.bytes??0);
    const count=current?0:1;
    while(account.tasks.size+count>(this.options.accountTasks??128)||account.bytes+delta>accountLimit){
      const victim=this.victim(account,current);
      if(!victim)return false;
      this.remove(victim,'evicted');
    }
    while(this.tasks.size+count>(this.options.maxTasks??2048)||this.bytes+delta>this.limit){
      const victim=this.victim(undefined,current);
      if(!victim)return false;
      this.remove(victim,'evicted');
    }
    return true;
  }
  private demote(){
    if(this.protectedBytes<=this.limit*0.75)return;
    for(const prior of this.tasks){
      if(prior.hot){prior.hot=false;this.protectedBytes-=prior.bytes;}
      if(this.protectedBytes<=this.limit*0.75)break;
    }
  }
  begin(account:Account,id:string,mode:Mode,viewKey:string):ReadLease|undefined {
    if(this.closed||this.pressure!=='normal'||!id||id.length>256)return;
    let task=this.find(account,id);
    if(task&&task.viewKey!==viewKey){
      this.remove(task,'invalidated');task=undefined;
    }
    const now=this.now();
    if(!task){
      if(!this.allow(account,taskBase(id))){this.counts.rejected++;return;}
      if(!account.tasks.size)this.accounts++;
      task={id,viewKey,generation:Symbol(),account,compact:{},detailed:{},visited:now,hot:false,bytes:0};
      this.addBytes(task,taskBase(id));
    }else{
      // A viewport open is the only heat signal. HTTP preview, metadata,
      // background audits and repeated simultaneous readers never promote.
      if(!task.hot&&now-task.visited>=1000&&(task.compact.preview||task.detailed.preview)){
        task.hot=true;this.protectedBytes+=task.bytes;
      }
      this.tasks.delete(task);account.tasks.delete(id);
      task.visited=now;
    }
    this.tasks.add(task);account.tasks.set(id,task);
    this.demote();
    task[mode].minimum=undefined;
    const read=task[mode].read=Symbol();
    return {id,viewKey,mode,read,generation:task.generation};
  }
  update(task:Task,mode:Mode,next:Window){
    if(!this.tasks.has(task))return false;
    const prior=task[mode];
    const size=task.bytes-charged(prior)+charged(next);
    if(size>task.bytes&&!this.allow(task.account,size,task)){
      this.counts.rejected++;return false;
    }
    task[mode]=next;
    this.addBytes(task,size-task.bytes);this.demote();
    return true;
  }
  invalidate(task:Task,hard:boolean){
    if(hard){this.remove(task,'invalidated');return;}
    for(const mode of modes)if(task[mode].indexed)this.update(task,mode,{...task[mode],indexed:undefined,indexedAt:undefined});
  }
  get admitting(){return !this.closed&&this.pressure==='normal';}
}

/** A per-account capability. Neither the request nor the native adapter
 * supplies an account ID. Only this slot can see its corresponding map. */
export class HotPreviewScope implements HotIndexCache {
  private readonly account:Account={tasks:new Map(),bytes:0};
  private readonly secret=randomBytes(32);
  readonly enabled:boolean;
  constructor(private readonly cache:ConversationHotCache){this.enabled=cache.mode==='indexed';}
  viewKey(task:Conversation|undefined){
    if(!task||task.archived||task.workspaceRemoved||task.cleanupStarted||task.takeover?.status==='preparing'||
        task.forking?.status==='preparing'||task.fork&&task.fork.status!=='completed'||
        task.engine==='codex'&&(!task.nativeBinding?.id||task.nativeBinding.state!=='bound')||
        task.creationState&&task.creationState!=='ready'||task.engine&&task.engine!=='pi'&&task.engine!=='codex')return;
    return createHmac('sha256',this.secret).update(JSON.stringify([1,task.id,task.createdAt,task.engine??'pi',
      task.nativeBinding?.id,task.nativeBinding?.requestedId,task.nativeBinding?.state,task.recoveryReceipt?.operationId,
      task.contextReset?.id,task.takeover?.id,task.takeover?.status,task.preparationId,task.repositoryRevision])).digest('hex');
  }
  clear(){this.cache.clear(this.account);}
  begin(id:string,mode:Mode,key:string|undefined){
    if(key)return this.cache.begin(this.account,id,mode,key);
  }
  reject(lease:ReadLease){
    const task=this.cache.find(this.account,lease.id);
    if(task&&task.generation===lease.generation&&task[lease.mode].read===lease.read)this.cache.invalidate(task,true);
  }
  publish(lease:ReadLease|undefined,key:string|undefined,page:HotPage,source:Source){
    if(!lease||lease.viewKey!==key||!this.cache.admitting)return;
    const task=this.cache.find(this.account,lease.id);
    if(!task||task.generation!==lease.generation||task[lease.mode].read!==lease.read)return;
    const mode=lease.mode;
    const minimum=task[mode].minimum;
    task[mode].read=undefined;
    task[mode].minimum=undefined;
    try{
      if(minimum&&(source!=='index'||page.bindingEpoch!==minimum.epoch||
          !page.headRevision||!/^\d{1,20}$/.test(page.headRevision)||BigInt(page.headRevision)<BigInt(minimum.revision)))return;
      const preview=projectPreview(page,source,this.cache.now());
      const next={...task[mode],preview};
      if(!this.cache.update(task,mode,next)&&!this.cache.update(task,mode,{preview})){
        this.cache.update(task,mode,{});
        return;
      }
      if(preview)this.cache.counts.published++;
    }catch{this.cache.invalidate(task,true);}
  }
  preview(id:string,mode:Mode,key:string){
    const task=this.cache.find(this.account,id);
    if(task&&task.viewKey!==key)this.cache.invalidate(task,true);
    const page=task?.viewKey===key?task[mode].preview:undefined;
    if(!page){this.cache.counts.misses++;return;}
    this.cache.counts.hits++;
    if(page.source==='index')this.cache.counts.indexHits++;else this.cache.counts.nativeHits++;
    return {hit:true,conversationId:id,viewKey:key,displayMode:mode,projection:1,coverage:'preview',
      source:page.source,truncated:page.truncated,indexHint:page.indexHint,
      entries:page.entries.map(({kind,text})=>({kind,text:text.toString('utf8')}))};
  }
  generation(id:string){return this.cache.find(this.account,id)?.generation;}
  get(id:string,mode:Mode){return this.cache.find(this.account,id)?.[mode].indexed;}
  set(id:string,mode:Mode,value:Buffer){
    if(!this.enabled||!this.cache.admitting||!value.length||value.length>80*KiB)return;
    const task=this.cache.find(this.account,id);
    if(task){
      const indexed=Buffer.alloc(value.length);
      value.copy(indexed);
      this.cache.update(task,mode,{...task[mode],indexed,indexedAt:this.cache.now()});
    }
  }
  invalidate(id:string,hard:boolean){
    const task=this.cache.find(this.account,id);
    if(task)this.cache.invalidate(task,hard);
  }
  built(){this.cache.counts.built++;}
  reused(){this.cache.counts.reused++;}
  commit(id:string,meta:ConversationMeta,operations:unknown[]){
    const task=this.cache.find(this.account,id);
    if(!task||!operations.length)return;
    for(const mode of modes){
      // A replacement racing the first fill sets a floor for the in-flight
      // read. Only a proven new-enough indexed projection may still publish.
      if(task[mode].read&&operations.some(op=>(op as {type?:unknown})?.type==='replaceText')){
        task[mode].minimum={epoch:meta.bindingEpoch,revision:meta.headRevision};
      }
      const prior=task[mode].preview;
      if(!prior)continue;
      try{
        const preview=this.cache.admitting?advancePreview(prior,meta,operations):undefined;
        if(preview===prior)continue;
        if(!preview||!this.cache.update(task,mode,{...task[mode],preview}))this.cache.update(task,mode,{});
        else this.cache.counts.incremental++;
      }catch{this.cache.update(task,mode,{});}
    }
  }
}
