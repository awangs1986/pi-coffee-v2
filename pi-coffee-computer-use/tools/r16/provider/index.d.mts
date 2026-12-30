import type {Readable,Writable} from 'node:stream';
import type {ReportEvent,ReportFilters,ReportInput} from './reports.mjs';
import type {LaunchRecord,ProcessStage,ProcessRetention,ProcessSummary} from './processes.mjs';
export type {LaunchRecord,ProcessStage,ProcessRetention,ProcessSummary,ProcessItem} from './processes.mjs';
export type {ReportEvent,ReportFilters,ReportInput,ReportFields} from './reports.mjs';
export interface Binding {
 scope:string; task:string; generation:string|number;
 target:{revision:string;domain?:string}; mode?:'view'|'background'|'control';
}
export interface Connection {
 stdin:Writable; stdout:Readable; on(event:string,handler:()=>void):unknown;
 once(event:string,handler:()=>void):unknown; kill?():unknown;
}
export interface ChannelRequest {context:Binding;signal:AbortSignal}
export interface TransferRequest extends ChannelRequest {
 source:string;destination:string;size:number;sha256:string;
}
export type Upload=(request:TransferRequest)=>Promise<void>;
export function openSshScp(binding:{
 host:string;username:string;knownHosts:string;port?:number;identityFile?:string;controlPath?:string
}):Upload;
export interface Transfer {
 timeoutMs?:number;
 localSend?:Upload; scp?:Upload;
 onAttempt?:(event:{method:'localSend'|'scp'|'stream'|'chunks';state:'unavailable'|'failed'|'verified';size:number;sha256:string})=>void;
}
export interface SaveTarget {path:string;sha256?:string;expectedText?:string}
export interface Extensions {
 /** Enable trusted command and verifier launch receipts, never model-supplied PIDs. */
 allowProcesses?:boolean;
 onReminder?:(context:Binding,summary:ProcessSummary,stage:ProcessStage)=>void|Promise<void>;
 onEvent?:(context:Binding,event:ReportEvent)=>void|Promise<void>;
 /** False for callers unable to deliver images to the model. Keeps text and controls. */
 images?:boolean;
 display?:DisplayPolicy;
 /** Explicit opt-in. Effective for a control grant only. */
 allowLaunch?:boolean;
 /** Trusted local Windows application for document handoff. */
 documentExecutable?:string;
 /** An observation may request the current trusted document without an operation ID. */
 saveTarget?:(context:Binding,id?:string)=>SaveTarget|undefined|Promise<SaveTarget|undefined>;
}
export interface ProviderOptions {
 extensions?:Extensions;
 current:(binding:Binding)=>boolean|Promise<boolean>; signal:AbortSignal; root?:string;
}
/** Use a prepared stream, or let the Provider verify and stage the companion ZIP. */
export type Options=ProviderOptions & ({
 channel:(request:ChannelRequest)=>Promise<Connection>;
 execute?:never;launch?:never;assets?:never;
}|{
 channel?:never;
 /** Absolute directory holding the ZIP named by the packaged release pins. */
 assets?:string;
 transfer?:Transfer;
 execute:(command:string,input:Uint8Array|undefined,request:ChannelRequest)=>Promise<{code:number;stdout:string}>;
 /** Omit when only single SSH commands are available. */
 launch?:(command:string,request:ChannelRequest)=>Promise<Connection>;
});
export interface Reply {
 status:'ok'|'refused'|'error'|'stopped'|'needs_decision'|'effect_unknown';
 phase?:string; reason?:string; result:Record<string,unknown>;
 image?:{data:string;mimeType:string}
}
export interface Observation {window:string;offset?:number;query?:string;image?:boolean;
 region?:{x:number;y:number;width:number;height:number};requestControl?:boolean}
export interface Release {confirmed:boolean;displayReturned?:boolean;eventId?:string;resources?:ProcessSummary}
export interface Session {
 registerProcess(record:LaunchRecord & {source:'runner'|'verifier'|'child'|'scheduled'}):Promise<{ref:string}>;
 retainProcess(ref:string,reason:ProcessRetention|null):Promise<void>;
 checkResources(stage?:ProcessStage):Promise<ProcessSummary|Reply>;
 events(filters?:ReportFilters):Promise<ReportEvent[]>;
 report(input:ReportInput):Promise<{eventId:string;notificationFailed?:boolean}>;
 status():Promise<Reply>; inspect(args:Observation):Promise<Reply>;
 run(args:{base:string;steps:Record<string,unknown>[]},operationId:string):Promise<Reply>;
 close():Promise<Release>; receipt(id:string):Promise<Reply>;
 reopen(id:string):Promise<Reply>;
 verifyReopenedText(id:string,proof:{openedPath:string;ref:string}):Promise<boolean>;
 reconcile(id:string):Promise<unknown>; resumeReceipt(id:string):Promise<unknown>;
}
export const release:Readonly<{protocol:number;assistant:string;driver:string;profile:'development'|'read'|'business'|'full';buildId?:string}>;
export function createComputerUse(options:Options):{
 describe():{release:typeof release;tools:{name:string;fields:string[];required:string[];effect:string}[]};
 open(binding:Binding):Promise<Session>;shutdown():Promise<Release[]>;
 retire():Promise<{ready:boolean;reason?:string;receipts:Release[]}>
};
export interface DisplayPolicy {
 allowReconnect?:boolean; allowLogin?:boolean;
 rdp?:{
  probe(request:ChannelRequest):Promise<'disabled'|'enabled'|'unknown'>;
  allowEnable?:boolean;
  enable?(request:ChannelRequest):Promise<void>;
 };
 probe(request:ChannelRequest):Promise<{
  state:'active'|'locked'|'disconnected'|'vacant'|'taken-over'|'unavailable';
  instance?:string; client?:string; locked?:boolean;
 }>;
 start?(request:ChannelRequest & {client:string;newLogin:boolean}):
  Promise<{active():boolean;close():Promise<void>}>;
}
