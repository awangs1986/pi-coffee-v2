import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import type {createWindowsDisplay,freeRdpConnector,TurnDecision} from '@pi-coffee/desktop-provider';
import type {InitializeTurn} from './desktop-r10.js';
import type {DesktopAuthority} from './desktop-authority.js';
import type {DesktopBinding} from './desktop-provider.js';

type API={createWindowsDisplay:typeof createWindowsDisplay;freeRdpConnector:typeof freeRdpConnector};
type Prepare=NonNullable<TurnDecision['prepareDisplay']>;
type Registration={
 scope:string;revision:string;domain:string;fingerprint:string;
 allowReconnect:boolean;allowLogin:boolean;reuseRunnerCredential:boolean;
};
const unavailable=()=>Error('desktop_unavailable');
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// This file is provisioned only by the Host owner. No content, path or user
// submitted through Coffee Tools can select an RDP destination or credential.
async function privateText(path:string,limit:number){
 if(!isAbsolute(path))throw unavailable();
 const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
 try{
  const stat=await file.stat();
  if(!stat.isFile()||stat.size>limit||stat.nlink!==1||
    process.platform!=='win32'&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw unavailable();
  return await file.readFile('utf8');
 }finally{await file.close();}
}
export async function registeredDisplayTarget(file:string,b:DesktopBinding,grant:DesktopAuthority){
 async function registration(scope:string,revision:string){
  const config=JSON.parse(await privateText(file,65536));
  if(config?.version!==1||!Array.isArray(config.devices))throw unavailable();
  const matches:Registration[]=config.devices.filter((d:Registration)=>d?.scope===scope&&d?.revision===revision);
  if(matches.length>1)throw unavailable();
  const d=matches[0];
  if(!d||d.reuseRunnerCredential!==true||!(d.allowReconnect===true||d.allowLogin===true))return;
  if(Object.keys(d).some(key=>!['scope','revision','domain','fingerprint','allowReconnect','allowLogin','reuseRunnerCredential'].includes(key))
    ||typeof d.allowReconnect!=='boolean'||typeof d.allowLogin!=='boolean'||typeof d.domain!=='string'||
    typeof d.fingerprint!=='string'||!/^[a-f0-9]{64}$/i.test(d.fingerprint))throw unavailable();
  return d;
 }
  const {scope,target:{alias,purpose,revision}}=b;
  if(purpose!=='testing'||!scope||!/^[a-f0-9]{64}$/.test(revision))return;
  const d=await registration(scope,revision);
  if(!d)return;
  const runnerRoot=resolve(grant.runnerRoot),key=hash([scope,runnerRoot,revision]),signature=hash(d);
  const authorized=async()=>signature===hash(await registration(scope,revision)??null);
  const selected=async()=>{
   const rows=JSON.parse(await privateText(join(runnerRoot,'runners.json'),262144));
   const row=rows.runners?.[0];
   if(rows.version!==1||rows.runners?.length!==1||!row||hash(row)!==revision||
    row.platform!=='windows'||row.id?.slice(0,8)!==alias||typeof row.credentialFile!=='string'||
    dirname(row.credentialFile)!==runnerRoot||!basename(row.credentialFile).startsWith(row.id+'.')||
    !/^[a-f0-9-]{36}\.[a-f0-9-]{36}\.password$/.test(basename(row.credentialFile)))throw unavailable();
   return row;
  };
  const row=await selected();
  const password=async(signal:AbortSignal)=>{
   if(signal.aborted||!await authorized())throw unavailable();
   const current=await selected();
   const value=await privateText(current.credentialFile,4096);
   if(signal.aborted||!await authorized())throw unavailable();
   return value;
  };
  return {scope,revision,d,runnerRoot,key,signature,authorized,password,
   host:row.host as string,user:row.username as string,port:row.port as number};
}
export function registeredDisplays(file:string,runtimeRoot:string|undefined,api:API):InitializeTurn{
 const cache=new Map<string,{signature:string;prepare:Promise<Prepare>}>();
 return async(b,grant)=>{
  const target=await registeredDisplayTarget(file,b,grant);
  if(!target)return {};
  const {scope,revision,d,runnerRoot,key,signature,authorized,password,host,user}=target;
  let slot=cache.get(key);
  // A changed grant must not create a second operator over a live reservation.
  if(slot&&slot.signature!==signature)throw unavailable();
  if(!slot){
   const start=api.freeRdpConnector({host,user,domain:d.domain,fingerprint:d.fingerprint,runtimeRoot,password});
   const prepare=api.createWindowsDisplay({runnerRoot,start,allowReconnect:d.allowReconnect,allowLogin:d.allowLogin})
    .then(operator=>async(binding,signal)=>{
     if(binding.scope!==scope||binding.target.revision!==revision||!await authorized())throw unavailable();
     const current=()=>Promise.resolve(binding.current()).then(async ok=>ok&&await authorized());
     return operator({...binding,current},signal);
    });
   slot={signature,prepare};
   cache.set(key,slot);
   void prepare.catch(()=>{if(cache.get(key)===slot)cache.delete(key);});
  }
  return {prepareDisplay:await slot.prepare};
 };
}
