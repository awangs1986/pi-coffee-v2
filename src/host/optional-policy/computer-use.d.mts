// Compile-time boundary for the optional R16 adapter in an omit build.
// A normal build resolves the installed public declarations first.
import type {Readable,Writable} from 'node:stream';
import type {DesktopReply} from '../desktop-provider.js';
import type {LaunchRecord,ReportStore,TrustedFileSpec} from '@pi-coffee/desktop-provider';

export interface Binding {
 scope:string;task:string;generation:string|number;
 target:{revision:string;domain?:string};mode?:'view'|'background'|'control';
}
export interface ChannelRequest {context:Binding;signal:AbortSignal}
export interface Connection {
 stdin:Writable;stdout:Readable;
 on(event:string,handler:()=>void):unknown;once(event:string,handler:()=>void):unknown;kill?():unknown;
}
export interface DisplayPolicy {
 allowReconnect?:boolean;allowLogin?:boolean;
 probe(request:ChannelRequest):Promise<{state:'active'|'locked'|'disconnected'|'vacant'|'taken-over'|'unavailable';
  instance?:string;client?:string;locked?:boolean}>;
 start?(request:ChannelRequest & {client:string;newLogin:boolean}):Promise<{active():boolean;close():Promise<void>}>;
}
type Stage='before_batch'|'pressure'|'finish'|'verify';
type Summary={reminder?:string;items:unknown[]};
type Event=Awaited<ReturnType<ReportStore['list']>>[number];
export interface Extensions {
 images?:boolean;display?:DisplayPolicy;allowLaunch?:boolean;allowProcesses?:boolean;documentExecutable?:string;
 saveTarget?(context:Binding,id?:string):TrustedFileSpec|undefined|Promise<TrustedFileSpec|undefined>;
 onReminder?(context:Binding,summary:Summary,stage:Stage):void|Promise<void>;
 onEvent?(context:Binding,event:Event):void|Promise<void>;
}
export interface TransferRequest extends ChannelRequest {
 source:string;destination:string;size:number;sha256:string;
}
export type Upload=(request:TransferRequest)=>Promise<void>;
export interface Transfer {
 timeoutMs?:number;localSend?:Upload;scp?:Upload;
 onAttempt?:(event:{method:'localSend'|'scp'|'stream'|'chunks';state:'unavailable'|'failed'|'verified';size:number;sha256:string})=>void;
}
export type Options={
 root?:string;signal:AbortSignal;extensions?:Extensions;current(binding:Binding):boolean|Promise<boolean>;
} & ({channel(request:ChannelRequest):Promise<Connection>}|{
 transfer?:Transfer;assets?:string;execute(command:string,input:Uint8Array|undefined,request:ChannelRequest):Promise<{code:number;stdout:string}>;
 launch(command:string,request:ChannelRequest):Promise<Connection>;
});
export type Reply=Omit<DesktopReply,'image'> & {image?:{data:string;mimeType:string}};
export interface Observation {
 window:string;query?:string;offset?:number;image?:boolean;requestControl?:boolean;
 region?:{x:number;y:number;width:number;height:number};
}
export interface Release {confirmed:boolean;displayReturned?:boolean;eventId?:string;resources?:Summary}
export interface Session {
 status():Promise<Reply>;inspect(args:Observation):Promise<Reply>;
 run(args:{base:string;steps:Record<string,unknown>[]},id:string):Promise<Reply>;
 receipt(id:string):Promise<Reply>;reconcile(id:string):Promise<unknown>;resumeReceipt(id:string):Promise<unknown>;
 reopen(id:string):Promise<Reply>;verifyReopenedText(id:string,proof:{openedPath:string;ref:string}):Promise<boolean>;
 registerProcess(record:LaunchRecord & {source:'runner'|'verifier'|'child'|'scheduled'}):Promise<{ref:string}>;
 retainProcess(ref:string,reason:'shared'|'requested'|'pending'|'unsaved'|'active'|'unknown'|null):Promise<void>;
 checkResources(stage?:Stage):Promise<Summary|Reply>;
 events(filters?:{eventId?:string;operationId?:string;code?:string}):Promise<Event[]>;
 report(input:Parameters<ReportStore['report']>[1]):Promise<{eventId:string;notificationFailed?:boolean}>;
 close():Promise<Release>;
}
export const release:Readonly<{protocol:number;assistant:string;driver:string;profile:'development'|'read'|'business'|'full';buildId?:string}>;
export function createComputerUse(options:Options):{
 describe():{release:typeof release;tools:{name:string;fields:string[];required:string[];effect:string}[]};
 open(binding:Binding):Promise<Session>;shutdown():Promise<Release[]>;
 retire():Promise<{ready:boolean;reason?:string;receipts:Release[]}>;
};
