import {constants} from 'node:fs';
import {lstat,open,readFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {sourceGroupLockIdentity,type SourceGroupLockIdentity} from './source-group-lock.js';
import {exists,privateDir,sha} from './restore-files.js';
import {assertPersonalVolume,registeredAsset} from './personal-volume.js';
import {custodyLayers} from './custody-layers.js';

export type RetiredWriters={count:number;digest:string};
export type DeviceReceipt={
  schema:1; kind:'personal-device-reclaim'; boot:string; volume:string; roots:string[];
  from:SourceGroupLockIdentity; to:SourceGroupLockIdentity; history:RetiredWriters;
  previous:{file:string;receipt:unknown}[]; warning?:string;
};
export type VolumeReceipt=Omit<DeviceReceipt,'schema'|'kind'> & {
  schema:2;kind:'personal-volume';generation:number;parent:string;asset:string;objects:string;
};
export type PersonalDevice={digest:string;receipt:DeviceReceipt|VolumeReceipt};
const verified = new WeakSet<PersonalDevice>();
export const refuseReclaim=()=>Error('Personal device re-enrollment refused');
export const deviceRecord=(backup:string)=>join(backup,'personal/device-reclaim.json');
export const volumeRecord=(backup:string,n:number)=>n===0?deviceRecord(backup):join(backup,'personal/device-generation-'+n+'.json');
export const generationOf=(device:PersonalDevice)=>device.receipt.schema===1?0:device.receipt.generation;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const hash=/^[a-f0-9]{64}$/;

/** Device handoff binds byte-exact journal entries. Private paths, no
 * symlinks/hard links, and detect replacement during reads. */
export async function privateReceiptText(path:string,dev:number|ReadonlySet<number>) {
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before=await file.stat({bigint:true});
    if(!before.isFile() || before.nlink!==1n || before.mode&0o077n || Number(before.uid)!==process.getuid?.() ||
       before.size>65536n || (typeof dev==='number'?Number(before.dev)!==dev:!dev.has(Number(before.dev))))throw refuseReclaim();
    const bytes=await file.readFile();
    const after=await lstat(path,{bigint:true});
    if(before.dev!==after.dev || before.ino!==after.ino || before.ctimeNs!==after.ctimeNs ||
       Number(before.size)!==bytes.length)throw refuseReclaim();
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  }finally{await file.close();}
}
export async function bootId(){
  const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(boot))throw refuseReclaim();
  return boot;
}
export async function originalLock(root:string, live:SourceGroupLockIdentity,allowReturn=false) {
  const layers=allowReturn?await custodyLayers(root):undefined;
  const dir=await privateDir(root);
  if (root!==join(dirname(live.path),'writers') || live.path!==join(dirname(root),'writers.lock') ||
      (layers?(await privateDir(layers.upper)).dev:dir.dev)!==live.dev || live.dev!==live.parentDev) throw refuseReclaim();
  const original=JSON.parse(await privateReceiptText(join(root,'group-lock.json'),layers?.devices??live.dev)) as SourceGroupLockIdentity;
  if(!Number.isSafeInteger(original.dev)||original.dev<=0||(!allowReturn&&original.dev===live.dev) ||
     JSON.stringify(original)!==JSON.stringify({...live,dev:original.dev,parentDev:original.dev}))throw refuseReclaim();
  return original;
}

/** The digest comes from the independently held Host ownership receipts. Do
 * not let a sidecar, environment variable or an ordinary custody caller choose
 * which historical device numbers to accept. */
export async function personalChain(backup:string,generation:number,digest:string){
  if(!Number.isSafeInteger(generation)||generation<0||!hash.test(digest))throw refuseReclaim();
  const current=sourceGroupLockIdentity(join(backup,'personal/writers.lock'));
  const from=await originalLock(join(backup,'personal/writers'),current,generation>0);
  const chain:PersonalDevice[]=[];
  for(let n=0;n<=generation;n++){
    const raw=await privateReceiptText(volumeRecord(backup,n),current.dev);
    const receipt=JSON.parse(raw) as PersonalDevice['receipt'];
    const prior=chain[n-1],dev=receipt.to.dev;
    if(JSON.stringify(receipt)!==raw||!same(receipt.from,from)||!Number.isSafeInteger(dev)||dev<=0||
       !same(receipt.to,{...current,dev,parentDev:dev})||!Array.isArray(receipt.roots)||
       !receipt.roots.includes(resolve(backup))||!Number.isSafeInteger(receipt.history.count)||
       receipt.history.count<(n?0:1)||!hash.test(receipt.history.digest))throw refuseReclaim();
    if(n===0){
      if(receipt.schema!==1||receipt.kind!=='personal-device-reclaim'||dev===from.dev)throw refuseReclaim();
    }else if(receipt.schema!==2||receipt.kind!=='personal-volume'||receipt.generation!==n||
        receipt.parent!==prior.digest||receipt.volume!==prior.receipt.volume||!same(receipt.roots,prior.receipt.roots)||
        !hash.test(receipt.asset)||!hash.test(receipt.objects)||
        (n===1)!==(dev===prior.receipt.to.dev)||
        (prior.receipt.schema===2&&(prior.receipt.asset!==receipt.asset||prior.receipt.objects!==receipt.objects||
         prior.receipt.boot===receipt.boot)))throw refuseReclaim();
    chain.push({digest:sha(raw),receipt});
  }
  if(chain[generation].digest!==digest)throw refuseReclaim();
  return chain;
}

/** Check evidence across boots without conflating st_dev with the identity of
 * the directory, its owner, the storage asset, or any of the physical locks. */
export async function volumeWitness(backup:string,chain:PersonalDevice[],claims:string[]){
  const current=sourceGroupLockIdentity(join(backup,'personal/writers.lock'));
  const {roots,volume}=chain[0].receipt;
  const writers=join(backup,'personal/writers');
  const layers=chain.length>1?await custodyLayers(writers):undefined;
  const paths=[...roots,writers,current.path,...claims.sort()];
  // A separately verified lower export may supply historical receipts only.
  // The original enrolled directory itself must remain the writable upper,
  // with the exact same inode, UID and physical volume as before sealing.
  await assertPersonalVolume(volume,current.dev,paths.map(path=>path===writers&&layers?layers.upper:path),true,
    layers&&{path:writers,mount:layers.mount});
  const objects=[];
  for(const path of paths){
    const info=await lstat(path===writers&&layers?layers.upper:path);
    if(info.dev!==current.dev||info.uid!==process.getuid?.()||info.mode&0o022||!Number.isSafeInteger(info.ino)||
       (roots.includes(path)||path===join(backup,'personal/writers')?!info.isDirectory():!info.isFile()))throw refuseReclaim();
    objects.push([path,info.ino,info.uid]);
  }
  const directorySet=sha(JSON.stringify(objects.slice(0,roots.length)));
  const {digest:asset,epoch}=await registeredAsset(backup,volume,chain[0].digest,directorySet);
  const identity=sha(JSON.stringify(objects)),last=chain[chain.length-1].receipt;
  if(!hash.test(asset)||!epoch||last.schema===2&&(last.asset!==asset||last.objects!==identity))throw refuseReclaim();
  return {asset,epoch,objects:identity};
}

export async function readPersonalDevice(backup:string,digest:string,generation=0,claims:string[]=[]):Promise<PersonalDevice>{
  const chain=await personalChain(backup,generation,digest);
  const {receipt}=chain[generation];
  const current=sourceGroupLockIdentity(join(backup,'personal/writers.lock'));
  if(!same(receipt.to,current))throw refuseReclaim();
  if(generation)await volumeWitness(backup,chain,claims);
  else await assertPersonalVolume(receipt.volume,current.dev,receipt.roots);
  if(await exists(volumeRecord(backup,generation+1)))throw refuseReclaim();
  const device={digest,receipt};verified.add(device);return device;
}

export async function checkDeviceBinding(device:PersonalDevice,root:string,lock?:string) {
  if (!verified.has(device) || !lock || lock!==device.receipt.to.path || JSON.stringify(device.receipt.to)!==JSON.stringify(sourceGroupLockIdentity(lock)) ||
      root!==join(dirname(lock),'writers') || sha(JSON.stringify(device.receipt))!==device.digest) throw refuseReclaim();
  const backup=dirname(dirname(lock)),n=generationOf(device);
  if(sha(await privateReceiptText(volumeRecord(backup,n),device.receipt.to.dev))!==device.digest ||
     await exists(volumeRecord(backup,n+1)))throw refuseReclaim();
}
