// R13 local macOS system boundary. Nothing in a request selects the login,
// executable, permission owner or a command line.
import {spawn} from 'node:child_process';
import {homedir} from 'node:os';
import {join,dirname,isAbsolute} from 'node:path';
import {mkdtemp,stat,readFile,rm,mkdir,rename,realpath,copyFile,lstat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {cropPng} from './png.mjs';

function fail(code){throw Error(code);}
const live=signal=>{if(signal?.aborted)fail('binding_changed');};
export const macRelease=Object.freeze({
  version:'0.84.1',bytes:74917421,
  url:'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/cua-driver-rs-0.84.1-darwin-universal.tar.gz',
  sha256:'bd5d1750cb4e175400a600a9c80ec45e8472e839785a64535923d9fea61f9db1',
  binary:'4516dc05bcb41d999c49674434bac46a527c7542466461c9394a3850fcf99b77',
  cli:'000aa657665192698111adec176cd84f22cc46c29cf0feedab797609cd4756bf'
});
const binary=app=>join(app,'Contents','MacOS','cua-driver');
async function hashFile(file,signal){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file,{signal}))hash.update(chunk);
  return hash.digest('hex');
}
async function verifyApp(app,cli,signal){
  if(process.platform!=='darwin')fail('platform_unavailable');
  const bundle=await realpath(app).catch(()=>fail('mac_app_missing'));
  const exe=await realpath(binary(bundle)).catch(()=>fail('mac_app_missing'));
  if(exe!==binary(bundle)||await hashFile(exe,signal)!==macRelease.binary)fail('mac_driver_mismatch');
  if(cli!==exe&&await hashFile(cli,signal)!==macRelease.cli)fail('mac_driver_mismatch');
  await command('/usr/bin/codesign',['--verify','--strict','--deep',bundle],signal,{timeout:15000})
    .catch(()=>fail('mac_app_signature_invalid'));
  if(await command(cli,['--version'],signal)!=='cua-driver '+macRelease.version)fail('mac_driver_mismatch');
  return {app:bundle,command:cli};
}

// Keep one immutable app path per driver release. Never overwrite or
// terminate an existing signed installation to prepare a newer release.
export async function prepareMacDriver({driver,root,policy={},signal}={}){
  live(signal);
  if(!policy.macArchive){
    const cli=await realpath(driver||binary('/Applications/CuaDriver.app')).catch(()=>fail('mac_app_missing'));
    const adjacent=join(dirname(cli),'CuaDriver.app');
    const bundle=cli.endsWith('/CuaDriver.app/Contents/MacOS/cua-driver')?dirname(dirname(dirname(cli))):
      await stat(adjacent).then(()=>adjacent,()=>'/Applications/CuaDriver.app');
    return verifyApp(bundle,cli,signal);
  }
  if(!isAbsolute(root)||!isAbsolute(policy.macArchive))fail('mac_archive_mismatch');
  const dir=join(root,'cua-macos');
  await mkdir(dir,{mode:0o700,recursive:true});
  const info=await lstat(dir);
  if(!info.isDirectory()||info.uid!==process.getuid()||info.mode&0o077)fail('mac_storage_not_private');
  const dest=join(dir,macRelease.version);
  const existing=await stat(dest).then(()=>true,e=>e.code==='ENOENT'?false:Promise.reject(e));
  if(!existing){
    const temp=await mkdtemp(join(dir,'.prepare-'));
    try{
      const archive=join(temp,'release.tgz');
      const file=await lstat(policy.macArchive).catch(()=>null);
      if(!file?.isFile()||file.size!==macRelease.bytes)fail('mac_archive_mismatch');
      await copyFile(policy.macArchive,archive);
      if(await hashFile(archive,signal)!==macRelease.sha256)fail('mac_archive_mismatch');
      if(process.platform!=='darwin')fail('platform_unavailable');
      const prefix='cua-driver-rs-'+macRelease.version+'-darwin-universal';
      await command('/usr/bin/tar',['-xzf',archive,'-C',temp,prefix+'/CuaDriver.app',prefix+'/cua-driver'],signal,{timeout:45000});
      const extracted=join(temp,prefix);
      await verifyApp(join(extracted,'CuaDriver.app'),join(extracted,'cua-driver'),signal);
      live(signal);
      await rename(extracted,dest).catch(e=>{if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;});
    }finally{await rm(temp,{recursive:true,force:true});}
  }
  return verifyApp(join(dest,'CuaDriver.app'),join(dest,'cua-driver'),signal);
}
const env=()=>({PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir(),LC_ALL:'C',
  ...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{})});
async function command(exe,args,signal,{input,timeout=4000}={}){
  live(signal);
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,args,{env:env(),signal,timeout,stdio:['pipe','pipe','ignore']});
    let size=0;const parts=[];
    child.on('error',()=>reject(Error(signal?.aborted?'binding_changed':'mac_probe_failed')));
    child.stdout.on('data',buf=>{
      if((size+=buf.length)>2**21)child.kill();
      else parts.push(buf);
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
    child.on('close',code=>{
      if(code||code===null||size>2**21)return reject(Error('mac_probe_failed'));
      resolve(Buffer.concat(parts).toString().trim());
    });
  });
}

// IOConsoleUsers, unlike the SSH process environment, represents the seat.
// No WindowServer events, Apple Events or permission prompts are sent here.
export function macConsole(rows){
  if(!Array.isArray(rows))fail('desktop_login_required');
  const active=rows.filter(r=>r?.kCGSSessionOnConsoleKey===true);
  if(active.length!==1)fail('desktop_login_required');
  const row=active[0];
  return {console:true,login:(row.kCGSessionLoginDoneKey??row.kCGSSessionLoginDoneKey)===true,uid:row.kCGSSessionUserIDKey,
    id:row.kCGSSessionIDKey??row.kSCSecuritySessionID,
    generation:row.CGSSessionUniqueSessionUUID??row.kSCSecuritySessionID??row.kCGSSessionAuditIDKey,
    locked:[row.CGSSessionScreenIsLocked,row.kCGSSessionScreenIsLockedKey]
      .some(hint=>hint!==undefined&&hint!==false)};
}
export function consoleLock(xml,userLocked,top){
  if(top===undefined&&/<key>IOConsoleLocked<\/key>/.test(xml))fail('desktop_session_unknown');
  return userLocked||top!==undefined&&!/^(false|0|no)$/i.test(top);
}
function nativeSystem(signal){
  if(process.platform!=='darwin')fail('platform_unavailable');
  return {
    uid:process.getuid(),
    driver:async options=>{
      const major=parseInt(await command('/usr/bin/sw_vers',['-productVersion'],signal),10);
      if(!Number.isFinite(major)||major<14)fail('mac_version_unsupported');
      return prepareMacDriver({...options,signal});
    },
    start:app=>startPrivate(app,signal),
    processIdentity:pid=>identify(pid,signal),
    async permissions({command:cli},lease){
      const report=await command(cli,['call','check_permissions','{"prompt":false}','--socket',lease.socket],signal);
      const status=JSON.parse(report);
      return status.structuredContent??status;
    },
    async session(){
      const xml=await command('/usr/sbin/ioreg',['-a','-n','Root','-d','1'],signal);
      const users=path=>command('/usr/bin/plutil',['-extract',path,'json','-o','-','-'],signal,{input:xml});
      let prefix='0.';
      const json=await users('0.IOConsoleUsers').catch(()=>{prefix='';return users('IOConsoleUsers');});
      const row=macConsole(JSON.parse(json));
      // Newer systems expose the lock at the console root, independent of
      // the current IOConsoleUsers row. Never clear a per-user lock hint.
      const top=await command('/usr/bin/plutil',['-extract',prefix+'IOConsoleLocked','raw','-o','-','-'],signal,
        {input:xml}).catch(()=>undefined);
      row.locked=consoleLock(xml,row.locked,top);
      if(+await command('/usr/bin/stat',['-f','%u','/dev/console'],signal)!==row.uid)fail('desktop_session_changed');
      return row;
    },
  };
}
function seatKey(seat,uid){
  if(!uid||seat?.uid!==uid||!seat.console||!seat.login||!Number.isSafeInteger(seat.id)||seat.id<=0)
    fail('desktop_login_required');
  if(seat.locked!==false)fail('desktop_locked');
  return JSON.stringify([uid,seat.id,seat.generation]);
}
async function identify(pid,signal){
  if(!Number.isSafeInteger(pid)||pid<=0)fail('invalid_process');
  const born=await command('/bin/ps',['-p',String(pid),'-o','uid=','-o','lstart=','-o','comm='],signal);
  if(!born||Number(born.split(/\s/,1)[0])!==process.getuid())fail('mac_process_changed');
  return createHash('sha256').update(pid+'/'+born).digest('hex');
}

// A per-lease daemon has its own socket and PID file. Never stop a Cua
// service the user already had, even if our proxy or consent probe fails.
async function startPrivate({app,command:cli},signal){
  const dir=await mkdtemp('/private/tmp/coffee-cua-');
  const socket=join(dir,'d.sock'),file=join(dir,'pid');
  let pid,owner;
  async function current(){
    if(!pid||!owner)return false;
    return +(await readFile(file,'utf8'))===pid&&(await stat(socket)).isSocket()&&
      await identify(pid,signal)===owner;
  }
  async function release(){
    try{
      if(!pid)pid=Number(await readFile(file,'utf8'));
      if(!Number.isSafeInteger(pid)||pid<1)return false;
      if(owner&&await identify(pid)!==owner)return false;
      await command(cli,['stop','--socket',socket,'--expected-pid',String(pid)],undefined,{timeout:8000});
      for(let i=0;i<40;i++){
        const missing=await stat(socket).then(()=>false,e=>e.code==='ENOENT');
        if(missing){
          await rm(dir,{recursive:true,force:true});
          return true;
        }
        await sleep(100);
      }
    }catch{}
    return false;
  }
  try{
    // Suppress Cua's first-run guide; the OS grants are never changed.
    await command('/usr/bin/open',['-n','-g',app,'--args','serve','--socket',socket,'--pid-file',file,
      '--no-permissions-gate','--no-automation-prompts'],signal);
    for(let i=0;i<100;i++){
      live(signal);
      const value=Number(await readFile(file,'utf8').catch(()=>''));
      if(Number.isSafeInteger(value)&&value>0&&(await stat(socket).catch(()=>null))?.isSocket()){
        pid=value;
        owner=await identify(pid,signal);
        return {socket,pid,current,release};
      }
      await sleep(100);
    }
    fail('mac_daemon_unavailable');
  }catch{
    // An interrupted launch can finish after open returns.
    for(let i=0;i<40&&!await stat(file).catch(()=>null);i++)await sleep(100);
    if(!await release())fail('mac_daemon_return_unconfirmed');
    fail(signal?.aborted?'binding_changed':'mac_daemon_unavailable');
  }
}
function verifyPermission(report,pid){
  const source=report?.source;
  if(source?.attribution!=='driver-daemon'||source.pid!==pid||source.bundle_id!=='com.trycua.driver')
    fail('mac_permission_identity');
  if(report.accessibility!==true)fail('mac_accessibility_required');
}
const roles=new Map(Object.entries({
  AXTextArea:'text',AXTextField:'text',AXSearchField:'entry',AXStaticText:'label',
  AXButton:'button',AXCheckBox:'check box',AXRadioButton:'radio button',
  AXMenuItem:'menu item',AXComboBox:'combo box',AXSlider:'slider',AXPopUpButton:'button menu',
  AXMenuButton:'button menu',AXTabGroup:'page tab list',AXRow:'row',AXCell:'table cell'
}));
function row(el){
  const e={...el,role:roles.get(el.role)??el.role,enabled:el.enabled!==false};
  if(el.role==='AXCheckBox'&&typeof el.selected==='boolean')e.checked=el.selected;
  return e;
}
function unpack(result){
  if(!result||typeof result!=='object')fail('mac_driver_reply_invalid');
  const {content,structuredContent,isError,...flat}=result;
  let body=structuredContent??flat;
  if(!structuredContent&&Array.isArray(content)){
    try{body=JSON.parse(content.find(el=>el.type==='text')?.text);}
    catch{return {error:true,code:'mac_driver_reply_invalid'};}
  }
  const image=content?.find(el=>el.type==='image'&&el.mimeType==='image/png');
  const reply={...body,...(image?{image:{mimeType:image.mimeType,data:image.data}}:{})};
  if(reply.effect==='refused'||reply.status==='refused'&&reply.refusal?.code==='stale_element_token'){
    return {error:true,code:reply.refusal?.code??reply.code??'mac_action_refused',effect:'refused'};
  }
  if(isError||['partial','failed','refused'].includes(reply.status)||
      reply.committed==='not_committed'||(reply.committed==='unproven'&&reply.effect!=='confirmed')){
    reply.error=true;
    reply.code??='mac_action_unconfirmed';
  }
  return reply;
}
function macTools(permissions,current){
  let channel;
  async function focus({pid,window_id}){
    if(!channel||!await current())return false;
    // Query the frontmost process and re-list visible windows. Never press a
    // key using a prior activation response or Apple's sharing indicator.
    const list=unpack(await channel('list_apps',{}));
    const apps=list.apps?.filter(a=>a.active===true);
    if(list.error||apps?.length!==1||apps[0].pid!==pid||!await current())return false;
    const open=unpack(await channel('list_windows',{on_screen_only:true}));
    const visible=open.windows?.filter(w=>w.kind!=='window_sharing_indicator'&&w.is_on_screen===true&&
      w.on_current_space!==false&&w.layer===0);
    // z_index includes the overlay and nonordinary layers even when the
    // first ordinary window is the active one.
    if(open.error||!visible?.length||visible.some(w=>!Number.isSafeInteger(w.z_index)||w.z_index<0))return false;
    const highest=Math.max(...visible.map(w=>w.z_index));
    const top=visible.filter(w=>w.z_index===highest);
    if(top.length!==1||top[0].pid!==pid||top[0].window_id!==window_id)return false;
    return await current();
  }
  async function call(name,input,send){
    if(input.scope==='desktop'||input.locked_input)fail('unsupported_target');
    if(!await current())fail('desktop_session_changed');
    const granted=await permissions();
    const args={...input};
    const wantImage=name==='get_window_state'&&args.include_screenshot===true;
    const canCapture=granted.screen_recording===true;
    if(!canCapture&&(name==='drag'||name==='click'&&args.capture_id))
      return {error:true,effect:'refused',code:'mac_screen_recording_required'};
    delete args.ui_tree_revision;
    if(name==='set_value')delete args.delivery_mode;
    if(name==='type_text')args.literal=true;
    if(name==='get_window_state'){
      args.include_screenshot=wantImage&&canCapture;
      args.tree_format='both';
      if(args.include_screenshot)args.screenshot_format='png';
    }
    if(!await current())fail('desktop_session_changed');
    const result=unpack(await send(name,args));
    channel=send;
    if(name==='list_windows'&&Array.isArray(result.windows))
      result.windows=result.windows.filter(w=>w.kind!=='window_sharing_indicator');
    if(name==='get_window_state'){
      if(Array.isArray(result.elements))result.elements=result.elements.map(row);
      if(Array.isArray(result.observations))result.observations=result.observations.map(row);
      if(wantImage&&!canCapture)result.screenshot_error={code:'mac_screen_recording_required'};
      // Cua attests the coordinate transform explicitly. An image without
      // it may be observed, but can never grant a pixel action.
      if(result.screenshot_frame_valid!==true)delete result.capture_id;
      if(!wantImage||!canCapture||result.screenshot_error||result.screenshot_frame_valid===false||
        result.on_current_space===false){
        delete result.image;
        delete result.capture_id;
      }
    }
    return result;
  }
  return {call,focus,crop:cropPng};
}
export async function prepareMac({driver,root,policy={},signal,system=nativeSystem(signal)}={}){
  live(signal);
  const owner=seatKey(await system.session(),system.uid);
  const app=await system.driver({driver,root,policy});
  live(signal);
  if(owner!==seatKey(await system.session(),system.uid))fail('desktop_session_changed');
  const lease=await system.start(app);
  let stopped=false,closing;
  const current=async()=>{
    if(stopped||signal?.aborted)return false;
    try{
      if(owner===seatKey(await system.session(),system.uid)&&await lease.current()&&!stopped&&!signal?.aborted)
        return true;
    }catch{}
    stopped=true;
    return false;
  };
  const release=()=>{
    stopped=true;
    signal?.removeEventListener('abort',release);
    return closing??=Promise.resolve().then(()=>lease.release()).catch(()=>false);
  };
  signal?.addEventListener('abort',release,{once:true});
  const permissions=async()=>{
    try{
      live(signal);
      const report=await system.permissions(app,lease);
      verifyPermission(report,lease.pid);
      return report;
    }catch(error){
      if(!await release())fail('mac_daemon_return_unconfirmed');
      throw error;
    }
  };
  try{
    await permissions();
    if(!await current())fail('desktop_session_changed');
    return {command:app.command,args:['mcp','--legacy-mcp','--socket',lease.socket],env:env(),current,release,
      processIdentity:pid=>system.processIdentity(pid),...macTools(permissions,current)};
  }catch(error){
    if(!await release())fail('mac_daemon_return_unconfirmed');
    throw error;
  }
}

// Shared by the explicit first-run flow. Routine Work keeps its silent gate.
export {nativeSystem,seatKey,verifyApp};
