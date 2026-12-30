import {withMacContinuation} from './mac-continuation.mjs';
import {guardedSeat} from './seat-guard.mjs';
import {prepareSeat} from './seat.mjs';
import {prepareWayland} from './wayland.mjs';
import {prepareResumableMac as prepareMac} from './mac-resume.mjs';
import {cropPng} from './png.mjs';
import {openDriver} from './driver.mjs';
import {createDesktop} from './desktop.mjs';
import {evidence} from './files.mjs';
import {isAbsolute} from 'node:path';
import {once} from 'node:events';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {stat,readFile,mkdir} from 'node:fs/promises';
const exec=promisify(execFile);

async function identity(pid){
 if(!Number.isSafeInteger(pid)||pid<=1)throw Error('process_unknown');
 const path='/proc/'+pid;
 const dir=await stat(path);
 if(dir.uid!==process.getuid())throw Error('process_unknown');
 const s=await readFile(path+'/stat','utf8');
 const fields=s.slice(s.lastIndexOf(')')+2).split(' ');
 if(fields[0]==='Z'||!fields[19])throw Error('process_unknown');
 return [pid,fields[19],dir.ino].join('/');
}
async function xfocus(env,w){
 const x=await exec('/usr/bin/xprop',['-root','_NET_ACTIVE_WINDOW'],{env,timeout:1200});
 return Number(/0x[0-9a-f]+/i.exec(x.stdout)?.[0])===w.window_id;
}

// A missing login is the only condition that can choose a configured fresh
// desktop. Lockout, ambiguous ownership and stale identities never do so.
export async function linuxDisplay(options,original,independent){
 const {mode,policy}=options;
 if(![undefined,'original','virtual'].includes(policy.display))throw Error('invalid_display');
 let reason='requested';
 if(policy.display!=='virtual'){
  try{return {seat:await original(options),settings:policy,virtual:false}}
  catch(e){
   if(e.message!=='desktop_login_required'||policy.whenLoggedOut!=='virtual'||policy.allowVirtual!==true||
      policy.sessionId!==undefined||policy.expectedInstance!==undefined||policy.allowLogin===true)throw e;
   reason='logged_out';
  }
 }
 if(policy.allowVirtual!==true)throw Error('virtual_not_authorized');
 if(policy.startup?.length&&mode!=='control')throw Error('startup_not_authorized');
 const settings={...policy,display:'virtual'};
 const start=independent??(await import('./virtual.mjs')).prepareVirtual;
 return {seat:await start({...options,policy:settings}),settings,virtual:true,reason};
}

export function failedAdmission(error){
 const safe=!['display_return_unconfirmed','mac_daemon_return_unconfirmed','driver_stop_unconfirmed'].includes(error?.message);
 return {confirmed:safe,displayReturned:safe};
}

export async function openSession(options){
 return options.platform==='macos'&&options.policy?.allowReconnect===true?
   withMacContinuation(options,openBoundSession):openBoundSession(options);
}

async function openBoundSession(options){
 const {platform,root,mode,driver,signal=new AbortController().signal}=options;
 let {policy={}}=options,virtual=false,reason;
 if(platform==='macos'&&policy.display==='virtual')throw Error('virtual_not_authorized');
 if(!['view','background','control'].includes(mode))throw Error('mode_required');
 if(!['linux','macos'].includes(platform)||(platform==='macos'?'darwin':'linux')!==process.platform)throw Error('platform_mismatch');
 await mkdir(root,{recursive:true,mode:0o700});
 let seat,wayland,client,closing;
 const close=()=>closing??=(async()=>{
   const confirmed=!client||await client.close().catch(()=>false);
   const helper=!wayland||await wayland.release().catch(()=>false);
   const returned=!seat||await seat.release().catch(()=>false);
   return {confirmed,displayReturned:helper&&returned};
 })();
 try{
  if(platform==='macos')seat=await prepareMac({...options,signal});
  else ({seat,settings:policy,virtual,reason}=await linuxDisplay({...options,policy,signal},options.guarded?guardedSeat:prepareSeat));
  if(seat.env.XDG_SESSION_TYPE==='wayland'){
   wayland=await prepareWayland({driver,root,policy,signal,env:seat.env,compositorPid:seat.compositorPid});
  }
  const env=wayland?.env??seat.env;
  client=await openDriver({command:seat.command??driver,args:seat.args??['mcp','--legacy-mcp'],env,signal,call:seat.call});
  if(virtual&&(policy.desktop==='gnome-wayland'||policy.desktop==='kde-wayland'&&wayland?.inputGate)&&mode==='control'&&wayland?.geometry){
   client=await (await import('./virtual-gnome.mjs')).nestedGnomePointer({client,seat,policy,driver,mode,signal,wayland,authorized:options.authorized});
  }
  const current=async()=>!closing&&!signal.aborted&&client.current()&&await seat.current()&&(!wayland||await wayland.current())&&(!options.authorized||await options.authorized());
  const focus=seat.focus??(wayland?w=>wayland.focus(w,client.call):w=>xfocus(env,w));
  const input=!wayland||wayland.inputGate===true||wayland.desktop==='gnome'&&wayland.geometry;
  const processIdentity=seat.processIdentity??identity;
  const {resourceTracker}=await import('./resources.mjs');
  const tracker=options.resources?.tracker??resourceTracker({processIdentity});
  if(options.resources)options.resources.tracker=tracker;
  for(const pid of seat.apps??[])await tracker.register(pid);
  const canLaunch=name=>mode==='control'&&!!policy.apps&&Object.hasOwn(policy.apps,name)&&
    isAbsolute(policy.apps[name]?.executable??'');
  async function launch(name){
   if(!canLaunch(name)||!await current())throw Error('launch_not_authorized');
   const {executable,args=[],cwd}=policy.apps[name];
   if(!Array.isArray(args)||!args.every(a=>typeof a==='string')||cwd&&!isAbsolute(cwd))throw Error('invalid_program');
   const child=spawn(executable,args,{cwd:cwd??env.HOME,env,stdio:'ignore',detached:true});
   await once(child,'spawn');
   child.unref();
   return tracker.register(child.pid);
  }
  const d=createDesktop({mode,platform,current,processIdentity,focus,call:client.call,
   launch,canLaunch,exited:tracker.exited,
   fallbackCapture:wayland?.fallbackCapture?(w=>wayland.fallbackCapture(w,client.call)):undefined,crop:seat.crop??cropPng,input});
  const status={platform,assistantVersion:'0.12.0',driverVersion:client.version,display:virtual?'virtual':'original',session:seat.type??platform,...(virtual?{virtualReason:reason}:{}),
    desktop:seat.desktop??platform,instance:seat.instance,...(seat.recovery?{recovery:seat.recovery}:{}),reconnected:seat.reconnected??false,newLogin:seat.newLogin??false,
    ...(wayland?{wayland:wayland.state,inputGate:wayland.inputGate}: {})};
  return {...d,current,close,status,interruptedByLock:seat.interruptedByLock,
   async resources(args){return tracker.snapshot(args)},
   async evidence({spec,before}){
    if(!await current())throw Error('binding_changed');
    return evidence(spec,before);
   }
  };
 }catch(e){
  const receipt=await close();
  if(!receipt.displayReturned)throw Error('display_return_unconfirmed');
  if(!receipt.confirmed)throw Error('driver_stop_unconfirmed');
  throw e;
 }
}
