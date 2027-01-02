import {createHash} from 'node:crypto';
import {R16} from './desktop-artifacts.js';
import {resolveAuthorizedWindowsTurn,type DesktopAuthority} from './desktop-authority.js';
import {registeredDisplayTarget} from './desktop-display.js';
import type {DesktopBinding} from './desktop-provider.js';
import type {ChannelRequest,DisplayPolicy} from './desktop-r16-contract.js';
import type {r16Transport} from './desktop-r16-transport.js';
import {windowsLauncher} from './runner-ssh.js';

// The R16 preflight has already staged this build. Read its session contract
// only. Nothing here may install, upgrade, unlock or switch a Windows session.
const sessionHash='43c34f3c2206d4804bf20a964b5613074da31b16fb8de6346d6b625b161ab30c';
let command:string;
export function r16DisplayCommand(){
 return command??=windowsLauncher(`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$p=$env:LOCALAPPDATA
foreach($name in 'ComputerUse','windows','${R16.version}-${R16.zipSha256.slice(0,16)}','session.ps1'){
 $p=Join-Path $p $name
 if([IO.File]::GetAttributes($p) -band 1024){exit 12}
}
if((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -ne '${sessionHash}'){exit 13}
. $p
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CoffeeSeat {
 [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
 [DllImport("wtsapi32.dll",CharSet=CharSet.Unicode)]
 static extern bool WTSQuerySessionInformationW(IntPtr h,int id,int key,out IntPtr ptr,out int len);
 [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr ptr);
 public static string Client(int id) {
  IntPtr ptr=IntPtr.Zero; int len;
  try {
   if(!WTSQuerySessionInformationW(IntPtr.Zero,id,10,out ptr,out len) || len<2 || ptr==IntPtr.Zero)
    throw new InvalidOperationException();
   return Marshal.PtrToStringUni(ptr);
  } finally { if(ptr!=IntPtr.Zero) WTSFreeMemory(ptr); }
 }
}
'@
$before=[CoffeeSeat]::WTSGetActiveConsoleSessionId()
$s=Get-CoffeeSession
$client=''
if($s.Id -gt 0 -and $s.Id -ne $before -and $s.Connection -eq 'active'){$client=[CoffeeSeat]::Client($s.Id)}
if($before -ne [CoffeeSeat]::WTSGetActiveConsoleSessionId()){exit 14}
$s | Add-Member -NotePropertyName Console -NotePropertyValue ($s.Id -gt 0 -and $s.Id -eq $before)
$s | Add-Member -NotePropertyName Client -NotePropertyValue $client
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::WriteLine(($s | ConvertTo-Json -Compress))`,true);
}

const rdpSettings=`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$t=@(Get-CimInstance -Namespace 'root/CIMv2/TerminalServices' -ClassName Win32_TerminalServiceSetting)
if($t.Count -ne 1 -or $null -eq $t[0].AllowTSConnections){exit 4}
`;
const rdpProbe=windowsLauncher(rdpSettings+`if($t[0].AllowTSConnections -eq 1){'enabled'}elseif($t[0].AllowTSConnections -eq 0){'disabled'}else{exit 4}`,true);
export function isR16RdpCommand(command:string){return command===rdpProbe;}

type Sample=Awaited<ReturnType<DisplayPolicy['probe']>>;
const unavailable=()=>Error('display_unavailable');
const digest=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
function sample({code,stdout}:{code:number;stdout:string}):Sample{
 if(code!==0||stdout.length>2048)throw unavailable();
 const row=JSON.parse(stdout);
 if(row?.Ownership==='vacant'&&row.Id===0&&row.Reason==='desktop_login_required'&&
    row.Login===null&&row.Instance===null&&row.Connection==='unknown'&&row.Lock==='unknown')return {state:'vacant'};
 if(row?.Ownership!=='matched'||!Number.isInteger(row.Id)||row.Id<=0||!digest(row.Login)||!digest(row.Instance)||
    !['locked','unlocked'].includes(row.Lock)||typeof row.Console!=='boolean')return {state:'unavailable'};
 const instance=createHash('sha256').update(row.Login+'/'+row.Instance).digest('hex');
 const locked=row.Lock==='locked';
 if(row.Connection==='disconnected'&&!row.Console&&row.Reason==='desktop_session_disconnected')
  return {state:'disconnected',instance,locked};
 if(row.Connection!=='active')return {state:'unavailable'};
 const client=row.Console?'console':row.Client;
 if(typeof client!=='string'||!client.trim()||!row.Console&&client==='console')return {state:'unavailable'};
 if(locked&&row.Reason==='desktop_session_locked')return {state:'locked',instance,locked,client};
 if(!locked&&row.Reason===''&&['available','unknown'].includes(row.Display))return {state:'active',instance,client,locked};
 return {state:'unavailable'};
}

// Only a confirmed return frees a managed display for another task. An
// already active Windows desktop needs neither a reservation nor a client.
const reservations=new Set<string>();
function nativeSample({code,stdout}:{code:number;stdout:string}):Sample{
 if(code!==0||stdout.length>2048)throw unavailable();
 const row=JSON.parse(stdout);
 if(row?.state==='vacant')return {state:'vacant'};
 if(row?.state==='unavailable'||!digest(row?.instance)||typeof row.locked!=='boolean')
  return {state:'unavailable'};
 if(row.state==='disconnected'&&row.client===null)
  return {state:row.state,instance:row.instance,locked:row.locked};
 if(typeof row.client!=='string'||!row.client.trim()||row.client.length>64||
    row.state!==(row.locked?'locked':'active'))return {state:'unavailable'};
 return {state:row.state,instance:row.instance,locked:row.locked,client:row.client};
}
type Transport=ReturnType<typeof r16Transport>;
type Probe=Awaited<ReturnType<Transport['reserveDisplayProbe']>>;
export async function registeredR16Display(file:string,runtimeRoot:string|undefined,binding:DesktopBinding,
 grant:DesktopAuthority,transport:Transport,api:Pick<typeof import('@pi-coffee/desktop-provider'),'freeRdpConnector'>,native=false
):Promise<DisplayPolicy|undefined>{
 if(!file||binding.target.purpose!=='testing'||(grant.purpose??'testing')!=='testing')return;
 const target=await registeredDisplayTarget(file,binding,grant);
 if(!target)return;
 const {scope,revision,d,key,authorized}=target;
 const {task,generation}=binding;
 const {grantId,mode}=grant;
 let owned:string|undefined,instance:string|undefined,last:Sample|undefined,leaseMode:ChannelRequest['context']['mode'];
 let returning:{read:Probe['read'];deadline:AbortSignal;signal?:AbortSignal}|undefined;
 let nativeCommand:string|undefined,original:Sample|undefined;
 const decode=native?nativeSample:sample;
 const live=async(signal:AbortSignal)=>{
  if(signal.aborted||!await authorized()||await resolveAuthorizedWindowsTurn(binding)!==grant||
     grant.grantId!==grantId||grant.mode!==mode||signal.aborted||reservations.has(key)&&!owned)throw unavailable();
 };
 const check=({context:c,signal}:ChannelRequest)=>{
  if(signal.aborted||c.scope!==scope||c.task!==task||c.generation!==generation||
     c.target.domain!=='testing'||c.target.revision!==revision)throw unavailable();
 };
 const settings=async(request:ChannelRequest,command:string)=>{
  check(request);
  await live(request.signal);
  if(!last||!['locked','disconnected','vacant'].includes(last.state)||owned)throw unavailable();
  const result=await transport.execute(command,undefined,request);
  await live(request.signal);
  return result;
 };
 const rdp=native?{
  async probe(request:ChannelRequest){
   const result=await settings(request,rdpProbe);
   const state=result.stdout.trim();
   return result.code===0&&(state==='enabled'||state==='disabled')?state:'unknown';
  },
 }:undefined;
 return {
  allowLogin:d.allowLogin,allowReconnect:d.allowReconnect,...(rdp?{rdp}:{}),
  async probe(request:ChannelRequest&{command?:string}){
   check(request);
   if(native){
    if(!request.command||nativeCommand&&nativeCommand!==request.command)throw unavailable();
    nativeCommand=request.command;
   }
   const {signal}=request;
   if(returning){
    // R16 calls close() first, then probes with a separate 12s deadline.
    // Even after revocation this fixed read needs no new authority or lookup.
    const saved=returning;
    saved.signal??=signal;
    if(saved.signal!==signal||saved.deadline.aborted||request.context.mode!==leaseMode)throw unavailable();
    const result=decode(await saved.read(AbortSignal.any([signal,saved.deadline])));
    if(result.client&&result.client!==owned&&result.client!=='console')return {state:'taken-over'};
    if(result.instance&&instance===result.instance&&(
       result.locked===true&&['disconnected','locked'].includes(result.state)||
       native&&original?.state==='disconnected'&&original.locked===false&&
       result.state==='disconnected'&&result.locked===false)){
     returning=undefined;owned=undefined;reservations.delete(key);
    }
    return result;
   }
   last=undefined;
   await live(signal);
   const result=decode(await transport.execute(nativeCommand??r16DisplayCommand(),undefined,request));
   await live(signal);
   if(owned&&result.state==='active'){
    if(result.client!==owned)return {state:'taken-over'};
    instance??=result.instance;
   }
   return last=result;
  },
  async start(request){
   check(request);
   const {client,newLogin}=request;
   const signal=AbortSignal.any([request.signal,binding.signal]);
   await live(signal);
   if(owned||reservations.has(key)||!/^PC[a-f0-9]{12}$/.test(client)||!last||
      (newLogin?!d.allowLogin||last.state!=='vacant':!d.allowReconnect||!['locked','disconnected'].includes(last.state)))
    throw unavailable();
   const previous=last;
   const fixed=await transport.reserveDisplayProbe(request,nativeCommand);
   await live(signal);
   if(last!==previous||fixed.host!==target.host||fixed.port!==target.port||fixed.username!==target.user||reservations.has(key))
    throw unavailable();
   original=previous;
   instance=previous.instance;
   leaseMode=request.context.mode;
   const start=api.freeRdpConnector({host:fixed.address,user:target.user,domain:d.domain,
    fingerprint:d.fingerprint,runtimeRoot,password:async abort=>{
     const reading=AbortSignal.any([signal,abort]);
     await live(reading);
     const password=await target.password(reading);
     await live(reading);
     return password;
    }});
   reservations.add(key);owned=client;
   const child=await start(client,signal);
   let closing:Promise<void>|undefined;
   return {active:()=>!closing&&child.active(),close:()=>closing??=child.close().then(()=>{
    const deadline=AbortSignal.timeout(12000);
    returning={read:fixed.read,deadline};
    deadline.addEventListener('abort',()=>{if(returning?.deadline===deadline)returning=undefined;},{once:true});
   })};
  }
 };
}
