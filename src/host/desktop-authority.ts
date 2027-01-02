import type {DesktopJournal,DesktopSnapshot,ReceiptScope} from './desktop-journal.js';
import type {ReportStore,TurnDecision,WindowsProvider} from '@pi-coffee/desktop-provider';
import type {Runner} from './runners.js';
import type {DesktopBinding,DesktopProvider} from './desktop-provider.js';

export type Mode='view'|'background'|'control';
export interface DesktopAuthority {
 /** Older grants are for testing only. SSHME must supply its own turn grant. */
 purpose?:DesktopBinding['target']['purpose'];
 nativeDesktop?:true;
 platform?:'windows'|'linux'|'macos';
 runnerRoot:string;
 grantId:string;
 mode:Mode;
 withConnection?<T>(open:(row:Pick<Runner,'host'|'username'|'port'|'platform'>,knownHosts:string,password?:string)=>T,
  signal?:AbortSignal):Promise<T>;
 saveTarget?:TurnDecision['saveTarget'];
 current():Promise<boolean>;
 stopped():void;
}
export type DesktopWithdrawal={confirmed:boolean;display?:'not_requested'|'unconfirmed'|'returned'|'failed';displayReturned?:boolean;revision?:number;operationId?:string;outcome:'none'|'verified'|'delivered'|'refused'|'effect_unknown'};
export type WithdrawalListener=(binding:DesktopBinding,notice:DesktopWithdrawal)=>void;
export type ManagedProvider=DesktopProvider & {
 /** Present only after Host startup has verified the selected external delivery. */
 delivery?:{release:string;windowsPackageVersion?:string};
 /** A configured candidate is selected once at channel registration, before discovery. */
 forTask?:(scope:string,task:string)=>ManagedProvider|undefined;
 viewOnly?:boolean;
 targetPlatforms?:ReadonlySet<string>;
 /** An independent domain. Old Providers accept only testing and personal. */
 savedWindows?:boolean;
 retire?:()=>Promise<{ready:boolean;reason?:string}>;
 work?:(binding:DesktopBinding)=>Pick<ReturnType<WindowsProvider['work']>,'register'|'retain'|'check'>|undefined;
 resources?:WindowsProvider['resources'];
 reports?:ReportStore;
 deliversReminders?:boolean;
 subscribe?:(listener:WithdrawalListener)=>()=>void;
 accepts?:(scope:string,task:string)=>boolean;
 journal?:DesktopJournal;
 closeFailed?:(binding:DesktopBinding)=>void;
 lastStop?:(binding:ReceiptScope)=>Promise<DesktopSnapshot|undefined>;
 shutdown?:()=>Promise<void>;
};
// Private capabilities are keyed by object identity. A reconstructed binding
// from JSON or a second task can never select a directory or issue a grant.
const active=new WeakMap<DesktopBinding,DesktopAuthority>();
export function isTestingBinding(b:DesktopBinding):b is DesktopBinding & {target:{purpose:'testing'}}{
 return b.target.purpose==='testing';
}
export function authorize(binding:DesktopBinding,grant:DesktopAuthority){
 active.set(binding,grant);
}
export function retireTurn(binding:DesktopBinding){
 const grant=active.get(binding);
 if(!grant)return;
 active.delete(binding);
 grant.stopped();
}
export async function resolveAuthorizedWindowsTurn(binding:DesktopBinding){
 const grant=active.get(binding);
 const purpose=binding.target.purpose;
 if(!grant||!['testing','sshme','saved'].includes(purpose)||(grant.purpose??'testing')!==purpose||
    purpose!=='testing'&&(!grant.grantId||typeof grant.withConnection!=='function')||
    binding.signal.aborted||!await binding.current()||!await grant.current()||
    active.get(binding)!==grant||binding.target.purpose!==purpose||binding.signal.aborted)return;
 return grant;
}
