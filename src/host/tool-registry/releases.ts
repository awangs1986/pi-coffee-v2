import {ReleaseRefs,type PinKind} from './release-refs.js';
import {releaseVersion} from '../../shared/release.js';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,mkdtemp,readFile,realpath,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

export interface ToolIdentity {readonly id:string; readonly version:string; readonly digest:string}
export interface ToolCandidate extends ToolIdentity {root:string;entry:string}
export interface Inspection {purpose:'testing'|'sshme';platform:string}
export interface ToolReader extends ToolIdentity {release:()=>void;inspect:(view:Inspection)=>Promise<string>}

type Observation=ReturnType<ReleaseRefs['observe']>&{pid?:number};

// Only confirmed exits return a slot. Failed stops stay visible and count
// towards capacity. Old handles keep scalar evidence, never process objects.
export class ReleasePool<T extends {refs:ReleaseRefs}> {
 readonly live=new Map<ToolIdentity,T>();
 private readonly retired=new WeakMap<ToolIdentity,Observation>();
 private starting=0;
 constructor(private readonly capacity:number){
  if(!Number.isSafeInteger(capacity)||capacity<2)throw Error('Invalid tool capacity');
 }
 assertCapacity(){
  if(this.live.size+this.starting>=this.capacity)throw Error('Tool capacity exhausted');
 }
 async reserve<R>(start:()=>Promise<R>):Promise<R>{
  this.assertCapacity();
  this.starting++;
  try{return await start();}finally{this.starting--;}
 }
 observe(identity:ToolIdentity):Observation|undefined{
  const entry=this.live.get(identity);
  if(entry)return {...entry.refs.observe(),...('pid' in entry&&typeof entry.pid==='number'?{pid:entry.pid}:{})};
  const receipt=this.retired.get(identity);
  if(receipt)return {...receipt};
 }
 retire(identity:ToolIdentity){
  const status=this.observe(identity);
  if(status&&this.live.delete(identity))this.retired.set(identity,{...status,state:'retired'});
 }
 draining(){
  return [...this.live].flatMap(([{id,version,digest},entry])=>{
   const status=entry.refs.observe();
   return ['draining','closing','unknown'].includes(status.state)?[{id,version,digest,...status}]:[];
  });
 }
}

const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');

// Run the checked bytes, not a second import from the mutable staging path.
// The module has no imports, credentials, device callbacks or user-provided
// strings. The Host retains the binding and owns all routing fields.
const worker=String.raw`
 const vm=require('node:vm');
 const context=vm.createContext(Object.create(null),{codeGeneration:{strings:false,wasm:false}});
 let moduleInfo;
 process.on('message',async({seq,source,view})=>{
  try{
   if(source!==undefined){
    const module=new vm.SourceTextModule(source,{context});
    await module.link(()=>{throw Error('No imports');});
    await module.evaluate({timeout:500});
    const {id,version,api,inspect}=module.namespace;
    if(id!=='runner.inspect'||api!==1||typeof version!=='string'||typeof inspect!=='function')throw Error();
    moduleInfo={id,version};
    context.inspect=inspect;
   }
   const expression='(value=>Object.keys(value).length===1?value.summary:null)(inspect('+JSON.stringify(view)+'))';
   const summary=vm.runInContext(expression,context,{timeout:500});
   if(typeof summary!=='string'||!summary.trim()||summary.length>256)throw Error();
   process.send({seq,...moduleInfo,summary});
  }catch{process.send({seq,error:true});}
 });
`;

async function startReader(identity:ToolIdentity,source:string,retire:()=>void){
 const dir=await mkdtemp(join(tmpdir(),'coffee-reader-'));
 const processHandle=spawn(process.execPath,['--permission','--experimental-vm-modules','--max-old-space-size=48','-e',worker],
  {cwd:dir,env:{},stdio:['ignore','ignore','ignore','ipc']});
 let serial=0,stopped=false;
 const pending=new Map<number,{resolve:(value:string)=>void;reject:(reason:Error)=>void}>();
 const fail=()=>{
  stopped=true;
  for(const call of pending.values())call.reject(Error('Tool unavailable'));
  pending.clear();
 };
 const closed=new Promise<void>(done=>{
  processHandle.once('error',fail);
  processHandle.once('close',()=>{fail();void rmdir(dir).then(done,done);});
 });
 const close=()=>{
  if(!stopped){fail();processHandle.kill('SIGKILL');}
  return closed;
 };
 processHandle.on('message',(reply:{seq:number;id:string;version:string;summary:string})=>{
  const call=pending.get(reply.seq);
  if(!call)return;
  if(reply.id!==identity.id||reply.version!==identity.version||typeof reply.summary!=='string')
   call.reject(Error('Incompatible tool'));
  else call.resolve(reply.summary);
 });
 async function request(view:Inspection,code?:string){
  if(stopped)throw Error('Tool unavailable');
  const seq=++serial;
  const timer=setTimeout(()=>void close(),4000);
  try{
   return await new Promise<string>((resolve,reject)=>{
    pending.set(seq,{resolve,reject});
    processHandle.send({seq,view,source:code},error=>{if(error)reject(Error('Tool unavailable'));});
   });
  }finally{clearTimeout(timer);pending.delete(seq);}
 }
 try{
  await request({purpose:'testing',platform:'windows'},source);
  for(const platform of ['windows','linux','macos'])await request({purpose:'sshme',platform});
 }catch(error){await close();throw error;}
 const refs=new ReleaseRefs(async()=>{await close();retire();});
 const reader=():ToolReader=>{
  const unpin=refs.pin('turn');
  let released=false;
  return Object.freeze({...identity,
   release(){released=true;unpin();},
   async inspect(view:Inspection){
    if(released)throw Error('Tool turn ended');
    const done=refs.pin('call');
    try{return await request(view);}finally{done();}
   }});
 };
 return {reader,close,refs,source,pid:processHandle.pid,available:()=>!stopped&&processHandle.connected};
}

// Private control surface. A Host receives a controller, never a tool-call
// argument selecting a module. Commit is synchronous for a grouped switch.
export class ToolReleases {
 private readonly pool:ReleasePool<Awaited<ReturnType<typeof startReader>>>;
 constructor(capacity=4){this.pool=new ReleasePool(capacity);}
 draining(){return this.pool.draining();}
 private readonly active=new Map<string,ToolIdentity>();
 private readonly previous=new Map<string,{identity:ToolIdentity;source:string}>();
 private readonly disabled=new Set<string>();
 private closed=false;

 async prepare({id,version,digest,root,entry}:ToolCandidate):Promise<ToolIdentity>{
  if(this.closed||id!=='runner.inspect'||releaseVersion(version)==='unknown'||version.split('.').length!==3)throw Error('Unsupported tool');
  if(!/^dist\/(?:[\w-]+\/)*[\w.-]+\.(?:m?js)$/.test(entry))throw Error('Invalid tool entry');
  const file=resolve(root,entry);
  if(await realpath(file)!==file||!(await lstat(file)).isFile())throw Error('Invalid tool entry');
  return this.pool.reserve(async()=>{
   const bytes=await readFile(file);
   if(sha(JSON.stringify([[entry,sha(bytes)]]))!==digest)throw Error('Tool digest mismatch');
   const identity=Object.freeze({id,version,digest});
   return this.prepareSnapshot(identity,bytes.toString('utf8'));
  });
 }
 private async prepareSnapshot(identity:ToolIdentity,source:string){
  const instance=await startReader(identity,source,()=>this.pool.retire(identity));
  if(this.closed){await instance.close();throw Error('Tool releases closed');}
  this.pool.live.set(identity,instance);
  return identity;
 }
 current(id:string){return this.active.get(id);}
 assertReady(next:ToolIdentity,expectedDigest:string|undefined){
  if(this.current(next.id)?.digest!==expectedDigest||!this.pool.live.get(next)?.available()||this.pool.live.get(next)?.refs.observe().state!=='prepared')throw Error('Tool release changed');
 }
 activate(next:ToolIdentity,expectedDigest:string|undefined){
  this.assertReady(next,expectedDigest);
  const prior=this.current(next.id);
  this.pool.live.get(next)!.refs.activate();
  this.active.set(next.id,next);
  this.disabled.delete(next.id);
  if(prior){
   const old=this.pool.live.get(prior)!;
   this.previous.set(next.id,{identity:prior,source:old.source});
   old.refs.drain();
  }
 }
 // Roll back a pointer, never an operation. The caller owns compatibility
 // checks and the deployment lease just as for a forward activation.
 async rollback(failed:ToolIdentity){
  const id=failed.id;
  if(this.current(id)!==failed)throw Error('Tool release changed');
  const prior=this.previous.get(id);
  // Capacity is temporary. Keep the route and its recovery source intact.
  if(prior)this.pool.assertCapacity();
  let restored:ToolIdentity|undefined;
  try{
   if(!prior)throw Error('Missing baseline');
   restored=await this.pool.reserve(()=>this.prepareSnapshot(Object.freeze({...prior.identity}),prior.source));
   if(this.current(id)!==failed)throw Error('Tool release changed');
   this.activate(restored,failed.digest);
   this.previous.delete(id);
   return restored;
  }catch{
   if(restored)this.discard(restored);
   if(this.current(id)!==failed)throw Error('Tool release changed');
   this.active.delete(id);
   this.previous.delete(id);
   this.disabled.add(id);
   this.pool.live.get(failed)?.refs.drain();
   throw Error('Tool rollback unavailable');
  }
 }
 unavailable(id:string){return this.disabled.has(id);
 }
 observe(identity:ToolIdentity){
  const result=this.pool.observe(identity);
  if(!result)throw Error('Unknown tool instance');
  return result;
 }
 hold(identity:ToolIdentity,kind:PinKind){
  const entry=this.pool.live.get(identity);
  if(!entry)throw Error('Unknown tool instance');
  return entry.refs.pin(kind);
 }
 discard(identity:ToolIdentity){
  const entry=this.pool.live.get(identity);
  if(entry?.refs.observe().state==='prepared')entry.refs.drain();
 }
 reader(){
  const selected=this.current('runner.inspect');
  if(selected)return this.pool.live.get(selected)?.reader();
 }
 async close(){
  this.closed=true;
  this.active.clear();this.previous.clear();
  await Promise.all([...this.pool.live.values()].map(entry=>entry.close()));
  this.pool.live.clear();
 }
}
