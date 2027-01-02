// Host-facing subset of the R14.2 extension contract for a build without the
// optional npm package. No runtime export, device lookup or permission lives
// here. TypeScript uses the real package declarations first when installed.
import type {DesktopBinding,DesktopProvider,DesktopReply,DesktopSession} from '../desktop-provider.js';

type Owner=Pick<DesktopBinding,'scope'|'task'>;
type Target=Pick<DesktopBinding,'scope'|'task'|'target'>;
type Row={host:string;username:string;port:number;platform:'windows'|'linux'|'macos'|'wsl'};
type Seat={ready:false;reason:string}|{ready:true;current?():Promise<boolean>;release():Promise<boolean>};
export interface TrustedFileSpec {path:string;expectedText?:string;sha256?:string}
export interface TurnDecision {
 runnerRoot:string;
 grantId:string;
 mode:'view'|'background'|'control';
 purpose?:'testing'|'sshme';
 platform?:'windows'|'linux'|'macos';
 documentExecutable?:string;
 current():Promise<boolean>;
 stopped?():void;
 withConnection?<T>(open:(row:Row,knownHosts:string,password?:string)=>T):Promise<T>;
 prepareDisplay?(binding:DesktopBinding,signal:AbortSignal):Promise<Seat>;
 saveTarget?(binding:DesktopBinding,operationId:string):Promise<TrustedFileSpec|undefined>;
}
export interface Withdrawal {
 confirmed:boolean;
 lastOperation?:{status:string;id?:string;verifiedThrough?:number;progress?:string};
 displayReturned?:boolean;
 eventId?:string;
 reportUnavailable?:boolean;
}
export interface ProcessIdentity {pid:number;sessionId:number;createdAt:string}
type Retain='shared'|'requested'|'pending'|'unsaved'|'active'|'unknown';
export type LaunchRecord={launchId:string;label?:string}&(
 {source:'runner'|'desktop'|'verifier'}|{source:'scheduled';scheduleId:string}|{source:'child';parentRef:string}
)&(ProcessIdentity&{retention?:Retain}|{retention:'unknown'});
export interface ProcessSnapshot {
 complete:boolean;queried?:readonly number[];observedAt:number;availableMB:number;totalMB:number;
 processes:ReadonlyArray<ProcessIdentity&{workingSetMB:number}|{pid:number;error:'unreadable'}>;
}
type Summary={reminder?:string;notificationFailed?:boolean};
export interface ProviderSession extends DesktopSession {
 receipt(id:string):Promise<DesktopReply>;
 reconcile?(id:string):Promise<unknown>;
 reopen?(id:string):Promise<DesktopReply>;
 verifyReopenedText(id:string,observation:{openedPath:string;ref:string}):Promise<boolean>;
 checkResources(stage?:'finish'):Promise<Summary|DesktopReply>;
}
export type ReportInput={eventId:string;operationId?:never}|{operationId:string;eventId?:never};
export interface ReportStore {
 record(owner:Owner,request:{name:string;operationId?:string},reply:{status:string;reason?:string;phase?:string;result?:Record<string,unknown>}):Promise<{eventId:string}|undefined>;
 list(owner:Owner,filter:{eventId:string}):Promise<Array<{eventId:string;system:Record<string,string>;notes:Record<string,string>[]}>>;
 report(owner:Owner,fields:ReportInput):Promise<{eventId:string}>;
}
export interface WindowsProvider extends DesktopProvider {
 resources:{probe(target:Target):Promise<string|undefined>};
 work(binding:DesktopBinding):{
  register(record:LaunchRecord):Promise<{ref:string}>;
  retain(ref:string,reason:Retain|null):Promise<void>;
  check(input:{stage:'finish';snapshot?:ProcessSnapshot}):Promise<Summary>;
 };
 open(binding:DesktopBinding):Promise<ProviderSession>;
 shutdown():Promise<void>;
 resume(binding:DesktopBinding,checkpoint:{target:DesktopBinding['target'];operationId:string}):Promise<unknown>;
 insights(binding:DesktopBinding):Promise<unknown>;
 events:ReportStore['list'];
 report:ReportStore['report'];
}
export interface DesktopOptions {
 root:string;
 assets?:string;
 resolve(binding:DesktopBinding):Promise<TurnDecision|undefined>;
 processSnapshot?(binding:DesktopBinding,probe:string,signal:AbortSignal):Promise<ProcessSnapshot>;
 onReminder?(target:Target,notice:string):void|Promise<void>;
 onStop?(binding:DesktopBinding,receipt:Withdrawal):void|Promise<void>;
}
export function createDesktopProvider(options:DesktopOptions):Promise<WindowsProvider>;
export function createReports(root:string):ReportStore;
type Start=(client:string,signal:AbortSignal)=>Promise<{active():boolean;close():Promise<void>}>;
export function freeRdpConnector(options:{host:string;user:string;domain:string;fingerprint:string;runtimeRoot?:string;password(signal:AbortSignal):Promise<string>}):Start;
export function createWindowsDisplay(options:{runnerRoot:string;start:Start;allowReconnect:boolean;allowLogin:boolean}):Promise<NonNullable<TurnDecision['prepareDisplay']>>;
