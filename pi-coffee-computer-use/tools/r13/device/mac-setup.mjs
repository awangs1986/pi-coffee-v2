// Private device entry for the setup UI. This accepts no model operations,
// arbitrary tool names, credentials, system prompts or window selectors.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants as flags} from 'node:fs';
import {open,lstat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {createInterface} from 'node:readline';
import {nativeSystem,seatKey,verifyApp} from './mac.mjs';
import {openDriver} from './driver.mjs';
import {cropPng} from './png.mjs';

const self=fileURLToPath(import.meta.url);
const exec=promisify(execFile);
const fail=message=>{throw Error(message)};
const pathOK=path=>typeof path==='string'&&isAbsolute(path)&&!path.includes('\0');
const validPid=pid=>Number.isSafeInteger(pid)&&pid>1&&pid<=0x7fffffff;
const cleanEnv=()=>({HOME:homedir(),PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C',
  ...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{})});
async function isGuide(system,pid,signal){
  if(!validPid(pid))return false;
  if(system.isGuide)return system.isGuide(pid);
  try{
    const {stdout}=await exec('/bin/ps',['-ww','-p',String(pid),'-o','uid=','-o','comm='],
      {env:cleanEnv(),signal,timeout:2500});
    const match=/^(\d+)\s+(.+)$/.exec(stdout.trim());
    return !!match&&Number(match[1])===system.uid&&
      (match[2]==='CoffeeSetup'||match[2].endsWith('/PI Coffee Setup.app/Contents/MacOS/CoffeeSetup'));
  }catch{return false;}
}
function unavailable(error){
  const reason=/^(?:desktop_[a-z_]+|mac_[a-z_]+|guide_[a-z_]+|platform_unavailable|binding_changed)$/.test(error?.message)
    ?error.message:'mac_probe_failed';
  return {state:'unavailable',step:'accessibility',reason};
}
async function session(system,signal,expected){
  if(signal?.aborted)fail('binding_changed');
  const row=await system.session();
  // The same interactive login may wait on the lock screen. No Cua
  // operation is allowed until the caller has checked locked === false.
  const id=seatKey({...row,locked:false},system.uid);
  const seat=createHash('sha256').update(id).digest('hex');
  if(expected!==undefined&&expected!==seat)fail('desktop_session_changed');
  if(signal?.aborted)fail('binding_changed');
  return {seat,locked:row.locked!==false};
}
async function appHint(driver){
  const adjacent=join(dirname(driver),'CuaDriver.app');
  for(const path of [adjacent,join(homedir(),'Applications/CuaDriver.app'),'/Applications/CuaDriver.app'])
    if((await lstat(path).catch(()=>null))?.isDirectory())return path;
  return adjacent;
}

async function statusFile(directory,uid){
  const dir=await lstat(directory);
  if(!dir.isDirectory()||dir.uid!==uid||(dir.mode&0o777)!==0o700)fail('guide_status_invalid');
  const file=await open(join(directory,'guide-status.json'),flags.O_RDONLY|flags.O_NOFOLLOW|flags.O_NONBLOCK);
  try{
    const s=await file.stat();
    if(!s.isFile()||s.nlink!==1||s.uid!==uid||(s.mode&0o777)!==0o600||s.size<2||s.size>4096)
      fail('guide_status_invalid');
    const bytes=Buffer.alloc(s.size+1);
    if((await file.read(bytes)).bytesRead!==s.size)fail('guide_status_invalid');
    return JSON.parse(bytes.toString('utf8',0,s.size));
  }finally{await file.close();}
}
async function status(system){
  const directory=system.guideRoot??join(homedir(),'.pi-coffee-desktop-r13');
  try{
    const value=system.readStatus?await system.readStatus():await statusFile(directory,system.uid);
    if(!value)return unavailable(Error('guide_not_started'));
    const {state,step,at,pid}=value;
    if(!['ready','pending','deferred','unavailable'].includes(state)||!['accessibility','screen','verify'].includes(step)||
        state==='ready'&&step!=='verify'||!Number.isSafeInteger(at)||at<1||at>Date.now()+60000||!validPid(pid))
      fail('guide_status_invalid');
    if(state==='pending'){
      let active=Date.now()-at<=90000;
      if(active)try{process.kill(pid,0);}catch{active=false;}
      if(!active)return {state:'deferred',step,at,pid};
    }
    return {state,step,at,pid};
  }catch(error){return unavailable(Error(error.code==='ENOENT'?'guide_not_started':'guide_status_invalid'))}
}
async function installed(system,driver,signal){
  try{return await system.driver({driver})}
  catch(error){
    if(error.message!=='mac_app_missing')throw error;
    return verifyApp(join(homedir(),'Applications/CuaDriver.app'),driver,signal);
  }
}
function privateProbe(system,driver,signal,seat){
  let app,lease;
  async function awake(){
    const now=await session(system,signal,seat);
    if(now.locked)fail('desktop_locked');
  }
  async function current(){
    await awake();
    if(!validPid(lease?.pid)||!await lease.current())fail('mac_daemon_unavailable');
  }
  async function close(){
    const old=lease;
    lease=undefined;
    if(old&&!await old.release().catch(()=>false))fail('mac_daemon_return_unconfirmed');
  }
  async function application(){
    await awake();
    return app??=await installed(system,driver,signal);
  }
  async function permissions(){
    if(!lease){
      await application();
      await awake();
      lease=await system.start(app);
    }
    await current();
    const report=await system.permissions(app,lease);
    await current();
    const source=report?.source;
    if(source?.attribution!=='driver-daemon'||source.pid!==lease.pid||source.bundle_id!=='com.trycua.driver')
      fail('mac_permission_identity');
    const {accessibility,screen_recording:screenRecording}=report;
    if(typeof accessibility!=='boolean'||typeof screenRecording!=='boolean')fail('mac_driver_reply_invalid');
    const step=!accessibility?'accessibility':!screenRecording?'screen':'verify';
    return {state:'pending',step,accessibility,screenRecording,verified:false};
  }
  async function verify(parent){
    const pid=process.ppid;
    async function sameGuide(){
      await current();
      if(!validPid(pid)||pid!==process.ppid||!parent||await system.processIdentity(pid)!==parent)
        fail('guide_process_changed');
    }
    await sameGuide();
    const client=await (system.openProbe??openDriver)({command:app.command,signal,
      args:['mcp','--legacy-mcp','--socket',lease.socket],env:cleanEnv()});
    try{
      await sameGuide();
      const list=await client.call('list_windows',{pid,on_screen_only:true});
      const windows=list.windows?.filter(w=>w.pid===pid&&w.is_on_screen===true&&w.on_current_space!==false&&
        w.kind!=='window_sharing_indicator'&&w.layer===0&&Number.isSafeInteger(w.window_id)&&w.window_id>0);
      if(list.error||windows?.length!==1)fail('guide_window_required');
      await sameGuide();
      const window_id=windows[0].window_id;
      const result=await client.call('get_window_state',{pid,window_id,include_accessibility_tree:false,
        include_screenshot:true,screenshot_format:'png',max_image_dimension:320,timeout_ms:6500});
      await sameGuide();
      if(result.pid!==pid||result.window_id!==window_id||result.error||result.screenshot_error||
          result.screenshot_frame_valid!==true||!result.image)fail('guide_capture_unverified');
      // Validate the actual PNG chunks and decompressed scanlines in memory.
      // No screenshot or UI text is printed, retained or sent to the Host.
      try{cropPng(result.image,{x:0,y:0,width:1,height:1});}
      catch{fail('guide_capture_unverified');}
    }finally{
      if(!await client.close().catch(()=>false))fail('mac_daemon_return_unconfirmed');
    }
  }
  return {permissions,application,close,verify};
}

export async function setupDevice({action,driver,guide,signal,system}={}){
  try{
    if(signal?.aborted)fail('binding_changed');
    system??=nativeSystem(signal);
    if(action==='status')return await status(system);
    if(action!=='start'||!pathOK(driver)||!pathOK(guide)||!guide.endsWith('.app'))fail('guide_invalid_request');
    const initial=await session(system,signal);
    const {seat}=initial;
    const prior=await status(system);
    if(prior.state==='pending'&&await isGuide(system,prior.pid,signal))
      return {...prior,guideOpened:true,...(initial.locked?{reason:'desktop_locked'}:{})};
    let app,step='accessibility';
    if(!initial.locked){
      const probe=privateProbe(system,driver,signal,seat);
      try{
        app=(await probe.application()).app;
        if(prior.state==='ready'){
          step=(await probe.permissions()).step;
          if(step==='verify')return {...prior,guideOpened:false};
        }
      }catch(error){if(error.message!=='desktop_locked')throw error;}
      finally{await probe.close();}
    }
    app??=await appHint(driver);
    const {locked}=await session(system,signal,seat);
    const args=['-a',guide,'--args','--probe-node',process.execPath,'--probe-module',self,
      '--driver',driver,'--app',app,'--seat',seat];
    // LaunchServices reuses the running instance even for simultaneous
    // explicit starts. Never use -n here, which forces a second instance.
    if(system.openGuide)await system.openGuide(args);
    else await exec('/usr/bin/open',args,{env:cleanEnv(),signal,timeout:8000}).catch(()=>fail('guide_launch_failed'));
    return {state:'pending',step,guideOpened:true,...(locked?{reason:'desktop_locked'}:{})};
  }catch(error){return unavailable(error)}
}

// The guide owns this process via NSTask. One driver lease spans permission
// polls. EOF, the parent exiting, a login change or cancellation ends it.
const print=value=>process.stdout.write(JSON.stringify(value)+'\n');
export async function watchGuide({driver,seat,system,signal,input=process.stdin,notify=print,interval=4000}={}){
  const life=new AbortController();
  signal=signal?AbortSignal.any([life.signal,signal]):life.signal;
  const lines=createInterface({input,crlfDelay:Infinity});
  let wake,queued=false,verifying=false,probe;
  const stop=()=>life.abort();
  const resume=()=>wake?.();
  const request=line=>{
    if(line==='verify'&&!verifying){queued=true;resume();}
  };
  input.once('error',stop);
  lines.on('line',request);
  lines.once('close',stop);
  signal.addEventListener('abort',resume,{once:true});
  async function wait(){
    if(queued||signal.aborted)return;
    await new Promise(resolve=>{
      const timer=setTimeout(resolve,interval);
      wake=()=>{clearTimeout(timer);resolve();};
    });
    wake=undefined;
  }
  try{
    if(!pathOK(driver))fail('guide_invalid_request');
    system??=nativeSystem(signal);
    const initial=await session(system,signal,seat);
    probe=privateProbe(system,driver,signal,initial.seat);
    const pid=process.ppid;
    if(!await isGuide(system,pid,signal))fail('guide_process_changed');
    let parent,previous,reason,refresh=false,verified=false;
    const refreshAfter=[12000,40000,120000];
    let since,attempt=0,budget=4;
    while(!signal.aborted){
      if(pid!==process.ppid)fail('guide_process_changed');
      verifying=queued;
      queued=false;
      let next;
      try{
        let permissions=await probe.permissions();
        const now=system.now?.()??Date.now();
        if(previous?.step!==permissions.step){
          since=now;
          attempt=0;
          refresh=!!previous;
        }
        // TCC caches some denials in the running process. Refresh only our
        // daemon on a bounded schedule, never the guide or a user process.
        const stale=!verifying&&permissions.step!=='verify'&&budget>0&&
          attempt<refreshAfter.length&&now-since>=refreshAfter[attempt];
        if(stale||verifying&&(refresh||permissions.step!=='verify')){
          if(stale){budget--;attempt++;}
          await probe.close();
          const oldStep=permissions.step;
          permissions=await probe.permissions();
          if(oldStep!==permissions.step){since=now;attempt=0;}
          refresh=false;
        }
        previous=permissions;
        if(permissions.step!=='verify'){verified=false;reason=undefined;}
        else if(verifying&&!verified){
          parent??=await system.processIdentity(pid);
          try{
            await probe.verify(parent);
            verified=true;
            reason=undefined;
          }catch(error){
            if(!['guide_capture_unverified','guide_window_required'].includes(error.message))throw error;
            reason=error.message;
            refresh=true;
          }
        }
        next=verified?{...permissions,state:'ready',verified:true}:{...permissions,...(reason?{reason}:{})};
      }catch(error){
        if(signal.aborted)break;
        if(error.message!=='desktop_locked')throw error;
        await probe.close();
        previous=reason=undefined;
        refresh=verified=false;
        next={state:'pending',step:'accessibility',reason:'desktop_locked',
          accessibility:false,screenRecording:false,verified:false};
      }
      verifying=false;
      if(signal.aborted)break;
      notify(next);
      await wait();
    }
  }catch(error){
    if(!signal.aborted)notify({...unavailable(error),accessibility:false,screenRecording:false,verified:false});
  }finally{
    signal.removeEventListener('abort',resume);
    input.off('error',stop);
    lines.off('line',request);
    lines.close();
    await probe?.close();
  }
}

if(process.argv[1]===self){
  const [command,driver,seat]=process.argv.slice(2);
  if(command==='status')print(await setupDevice({action:'status'}));
  else if(command==='watch'){
    const life=new AbortController();
    for(const event of ['SIGINT','SIGTERM','SIGHUP'])process.once(event,()=>life.abort());
    process.stdout.on('error',()=>life.abort());
    try{await watchGuide({driver,seat,signal:life.signal});}
    catch(error){if(!life.signal.aborted)print(unavailable(error));}
    finally{process.stdin.destroy();}
  }else print(unavailable(Error('guide_invalid_request')));
}
