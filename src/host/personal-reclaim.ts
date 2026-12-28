import {fstatSync} from 'node:fs';
import {lstat,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {acquireFileLease,type FileLease} from './linux-file-lease.js';
import {durableJson,exists,privateDir,readJson,sha} from './restore-files.js';
import {sourceGroupLockIdentity} from './source-group-lock.js';
import {NativeWriterCustody} from './native-custody.js';
import {assertPersonalVolume} from './personal-volume.js';
import {bootId,deviceRecord,originalLock,privateReceiptText,refuseReclaim,volumeRecord,type DeviceReceipt} from './personal-device.js';

const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const hash=(value:unknown)=>sha(JSON.stringify(value));
const owned=(digest:string,dev:number,ino:number,personalWarning?:string)=>({
  schema:1,dev,ino,epoch:'device-reclaim-'+digest,state:'closed',personalWarning,personalDevice:digest,
});

// Do not run ManagedPublicationGate.reconcile() during a dry run: it writes.
export async function assertNoPublication(backup:string){
  const gate=join(backup,'personal/publication.json'),restore=join(backup,'restore-runtime');
  if(await exists(gate)){
    const current=await readJson(gate);
    if(current.schema!==1||current.groupId!=='personal'||!Array.isArray(current.pending)||current.pending.length)throw refuseReclaim();
  }
  if(await exists(restore)){
    await privateDir(restore);
    for(const name of await readdir(restore)){
      if(!/^[a-f0-9-]{36}\.json$/.test(name))continue;
      const plan=await readJson(join(restore,name));
      if(plan.id!==name.slice(0,-5) || plan.schemaVersion!==1 ||
         !(plan.phase==='complete'&&['completed','completed-after-cancel'].includes(plan.state) ||
           plan.state==='cancelled'&&!plan.publicationAttempted&&!plan.approvedBy))throw refuseReclaim();
    }
  }
}

/** Offline, one-time, single-filesystem migration. Previews never create locks.
 * The immutable mapping preserves all original ownership records and doubles
 * as a recovery journal for a torn multi-root publication. No services start. */
export async function reclaimStoppedPersonal(input:{
  volume:string;backup:string;roots:string[];claims:Map<string,'exclusive'|'shared'>;
  warning:(oldDev?:number)=>string|undefined;assertRoots:()=>void;approval?:string;
}){
  const {volume,backup,roots,claims,approval}=input;
  const runtime=join(backup,'personal'),root=join(runtime,'writers'),lock=join(runtime,'writers.lock');
  const path=deviceRecord(backup), leases:FileLease[]=[];
  const take=(file:string)=>{
    const lease=acquireFileLease(file,'exclusive',false);
    if(!lease)throw refuseReclaim();
    leases.push(lease);return fstatSync(lease.fd);
  };
  await privateDir(runtime);
  const initial=sourceGroupLockIdentity(lock);
  const validateVolume=()=>assertPersonalVolume(volume,initial.dev,[...roots,...claims.keys(),root,lock]);
  await validateVolume();
  try {
    // No bind aliases or concurrent owners, including sibling scopes. A prior
    // receipt for a shared ancestor requires review by its separate owner.
    const owners:{file:string;ino:number}[]=[];
    for(const file of [...claims.keys()].sort()){
      const info=take(file),record=file+'.json';
      if(info.dev!==initial.dev || !Number.isSafeInteger(info.ino))throw refuseReclaim();
      if(claims.get(file)==='shared'){
        if(await exists(record))throw refuseReclaim();
      }else owners.push({file:record,ino:info.ino});
    }
    if(!owners.length)throw refuseReclaim();
    const scheduler=join(backup,'schedule/runner.lock');
    const scheduled=await exists(scheduler);
    if(scheduled)take(scheduler);
    take(lock);
    if(await exists(volumeRecord(backup,1)))throw refuseReclaim();
    const from=await originalLock(root,initial), boot=await bootId(),warning=input.warning();
    const oldWarning=input.warning(from.dev);
    const savedText=await exists(path)?await privateReceiptText(path,initial.dev):undefined;
    const saved:DeviceReceipt|undefined=savedText===undefined?undefined:JSON.parse(savedText);
    if(savedText!==undefined && (!saved || JSON.stringify(saved)!==savedText))throw refuseReclaim();
    if(saved && (!Array.isArray(saved.previous)||saved.previous.length!==owners.length))throw refuseReclaim();
    const savedDigest=saved?hash(saved):undefined;
    const previous:DeviceReceipt['previous']=[];
    let priorEpoch:string|undefined,priorState:string|undefined,done=0;
    const current:unknown[]=[];
    for(const {file,ino} of owners){
      const info=await lstat(file);
      if(info.mode&0o077 || info.dev!==initial.dev || info.size>8192)throw refuseReclaim();
      const value=await readJson(file);
      current.push(value);
      const old=saved?.previous[previous.length];
      const prior=old ? old.receipt as typeof value : value;
      if(saved && (!old || file!==old.file)) throw refuseReclaim();
      if(!same(value,prior)){
        if(!savedDigest || !same(value,owned(savedDigest,initial.dev,ino,warning)))throw refuseReclaim();
        done++;
      }
      if(!prior || prior.schema!==1 || prior.dev!==from.dev || prior.ino!==ino ||
         !['closed','active'].includes(prior.state) || !/^[0-9a-f-]{36}$/.test(prior.epoch) ||
         prior.personalWarning!==oldWarning || (priorEpoch && prior.epoch!==priorEpoch) ||
         (priorState && prior.state!==priorState) ||
         Object.keys(prior).some(key=>!['schema','dev','ino','epoch','state','personalWarning'].includes(key)))throw refuseReclaim();
      priorEpoch=prior.epoch;priorState=prior.state;
      previous.push({file,receipt:prior});
    }
    if(done===owners.length)throw refuseReclaim();
    const check=async()=>{
      input.assertRoots();
      await validateVolume();
      await assertNoPublication(backup);
      if(await exists(scheduler)!==scheduled || await bootId()!==boot || !same(initial,sourceGroupLockIdentity(lock)) ||
          !same(from,await originalLock(root,initial)) || input.warning()!==warning ||
          input.warning(from.dev)!==oldWarning)throw refuseReclaim();
      leases.forEach(lease=>lease.assertHeld());
    };
    await check();
    const history=await new NativeWriterCustody(root,{lock}).inspectRetiredWriters();
    const receipt:DeviceReceipt={schema:1,kind:'personal-device-reclaim',boot,volume,roots,from,to:initial,history,previous,warning};
    const digest=hash(receipt);
    if(Buffer.byteLength(JSON.stringify(receipt))>65536 || (savedDigest&&digest!==savedDigest))throw refuseReclaim();
    await check();
    for(const [index,{file}] of owners.entries())if(!same(current[index],await readJson(file)))throw refuseReclaim();
    if(approval===undefined)return {digest,applied:false};
    if(approval!==digest)throw refuseReclaim();
    if(!saved){
      if(await exists(path))throw refuseReclaim();
      await durableJson(path,receipt);
    }
    for(const [index,{file,ino}] of owners.entries()){
      await check();
      if(sha(await privateReceiptText(path,initial.dev))!==digest||!same(current[index],await readJson(file)))throw refuseReclaim();
      const next=owned(digest,initial.dev,ino,warning);
      if(!same(current[index],next))await durableJson(file,next);
    }
    await check();
    for(const {file,ino} of owners)if(!same(await readJson(file),owned(digest,initial.dev,ino,warning)))throw refuseReclaim();
    if(sha(await privateReceiptText(path,initial.dev))!==digest)throw refuseReclaim();
    return {digest,applied:true};
  }finally{for(const lease of leases.reverse())lease.release();}
}
