// An explicitly separate desktop. Never substitutes for restoring a login.
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {userInfo} from 'node:os';
import {mkdtemp,readFile,writeFile,rename,mkdir,stat,cp,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {prepareNestedWayland} from './wayland.mjs';
const exec=promisify(execFile);
const self=fileURLToPath(import.meta.url);
const read=async p=>JSON.parse(await readFile(p,'utf8'));

async function inside(dir){
 const {desktop,startup}=await read(join(dir,'config.json'));
 const env={...process.env},children=[];
 const outerDisplay=desktop.endsWith('-wayland')?env.DISPLAY:undefined;
 function start(executable,args){
  if(!isAbsolute(executable)||!Array.isArray(args)||!args.every(a=>typeof a==='string'))throw Error('invalid_program');
  const p=spawn(executable,args,{env,stdio:'ignore',cwd:dir});
  children.push(p);
  return p;
 }
 const native=desktop.endsWith('-wayland');
 if(desktop.startsWith('gnome-')){
  // A newly created unattended display has no user to dismiss the initial
  // overview. Originating logins never receive this private Shell mode.
  await mkdir(join(dir,'data-extra/gnome-shell/modes'),{recursive:true,mode:0o700});
  await writeFile(join(dir,'data-extra/gnome-shell/modes/coffee.json'),JSON.stringify({parentMode:'user',hasOverview:false,showWelcomeDialog:false}),{flag:'wx',mode:0o600});
  env.XDG_DATA_DIRS=join(dir,'data-extra')+':/usr/local/share:/usr/share';
 }
 if(desktop==='xfce')start('/usr/bin/xfce4-session',['--disable-tcp']);
 else if(desktop==='gnome-x11')start('/usr/bin/gnome-shell',['--sm-disable','--mode=coffee','--x11']);
 else if(desktop==='kde-x11')start('/usr/bin/kwin_x11',[]);
 else if(native){
  const sock='wayland-coffee';
  if(desktop==='gnome-wayland'){
   start('/usr/bin/gnome-shell',['--nested','--mode=coffee','--wayland','--no-x11','--wayland-display='+sock,'--sm-disable']);
  }else{
   // The nested compositor needs no privileged scheduling. Keep the new
   // child unprivileged so /proc/<pid>/exe can be attested on Debian.
   // Keep the new KWin off the original login's system bus. The private
   // screen locker remains in charge of the private display.
   env.DBUS_SYSTEM_BUS_ADDRESS='unix:path='+join(dir,'private-system-bus');
   start('/usr/bin/setpriv',['--no-new-privs','/usr/bin/kwin_wayland','--x11-display',env.DISPLAY,'--width=1280','--height=760','--socket',sock]);
   delete env.DBUS_SYSTEM_BUS_ADDRESS;
  }
  delete env.QT_PLUGIN_PATH;
  delete env.PI_COFFEE_PRIVATE_CONTROLLER;
  // Host only the nested compositor in the new Xvfb. Without a window
  // manager Cua cannot attest a foreground X11 window on the outer stage.
  if(await stat('/usr/bin/xfwm4').then(s=>s.isFile(),()=>false))
   start('/usr/bin/xfwm4',['--compositor=off','--sm-client-disable']);
  for(let i=0;i<100;i++){
   if(await stat(join(env.XDG_RUNTIME_DIR,sock)).then(s=>s.isSocket(),()=>false))break;
   if(i===99)throw Error('wayland_socket_unavailable');
   await delay(120);
  }
  Object.assign(env,{WAYLAND_DISPLAY:sock,GDK_BACKEND:'wayland',QT_QPA_PLATFORM:'wayland',XDG_SESSION_TYPE:'wayland',CUA_DRIVER_RS_ENABLE_WAYLAND:'1'});
  delete env.DISPLAY;
 }else throw Error('unknown_desktop');
 if(desktop.startsWith('kde-')){
  await delay(1000);start('/usr/bin/plasmashell',['--no-respawn']);
 }
 await delay(3500);
 if(children[0].exitCode!==null)throw Error('compositor_failed');
 const apps=[];
 for(const entry of startup){
  const p=start(entry.executable,entry.args??[]);
  apps.push(p.pid);
  await delay(350);
 }
 await delay(700);
 const data={env,apps,leader:children[0].pid,outerDisplay};
 await writeFile(join(dir,'ready.tmp'),JSON.stringify(data),{mode:0o600,flag:'wx'});
 await rename(join(dir,'ready.tmp'),join(dir,'ready'));
 children[0].on('exit',()=>process.exit(1));
}
if(process.argv[1]===self&&process.argv[2]==='inside')await inside(process.argv[3]);

export async function prepareVirtual({driver,policy,signal}){
 if(policy.display!=='virtual'||policy.allowVirtual!==true)throw Error('virtual_not_authorized');
 const desktop=policy.desktop??'xfce';
 if(!['xfce','gnome-x11','gnome-wayland','kde-x11','kde-wayland'].includes(desktop))throw Error('unknown_desktop');
 const uid=process.getuid(),unit='coffee-task-'+randomUUID()+'.service';
 const parent={XDG_RUNTIME_DIR:'/run/user/'+uid,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'};
 const dir=await mkdtemp('/tmp/pc-desk-');
 const system=async(...args)=>(await exec('/usr/bin/systemctl',['--user',...args],{env:parent,timeout:11500})).stdout.trim();
 let ended=false,closing,started=false;
 const release=()=>closing??=(async()=>{
  ended=true;
  if(started){
   await system('stop',unit).catch(()=>{});
   if(!['inactive','failed'].includes(await system('show',unit,'--property=ActiveState','--value').catch(()=>'')))return false;
  }
  // Clean up only the stale private portal mount, never the user's bus.
  const path=join(dir,'runtime/doc');
  if((await readFile('/proc/self/mountinfo','utf8')).split('\n').some(s=>s.split(' ')[4]===path&&s.includes(' - fuse.portal ')&&s.includes('user_id='+uid+',')))
   await exec('/usr/bin/fusermount3',['-u',path],{timeout:3500}).catch(()=>{});
  const mounted=(await readFile('/proc/self/mountinfo','utf8')).split('\n').some(s=>s.split(' ')[4]?.startsWith(dir+'/'));
  if(mounted)return false;
  await rm(dir,{recursive:true,force:true,maxRetries:3});
  return true;
 })();
 try{
  for(const n of ['home','runtime','config','tmp','data','cache','xdg'])await mkdir(join(dir,n),{mode:0o700});
  if(desktop==='xfce')await cp('/etc/xdg/xfce4',join(dir,'xdg','xfce4'),{recursive:true});
  const account=userInfo().username;
  let env={USER:account,LOGNAME:account,PATH:parent.PATH,LANG:'C.UTF-8',HOME:join(dir,'home'),TMPDIR:join(dir,'tmp'),
   XDG_RUNTIME_DIR:join(dir,'runtime'),XDG_CONFIG_HOME:join(dir,'config'),XDG_CONFIG_DIRS:join(dir,'xdg'),
   XDG_DATA_HOME:join(dir,'data'),XDG_CACHE_HOME:join(dir,'cache'),XDG_SESSION_TYPE:'x11',GDK_BACKEND:'x11',
   XDG_CURRENT_DESKTOP:desktop.split('-')[0].toUpperCase(),XDG_SESSION_DESKTOP:desktop.split('-')[0],
   QT_QPA_PLATFORM:'xcb',QT_LINUX_ACCESSIBILITY_ALWAYS_ON:'1',NO_AT_BRIDGE:'0',GTK_A11Y:'atspi',GSETTINGS_BACKEND:'memory',
   LIBGL_ALWAYS_SOFTWARE:'1'};
  if(desktop.endsWith('-wayland'))({env}=await prepareNestedWayland({driver,policy,signal,root:dir,desktop:desktop.split('-')[0],env}));
  await writeFile(join(dir,'config.json'),JSON.stringify({desktop,startup:policy.startup??[]}),{flag:'wx',mode:0o600});
  signal.throwIfAborted();
  started=true;
  const seconds=Math.min(14400,Math.max(30,Number(policy.maxSeconds)||1800));
  await exec('/usr/bin/systemd-run',['--user','--collect','--quiet','--unit='+unit,'-p','RuntimeMaxSec='+seconds,'-p','TimeoutStopSec=6',
    '-p','WorkingDirectory='+dir,'-p','UMask=0077','/usr/bin/env','-i',...Object.entries(env).map(([k,v])=>k+'='+v),
    '/usr/bin/xvfb-run','-n','170','-a','-s','-screen 0 1366x850x24 -nolisten tcp +extension Composite +extension DAMAGE +extension XFIXES',
    '/usr/bin/dbus-run-session','--',process.execPath,self,'inside',dir],{env:parent,timeout:10000});
  for(let i=0;i<140;i++){
   signal.throwIfAborted();
   const r=await read(join(dir,'ready')).catch(()=>null);
   if(r){
    const isAlive=async()=>!ended&&!signal.aborted&&await system('is-active',unit).catch(()=>'')==='active'&&
     await stat('/proc/'+r.leader).then(s=>s.uid===uid,()=>false);
    if(!await isAlive())throw Error('virtual_failed');
    return {env:r.env,...(desktop.endsWith('-wayland')?{outerDisplay:r.outerDisplay}:{}),compositorPid:r.leader,instance:unit,desktop,type:r.env.XDG_SESSION_TYPE,apps:r.apps,release,current:isAlive};
   }
   if(i%8===0&&await system('is-active',unit).catch(()=>'')!=='active')throw Error('virtual_start_failed');
   await delay(150);
  }
  throw Error('virtual_timeout');
 }catch(e){
  if(!await release())throw Error('display_return_unconfirmed');
  throw e;
 }
}
