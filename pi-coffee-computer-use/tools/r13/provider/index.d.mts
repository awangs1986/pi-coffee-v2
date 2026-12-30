export * from '../windows/index.mjs';
import type {TurnDecision as BaseGrant,DesktopOptions as Defaults,WindowsProvider,DesktopBinding} from '../windows/index.mjs';
export interface TurnDecision extends BaseGrant {
 platform?: 'linux'|'macos'|'windows';
 withConnection?<T>(open:(row:{host:string;username:string;port:number;platform:'windows'|'wsl'|'linux'|'macos'},knownHosts:string,password?:string)=>T):Promise<T>;
 posixPolicy?:PosixPolicy;
}
export interface PosixPolicy {
 display?:'original'|'virtual'; allowReconnect?:boolean; allowLogin?:boolean; seatService?:boolean;
 whenLoggedOut?:'virtual'; allowVirtual?:boolean; desktop?:'xfce'|'gnome-x11'|'gnome-wayland'|'kde-x11'|'kde-wayland';
 allowKwinCapture?:boolean; allowWinRects?:boolean; sessionId?:string;
 seat?:string; expectedInstance?:string; maxSeconds?:number; macResumeTimeoutMs?:number;
 apps?:Record<string,{executable:string;args?:string[];cwd?:string}>;
 startup?:ReadonlyArray<{executable:string;args?:string[]}>;
 kwinHelper?:{path:string;sha256:string}; macArchive?:string;
}
export interface DesktopOptions extends Omit<Defaults,'resolve'> {
 resolve(binding:DesktopBinding):Promise<TurnDecision|undefined>;
 assets?:string; posixFile?:string;
}
export interface PortableProvider extends WindowsProvider {
 open(binding:DesktopBinding):Promise<Awaited<ReturnType<WindowsProvider['open']>> & {
  resolveUncertain?(id:string,proof:{outcome:'verified'|'not_sent';evidenceId:string}):Promise<boolean>;
 }>;
}
export declare function createDesktopProvider(options:DesktopOptions):Promise<PortableProvider>;

export type MacSetupProgress = {
 state:'ready'|'pending'|'deferred'|'unavailable'|'not_started';
 step?:'accessibility'|'screen'|'verify';
 reason?:string;
};
export declare function setupMac(options:{
 action:'start'|'status';
 withConnection:NonNullable<TurnDecision['withConnection']>;
 current:()=>Promise<boolean>;
 assets?:string;
 signal?:AbortSignal;
}):Promise<MacSetupProgress>;
