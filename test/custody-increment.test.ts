import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm,copyFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {sourceGroupLockIdentity} from '../src/host/source-group-lock.js';
import {acquireFileLease} from '../src/host/linux-file-lease.js';
import {saveCustodyIndex} from '../src/host/custody-history.js';
import {sha} from '../src/host/restore-files.js';

// Only substitute the privileged mount witness. Real kernel file leases,
// launch digests, indexes and receipt scans are exercised in the private root.
let layers:any,dir:string;
vi.mock('../src/host/custody-layers.js',()=>({custodyLayers:async()=>layers}));
afterEach(async()=>{layers=undefined;if(dir)await rm(dir,{recursive:true,force:true});});
async function fixture(count:number){
 dir=await mkdtemp('/tmp/coffee-history-');
 const runtime=join(dir,'personal'),root=join(runtime,'writers'),lower=join(dir,'lower'),upper=join(dir,'upper');
 for(const path of [root,lower,upper])await mkdir(path,{mode:0o700,recursive:true});
 const lock=join(runtime,'writers.lock'),identity=sourceGroupLockIdentity(lock,true);
 await writeFile(join(root,'group-lock.json'),JSON.stringify(identity),{mode:0o600});
 await copyFile(join(root,'group-lock.json'),join(lower,'group-lock.json'));
 layers={lower,upper,identity:sha('isolated mount')};
 const add=async(where:string)=>{
  const id=randomUUID(),boot=randomUUID(),entry=join(root,id);
  await mkdir(entry,{mode:0o700});await mkdir(join(where,id),{mode:0o700});
  const command=JSON.stringify({schema:2,id,boot,groupLock:identity,executable:'/bin/true',args:[]});
  await writeFile(join(entry,'command.json'),command,{mode:0o600});
  const state=join(entry,'state.json');
  await writeFile(state,JSON.stringify({schema:2,id,boot,groupLock:identity,state:'quiescent',nativeStatus:0,
    commandDigest:sha(command)}),{mode:0o600});
  return {state,id};
 };
 for(let i=0;i<count;i++)await add(lower);
 const custody=new NativeWriterCustody(root,{lock});
 const scan=async(previous?:any)=>{
  const lease=acquireFileLease(lock,'exclusive',false)!;
  const counts={sealed:0,compared:0,found:0,checked:0,files:0,bytes:0,upTo1KiB:0,upTo8KiB:0,above8KiB:0};
  try{
   const history=await custody.hostHistory(lease,previous,counts);
   await saveCustodyIndex(dir,history);
   return {history,counts};
  }finally{lease.release();}
 };
 return {scan,add:()=>add(upper),runtime,root,upper};
}
it.each([2,32])('SV-35 reads the same one active pair with %i sealed launches and detects a changed active receipt',async size=>{
 const f=await fixture(size);
 const base=await f.scan();
 expect(base.counts.compared).toBe(size);
 const active=await f.add();
 const next=await f.scan(base.history);
 expect(next.counts).toMatchObject({sealed:size,checked:1,files:2,activeEntries:1,historyEntries:0});
 const state=JSON.parse(await readFile(active.state,'utf8'));
 await writeFile(active.state,JSON.stringify({...state,commandDigest:sha('changed')}));
 await expect(f.scan(next.history)).rejects.toThrow();
});
it('SV-35 falls back on a corrupted checkpoint and never seals a writable history',async()=>{
 const f=await fixture(3),base=await f.scan();
 await writeFile(join(f.runtime,'writers-index-'+base.history.members+'.json'),'{}');
 const checked=await f.scan(base.history);
 expect(checked.counts).toMatchObject({checked:3,files:6,sealed:0,fallbackCheckpoint:1});
 layers=undefined;
 const full=await f.scan(checked.history);
 expect(full.counts).toMatchObject({checked:3,files:6,sealed:0,fallbackWritable:1});
});
it('SV-17 refuses a missing previously recorded active writer even if a new one appears',async()=>{
 const f=await fixture(3),prior=await f.add(),base=await f.scan();
 for(const root of [f.root,f.upper])await rm(join(root,prior.id),{recursive:true});
 await f.add();
 await expect(f.scan(base.history)).rejects.toThrow();
});
