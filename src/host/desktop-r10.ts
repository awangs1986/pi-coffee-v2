import {desktopRelease,DesktopArtifactError,verifyDesktopAssets,verifyDesktopContract,verifyDesktopInstall} from './desktop-artifacts.js';
import {registeredDisplays} from './desktop-display.js';
import {DesktopJournal} from './desktop-journal.js';
import type {DesktopBinding} from './desktop-provider.js';
import {retireTurn,resolveAuthorizedWindowsTurn,type ManagedProvider,type WithdrawalListener,type DesktopWithdrawal,type DesktopAuthority} from './desktop-authority.js';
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

// Selection is stable for this process. Changing the allowlist is an operator
// decision at a drained boundary, never an implicit retry on a second provider.
export async function createV2DesktopProvider({root,tasks,initializeTurn,processSnapshot,onReminder}:Options):Promise<ManagedProvider>{
 const {createDesktopProvider,createReports}=await import('@pi-coffee/desktop-provider');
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
  root,processSnapshot,onReminder,assets:process.env.COFFEE_DESKTOP_ASSETS,
  async resolve(b){
   if(!accepts(b.scope,b.task))return;
   const grant=await resolveAuthorizedWindowsTurn(b);
   if(!grant)return;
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
   return {...grant,documentExecutable,prepareDisplay:prepare,saveTarget:saveTarget??grant.saveTarget,stopped:()=>retireTurn(b)};
  },
  async onStop(binding,receipt){stopped(binding,receipt);}
 });
 try{verifyDesktopContract(provider);}catch(error){
  try{await provider.shutdown();}finally{journal.close();}
  throw error;
 }
 return {...provider,accepts,journal,reports:createReports(root),deliversReminders:!!onReminder,
  async open(binding){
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

export async function configuredDesktopProvider(root:string,transfer?:TransferServer,initializeTurn?:InitializeTurn,onReminder?:DesktopOptions['onReminder']){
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
