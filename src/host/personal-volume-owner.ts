import {fstatSync} from 'node:fs';
import {join} from 'node:path';
import {acquireFileLease,type FileLease} from './linux-file-lease.js';
import {NativeWriterCustody} from './native-custody.js';
import {assertNoPublication} from './personal-reclaim.js';
import {bootId,personalChain,privateReceiptText,refuseReclaim,volumeRecord,volumeWitness,type VolumeReceipt} from './personal-device.js';
import {durableJson,exists,privateDir,sha} from './restore-files.js';
import {sourceGroupLockIdentity} from './source-group-lock.js';
import type {CustodyHistory} from './custody-history.js';

type Owner={schema:1;dev:number;ino:number;epoch:string;state:'closed';personalDevice:string;
  personalGeneration?:number;personalWarning?:string;history?:CustodyHistory};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const digest=/^[0-9a-f]{64}$/;

/** Standalone, offline Host maintenance. No service, scheduler, native writer
 * or backup starts here. Only a completely closed prior epoch may advance. */
export async function reconcileStoppedVolume(input:{
  backup:string;roots:string[];claims:Map<string,'exclusive'|'shared'>;
  warning:(oldDev?:number)=>string|undefined;assertRoots:()=>void;
  automatic?:(proof:string)=>Promise<void>;
}){
  const {backup,roots,claims}=input;
  const runtime=join(backup,'personal'),root=join(runtime,'writers'),lock=join(runtime,'writers.lock');
  const scheduler=join(backup,'schedule/runner.lock');
  const leases:FileLease[]=[];
  const take=(path:string)=>{
    const lease=acquireFileLease(path,'exclusive',false);
    if(!lease)throw refuseReclaim();
    leases.push(lease);
    return lease;
  };
  try{
    await privateDir(runtime);
    const to=sourceGroupLockIdentity(lock),boot=await bootId();
    const read=async(file:string):Promise<Owner>=>JSON.parse(await privateReceiptText(file,to.dev));
    const owners:{file:string;ino:number;current:Owner}[]=[];
    for(const path of [...claims.keys()].sort()){
      const {dev,ino}=fstatSync(take(path).fd),file=path+'.json';
      if(dev!==to.dev||!Number.isSafeInteger(ino))throw refuseReclaim();
      if(claims.get(path)==='shared'){
        if(await exists(file))throw refuseReclaim();
      }else owners.push({file,ino,current:await read(file)});
    }
    if(!owners.length)throw refuseReclaim();
    const n=Math.min(...owners.map(({current})=>current.personalGeneration??0));
    const prior=owners.find(({current})=>(current.personalGeneration??0)===n)?.current;
    if(!prior||!(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(prior.epoch)||
       prior.epoch===(n?'volume-':'device-reclaim-')+prior.personalDevice))throw refuseReclaim();
    const chain=await personalChain(backup,n,prior.personalDevice);
    const last=chain[n].receipt,oldDev=last.to.dev;
    if(input.automatic&&!n)throw refuseReclaim();
    if(!same(roots,last.roots)||(!n&&oldDev!==to.dev)||
       (n&&oldDev!==to.dev&&boot===last.boot))throw refuseReclaim();
    const path=volumeRecord(backup,n+1);
    const pending=await exists(path)?await privateReceiptText(path,to.dev):undefined;
    if(input.automatic&&oldDev===to.dev){
      // The crash path may still carry an active epoch. It can only be
      // resolved in acquireHostData under the original handoff challenge.
      if(pending!==undefined||owners.some(({current})=>current.personalDevice!==prior.personalDevice||
         current.personalGeneration!==n||current.dev!==to.dev))throw refuseReclaim();
      return {generation:n,changed:false};
    }
    const scheduled=await exists(scheduler);
    if(scheduled)take(scheduler);
    const writer=take(lock);
    const witness=()=>volumeWitness(backup,chain,[...claims.keys()]);
    const evidence=await witness(),oldWarning=input.warning(oldDev),warning=input.warning();
    const saved:VolumeReceipt|undefined=pending===undefined?undefined:JSON.parse(pending);
    if((!n&&prior.epoch!==evidence.epoch)||saved&&!Array.isArray(saved.previous))throw refuseReclaim();
    const previous:VolumeReceipt['previous']=[];
    for(const [i,{file,ino,current}] of owners.entries()){
      const record=saved?saved.previous[i]?.receipt as Owner:current;
      const original=chain[0].receipt.previous[i];
      if(!original||original.file!==file||(original.receipt as Owner).ino!==ino||
         !record||record.schema!==1||record.ino!==ino||record.dev!==oldDev||
         record.personalGeneration!==(n||undefined)||record.personalDevice!==prior.personalDevice||
         record.state!=='closed'||record.epoch!==prior.epoch||typeof record.epoch!=='string'||
         !same(record.history,prior.history)||record.history!==undefined&&(!digest.test(record.history.members)||
            record.history.seal!==undefined&&(!n||!digest.test(record.history.seal)))||
         record.personalWarning!==oldWarning||
         Object.keys(record).some(key=>!['schema','ino','dev','epoch','state','personalDevice','personalGeneration','personalWarning','history'].includes(key)))throw refuseReclaim();
      previous.push({file,receipt:record});
    }
    const check=async()=>{
      input.assertRoots();
      await assertNoPublication(backup);
      if(await exists(scheduler)!==scheduled||await bootId()!==boot||!same(sourceGroupLockIdentity(lock),to)||
         input.warning(oldDev)!==oldWarning||input.warning()!==warning||
         await exists(volumeRecord(backup,n+2))||!same(await witness(),evidence))throw refuseReclaim();
      await personalChain(backup,n,prior.personalDevice);
      leases.forEach(lease=>lease.assertHeld());
    };
    await check();
    if(n&&oldDev===to.dev){
      if(pending!==undefined)throw refuseReclaim();
      return {generation:n,changed:false};
    }
    const counts={found:0,checked:0,sealed:0,compared:0,files:0,bytes:0,upTo1KiB:0,upTo8KiB:0,above8KiB:0};
    const {history}=await new NativeWriterCustody(root,{lock}).inspectVolumeGeneration(chain,writer,prior.history,counts);
    const receipt:VolumeReceipt={schema:2,kind:'personal-volume',generation:n+1,parent:prior.personalDevice,
      asset:evidence.asset,objects:evidence.objects,boot,roots,volume:last.volume,from:last.from,to,history,previous,warning};
    const raw=JSON.stringify(receipt),pin=sha(raw);
    if(Buffer.byteLength(raw)>65536||pending!==undefined&&pending!==raw)throw refuseReclaim();
    if(input.automatic)await input.automatic(pin);
    const next=(ino:number):Owner=>({schema:1,dev:to.dev,ino,epoch:'volume-'+pin,state:'closed',
      personalDevice:pin,personalGeneration:n+1,personalWarning:warning,
      history:prior.history&&{members:prior.history.members}});
    // Every owner must be the reviewed input or this exact durable decision.
    // A partial decision prevents Host acquisition until all pins agree.
    for(const [i,{file,current,ino}] of owners.entries()){
      if(!same(await read(file),current)||!same(current,previous[i].receipt)&&!same(current,next(ino)))throw refuseReclaim();
    }
    await check();
    if(pending===undefined){
      if(await exists(path))throw refuseReclaim();
      await durableJson(path,receipt);
    }
    for(const {file,current,ino} of owners){
      leases.forEach(lease=>lease.assertHeld());
      if(await privateReceiptText(path,to.dev)!==raw||!same(await read(file),current))throw refuseReclaim();
      if(!same(current,next(ino)))await durableJson(file,next(ino));
    }
    await check();
    if(await privateReceiptText(path,to.dev)!==raw)throw refuseReclaim();
    for(const {file,ino} of owners)if(!same(await read(file),next(ino)))throw refuseReclaim();
    return {generation:n+1,changed:true};
  }finally{for(const lease of leases.reverse())lease.release();}
}
