import {fork} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {releaseVersion} from '../shared/release.js';
import {webProtocol, type WebDecision, type WebHandler, type WebOperation} from './business.js';

export interface WebArtifact {
  directory: string;
  commit: string;
  manifestSha256: string;
  digest: string;
}

const sha256=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const entry='dist/src/web/business.js';
type Pending={resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout};

async function snapshot({directory,commit,manifestSha256,digest}:WebArtifact) {
  const root=resolve(directory);
  if(await realpath(root)!==root || !/^[a-f0-9]{40}$/.test(commit))throw Error('Invalid Web package');
  async function file(name:string,limit:number){
    const path=resolve(root,name);
    const stat=await lstat(path);
    if(!stat.isFile() || stat.size>limit || await realpath(path)!==path)throw Error('Invalid Web artifact');
    return readFile(path);
  }
  const bytes=await file('release.json',64*1024*1024);
  if(sha256(bytes)!==manifestSha256)throw Error('Web manifest mismatch');
  const manifest=JSON.parse(bytes.toString());
  if(manifest.formatVersion!==1 || manifest.role!=='web' || manifest.sourceCommit!==commit ||
    releaseVersion(manifest.version)==='unknown')throw Error('Invalid Web identity');
  const source=await file(entry,1024*1024);
  const hash=sha256(source);
  // Match release-combination.partDigest(manifest,[entry]) exactly.
  if(manifest.runtime?.['src/web/business.js']!==hash || sha256(JSON.stringify([[entry,hash]]))!==digest)
    throw Error('Web handler digest mismatch');
  return {source:source.toString(),hash,version:manifest.version as string};
}

function decision(value:unknown):WebDecision {
  const row=value as Record<string,unknown>;
  if(row?.forward===true){
    if(row.visibleAgents===undefined)return {forward:true};
    if(Array.isArray(row.visibleAgents) && row.visibleAgents.every(agent=>typeof agent==='string' && /^[a-z][a-z0-9-]{0,49}$/.test(agent)))
      return {forward:true,visibleAgents:row.visibleAgents};
  }
  if(row?.forward===false && (row.status===404 || row.status===405 || row.status===409)
      && typeof row.error==='string' && row.error.length<=256)
    return {forward:false,status:row.status,error:row.error};
  throw Error('Invalid Web decision');
}

class WebProcess {
  private readonly nonce=randomUUID();
  private readonly pending=new Map<number,Pending>();
  private readonly child=fork(new URL('./business-worker.mjs',import.meta.url),[],{
    cwd:'/',env:{},execArgv:['--experimental-vm-modules'],stdio:['ignore','ignore','ignore','ipc'],
  });
  private readonly exited:Promise<void>;
  private sequence=0;
  private stopped=false;
  readonly pid=this.child.pid;
  readonly refs={bridge:0,transfer:0,request:0};
  draining=false;
  closing=false;

  constructor(readonly digest:string,readonly commit:string,readonly version:string) {
    this.exited=new Promise(resolve=>this.child.once('close',()=>{this.stop();resolve();}));
    this.child.once('error',()=>this.stop());
    this.child.once('disconnect',()=>this.stop());
    this.child.on('message',(message:unknown)=>{
      const row=message as {id:number;nonce:string;value:unknown};
      const request=this.pending.get(row?.id);
      if(!request || row.nonce!==this.nonce){this.stop();return;}
      this.pending.delete(row.id);
      clearTimeout(request.timer);
      request.resolve(row.value);
    });
  }

  get alive(){return !this.stopped && this.child.connected && this.child.exitCode===null;}

  async start(source:string,hash:string,agents?:readonly string[]) {
    const hello=await this.request({kind:'start',source,agents}) as {sha256:string;pid:number;webProtocol:number};
    if(hello.pid!==this.pid || hello.sha256!==hash || hello.webProtocol!==webProtocol)throw Error('Invalid Web worker identity');
    for(const [method,path] of [['GET','/api/workspace'],['GET','/api/engines'],['UPGRADE','/ws']]){
      const reply=await this.decide({scope:'identity:1',method,path});
      if(!reply.forward)throw Error('Web handler not ready');
    }
  }

  private request(payload:object):Promise<unknown> {
    if(!this.alive || this.pending.size>=128)throw Error('Web handler unavailable');
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.stop(),10000);
      this.pending.set(id,{resolve,reject,timer});
      try {this.child.send({...payload,id,nonce:this.nonce},error=>{if(error)this.stop();});}
      catch {this.stop();}
    });
  }

  async decide(operation:WebOperation) {
    if(Buffer.byteLength(JSON.stringify(operation))>16384)throw Error('Web operation too large');
    return decision(await this.request({kind:'decide',operation}));
  }

  stop() {
    if(!this.stopped){
      this.stopped=true;
      for(const {timer,reject} of this.pending.values()){
        clearTimeout(timer);
        reject(Error('Web handler unavailable'));
      }
      this.pending.clear();
      if(this.child.exitCode===null && this.child.signalCode===null)this.child.kill();
    }
    return this.exited;
  }
}

/** Private supervisor interface. Only the release controller supplies pinned
 * package identities. No listening socket or browser-facing mutation route. */
export class WebBusinessController implements WebHandler {
  private readonly instances=new Set<WebProcess>();
  private active?:WebProcess;
  private closed=false;
  constructor(private readonly agentIds?:readonly string[], private readonly capacity=4){
    if(!Number.isSafeInteger(capacity)||capacity<2)throw Error('Invalid Web capacity');
  }

  draining(){
    return [...this.instances].filter(worker=>worker.draining).map(worker=>({
      pid:worker.pid,digest:worker.digest,...worker.refs,closing:worker.closing,
    }));
  }

  private collect(worker:WebProcess){
    if(!worker.draining||worker.closing||Object.values(worker.refs).some(Boolean))return;
    worker.closing=true;
    void Promise.resolve().then(()=>worker.stop()).then(()=>this.instances.delete(worker));
  }

  retain(kind:'bridge'|'transfer'|'request'){
    const worker=this.active;
    if(!worker?.alive||this.closed)throw Error('Web handler unavailable');
    worker.refs[kind]++;
    let held=true;
    return ()=>{
      if(!held)return;
      held=false;
      worker.refs[kind]--;
      this.collect(worker);
    };
  }

  async prepare(artifact:WebArtifact){
    const input={...artifact};
    const {source,hash,version}=await snapshot(input);
    if(this.closed)throw Error('Web controller closed');
    if(this.instances.size>=this.capacity)throw Error('Web capacity exhausted');
    const candidate=new WebProcess(input.digest,input.commit,version);
    this.instances.add(candidate);
    try {await candidate.start(source,hash,this.agentIds);}
    catch(error){await candidate.stop();this.instances.delete(candidate);throw error;}
    let used=false;
    const assertReady=(expectedDigest:string|null)=>{
      if(this.closed || used || !candidate.alive || (this.active?.digest??null)!==expectedDigest)
        throw Error('Stale or unavailable Web candidate');
    };
    return Object.freeze({
      digest:input.digest,assertReady,
      activate:(expectedDigest:string|null)=>{
        assertReady(expectedDigest);
        used=true;
        const prior=this.active;
        this.active=candidate;
        if(prior){prior.draining=true;this.collect(prior);}
      },
      discard:async()=>{
        if(used)throw Error('Cannot discard activated Web handler');
        used=true;
        await candidate.stop();this.instances.delete(candidate);
      },
    });
  }

  observe(){
    const current=this.active;
    return {activeDigest:current?.digest??null,activePid:current?.pid,commit:current?.commit,
      version:current?.version,ready:current?.alive??false};
  }

  async decide(operation:WebOperation):Promise<WebDecision>{
    const handler=this.active;
    if(!handler?.alive)throw Error('Web handler unavailable');
    const release=this.retain('request');
    try{return {...await handler.decide(operation),handlerDigest:handler.digest};}
    finally{release();}
  }

  async close(){
    this.closed=true;
    await Promise.all([...this.instances].map(worker=>worker.stop()));
    this.instances.clear();
  }
}
