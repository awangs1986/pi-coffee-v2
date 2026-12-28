import {checkDeviceBinding,generationOf,originalLock,personalChain,privateReceiptText,refuseReclaim,type PersonalDevice,type RetiredWriters} from './personal-device.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {exists} from './restore-files.js';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import { mkdir, lstat, realpath, readFile, readdir, open, rename } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {SourceGroupLockError,sourceGroupLockIdentity,assertSourceGroupLock,type SourceGroupLockIdentity} from './source-group-lock.js';
import {verifyCustodyHistory,type CustodyBaseline} from './custody-history.js';
import {custodyLayers} from './custody-layers.js';
import type {FileLease} from './linux-file-lease.js';

export interface FreshCustodyAllocation {id:string;path:string;dev:number;ino:number;uid:number;lock:string;}
export type NativeCustodyState = { state: 'quiescent' } | { state: 'active' | 'unknown'; reason: string };
export type NativeScanCounts = {
  activeEntries?:number;historyEntries?:number;fallbackWritable?:number;
  fallbackCheckpoint?:number;fallbackMembership?:number;fallbackBaseline?:number;
  sealed:number; compared:number;
  found:number; checked:number; files:number; bytes:number; upTo1KiB:number; upTo8KiB:number; above8KiB:number;
};
const custodyInstances=new WeakSet<object>();
export const isNativeWriterCustody=(value:unknown):value is NativeWriterCustody=>typeof value==='object'&&value!==null&&custodyInstances.has(value);
const bootPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Custody of launched descendants only. This does NOT prove exclusive ownership
 * of a native store or workspace: the recovery adapter must prove that separately.
 * A live native process is a writer even when its RPC reports idle. No capture
 * operation stops a runtime or its descendants to obtain a quiescent result. */
export class NativeWriterCustody {
  private readonly recording=new AsyncLocalStorage<Set<string>>();
  /** Only the owner creating a task runtime can capture its process groups.
   * Always verify their durable receipts. Never accept caller-supplied IDs. */
  taskWriters(){
    const launches=new Set<string>();
    return {
      run:<T>(start:()=>Promise<T>)=>this.recording.run(launches,start),
      get observed(){return launches.size>0;},
      get launchCount(){return launches.size;},
      state:()=>this.readState(launches),
    };
  }
  readonly root: string;
  readonly groupLock?:string;
  private readonly allowUnused:boolean;
  private readonly device?:PersonalDevice;
  constructor(root: string, options?:{lock:string;allowUnused?:boolean;device?:PersonalDevice}) {this.device=options?.device; this.allowUnused=options?.allowUnused===true;this.root = resolve(root);custodyInstances.add(this);if(options){if(resolve(options.lock)!==options.lock)throw Error('Source group lock must be canonical');this.groupLock=options.lock;} }

  async allocateFreshDestination():Promise<FreshCustodyAllocation>{
    if(!this.groupLock)throw Error('Destination custody requires its source lock');
    await mkdir(this.root,{mode:0o700});await this.checkedDirectory(this.root);await this.bindGroupLock();
    const info=await lstat(this.root),allocation={id:randomUUID(),path:this.root,dev:info.dev,ino:info.ino,uid:info.uid,lock:this.groupLock};
    await this.atomicJson(this.root,'allocation.json',{schema:1,...allocation,used:false});const parent=await open(dirname(this.root),'r');try{await parent.sync();}finally{await parent.close();}return allocation;
  }
  assertFreshAllocation(expected:FreshCustodyAllocation,pristine=true){
    const info=lstatSync(this.root),path=join(this.root,'allocation.json'),file=lstatSync(path);
    if(!info.isDirectory()||info.isSymbolicLink()||realpathSync(this.root)!==this.root||info.dev!==expected.dev||info.ino!==expected.ino||info.uid!==expected.uid||(info.mode&0o077)||expected.path!==this.root||expected.lock!==this.groupLock||!file.isFile()||file.isSymbolicLink()||file.nlink!==1||file.uid!==info.uid||(file.mode&0o077)||file.size>65536)throw Error('Fresh destination custody changed');
    const value=JSON.parse(readFileSync(path,'utf8'));if(typeof value.used!=='boolean'||pristine&&value.used||JSON.stringify(value)!==JSON.stringify({schema:1,...expected,used:value.used}))throw Error('Fresh destination custody already used');
    assertSourceGroupLock(sourceGroupLockIdentity(this.groupLock!,false));
  }
  async prepare(command: { executable: string; args?: string[];cwd?:string;env?:Record<string,string|undefined>;engine?:'pi'|'codex' }): Promise<{ cliPath: string; env: Record<string,string> }> {
    if (process.platform !== 'linux') throw Error('Native writer custody requires Linux');
    if (!command.executable || !Array.isArray(command.args ?? [])) throw Error('Invalid native command');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.checkedDirectory(this.root);
    const groupLock=this.groupLock?await this.bindGroupLock():undefined;
    try{const allocation=await this.readJson(join(this.root,'allocation.json'));if(allocation.schema!==1||typeof allocation.used!=='boolean')throw Error('Invalid custody allocation');if(!allocation.used)await this.atomicJson(this.root,'allocation.json',{...allocation,used:true});}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const id = randomUUID(), dir = join(this.root, id);
    this.recording.getStore()?.add(id);
    await mkdir(dir, { mode: 0o700 });
    const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();if(!bootPattern.test(boot))throw Error('Kernel boot identity unavailable');
    const generation=this.device&&generationOf(this.device);
    const launch={schema:2,id,boot,executable:command.executable,args:command.args??[],...(groupLock?{groupLock}:{}),...(this.device?{personalDevice:this.device.digest}:{}),...(generation?{personalGeneration:generation}:{})};
    await this.atomicJson(dir, 'command.json', launch);
    await this.atomicJson(dir, 'state.json', {schema:2,id,boot,state:'prepared',commandDigest:digest(JSON.stringify(launch)),...(groupLock?{groupLock}:{})});
    // Publish the directory entry itself before returning launch credentials.
    const parent=await open(this.root,'r');
    try{await parent.sync();}finally{await parent.close();}
    return {
      cliPath: fileURLToPath(new URL('./native-custody-launcher.mjs', import.meta.url)),
      env: { PI_COFFEE_CUSTODY_DIR: dir, PI_COFFEE_CUSTODY_ID: id },
    };
  }

  async state(counts?: NativeScanCounts): Promise<NativeCustodyState> {return this.readState(undefined, counts);}
  /** For a rare operator requalification, bind the complete original command
   * and state pairs to the same scan that verified the launch evidence. */
  async settledDigest() {
    const evidence = new Map<string,string>();
    const result = await this.readState(undefined, undefined, false, evidence);
    if (result.state !== 'quiescent' || !evidence.size) throw Error('Unverified native custody');
    return digest(JSON.stringify([...evidence].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)));
  }
  async hostHistory(lease:FileLease, previous:CustodyBaseline|undefined, counts:NativeScanCounts, risk?:string) {
    if (!this.groupLock) throw Error('Host native writers unresolved');
    return verifyCustodyHistory(this.root,this.groupLock,lease,previous,counts,
      active=>this.readState(active,counts,active!==undefined),digest(JSON.stringify([this.device?.digest,risk])),
      this.device?.receipt.schema!==1);
  }
  /** This offline inspection only returns a digest. It cannot qualify an
   * ordinary writer, admit a launch, change its source lock or grant a lease. */
  async inspectRetiredWriters():Promise<RetiredWriters>{
    if(this.device || !this.groupLock) throw refuseReclaim();
    const from=await originalLock(this.root,sourceGroupLockIdentity(this.groupLock));
    const report={from,history:undefined as RetiredWriters|undefined};
    if((await this.readState(undefined,undefined,false,undefined,report)).state!=='quiescent'||!report.history)throw refuseReclaim();
    return report.history;
  }
  /** Offline only. Every older digest must still match. Seal the launches
   * belonging to the outgoing mapping, including an empty generation. */
  async inspectVolumeGeneration(chain:PersonalDevice[],lease:FileLease,previous:CustodyBaseline|undefined,counts:NativeScanCounts){
    if(this.device||!this.groupLock||!chain.length)throw refuseReclaim();
    const review={from:chain[0].receipt.from,chain,history:undefined as RetiredWriters|undefined};
    const members=await verifyCustodyHistory(this.root,this.groupLock,lease,previous&&{...previous,seal:undefined},counts,active=>{
      if(active)throw refuseReclaim();
      return this.readState(undefined,counts,false,undefined,review);
    },undefined,false);
    if(!review.history)throw refuseReclaim();
    return {members,history:review.history};
  }
  private async readState(selected?:ReadonlySet<string>, counts?: NativeScanCounts, coveredHistory = false,
    evidence?:Map<string,string>,review?:{from:SourceGroupLockIdentity;chain?:PersonalDevice[];history?:RetiredWriters}): Promise<NativeCustodyState> {
    if (process.platform !== 'linux') return { state: 'unknown', reason: 'native-custody-unavailable' };
    try {
      await this.checkedDirectory(this.root);
      // The trusted personal Host can start with no prior child launches. This
      // says nothing about external writers; its source policy handles those.
      if(!review&&!this.device&&!selected&&this.allowUnused&&(await readdir(this.root)).length===0)return {state:'quiescent'};
      const groupLock=review?.from??(this.groupLock?await this.readGroupLock():undefined);
      const retired=review?.from??this.device?.receipt.from;
      const chain=review?.chain??(this.device?await personalChain(dirname(dirname(this.root)),generationOf(this.device),this.device.digest):[]);
      const historical=new Map<string|undefined,{lock:SourceGroupLockIdentity;expected?:RetiredWriters;entries:string[];generation?:number}>();
      if(retired)historical.set(undefined,{lock:retired,expected:chain[0]?.receipt.history,entries:[]});
      for(const [i,prior] of chain.entries()){
        if(!review&&i===chain.length-1)break;
        historical.set(prior.digest,{lock:prior.receipt.to,expected:chain[i+1]?.receipt.history,entries:[],generation:i||undefined});
      }
      const layered=chain.length>1?await custodyLayers(this.root):undefined;
      const device=review||this.device ? layered?.devices??sourceGroupLockIdentity(this.groupLock!).dev : undefined;
      const names=selected?[]:await readdir(this.root);
      if(retired && names.includes('allocation.json')) throw refuseReclaim();
      const ids = selected?[...selected]:names.filter(name=>name!=='allocation.json'&&(!groupLock||name!=='group-lock.json'));
      if (counts) counts.found = ids.length;
      if (!ids.length) return coveredHistory ? {state:'quiescent'} : { state: 'unknown', reason: 'native-custody-unestablished' };
      const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();if(!bootPattern.test(boot))throw Error('Kernel boot identity unavailable');
      let active = false;
      // A long-lived Host can have hundreds of thousands of receipts. Bound
      // outstanding reads and drain every worker before releasing the fence.
      const inspect = async (id:string) => {
        if (!idPattern.test(id)) throw Error('Unknown custody entry');
        const dir = join(this.root, id);
        await this.checkedDirectory(dir);
        const commandText=await this.readJsonText(join(dir,'command.json'), counts, device),command=JSON.parse(commandText);
        const stateText = await this.readJsonText(join(dir, 'state.json'), counts, device);
        const receipt = JSON.parse(stateText);
        evidence?.set(id,digest(commandText + '\0' + stateText));
        if (receipt.schema !== command.schema || ![1,2].includes(command.schema) || receipt.id !== id || command.id !== id) throw Error('Unknown custody receipt');
        if(command.schema===2){if(typeof command.executable!=='string'||!command.executable||!Array.isArray(command.args)||command.args.some((arg:unknown)=>typeof arg!=='string')||!bootPattern.test(command.boot)||receipt.boot!==command.boot||receipt.commandDigest!==digest(commandText)||!['prepared','active','quiescent'].includes(receipt.state))throw Error('Custody launch epoch changed');}
        else if(receipt.boot!==boot)throw Error('Legacy custody boot is unverifiable');
        const bucket=historical.get(command.personalDevice);
        if(bucket){
          if(command.schema!==2||selected||command.personalGeneration!==bucket.generation||
             (command.personalDevice===undefined&&(command.boot===boot||command.boot===chain[0]?.receipt.boot))||
             (command.boot===boot&&receipt.state!=='quiescent')||
             JSON.stringify(command.groupLock)!==JSON.stringify(bucket.lock)||JSON.stringify(receipt.groupLock)!==JSON.stringify(bucket.lock))throw refuseReclaim();
          bucket.entries.push(digest(commandText+'\0'+stateText));
        }else if(review || command.personalDevice!==this.device?.digest || JSON.stringify(command.groupLock)!==JSON.stringify(groupLock) ||
          command.personalGeneration!==(this.device&&generationOf(this.device)||undefined) ||
          JSON.stringify(receipt.groupLock)!==JSON.stringify(groupLock))throw Error('Custody source group changed');
        if(command.schema===2&&receipt.state==='active'&&(!Number.isSafeInteger(receipt.pid)||receipt.pid<1||typeof receipt.birth!=='string'||!/^\d+$/.test(receipt.birth)))throw Error('Invalid custody process identity');
        if(command.schema===2&&receipt.state==='quiescent'&&!Number.isSafeInteger(receipt.nativeStatus))throw Error('Invalid custody completion');
        // A real kernel boot change ends prior LOCAL process lifetimes. It says
        // nothing about remote operations or source graph completeness.
        if(command.schema===2&&command.boot!==boot)return;
        if (receipt.state === 'quiescent') return;
        if (receipt.state !== 'active' || !Number.isSafeInteger(receipt.pid) || receipt.pid < 1 || typeof receipt.birth !== 'string') throw Error('Incomplete custody');
        const processStat = await readFile(`/proc/${receipt.pid}/stat`, 'utf8');
        const fields = processStat.slice(processStat.lastIndexOf(')') + 2).split(' ');
        if (fields[19] !== receipt.birth || fields[0] === 'Z' || fields[0] === 'X') throw Error('Custody owner changed');
        active = true;
      };
      let next=0, failed=false;
      const worker = async () => {
        while (!failed && next < ids.length) {
          try {
            await inspect(ids[next++]);
            if (counts) counts.checked++;
          }
          catch {failed=true;}
        }
      };
      await Promise.all(Array.from({length:Math.min(12,ids.length)},worker));
      if(failed) throw Error('Native custody incomplete');
      if(retired && !selected){
        const after=await readdir(this.root);
        if(after.length!==names.length || digest(after.sort().join('\0'))!==digest(names.sort().join('\0')))throw refuseReclaim();
        for(const [key,{entries,expected}] of historical){
          const history={count:entries.length,digest:digest(entries.sort().join(''))};
          if((key===undefined&&!history.count)||(expected&&JSON.stringify(history)!==JSON.stringify(expected)))throw refuseReclaim();
          if(review&&!expected)review.history=history;
        }
      }
      if(selected&&selected.size!==ids.length)throw Error('Task launch changed');
      return active ? { state: 'active', reason: 'native-writers-active' } : { state: 'quiescent' };
    } catch { return { state: 'unknown', reason: 'native-custody-incomplete' }; }
  }

  private async readGroupLock():Promise<SourceGroupLockIdentity>{
    if(this.device){
      await checkDeviceBinding(this.device,this.root,this.groupLock);
      const {from,to}=this.device.receipt;
      if(JSON.stringify(await originalLock(this.root,to,generationOf(this.device)>0))!==JSON.stringify(from))throw refuseReclaim();
      assertSourceGroupLock(to);return to;
    }
    // st_dev can come back to its initial value. The old group identity
    // alone must never authorize a new launch on a mapped volume.
    if(this.root===join(dirname(dirname(this.root)),'personal/writers')&&
       (await exists(join(dirname(this.root),'device-reclaim.json'))||
        await exists(join(dirname(this.root),'device-generation-1.json'))))throw refuseReclaim();
    const value=await this.readJson(join(this.root,'group-lock.json'));if(value.path!==this.groupLock)throw new SourceGroupLockError('Custody source lock mismatch');assertSourceGroupLock(value);return value;
  }
  private async bindGroupLock(){
    if(this.device)return this.readGroupLock();
    const value=sourceGroupLockIdentity(this.groupLock!,true),path=join(this.root,'group-lock.json');
    try{const file=await open(path,'wx',0o600);try{await file.writeFile(JSON.stringify(value));await file.sync();}finally{await file.close();}const directory=await open(this.root,'r');try{await directory.sync();}finally{await directory.close();}}
    catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    return this.readGroupLock();
  }

  private async checkedDirectory(path: string) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== resolve(path) || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw Error('Custody path unavailable');
  }
  private async readJson(path:string){return JSON.parse(await this.readJsonText(path));}
  private async readJsonText(path: string, counts?: NativeScanCounts, device?:number|ReadonlySet<number>) {
    if (device !== undefined) {
      const text = await privateReceiptText(path,device);
      if (counts) this.countReceipt(counts, Buffer.byteLength(text));
      return text;
    }
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw Error('Custody receipt unavailable');
    const text = await readFile(path, 'utf8');
    if (counts) this.countReceipt(counts, info.size);
    return text;
  }
  private countReceipt(counts:NativeScanCounts, bytes:number) {
    counts.files++;
    counts.bytes += bytes;
    if (bytes <= 1024) counts.upTo1KiB++;
    else if (bytes <= 8192) counts.upTo8KiB++;
    else counts.above8KiB++;
  }
  private async atomicJson(dir: string, name: string, value: unknown) {
    const temp = join(dir, randomUUID() + '.tmp');
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await rename(temp, join(dir, name));
    const parent = await open(dir, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  }
}

/** Live admission policy wrapper used by an old Host during natural handoff. */
export class AdmissionNativeCustody extends NativeWriterCustody {
 constructor(root:string,private policy:import('./managed-launch-policy.js').ManagedLaunchPolicy){super(root);}
 override async prepare(command:Parameters<NativeWriterCustody['prepare']>[0]){this.policy.assertLegacyAllowed();return super.prepare(command);}
}
