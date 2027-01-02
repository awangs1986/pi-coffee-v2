import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,readFile,writeFile,rm,lstat,rename,cp} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {acquireHostData,reclaimPersonalDevice,reconcilePersonalVolume} from '../src/host/host-data-owner.js';
import {sourceGroupLockIdentity} from '../src/host/source-group-lock.js';
import {acquireFileLease} from '../src/host/linux-file-lease.js';
import {PersonalBackup} from '../src/host/personal-backup.js';
import {sha} from '../src/host/restore-files.js';

// A synthetic block-device witness for temporary files only. No executable has
// an environment or CLI override for the actual mount / filesystem checks.
const volume='f1000000-0000-4000-8000-000000000001';
const kernel=vi.hoisted(()=>({boot:'',delta:0,asset:'',epoch:'',expireOnSync:false,expired:false}));
let layered:any;
vi.mock('../src/host/custody-layers.js',()=>({custodyLayers:async()=>layered}));
// Model a reboot without changing the real mounts, files, permissions or flocks.
function renumber<T extends {dev:number|bigint}>(s:T) {
 if(kernel.delta&&s)s.dev=typeof s.dev==='bigint'?s.dev+BigInt(kernel.delta):s.dev+kernel.delta;
 return s;
}
vi.mock('node:fs',async importOriginal=>{
 const fs=await importOriginal<typeof import('node:fs')>();
 return {...fs,fstatSync:(...a:any[])=>renumber((fs.fstatSync as any)(...a)),
  lstatSync:(...a:any[])=>renumber((fs.lstatSync as any)(...a))};
});
vi.mock('node:fs/promises',async importOriginal=>{
 const fs=await importOriginal<typeof import('node:fs/promises')>();
 return {...fs,lstat:async(...a:any[])=>renumber(await (fs.lstat as any)(...a)),
  readFile:(path:string,...a:any[])=>kernel.boot&&path==='/proc/sys/kernel/random/boot_id'?Promise.resolve(kernel.boot):(fs.readFile as any)(path,...a),
  open:async(...a:any[])=>{
   const file=await (fs.open as any)(...a),stat=file.stat.bind(file);
   if(kernel.expireOnSync&&String(a[0]).includes('/.restore-')){
    const sync=file.sync.bind(file);
    file.sync=async()=>{await sync();kernel.expired=true;};
   }
   file.stat=async(...options:any[])=>renumber(await stat(...options));
   return file;
  }};
});
vi.mock('../src/host/personal-volume.js',()=>({
 registeredAsset:async()=>({digest:kernel.asset,epoch:kernel.epoch}),
 assertPersonalVolume:async(uuid:string)=>{if(uuid!=='f1000000-0000-4000-8000-000000000001')throw Error('Wrong device');}
}));
const roots:string[]=[];
afterEach(async()=>{
 layered=undefined;
 Object.assign(kernel,{boot:'',delta:0,asset:'',epoch:'',expireOnSync:false,expired:false});
 for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function fixture(){
 // Reclaim needs exclusive leases up to the first owner-controlled directory.
 // TMPDIR may be below the user's home, sharing claims with unrelated Hosts.
 // The private fixture must be its own anchor, including when run as root.
 const base=process.env.TMPDIR==='/dev/shm'?'/dev/shm':'/tmp';
 const parent=await lstat(base);
 if(!parent.isDirectory() || (parent.uid===process.getuid?.() && !(parent.mode&0o022)))
  throw Error('Personal reclaim fixture requires a shared Linux temporary directory');
 const root=await mkdtemp(join(base,'personal-reclaim-'));roots.push(root);
 const privateWrite=(file:string,value:unknown)=>writeFile(file,JSON.stringify(value),{mode:0o600});
 const runtime=join(root,'personal'),writers=join(runtime,'writers'),lock=join(runtime,'writers.lock');
 await mkdir(writers,{recursive:true,mode:0o700});
 const live=sourceGroupLockIdentity(lock,true);
 const old={...live,dev:live.dev+1,parentDev:live.parentDev+1};
 const binding=join(writers,'group-lock.json');
 await privateWrite(binding,old);
 const id=randomUUID(),dir=join(writers,id);await mkdir(dir,{mode:0o700});
 const command={schema:2,id,boot:randomUUID(),executable:'/bin/true',args:[],groupLock:old};
 const state={schema:2,id,boot:command.boot,state:'prepared',commandDigest:sha(JSON.stringify(command)),groupLock:old};
 const launchFile=join(dir,'command.json'),stateFile=join(dir,'state.json');
 await privateWrite(launchFile,command);await privateWrite(stateFile,state);
 const authority=join(root,'.pi-coffee-host-ownership');await mkdir(authority,{mode:0o700});
 const file=join(authority,sha(root)+'.lock');await writeFile(file,'',{mode:0o600});
 const record=file+'.json',owner={schema:1,dev:old.dev,ino:(await lstat(file)).ino,epoch:randomUUID(),state:'active'};
 await privateWrite(record,owner);
 const options={backup:root,personal:true};
 const reclaim=(approval?:string,uuid=volume)=>reclaimPersonalDevice([root],options,uuid,approval);
 return {root,runtime,writers,lock,binding,old,live,privateWrite,record,owner,command,state,launchFile,stateFile,reclaim,options};
}
it('preserves the original group and all historical launches, binds the next writer to the real lock and never grants backup',async()=>{
 const f=await fixture();
 const originals=await Promise.all([f.binding,f.launchFile,f.stateFile].map(p=>readFile(p)));
 await expect(acquireHostData([f.root],f.root,f.options)).rejects.toThrow('Host ownership record changed');
 const preview=await f.reclaim();
 expect(preview.applied).toBe(false);
 expect(JSON.parse(await readFile(f.record,'utf8'))).toEqual(f.owner);
 await expect(f.reclaim('0'.repeat(64))).rejects.toThrow();
 await expect(f.reclaim(preview.digest)).resolves.toEqual({...preview,applied:true});
 expect(await Promise.all([f.binding,f.launchFile,f.stateFile].map(p=>readFile(p)))).toEqual(originals);
 const ownership=await acquireHostData([f.root],f.root,f.options);
 const personal=await PersonalBackup.open(f.root,ownership.personalDevice);
 expect((await personal.sourceProof()).known).toBe(false);
 expect(personal.qualificationObservation()?.frozen).toBe(true);
 const confirm=vi.fn(async()=>true);
 await expect(personal.requalify(confirm)).rejects.toThrow(/refused/);
 expect(confirm).not.toHaveBeenCalled();
 const launch=await personal.custody.prepare({executable:'/bin/true'});
 expect(JSON.parse(await readFile(join(launch.env.PI_COFFEE_CUSTODY_DIR,'command.json'),'utf8')).groupLock).toEqual(f.live);
 const child=spawn(process.execPath,[launch.cliPath],{env:{PATH:process.env.PATH,...launch.env},stdio:'ignore'});
 expect((await once(child,'exit'))[0]).toBe(0);
 expect(await personal.custody.state()).toEqual({state:'quiescent'});
 expect((await new NativeWriterCustody(f.writers,{lock:f.lock}).state()).state).toBe('unknown');
 await ownership.closed();
 await f.privateWrite(f.stateFile,{...f.state,state:'quiescent',nativeStatus:0});
 expect((await personal.custody.state()).state).toBe('unknown');
});
it('rejects unverified volumes, non-personal sources, live locks and stale owner generations',async()=>{
 const f=await fixture();
 await expect(f.reclaim(undefined,randomUUID())).rejects.toThrow();
 await expect(reclaimPersonalDevice([f.root],{...f.options,personal:false},volume)).rejects.toThrow();
 const preview=await f.reclaim();
 const concurrent=acquireFileLease(f.lock,'shared');
 try{await expect(f.reclaim(preview.digest)).rejects.toThrow();}finally{concurrent!.release();}
 await f.privateWrite(f.record,{...f.owner,epoch:randomUUID()});
 await expect(f.reclaim(preview.digest)).rejects.toThrow();
 await expect(lstat(join(f.runtime,'device-reclaim.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it.each(['same boot','digest','lock inode','parent inode','pending restore','missing history'])('fails closed on %s',async fault=>{
 const f=await fixture();
 if(fault==='same boot'){
  const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  const cmd={...f.command,boot};await f.privateWrite(f.launchFile,cmd);
  await f.privateWrite(f.stateFile,{...f.state,boot,commandDigest:sha(JSON.stringify(cmd))});
 }
 if(fault==='digest')await f.privateWrite(f.stateFile,{...f.state,commandDigest:'1'.repeat(64)});
 if(fault==='lock inode')await f.privateWrite(f.record,{...f.owner,ino:f.owner.ino+1});
 if(fault==='parent inode')await f.privateWrite(f.binding,{...f.old,parentIno:f.old.parentIno+1});
 if(fault==='pending restore')await f.privateWrite(join(f.runtime,'publication.json'),{schema:1,groupId:'personal',pending:[{}]});
 if(fault==='missing history')await rm(f.stateFile);
 await expect(f.reclaim()).rejects.toThrow();
});

it('retains the exact prior operator warning and refuses replay or removal of the audited mapping',async()=>{
 const f=await fixture();
 const marker=join(f.root,'unmanaged-writer-seen');
 const warning='Uncoordinated native writer; reconcile before capture.\n';
 await writeFile(marker,warning,{mode:0o600});
 const info=await lstat(marker,{bigint:true});
 const digest=sha(JSON.stringify([marker,String(f.old.dev),String(info.ino),String(info.ctimeNs),warning,f.old]));
 const prior={...f.owner,personalWarning:digest};await f.privateWrite(f.record,prior);
 const preview=await f.reclaim();await f.reclaim(preview.digest);
 const mapping=join(f.runtime,'device-reclaim.json');
 const raw=await readFile(mapping,'utf8');
 expect(sha(raw)).toBe(preview.digest);
 expect(JSON.parse(raw).previous).toEqual([{file:f.record,receipt:prior}]);
 expect(await readFile(marker,'utf8')).toBe(warning);
 await expect(f.reclaim(preview.digest)).rejects.toThrow();
 await expect(PersonalBackup.open(f.root)).rejects.toThrow();
 await writeFile(mapping,raw+'\n');
 await expect(acquireHostData([f.root],f.root,f.options)).rejects.toThrow();
});
it('will only resume a partially published mapping with its original complete review',async()=>{
 const f=await fixture();
 const preview=await f.reclaim();await f.reclaim(preview.digest);
 // The sidecar was published, but the owner receipt is still on the old epoch.
 await f.privateWrite(f.record,f.owner);
 await expect(acquireHostData([f.root],f.root,f.options)).rejects.toThrow();
 await expect(f.reclaim('f'.repeat(64))).rejects.toThrow();
 expect(await f.reclaim(preview.digest)).toEqual({...preview,applied:true});
});

it.each(['history','unmanaged-revision','source-qualification'])('does not translate a newer %s receipt as a legacy source',async kind=>{
 const f=await fixture();
 if(kind==='history')await f.privateWrite(f.record,{...f.owner,history:{members:'a'.repeat(64)}});
 else await f.privateWrite(join(f.runtime,kind+'.json'),{});
 const before=await readFile(f.record);
 await expect(f.reclaim()).rejects.toThrow();
 expect(await readFile(f.record)).toEqual(before);
 await expect(lstat(join(f.runtime,'device-reclaim.json'))).rejects.toMatchObject({code:'ENOENT'});
});

it('SV-34 recognizes two further boots and the return to the original st_dev without replacing the original lock or granting backup',async()=>{
 const f=await fixture(),preview=await f.reclaim();
 await f.reclaim(preview.digest);
 const original=await readFile(f.binding),mapping=await readFile(join(f.runtime,'device-reclaim.json'));
 kernel.asset=sha('trusted-disk');kernel.epoch='device-reclaim-'+preview.digest;
 const reconcile=()=>reconcilePersonalVolume([f.root],f.options);
 expect(await reconcile()).toEqual({generation:1,changed:true});
 let retired='';
 for(const [index,delta] of [10,20,1,0].entries()){
  const current=JSON.parse(await readFile(f.record,'utf8'));
  const id=randomUUID(),dir=join(f.writers,id);
  await mkdir(dir,{mode:0o700});
  const groupLock=sourceGroupLockIdentity(f.lock);
  const command={...f.command,id,groupLock,boot:kernel.boot||randomUUID(),personalDevice:current.personalDevice,personalGeneration:index+1};
  await f.privateWrite(join(dir,'command.json'),command);
  retired=join(dir,'state.json');
  await f.privateWrite(retired,{...f.state,id,boot:command.boot,state:'quiescent',nativeStatus:0,commandDigest:sha(JSON.stringify(command)),groupLock});
  kernel.boot=randomUUID();kernel.delta=delta;
  await expect(acquireHostData([f.root],f.root,f.options)).rejects.toThrow();
  expect(await reconcile()).toEqual({generation:index+2,changed:true});
  expect(await reconcile()).toEqual({generation:index+2,changed:false});
 }
 kernel.boot='';
 const owner=await acquireHostData([f.root],f.root,f.options);
 const personal=await PersonalBackup.open(f.root,owner.personalDevice);
 expect((await personal.sourceProof()).known).toBe(false);
 const launch=await personal.custody.prepare({executable:'/bin/true'});
 const child=spawn(process.execPath,[launch.cliPath],{env:{PATH:process.env.PATH,...launch.env},stdio:'ignore'});
 expect((await once(child,'exit'))[0]).toBe(0);
 await owner.closed();
 expect(await readFile(f.binding)).toEqual(original);
 expect(await readFile(join(f.runtime,'device-reclaim.json'))).toEqual(mapping);
 const state=JSON.parse(await readFile(retired,'utf8'));
 await f.privateWrite(retired,{...state,nativeStatus:3});
 expect((await personal.custody.state()).state).toBe('unknown');
});

it('SV-17 requires every root pin and resumes only the same interrupted decision under all leases',async()=>{
 const f=await fixture(),other=join(f.root,'other');
 await mkdir(other,{mode:0o700});
 const file=join(f.root,'.pi-coffee-host-ownership',sha(other)+'.lock');
 await writeFile(file,'',{mode:0o600});
 await f.privateWrite(file+'.json',{...f.owner,ino:(await lstat(file)).ino});
 const data=[f.root,other];
 const {digest}=await reclaimPersonalDevice(data,f.options,volume);
 await reclaimPersonalDevice(data,f.options,volume,digest);
 kernel.asset=sha('inventory');kernel.epoch='device-reclaim-'+digest;
 const reconcile=()=>reconcilePersonalVolume(data,f.options);
 await reconcile();
 const before=await readFile(f.record);
 kernel.delta=1;kernel.boot=randomUUID();
 expect(await reconcile()).toEqual({generation:2,changed:true});
 await writeFile(f.record,before);
 await expect(acquireHostData(data,f.root,f.options)).rejects.toThrow();
 await expect(acquireHostData([other],other,f.options)).rejects.toThrow();
 const held=acquireFileLease(file,'exclusive',false);
 try{await expect(reconcile()).rejects.toThrow();}finally{held!.release();}
 await expect(new NativeWriterCustody(f.writers,{lock:f.lock}).prepare({executable:'/bin/true'})).rejects.toThrow();
 const changed=JSON.parse(before.toString());
 await f.privateWrite(f.record,{...changed,epoch:randomUUID()});
 await expect(reconcile()).rejects.toThrow();
 await writeFile(f.record,before);
 expect(await reconcile()).toEqual({generation:2,changed:true});
 const owner=await acquireHostData(data,f.root,f.options);
 await expect(acquireHostData(data,f.root,f.options)).rejects.toThrow('already owned');
 await owner.closed();
});

it.each(['missing asset','same boot','other disk','active owner','changed alert','tampered prior','old history','writer','publication'])(
 'SV-34 refuses %s without publishing a new owner',async fault=>{
 const f=await fixture(),{digest}=await f.reclaim();
 await f.reclaim(digest);
 kernel.asset=sha('trusted-disk');kernel.epoch='device-reclaim-'+digest;
 const reconcile=()=>reconcilePersonalVolume([f.root],f.options);
 await reconcile();
 if(fault!=='same boot')kernel.boot=randomUUID();
 kernel.delta=7;
 if(fault==='missing asset')kernel.asset='';
 if(fault==='other disk')kernel.asset=sha('clone');
 if(fault==='active owner')await f.privateWrite(f.record,{...JSON.parse(await readFile(f.record,'utf8')),state:'active'});
 if(fault==='changed alert')await writeFile(join(f.root,'unmanaged-writer-seen'),'Uncoordinated native writer; reconcile before capture.\n',{mode:0o600});
 if(fault==='tampered prior')await f.privateWrite(join(f.runtime,'device-reclaim.json'),{});
 if(fault==='old history')await f.privateWrite(f.stateFile,{...f.state,state:'quiescent',nativeStatus:0});
 if(fault==='publication')await f.privateWrite(join(f.runtime,'publication.json'),{schema:1,groupId:'personal',pending:[{}]});
 const held=fault==='writer'?acquireFileLease(f.lock,'shared',false):undefined;
 const prior=await readFile(f.record);
 try{await expect(reconcile()).rejects.toThrow();}finally{held?.release();}
 expect(await readFile(f.record)).toEqual(prior);
 await expect(lstat(join(f.runtime,'device-generation-2.json'))).rejects.toMatchObject({code:'ENOENT'});
});

it('SV-33 uses the boot handoff only for a proven renumbering, never for enrollment or scheduled backup',async()=>{
 const f=await fixture(),{digest}=await f.reclaim();
 await f.reclaim(digest);
 kernel.asset=sha('inventory');kernel.epoch='device-reclaim-'+digest;
 const authorize=vi.fn(async()=>{});
 const automatic=()=>reconcilePersonalVolume([f.root],f.options,{confirm:authorize,assertConnected:()=>{}});
 await expect(automatic()).rejects.toThrow();
 expect(authorize).not.toHaveBeenCalled();
 await reconcilePersonalVolume([f.root],f.options);
 kernel.delta=2;kernel.boot=randomUUID();
 const schedule=join(f.root,'schedule');
 await mkdir(schedule,{mode:0o700});
 const policy=join(schedule,'policy.json');
 await f.privateWrite(policy,{enabled:true,hour:4});
 const original=await readFile(policy);
 const backup=acquireFileLease(join(schedule,'runner.lock'),'exclusive');
 try{await expect(automatic()).rejects.toThrow();}finally{backup!.release();}
 expect(authorize).not.toHaveBeenCalled();
 await expect(reconcilePersonalVolume([f.root],f.options,{confirm:async()=>{throw Error('stale supervisor');},assertConnected:()=>{}})).rejects.toThrow('stale supervisor');
 expect(await automatic()).toEqual({generation:2,changed:true});
 const timer=acquireFileLease(join(schedule,'runner.lock'),'exclusive',false);
 try{expect(await automatic()).toEqual({generation:2,changed:false});}finally{timer!.release();}
 expect(authorize).toHaveBeenCalledTimes(1);
 expect(await readFile(policy)).toEqual(original);
 await expect(lstat(join(schedule,'state.json'))).rejects.toMatchObject({code:'ENOENT'});
 const owner=await acquireHostData([f.root],f.root,f.options);
 const personal=await PersonalBackup.open(f.root,owner.personalDevice);
 expect((await personal.sourceProof()).known).toBe(false);
 await owner.closed();
});

it.each(['before write','during sync'])('stops a renumbering when the boot window expires %s',async phase=>{
 const f=await fixture(),{digest}=await f.reclaim();
 await f.reclaim(digest);
 kernel.asset=sha('inventory');kernel.epoch='device-reclaim-'+digest;
 await reconcilePersonalVolume([f.root],f.options);
 const owner=await readFile(f.record);
 kernel.delta=7;kernel.boot=randomUUID();
 const confirm=vi.fn(async()=>{
  kernel.expired=phase==='before write';
  kernel.expireOnSync=phase==='during sync';
 });
 const expired=()=>{if(kernel.expired)throw Error('expired');};
 await expect(reconcilePersonalVolume([f.root],f.options,{confirm,assertConnected:expired})).rejects.toMatchObject({reason:'volume_window'});
 expect(confirm).toHaveBeenCalledTimes(1);
 expect(await readFile(f.record)).toEqual(owner);
 await expect(lstat(join(f.runtime,'device-generation-2.json'))).rejects.toMatchObject({code:'ENOENT'});
});

it('SV-35 binds a proven history layer to the enrolled volume and original activity directory',async()=>{
 const f=await fixture(),{digest}=await f.reclaim();
 await f.reclaim(digest);
 kernel.asset=sha('trusted-disk');kernel.epoch='device-reclaim-'+digest;
 await reconcilePersonalVolume([f.root],f.options);
 const upper=join(f.root,'upper'),lower=join(f.root,'lower');
 await rename(f.writers,upper);
 await cp(upper,lower,{recursive:true});await cp(lower,f.writers,{recursive:true});
 await rm(join(upper,f.command.id),{recursive:true});await rm(join(upper,'group-lock.json'));
 layered={upper,lower,identity:sha('verified mount'),mount:'23',devices:new Set([f.live.dev])};
 const calls:any={};
 const timing={begin:(name:string)=>(_status:string,counts:any)=>{calls[name]=counts;}};
 const owner=await acquireHostData([f.root],f.root,f.options,undefined,timing as any);
 expect(calls.startupWriters).toMatchObject({compared:1,files:2});
 await owner.closed();
 expect(calls.shutdownWriters).toMatchObject({sealed:1,checked:0,files:0,historyEntries:0});
});
