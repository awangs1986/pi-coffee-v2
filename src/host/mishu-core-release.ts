import type {MishuPlugin} from './mishu-roster.js';

// Only the pure policy implementation is swappable. All account state,
// command receipts, grants, and the native Pi entry stay with their owners.
export class MishuCoreSlot {
  private current:MishuPlugin;
  private generation=0;
  readonly plugin:MishuPlugin;
  constructor(readonly baseline:MishuPlugin){
    this.current=baseline;
    const slot=this;
    const core=new Proxy({} as MishuPlugin['core'],{
      get:(_,key)=>Reflect.get(slot.current.core,key),
      has:(_,key)=>Reflect.has(slot.current.core,key),
      set:()=>false,
    });
    this.plugin=Object.freeze({root:baseline.root,core,get version(){return slot.current.version;}});
  }
  status(){return {version:this.current.version,generation:this.generation};}
  select(candidate:MishuPlugin,expected:number,idle:boolean){
    if(!idle||expected!==this.generation||candidate.core.MISHU_HOST_API_VERSION!==1||
       !candidate.version||candidate.version===this.current.version)throw Error('MISHU core not switchable');
    this.current=candidate;
    this.generation++;
    return this.status();
  }
}
