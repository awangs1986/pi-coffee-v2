import {forgeReader} from './supervisor-forge.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isAbsolute,join} from 'node:path';
import {lstat,realpath,readFile} from 'node:fs/promises';
import {sha256} from './artifacts.mjs';
import {roleClient} from './supervisor-role.mjs';
import {get as httpGet} from 'node:http';
import {get as httpsGet} from 'node:https';
import {readPrivate} from '../../dist/src/shared/maintenance.js';
import {readReleaseIdentity} from '../../dist/src/shared/release.js';

function budget(deadline,max){
 const remaining=deadline-Date.now();
 if(remaining<=0)throw Error('deadline');
 return Math.min(max,remaining);
}
async function systemctl(args,deadline){
 const {stdout}=await promisify(execFile)('/usr/bin/systemctl',['--system','--no-pager',...args],{
  env:{LANG:'C',PATH:'/usr/bin:/bin'},timeout:budget(deadline,args.includes('show')?2000:900000),maxBuffer:32768,killSignal:'SIGKILL',
 });
 return stdout;
}

// No redirects, no proxy or upstream address from a request. Authenticated
// probes require a pinned TLS server and a private synthetic session.
async function localGet(role,path,deadline,cookie,raw=false){
 const options={host:'127.0.0.1',port:role.port,path,agent:false,signal:AbortSignal.timeout(budget(deadline,2000))};
 if(role.tls){
  const {caFile,certificateSha256}=role.tls;
  if(!/^[0-9a-f]{64}$/.test(certificateSha256))throw Error('probe_identity');
  options.ca=readPrivate(caFile,65536);
  options.rejectUnauthorized=true;
  options.checkServerIdentity=(_,certificate)=>
   certificate.fingerprint256?.replaceAll(':','').toLowerCase()===certificateSha256?undefined:Error('probe_identity');
 }
 if(cookie){
  if(!role.tls)throw Error('probe_identity');
  options.headers={cookie};
 }
 const get=role.tls?httpsGet:httpGet;
 const response=await new Promise((resolve,reject)=>get(options,resolve).once('error',reject));
 if(response.statusCode!==200){response.destroy();throw Error('probe_failed');}
 const chunks=[];
 let size=0;
 for await(const bytes of response){
  size+=bytes.length;
  if(size>4194304)throw Error('probe_size');
  chunks.push(bytes);
 }
 const body=Buffer.concat(chunks);
 if(raw==='workspace')return {handler:response.headers['x-pi-coffee-web-handler'],
  readable:Array.isArray(JSON.parse(body.toString('utf8')).conversations)};
 return raw?body:JSON.parse(body.toString('utf8'));
}

async function verify({roles,workspaceProbe},deadline,pins){
 const signals={identity:null,release:null,workspace:null,websocket:null,conversation:null};
 if(!workspaceProbe||!roles.web.tls)return signals;
 try{
  const cookie=readPrivate(workspaceProbe.cookieFile,8192).trim();
  if(!cookie)return signals;
  const get=path=>localGet(roles.web,path,deadline,cookie);
  async function identity(){
   const session=await get('/auth/me');
   const actor=typeof session.user==='string'?'login:'+session.user:'id:'+session.user?.id;
   return session.auth===true&&actor===workspaceProbe.actor;
  }
  signals.identity=await identity();
  if(!signals.identity)return signals;
  const release=await get('/api/release');
  signals.release=(pins?.host?.backend?release.hostBusinessCommit===pins.host.backend:release.hostBackendCommit===roles.host.commit)&&
   (pins?.web?.backend?release.webBusinessCommit===pins.web.backend:release.webBackendCommit===roles.web.commit);
  if(!signals.release)return signals;
  const workspace=await get('/api/workspace');
  signals.workspace=Array.isArray(workspace.conversations)&&await identity();
 }catch{/* No session or incomplete business read. Never copy a payload into the receipt. */}
 return signals;
}

async function verifyBusiness({roles,workspaceProbe},deadline,member){
 if(!roles.web.tls||!workspaceProbe)return false;
 try{
  const cookie=readPrivate(workspaceProbe.cookieFile,8192).trim();
  if(!cookie)return false;
  const get=(path,raw=false)=>localGet(roles.web,path,deadline,cookie,raw);
  const authorized=async()=>{
   const me=await get('/auth/me');
   const actor=typeof me.user==='string'?'login:'+me.user:'id:'+me.user?.id;
   return me.auth===true&&actor===workspaceProbe.actor;
  };
  if(!await authorized())return false;
  const release=await get('/api/release');
  const workspace=await get('/api/workspace','workspace');
  if(member.id==='host')return release.hostBusinessCommit===member.commit&&
   release.hostBusinessVersion===member.version&&workspace.readable&&await authorized();
  return release.webBusinessCommit===member.commit&&release.webBusinessVersion===member.version&&
   workspace.handler===member.digest&&workspace.readable&&await authorized();
 }catch{return false;}
}

// Compare served bytes, including the rendered scoped asset URLs, with the
// resident's verified in-memory builds. A login redirect is never a match.
async function verifyBrowser({roles,workspaceProbe},deadline,prior,current){
 if(!roles.web.tls||!workspaceProbe)return false;
 try{
  const cookie=readPrivate(workspaceProbe.cookieFile,8192).trim();
  if(!cookie)return false;
  const get=(path,raw=false)=>localGet(roles.web,path,deadline,cookie,raw);
  const me=await get('/auth/me');
  const actor=typeof me.user==='string'?'login:'+me.user:'id:'+me.user?.id;
  if(!me.auth||actor!==workspaceProbe.actor)return false;
  const release=await get('/api/release');
  if(release.pageBuild!==current.id||release.frontendCommit!==current.commit||
   release.frontendVersion!==current.version||release.hostBackendCommit!==roles.host.commit||
   release.webBackendCommit!==roles.web.commit)return false;
  if(sha256(await get('/',true))!==current.entrySha256)return false;
  for(const build of [prior,current]){
   if(!/^[a-f0-9]{64}$/.test(build.id)||sha256(await get('/assets/'+build.id+'/app.js',true))!==build.appSha256)
    return false;
  }
  return true;
 }catch{return false;}
}

const fields='Id,LoadState,ActiveState,WorkingDirectory,InvocationID,MainPID,NeedDaemonReload,Job';
export function systemdRecovery(run=systemctl){
 async function inspectRole(name,role,deadline,bootstrap){
  const output=await run(['show','--property='+fields,role.unit],deadline);
  const properties=Object.fromEntries(output.trim().split('\n').map(row=>{
   const i=row.indexOf('=');
   return [row.slice(0,i),row.slice(i+1)];
  }));
  const {Id,LoadState,ActiveState,WorkingDirectory,InvocationID,MainPID,NeedDaemonReload,Job}=properties;
  if(Id!==role.unit||LoadState!=='loaded'||NeedDaemonReload!=='no'||!isAbsolute(WorkingDirectory)||
    await realpath(WorkingDirectory)!==WorkingDirectory||Job&&Job!=='0')throw Error('unit_unverified');
  const directory=await lstat(WorkingDirectory);
  if(directory.uid!==process.getuid()||directory.mode&0o022)throw Error('unsafe_registration');
  const manifest=await lstat(join(WorkingDirectory,'release.json'));
  if(!manifest.isFile()||manifest.uid!==process.getuid()||manifest.mode&0o022||manifest.size>64*1024*1024)
   throw Error('unsafe_registration');
  const release=await readReleaseIdentity(WorkingDirectory);
  if(release.commit!==role.commit)throw Error('registration_changed');
  const registration=bootstrap?sha256(JSON.stringify([WorkingDirectory,
   sha256(await readFile(join(WorkingDirectory,'release.json')))])):undefined;
  if(['failed','inactive'].includes(ActiveState)&&MainPID==='0')
   return {state:ActiveState,instanceId:null,commit:null,healthy:false,registration};
  if(ActiveState!=='active'||!/^[1-9]\d*$/.test(MainPID)||!/^[0-9a-f]{32}$/.test(InvocationID))
   throw Error('instance_unverified');
  if(name==='scheduler'){
   if(InvocationID!==role.instanceId||!Number.isSafeInteger(role.generation)||role.generation<0)
    throw Error('unregistered_scheduler');
   return {state:'active',instanceId:InvocationID,generation:role.generation,...release};
  }
  const health=await localGet(role,'/healthz',deadline).catch(()=>null);
  return {state:'active',instanceId:InvocationID,pid:Number(MainPID),...release,registration,healthy:health?.ok===true&&
   health.role===name&&health.runtime?.mode!=='emergency'};
 }
 return {
  checkIdentities(config){
   if(config.webUid!==undefined&&config.roles.host.uid===config.webUid)throw Error('unsafe_role_peer');
  },
  async coldReady(config,plan,deadline){
   if(!config.bootstrap?.enabled||!config.maintenance?.shared||!isAbsolute(config.maintenance.plans)||
      !/^[a-f0-9]{64}$/.test(plan.hostCombination))throw Error('verification');
   const {loadSealed}=await import('./rolling-owner.mjs');
   const {receipt,options}=await loadSealed(config.maintenance.plans,plan.key,forgeReader(config,deadline));
   // loadSealed checks the original package, dependency inventory, rollback
   // archive and main. Each unit must use that very installed directory.
   for(const role of [config.roles.host,{...config.roles.host,commit:plan.commit,unit:plan.unit}]){
    const {commit}=role;
    const packages=commit===plan.commit?options.packages:join(options.archive,commit,'packages');
    const dir=join(packages,commit+'-host');
    const manifest=receipt.scope.releases[commit]?.manifests?.[commit+'-host/release.json'];
    const row=await inspectRole('host',role,deadline,true);
    if(!manifest||row.registration!==sha256(JSON.stringify([dir,manifest])))throw Error('verification');
   }
   return receipt;
  },
  async assetsReady(config,actual,deadline){
   const browser=(await roleClient(config,'web',deadline,actual.web.instanceId,actual.web.pid)
    .command({action:'status'})).browserIdentity;
   return !!browser&&await verifyBrowser(config,deadline,browser,browser);
  },
  async monitoring(config,actual,deadline){
   return config.bootstrap?.enabled===true&&config.bootstrap.desired.host==='running'&&
    actual.scheduler?.state==='active'&&await this.stopReady(config,actual.host,deadline);
  },
  async stopReady(config,host,deadline){
   const unit=config.roles.host.unit;
   const output=await run(['show','--property=Id,ActiveState,MainPID,InvocationID,ControlPID,KillMode,Restart,Slice,NeedDaemonReload,Job',unit],deadline);
   const p=Object.fromEntries(output.trim().split('\n').map(line=>line.split('=')));
   return p.Id===unit&&p.ActiveState==='active'&&p.InvocationID===host.instanceId&&p.MainPID===String(host.pid)&&
    p.ControlPID==='0'&&p.KillMode==='control-group'&&p.Restart==='no'&&p.Slice==='system.slice'&&
    p.NeedDaemonReload==='no'&&(!p.Job||p.Job==='0');
  },
  async retiredHost(config,deadline){
   const unit=config.roles.host.unit;
   const output=await run(['show','--property=Id,ActiveState,MainPID,ControlPID,KillMode,Restart,Slice',unit],deadline);
   const props=Object.fromEntries(output.trim().split('\n').map(line=>line.split('=')));
   if(props.Id!==unit||!['inactive','failed'].includes(props.ActiveState)||props.MainPID!=='0'||props.ControlPID!=='0'||
      props.KillMode!=='control-group'||props.Restart!=='no'||props.Slice!=='system.slice')return false;
   const root='/sys/fs/cgroup/system.slice';
   await lstat(join(root,'cgroup.events'));
   const events=await readFile(join(root,unit,'cgroup.events'),'utf8').catch(e=>{
    if(e.code!=='ENOENT')throw e;
   });
   return events===undefined||/^populated 0$/m.test(events);
  },
  async confirmStart(config,pid,instanceId,deadline){
   const unit=config.roles.host.unit;
   const output=await run(['show','--property=Id,ActiveState,MainPID,InvocationID,KillMode,Restart',unit],deadline);
   const props=Object.fromEntries(output.trim().split('\n').map(line=>line.split('=')));
   return props.Id===unit&&['activating','active'].includes(props.ActiveState)&&props.MainPID===String(pid)&&
    props.InvocationID===instanceId&&props.KillMode==='control-group'&&props.Restart==='no';
  },
  async inspect({roles,scheduler,bootstrap},deadline){
   return Object.fromEntries(await Promise.all(['host','web',...(scheduler?['scheduler']:[])].map(async name=>{
    const row=await inspectRole(name,name==='scheduler'?scheduler:roles[name],deadline,bootstrap).catch(()=>
     ({state:'unknown',instanceId:null,commit:null,healthy:false}));
    return [name,row];
   })));
  },
  async change(role,verb,config,deadline){
   if(!['host','web'].includes(role)||verb!=='start'&&!(role==='web'&&verb==='restart')&&
      !(role==='host'&&verb==='stop'&&config.maintenance?.file))
    throw Error('invalid_change');
   // Let Host close its own children and receipts. Never signal a whole
   // control group or escalate a slow graceful exit to a forced kill.
   if(verb==='stop')await run(['kill','--kill-whom=main','--signal=SIGTERM',config.roles.host.unit],deadline);
   else await run(['--job-mode=fail',verb,config.roles[role].unit],deadline);
  },
  verify,verifyBrowser,verifyBusiness,
 };
}
