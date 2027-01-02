import {createHash} from 'node:crypto';
import {constants,createReadStream} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {access,lstat,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {UploadNotStarted} from './runner-ssh.js';
import type {DesktopPackage} from './desktop-artifacts.js';
import type {Binding,ComputerUse,Extensions} from './desktop-r16-contract.js';
import type {r16Transport} from './desktop-r16-transport.js';
import type {LocalSendTarget,TransferServer} from './transfer.js';

// V2 adapter derived from the upstream isolation patch at CU be9f99a.
export const rustCandidate='be9f99ac9b56749cbd5887c635aa678b28b7edb9';
const driverArchives={
 linux:'59ce8d6038857b7302a50a76ad61465b016dfe82d57122f0a139bbbe6b01f216',
 macos:'bd5d1750cb4e175400a600a9c80ec45e8472e839785a64535923d9fea61f9db1'
};
const rustTargets={
 windows:'x86_64-pc-windows-gnu',
 linux:'x86_64-unknown-linux-gnu',
 macos:'aarch64-apple-darwin',
} as const;
export type RustPlatform=keyof typeof rustTargets;
export type RustPairPin={directory:string;sha256:string};
type Release=ReturnType<ComputerUse['describe']>['release'];
type FreeRdpConnector=typeof import('@pi-coffee/desktop-provider')['freeRdpConnector'];
type ReportStore=import('@pi-coffee/desktop-provider').ReportStore;
type Package={source:string;size:number;sha256:string;manifestSha256:string};
type Context={
 root:string;signal:AbortSignal;current:(binding:Binding)=>Promise<boolean>;
 extensions?:Extensions&{linuxReconnect?:boolean;macReconnect?:boolean;posixFile?:string};
 execute?:ReturnType<typeof r16Transport>['execute'];
 launch?:ReturnType<typeof r16Transport>['launch'];
 executeCommand?:ReturnType<typeof r16Transport>['executeCommand'];
 boundLocalSend?:ReturnType<TransferServer['bind']>;
 transfer?:{scp(args:{source:string;destination:string;operationId:string;signal:AbortSignal}):Promise<{operationId:string;state:'not_sent'}|void>};
};

const digest=(s:unknown):s is string=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const mismatch=()=>Error('desktop_rust_release_mismatch');

export function isRustPlatform(value:string|undefined):value is RustPlatform{
 return typeof value==='string'&&Object.hasOwn(rustTargets,value);
}

export function configuredRustPairPins(env:NodeJS.ProcessEnv=process.env):ReadonlyMap<RustPlatform,RustPairPin>|undefined{
 const {PI_COFFEE_RUST_PAIRS:multiple,PI_COFFEE_RUST_PAIR:directory,
  PI_COFFEE_RUST_PAIR_SHA256:sha256,PI_COFFEE_RUST_PLATFORM:singlePlatform}=env;
 const pin=(value:unknown):RustPairPin=>{
  if(!value||typeof value!=='object'||!('directory' in value)||!('sha256' in value)||
     Object.keys(value).length!==2||typeof value.directory!=='string'||
     !isAbsolute(value.directory)||!digest(value.sha256))throw mismatch();
  return {directory:value.directory,sha256:value.sha256};
 };
 if(multiple!==undefined){
  if(directory||sha256||singlePlatform||multiple.length>8192)throw mismatch();
  const entries:unknown=JSON.parse(multiple);
  if(!entries||typeof entries!=='object'||Array.isArray(entries))throw mismatch();
  const pins=new Map<RustPlatform,RustPairPin>();
  for(const [platform,value] of Object.entries(entries)){
   if(!isRustPlatform(platform))continue;
   try{pins.set(platform,pin(value));}
   catch{console.warn('[pi-coffee] desktop_rust_pin_invalid',{platform});}
  }
  if(!pins.size)throw mismatch();
  return pins;
 }
 if(directory===undefined&&sha256===undefined&&singlePlatform===undefined)return;
 const platform=singlePlatform??'windows';
 if(!isRustPlatform(platform))throw mismatch();
 return new Map([[platform,pin({directory,sha256})]]);
}

// READY selects one tiny, versioned index. The full immutable pair directories
// stay in the content store across upgrades and rollbacks.
export const rustIndex='dist/src/host/desktop-rust.pin.json';
export async function rustIndexDigests(approved?:DesktopPackage&{assets?:string}){
 const file=approved?join(approved.root,rustIndex):fileURLToPath(new URL('./desktop-rust.pin.json',import.meta.url));
 const info=await lstat(file).catch(error=>{
  if(!approved&&error.code==='ENOENT')return;
  throw mismatch();
 });
 if(!info)return;
 if(!info.isFile()||info.size>1024||await realpath(file)!==file)throw mismatch();
 const bytes=await readFile(file);
 const hash=createHash('sha256').update(bytes).digest('hex');
 if(approved&&(approved.version!=='0.17.0'||approved.files.length!==1||approved.files[0]!==rustIndex||
    approved.assets!==hash||approved.digest!==createHash('sha256').update(JSON.stringify([[rustIndex,hash]])).digest('hex')))
  throw mismatch();
 const index:unknown=JSON.parse(bytes.toString('utf8'));
 if(!index||typeof index!=='object'||Array.isArray(index))throw mismatch();
 const hashes=new Map<RustPlatform,string>();
 for(const [platform,sha256] of Object.entries(index)){
  if(!isRustPlatform(platform)||!digest(sha256))throw mismatch();
  hashes.set(platform,sha256);
 }
 if(!hashes.size)throw mismatch();
 return hashes;
}

export async function installedRustPins(approved?:DesktopPackage&{assets?:string}){
 const hashes=await rustIndexDigests(approved);
 if(!hashes)return;
 const store=process.env.PI_COFFEE_RUST_ASSETS;
 if(!store||!isAbsolute(store))throw mismatch();
 const pins=new Map<RustPlatform,RustPairPin>();
 for(const [platform,sha256] of hashes)pins.set(platform,{directory:join(store,sha256),sha256});
 return pins;
}

async function check(file:string,expected:string,size?:number){
 const info=await lstat(file);
 if(!info.isFile()||size!==undefined&&info.size!==size)throw mismatch();
 const hash=createHash('sha256');
 for await(const chunk of createReadStream(file))hash.update(chunk);
 if(hash.digest('hex')!==expected)throw mismatch();
}

export async function loadRustPair({directory,sha256:expected}:RustPairPin,mode:'view'|'business',platform:RustPlatform){
 if(!isAbsolute(directory)||await realpath(directory)!==directory)throw mismatch();
 async function read(name:string){
  const file=join(directory,name),info=await lstat(file);
  if(!info.isFile()||info.size>8192)throw mismatch();
  return readFile(file);
 }
 const bytes=await read('pair.json');
 if(createHash('sha256').update(bytes).digest('hex')!==expected)throw mismatch();
 const {release,package:pkg,providerSha256,adapterSha256}=JSON.parse(bytes.toString('utf8'));
 if(release?.sourceCommit!==rustCandidate||release.dirtySource!==false||
    release.assistant!=='0.17.0'||release.driver!=='0.84.1'||
    platform!=='windows'&&release.driverArchiveSha256!==driverArchives[platform]||
    !isDeepStrictEqual(JSON.parse((await read('release.json')).toString('utf8')),{release,package:pkg})||
    !['read','business'].includes(release.profile)||mode==='business'&&release.profile!=='business'||
    release.protocol!==1||!digest(release.buildId)||(release.platform??'windows')!==platform||
    release.target!==rustTargets[platform]||
    pkg?.file!==(platform==='windows'?'computer-use-windows.zip':`computer-use-${platform}.tar.gz`)||
    !digest(pkg.sha256)||!digest(pkg.manifestSha256)||!digest(providerSha256)||!digest(adapterSha256)||
    !Number.isSafeInteger(pkg.size)||pkg.size<=0||pkg.size>256*1024*1024)throw mismatch();
 const binary=join(directory,'cu-provider'),entry=join(directory,'index.mjs');
 const source=join(directory,pkg.file);
 const verify=async()=>{
  await Promise.all([access(binary,constants.X_OK),check(binary,providerSha256),
   check(entry,adapterSha256),check(source,pkg.sha256,pkg.size)]);
 };
 await verify();
 const {createComputerUse,createReports,freeRdpConnector}=await import(pathToFileURL(entry).href+'?sha256='+adapterSha256) as {
  createComputerUse(options:Context&{binary:string;release:Release;package:Package;platform:RustPlatform}):ComputerUse;
  createReports(binary:string,root:string):ReportStore;
  freeRdpConnector(binary:string,options:Parameters<FreeRdpConnector>[0]):ReturnType<FreeRdpConnector>;
 };
 if(typeof createComputerUse!=='function'||typeof createReports!=='function'||
    platform==='windows'&&typeof freeRdpConnector!=='function')throw mismatch();
 return {
  release:Object.freeze(release) as Release,platform,verify,
  createReports:(root:string)=>createReports(binary,root),
  freeRdpConnector:(options:Parameters<FreeRdpConnector>[0])=>freeRdpConnector(binary,options),
  connect:(options:Context)=>createComputerUse({...options,binary,release,platform,package:{...pkg,source}})
 };
}

export function rustTransfer(server:TransferServer|undefined,target:LocalSendTarget,context:Binding,
 transport:ReturnType<typeof r16Transport>){
 return {
  boundLocalSend:server?.directAvailable?server.bind(target):undefined,
  transfer:{
   async scp({source,destination,operationId,signal}:{source:string;destination:string;operationId:string;signal:AbortSignal}){
    try{
     const result=await transport.file({kind:'upload',local:source,remote:destination.replaceAll('\\','/')},context,signal);
     if(result.code!==0)throw Error('desktop_scp_failed');
    }catch(error){
     if(error instanceof UploadNotStarted&&!signal.aborted&&await target.current()){
      return {operationId,state:'not_sent' as const};
     }
     throw error;
    }
   }
  }
 };
}
