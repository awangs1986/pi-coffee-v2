// A prompt owns a start snapshot. Only a visible change advances the retained
// pair. Metadata here is serializable; no browser-supplied path becomes a cwd.
import {discoverTurnRepositories,type ExtraRepository,type AttachedRepository,type TurnRepositoryStore} from './turn-repositories.js';

interface Tree {tree:string;head?:string}
export interface TurnSnapshot {
  tree?:string; head?:string; startedAt:string; requestId?:string; error?:string;
  phase?:'open'|'closed'|'lost'; extras?:Array<ExtraRepository & Tree>; limited?:boolean;
}
export interface ReviewRange {
  repo?:ExtraRepository; base:string; target:string; files:number;
}
export interface LastChange {
  startedAt:string; endedAt:string; ranges:ReviewRange[]; limited?:boolean; legacy?:boolean;
}
interface Task {
  cwd:string; turnSnapshot?:TurnSnapshot; lastChange?:LastChange; runState?:string;
}
interface Options {
  store?:TurnRepositoryStore;
  taskRoot?:string;
  attached?:AttachedRepository[];
  snapshot:()=>Promise<Tree>;
  count:(cwd:string,base:string,target:string)=>Promise<number>;
}
export const rangeId=(range:ReviewRange)=>range.repo?.id??'workspace';
const repositoriesNotice='部分目录未纳入。仅跟踪主工作区和本轮开始时最多 3 个近期活跃的附加仓库。';
export type TurnSelection={ranges:ReviewRange[];source:'current'|'last'|'legacy';running:boolean;startedAt:string;notice?:string};

export class TurnReview {
  constructor(private task:Task,private options:Options){}
  async begin(requestId?:string):Promise<TurnSnapshot>{
    const snapshot:TurnSnapshot={phase:'open',startedAt:new Date().toISOString(),...(requestId?{requestId}:{})};
    const {taskRoot,store}=this.options;
    const main=this.options.snapshot().then(tree=>Object.assign(snapshot,tree),error=>{
      snapshot.error=(error instanceof Error?error.message:'Snapshot failed').slice(0,300);
    });
    if(taskRoot && store){
      try{
        const {repositories,limited}=await discoverTurnRepositories(taskRoot,this.options.attached);
        const captures=await Promise.allSettled(repositories.map(async repo=>({...repo,tree:await store.snapshot(taskRoot,repo)})));
        if(limited||captures.some(r=>r.status==='rejected'))snapshot.limited=true;
        const extras=captures.flatMap(r=>r.status==='fulfilled'?[r.value]:[]);
        if(extras.length)snapshot.extras=extras;
      }catch{snapshot.limited=true;}
    }
    await main;
    return snapshot;
  }

  async directory(range:ReviewRange){
    if(!range.repo)return this.task.cwd;
    if(!this.options.store)throw Error('Review repository unavailable; refresh the Diff');
    return this.options.store.directory(range.repo);
  }

  private async measure(start:TurnSnapshot) {
    const {store,taskRoot}=this.options;
    const reads:Promise<ReviewRange>[]=[];
    const measure=async(base:string,read:Promise<Tree>,repo?:ExtraRepository):Promise<ReviewRange>=>{
      const {tree:target}=await read;
      const range={base,target,files:0,...(repo?{repo}:{})};
      if(base!==target)range.files=await this.options.count(await this.directory(range),base,target);
      return range;
    };
    if(start.tree)reads.push(measure(start.tree,this.options.snapshot()));
    if(store && taskRoot)for(const {tree,...repo} of start.extras??[]){
      reads.push(measure(tree,store.snapshot(taskRoot,repo).then(tree=>({tree})),repo));
    }
    const results=await Promise.allSettled(reads);
    const ranges=results.flatMap(r=>r.status==='fulfilled'&&r.value.files>0?[r.value]:[]);
    const failed=!!start.error||results.some(r=>r.status==='rejected')||(!store&&!!start.extras?.length);
    return {ranges,failed};
  }

  // Must run under the same per-task lock as begin, before the next queued
  // prompt is released. A completion notification can be repeated.
  async finish(){
    const start=this.task.turnSnapshot;
    if(!start || start.phase==='closed'||start.phase==='lost')return;
    const {ranges,failed}=await this.measure(start);
    if(ranges.length){
      this.task.lastChange={startedAt:start.startedAt,endedAt:new Date().toISOString(),ranges,
        ...(start.limited||failed?{limited:true}:{}),...(!start.phase?{legacy:true}:{})};
    }
    start.phase=failed?'lost':'closed';
  }

  async select():Promise<TurnSelection>{
    const {turnSnapshot:start,lastChange:last}=this.task;
    const running=this.task.runState==='running';
    let limited=!!start?.limited, failed=start?.phase==='lost';
    if(start && (!start.phase || start.phase==='open')){
      const now=await this.measure(start);
      failed=now.failed;
      if(now.ranges.length){
        return {ranges:now.ranges,startedAt:start.startedAt,running,source:start.phase?'current':'legacy',
          ...(failed?{notice:'部分快照不可用，仅显示已核实的文件。'}:limited?{notice:repositoriesNotice}:{})};
      }
    }
    limited ||= !!last?.limited;
    if(last?.ranges.length){
      return {ranges:last.ranges,source:last.legacy?'legacy':'last',running,startedAt:last.startedAt,
        ...(failed?{notice:'本轮快照不完整，显示上次已记录的改动。'}:limited?{notice:repositoriesNotice}:{})};
    }
    if(failed||start?.error)throw Error('Last-turn snapshot unavailable: '+(start?.error??'incomplete turn snapshot'));
    if(!start?.tree)throw Error('No turn recorded yet; send a message first');
    return {ranges:[{base:start.tree,target:start.tree,files:0}],source:'current',running,startedAt:start.startedAt,
      ...(limited?{notice:repositoriesNotice}:{})};
  }
}
