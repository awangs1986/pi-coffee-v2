import {isDeepStrictEqual} from 'node:util';
import {releaseVersion} from '../../shared/release.js';
import type {ManagedProvider,WithdrawalListener} from '../desktop-authority.js';
import type {DesktopBinding,DesktopSession} from '../desktop-provider.js';
import type {ReceiptScope} from '../desktop-journal.js';
import {ReleasePool,type ToolIdentity} from './releases.js';
import {ReleaseRefs} from './release-refs.js';

export interface DesktopSource extends ToolIdentity {
 readonly assets:string;
 readonly coexist:boolean;
 load():Promise<ManagedProvider>;
}
export interface DesktopLease {
 identity:ToolIdentity;
 provider:ManagedProvider;
 refs:ReleaseRefs;
 release():void;
}
type Entry={baseline?:ToolIdentity;identity:ToolIdentity;source:DesktopSource;provider:ManagedProvider;refs:ReleaseRefs};
const hash=(value:string)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

// The Host installs this router once. No version is ever chosen by an agent.
// Only the immutable declaration is shared between channels. Real sessions
// are opened by DesktopTurn on a particular acquired provider.
export class DesktopReleases implements ManagedProvider {
 readonly id='desktop-runner';
 private active?:Entry;
 private previous?:DesktopSource;
 private policy?:{assets:string;capabilities:ManagedProvider['capabilities'];journal:boolean;reports:boolean};
 private readonly allocated=new WeakSet<ManagedProvider>();
 private readonly pool:ReleasePool<Entry>;
 constructor(capacity=4){this.pool=new ReleasePool(capacity);}
 draining(){return this.pool.draining();}
 private readonly listeners=new Set<WithdrawalListener>();
 private closed=false;
 get version(){return this.active?.identity.version??'unavailable';}
 get capabilities(){return this.active?.provider.capabilities??[];}
 get reports(){return this.active?.provider.reports;}
 get savedWindows(){return this.active?.provider.savedWindows===true;}
 get delivery(){return this.active?.provider.delivery;}
 accepts(scope:string,task:string){
  return !!this.active&&this.active.provider.accepts?.(scope,task)!==false;
 }
 async open(_binding:DesktopBinding):Promise<DesktopSession>{throw Error('Desktop turn lease required');}
 subscribe(listener:WithdrawalListener){
  this.listeners.add(listener);
  return ()=>{this.listeners.delete(listener);};
 }
 async lastStop(binding:ReceiptScope){return this.active?.provider.lastStop?.(binding);}
 current(){return this.active?.identity;}
 observe(identity:ToolIdentity){return this.pool.observe(identity);}
 acquire(scope:string,task:string):DesktopLease|undefined{
  const selected=this.active;
  if(!selected||!this.accepts(scope,task))return;
  const {identity,provider,refs}=selected;
  return {identity,provider,refs,release:refs.pin('turn')};
 }
 private checkCoexistence(source:DesktopSource){
  if(this.policy&&source.assets!==this.policy.assets)throw Error('Desktop assets changed');
  for(const entry of this.pool.live.values()){
   const refs=entry.refs.observe();
   if(['retired','prepared'].includes(refs.state))continue;
   if((source.coexist!==true||entry.source.coexist!==true)&&
     (refs.turn||refs.call||refs.device||refs.unconfirmed||refs.state!=='active'))
    throw Error('Desktop provider busy');
  }
 }
 async prepare(input:DesktopSource){
  return this.pool.reserve(()=>this.load(input));
 }
 private async load(input:DesktopSource){
  const source=Object.freeze({...input});
  const {id,version,digest}=source;
  if(this.closed||id!==this.id||releaseVersion(version)==='unknown'||version.split('.').length!==3||
     !hash(digest)||!hash(source.assets))throw Error('Invalid desktop source');
  this.checkCoexistence(source);
  const baseline=this.current();
  const provider=await source.load();
  if(this.allocated.has(provider))throw Error('Desktop instance reused');
  this.allocated.add(provider);
  const prior=this.policy;
  const names=new Map([['desktop.status','read'],['desktop.inspect','observe'],['desktop.run','write']]);
  if(this.closed||provider.id!==id||provider.version!==version||typeof provider.open!=='function'||
     !Array.isArray(provider.capabilities)||!provider.capabilities.every(cap=>names.get(cap.name)===cap.effect&&
       names.delete(cap.name)&&cap.inputSchema?.type==='object')||names.size||
     prior&&(!isDeepStrictEqual(prior.capabilities,provider.capabilities)||
       prior.journal!==!!provider.journal||prior.reports!==!!provider.reports)){
   await provider.shutdown?.();
   throw Error('Incompatible desktop provider');
  }
  const identity=Object.freeze({id,version,digest});
  const detach=provider.subscribe?.((binding,notice)=>{
   for(const listener of this.listeners)listener(binding,notice);
  });
  const refs=new ReleaseRefs(async()=>{
   try{await provider.shutdown?.();}finally{detach?.();}
   this.pool.retire(identity);
  });
  this.pool.live.set(identity,{baseline,identity,source,provider,refs});
  return identity;
 }
 assertReady(next:ToolIdentity,expectedDigest:string|undefined){
  const entry=this.pool.live.get(next);
  if(this.closed||!entry||entry.baseline!==this.current()||this.current()?.digest!==expectedDigest||this.observe(next)?.state!=='prepared')
   throw Error('Desktop release changed');
  this.checkCoexistence(entry.source);
 }
 activate(next:ToolIdentity,expectedDigest:string|undefined){
  this.assertReady(next,expectedDigest);
  const prior=this.active;
  const entry=this.pool.live.get(next)!;
  this.policy??={assets:entry.source.assets,capabilities:structuredClone(entry.provider.capabilities),
   journal:!!entry.provider.journal,reports:!!entry.provider.reports};
  entry.refs.activate();
  this.active=entry;
  this.previous=prior?.source;
  prior?.refs.drain();
 }
 discard(identity:ToolIdentity){
  if(this.observe(identity)?.state==='prepared')this.pool.live.get(identity)!.refs.drain();
 }
 async rollback(failed:ToolIdentity){
  if(this.current()!==failed)throw Error('Desktop release changed');
  const previous=this.previous;
  if(previous)this.pool.assertCapacity();
  let recovered:ToolIdentity|undefined;
  try{
   if(!previous)throw Error('Missing baseline');
   recovered=await this.prepare(previous);
   if(this.current()!==failed)throw Error('Desktop release changed');
   this.activate(recovered,failed.digest);
   this.previous=undefined;
   return recovered;
  }catch{
   if(recovered)this.discard(recovered);
   if(this.current()!==failed)throw Error('Desktop release changed');
   this.active?.refs.drain();this.active=undefined;this.previous=undefined;
   throw Error('Desktop rollback unavailable');
  }
 }
 async shutdown(){
  this.closed=true;
  this.active=undefined;this.previous=undefined;
  for(const entry of this.pool.live.values())entry.refs.drain();
 }
}
