import {pathToFileURL} from 'node:url';
import {desktopRelease,verifyDesktopPackage,type DesktopPackage,DesktopArtifactError,verifyDesktopAssets,verifyDesktopContract,verifyDesktopInstall} from './desktop-artifacts.js';
import {registeredDisplays} from './desktop-display.js';
import {DesktopJournal} from './desktop-journal.js';
import type {DesktopBinding} from './desktop-provider.js';
import {isTestingBinding,retireTurn,resolveAuthorizedWindowsTurn,type ManagedProvider,type WithdrawalListener,type DesktopWithdrawal,type DesktopAuthority} from './desktop-authority.js';
import type {TransferServer} from './transfer.js';
import type {DesktopOptions,TurnDecision,Withdrawal} from '@pi-coffee/desktop-provider';

export type InitializeTurn=(binding:DesktopBinding,grant:DesktopAuthority)=>
 Promise<Pick<TurnDecision,'prepareDisplay'|'saveTarget'|'documentExecutable'>>;
interface Options {
 root:string;transfer?:TransferServer;tasks?:readonly string[];
 initializeTurn?:InitializeTurn;
 processSnapshot?:DesktopOptions['processSnapshot'];
 onReminder?:DesktopOptions['onReminder'];
}

// Only a verified package can supply the external code. The Host keeps the
// authorizer, journal, task allowlist and callback routing across generations.
type DesktopModule=typeof import('@pi-coffee/desktop-provider');
export async function createV2DesktopProvider(options:Options):Promise<ManagedProvider>{
 return managedProvider(options,await import('@pi-coffee/desktop-provider'),desktopRelease.provider.version,process.env.COFFEE_DESKTOP_ASSETS);
}
function legacyBinding(b:DesktopBinding):b is DesktopBinding & {target:{purpose:'testing'|'sshme'}}{
 return b.target.purpose==='testing'||b.target.purpose==='sshme';
}
async function managedProvider({root,tasks,initializeTurn,processSnapshot,onReminder}:Options,
 {createDesktopProvider,createReports}:DesktopModule,version:string,assets?:string):Promise<ManagedProvider>{
 const listeners=new Set<WithdrawalListener>();
 const journal=await DesktopJournal.open(root);
 const stopped=(binding:DesktopBinding,receipt:Withdrawal)=>{
  retireTurn(binding);
  let notice:DesktopWithdrawal;
  try{
   const state=journal.stopped(binding,receipt);
   if(!state)return;
   const {confirmed,outcome,display,displayReturned,revision,operation}=state;
   notice={confirmed,outcome,display,revision,...(displayReturned!==undefined?{displayReturned}:{}),
    ...(operation?{operationId:operation.operationId}:{})};
  }catch{
   notice={confirmed:false,outcome:'effect_unknown',display:'unconfirmed'};
   console.warn('[pi-coffee] desktop_stop_receipt_unavailable');
  }
  for(const notify of listeners)notify(binding,notice);
 };
 const allowed=tasks&&new Set(tasks);
 const accepts=(scope:string,task:string)=>!allowed||(!scope.includes('/')&&!task.includes('/')&&allowed.has(scope+'/'+task));
 const provider=await createDesktopProvider({
  root,processSnapshot,onReminder,assets,
  async resolve(b){
   if(!accepts(b.scope,b.task))return;
   const grant=await resolveAuthorizedWindowsTurn(b);
   if(!grant)return;
   // The personal connection belongs to this approved turn only. A testing
   // display lease, trusted document or process registration cannot follow it.
   if(b.target.purpose==='sshme'){
    const {runnerRoot,grantId,mode,current,withConnection}=grant;
    return {purpose:'sshme',platform:'windows',runnerRoot,grantId,mode,current,withConnection,stopped:()=>retireTurn(b)};
   }
   const {prepareDisplay,saveTarget,documentExecutable}=await initializeTurn?.(b,grant)??{};
   if(await resolveAuthorizedWindowsTurn(b)!==grant)return;
   const prepare:TurnDecision['prepareDisplay']=prepareDisplay&& (async(binding,signal)=>{
    // Persist the attempt before a lease exists. A lost return acknowledgement
    // must stay visible even if the display operator never produced a seat.
    journal.display(b,'unconfirmed');
    const seat=await prepareDisplay(binding,signal);
    if(!seat.ready)journal.display(b,seat.reason==='display_return_unconfirmed'?'unconfirmed':'failed',seat.reason);
    return seat;
   });
   return {...grant,purpose:'testing' as const,documentExecutable,prepareDisplay:prepare,saveTarget:saveTarget??grant.saveTarget,stopped:()=>retireTurn(b)};
  },
  async onStop(binding,receipt){stopped(binding,receipt);}
 });
 try{verifyDesktopContract(provider,version);}catch(error){
  try{await provider.shutdown();}finally{journal.close();}
  throw error;
 }
 return {...provider,accepts,journal,reports:createReports(root),deliversReminders:!!onReminder,
  work:b=>isTestingBinding(b)?provider.work(b):undefined,
  async open(binding){
   if(!legacyBinding(binding))throw Error('provider_unsupported_target');
   const session=await provider.open(binding);
   try{journal.opened(binding);return session;}
   catch(error){await session.close();throw error;}
  },
  subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
  closeFailed(binding){stopped(binding,{confirmed:false});},
  async lastStop(b){return journal.latest(b);},
  async shutdown(){try{await provider.shutdown();}finally{journal.close();}}
 };
}

async function configuredLegacy(root:string,transfer?:TransferServer,initializeTurn?:InitializeTurn,onReminder?:DesktopOptions['onReminder']){
 if(!process.env.COFFEE_DESKTOP_ASSETS||process.env.PI_COFFEE_DESKTOP_SSH==='off')return;
 const tasks=process.env.PI_COFFEE_DESKTOP_TASKS?.split(',').map(s=>s.trim()).filter(Boolean);
 try{
  // Verify the installed files before importing any provider code. The staged
  // Host has no vendor archives and must rely on the pinned inventory here.
  await verifyDesktopInstall();
  await verifyDesktopAssets(process.env.COFFEE_DESKTOP_ASSETS);
  const file=process.env.PI_COFFEE_DESKTOP_DISPLAY_FILE;
  if(!initializeTurn&&file)initializeTurn=registeredDisplays(file,process.env.PI_COFFEE_DESKTOP_RDP_RUNTIME,
   await import('@pi-coffee/desktop-provider'));
  const provider=await createV2DesktopProvider({root,transfer,tasks,initializeTurn,onReminder});
  provider.delivery={release:desktopRelease.release,windowsPackageVersion:desktopRelease.assets[0].version};
  return provider;
 }
 catch(error){
  const reason=error instanceof DesktopArtifactError?error.message:'desktop_provider_unavailable';
  console.warn('[pi-coffee] '+reason+'; remote command and file tools remain available');
 }
}

// Trusted release controller only. The staged role is immutable. A distinct
// package path gives each version its own ESM graph. Never probe a device.
export async function loadDesktopPackage(approved:DesktopPackage,options:Options){
 const assets=process.env.COFFEE_DESKTOP_ASSETS;
 if(!assets||process.env.PI_COFFEE_DESKTOP_SSH==='off')throw Error('Desktop provider disabled');
 const entry=await verifyDesktopPackage(approved);
 await verifyDesktopAssets(assets);
 const module:DesktopModule=await import(pathToFileURL(entry).href);
 const tasks=process.env.PI_COFFEE_DESKTOP_TASKS?.split(',').map(s=>s.trim()).filter(Boolean);
 const file=process.env.PI_COFFEE_DESKTOP_DISPLAY_FILE;
 const initializeTurn=options.initializeTurn??(file?registeredDisplays(file,process.env.PI_COFFEE_DESKTOP_RDP_RUNTIME,module):undefined);
 const provider=await managedProvider({...options,tasks,initializeTurn},module,approved.version,assets);
 provider.delivery={release:desktopRelease.release,windowsPackageVersion:desktopRelease.assets[0].version};
 return provider;
}

// The opt-in applies to whole tasks on an isolated Host. Pin the selected
// provider before listing tools. A failed admission never selects a fallback.
export async function configuredDesktopProvider(root:string,transfer?:TransferServer,initializeTurn?:InitializeTurn,onReminder?:DesktopOptions['onReminder']):Promise<ManagedProvider|undefined>{
 if(process.env.PI_COFFEE_DESKTOP_SSH==='off')return;
 const legacy=await configuredLegacy(root,transfer,initializeTurn,onReminder);
 const mode=process.env.PI_COFFEE_R16_MODE;
 if(!mode||mode==='off')return legacy;
 const selected=process.env.PI_COFFEE_R16_TASKS?.split(',').map(s=>s.trim()).filter(Boolean)??[];
 const ceiling=process.env.PI_COFFEE_DESKTOP_TASKS?.split(',').map(s=>s.trim());
 const tasks=selected.filter(t=>/^[^/\s,]+\/[^/\s,]+$/.test(t)&&(!ceiling||ceiling.includes(t)));
 const assets=process.env.PI_COFFEE_R16_ASSETS;
 let candidate:ManagedProvider|undefined;
 try{
  if(!assets||!tasks.length||mode!=='view'&&mode!=='business')throw Error('desktop_not_configured');
  const {createR16Provider}=await import('./desktop-r16.js');
  candidate=await createR16Provider({root,mode,tasks,assets,transfer,initializeTurn,onReminder});
 }catch(error){
  console.warn('[pi-coffee] R16',error instanceof DesktopArtifactError?error.message:'candidate_unavailable');
 }
 if(!legacy)return candidate;
 const forTask=(scope:string,task:string)=>!scope.includes('/')&&!task.includes('/')&&selected.includes(scope+'/'+task)?candidate:legacy;
 return {
  ...legacy,forTask,retire:candidate?.retire,
  accepts(scope,task){
   const provider=forTask(scope,task);
   return !!provider&&provider.accepts?.(scope,task)!==false;
  },
  async open(binding){
   const provider=forTask(binding.scope,binding.task);
   if(!provider)throw Error('desktop_not_authorized');
   return provider.open(binding);
  },
  async lastStop(b){return forTask(b.scope,b.task)?.lastStop?.(b);},
  subscribe(listener){
   const old=legacy.subscribe?.(listener),next=candidate?.subscribe?.(listener);
   return ()=>{old?.();next?.();};
  },
  async shutdown(){await Promise.all([candidate?.shutdown?.(),legacy.shutdown?.()]);}
 };
}
