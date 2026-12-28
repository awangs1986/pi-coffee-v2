import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,rm,chmod,lstat} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runRunner, type RunnerOperation} from './runner-ssh.js';

export interface Runner {generation?:string;id:string;name:string;host:string;port:number;username:string;platform:'linux'|'macos'|'wsl'|'windows';workdir:string;credentialFile?:string;}
type RunnerView=Omit<Runner,'credentialFile'>&{hasPassword:boolean};
type DesktopDecision={id:string;revision:string;allowed:boolean;credential:string};
type AssistanceConfirmation={id:string;revision:string;credential:string;desktopAuthorized?:boolean};
type AssistanceMode='view'|'background'|'control';
type PersonalSession={token:string;device:string;confirmation:AssistanceConfirmation;mode:AssistanceMode};
type PreparedRequest={
 id:string;digest:string;until:number;target:string;generation:number;admitted?:boolean;
 recheck?:()=>Promise<void>;command?:AssistanceConfirmation;desktop?:AssistanceConfirmation;session?:PersonalSession;
};
type BindUploads=(files:unknown,manifest:string)=>Promise<()=>Promise<void>>;
const idPattern=/^[a-f0-9-]{36}$/;
const text=(value:unknown,max:number)=>typeof value==='string' && value.length<=max && !/[\x00-\x1f\x7f]/.test(value);
function validate(input:unknown):Omit<Runner,'id'|'credentialFile'>{
 if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Invalid runner');
 const r=input as Record<string,unknown>;
 if(!text(r.name,80)||!(r.name as string).trim())throw new Error('Enter a server name');
 if(typeof r.host!=='string'||r.host.length>253||! /^(?:[a-zA-Z0-9][a-zA-Z0-9.-]*|[a-fA-F0-9]*:[a-fA-F0-9:]+)$/.test(r.host))throw new Error('Invalid SSH host');
 if(typeof r.username!=='string'||! /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(r.username))throw new Error('Invalid SSH username');
 if(!Number.isInteger(r.port)||Number(r.port)<1||Number(r.port)>65535)throw new Error('Invalid SSH port');
 if(!['linux','macos','wsl','windows'].includes(String(r.platform)))throw new Error('Invalid platform');
 if(!text(r.workdir,1024))throw new Error('Invalid working directory');
 if(r.workdir && !(r.platform==='windows'? /^(?:[a-zA-Z]:[\\/]|\\\\)/ : /^\//).test(String(r.workdir)))throw new Error('Use an absolute working directory');
 return {name:(r.name as string).trim(),host:r.host,username:r.username,port:Number(r.port),platform:r.platform as Runner['platform'],workdir:r.workdir as string};
}
const view=({id,name,host,port,username,platform,workdir,credentialFile}:Runner):RunnerView=>
 ({id,name,host,port,username,platform,workdir,hasPassword:Boolean(credentialFile)});

function assistanceDigest(text:string,images:unknown=[]){
 if(!Array.isArray(images)||images.length>8)throw new Error('协助图片格式无效');
 return createHash('sha256').update(JSON.stringify([text,images.map(image=>{
  if(image?.type!=='image'||typeof image.data!=='string'||typeof image.mimeType!=='string')throw new Error('协助图片格式无效');
  return [image.mimeType,image.data];
 })])).digest('hex');
}

/** Private per-user state, outside every task's checkout and file-transfer root. */
export class RunnerManager {
 readonly root:string;
 readonly configPath:string;
 private writes:Promise<unknown>=Promise.resolve();
 private testing=false;
 private lastOffline?:{revision:string;until:number};
 private changes=0;
 // SSHME consent lives only in this conversation. A browser confirms the
 // endpoint returned by save, never a mutable runner ID on its own.
 private confirmation?:AssistanceConfirmation;
 private activeAssistance?:AssistanceConfirmation;
 private prepared?:PreparedRequest;
 // Only the confirming page holds the secret. Queued inputs carry a one-use
 // request ID, never the session secret. The map is bounded, not persisted.
 private pendingSession?:string;
 private session?:PersonalSession;
 private readonly followups=new Map<string,PreparedRequest>();
 // Message integrity is independent of the optional personal grant.
 // No credentials, session, device or replayable copy of the text/images.
 private readonly ordinaryMessages=new Map<string,Pick<PreparedRequest,'digest'|'recheck'>>();
 private clearSession(){
  this.pendingSession=undefined;
  this.session=undefined;
  this.followups.clear();
 }
 private expiry?:ReturnType<typeof setTimeout>;
 private clearPrepared(){
  clearTimeout(this.expiry);
  this.expiry=undefined;
  this.prepared=undefined;
 }
 private revision(row:Runner|undefined){return createHash('sha256').update(JSON.stringify(row??null)).digest('hex');}
 discardAssociation(id:string,requestId:string){
  if(!requestId.startsWith('web-sshme-'))return;
  const manager=this.conversations.get(id);
  manager?.followups.delete(requestId);
  manager?.ordinaryMessages.delete(requestId);
  if(manager?.prepared?.id===requestId)manager.clearPrepared();
 }
 hasAssociation(id:string,requestId:string){
  const manager=this.conversations.get(id),proof=manager?.followups.get(requestId);
  return !!manager&&!!proof?.admitted&&!!proof.session&&proof.session===manager.session&&
   proof.generation===manager.changes&&proof.until>Date.now();
 }
 // A same-page insertion can narrow an unconsumed grant, never introduce
 // a different connection or extend the first request's lifetime.
 mergeAssociation(id:string,original:string,insertion:string,mode:AssistanceMode){
  const manager=this.conversations.get(id);
  const first=manager?.followups.get(original),next=manager?.followups.get(insertion);
  if(!manager||!first?.admitted||!next?.admitted||!first.session||first.session!==next.session||
     first.session!==manager.session||first.until<=Date.now()||next.until<=Date.now())throw Error('target_changed');
  const current=first.session.mode;
  first.session.mode=current==='view'||mode==='view'?'view':current==='background'||mode==='background'?'background':'control';
  manager.followups.delete(insertion);
 }
 // Authenticate the exact Web input before native delivery. This neither
 // opens the connection nor consumes the optional operation grant.
 async claimAssociation(id:string,text:string,requestId:string,images?:unknown,queued=false){
  const manager=this.conversations.get(id),item=manager?.followups.get(requestId);
  const expired=()=>Error('协助请求已过期或目标已变，请重新确认 /sshme');
  if(!requestId.startsWith('web-sshme-continue-')||!manager||item?.admitted)throw expired();
  const ordinary=manager.ordinaryMessages.get(requestId);
  manager.ordinaryMessages.delete(requestId);
  if(!item||item.until<=Date.now()){
   manager.followups.delete(requestId);
   if(queued&&ordinary&&ordinary.digest===assistanceDigest(text,images)){
    await ordinary.recheck?.().catch(()=>{throw Error('协助附件已变更或上传凭据已过期，请重新上传');});
    return false;
   }
   throw expired();
  }
  item.admitted=true;
  try{
   if(item.digest!==assistanceDigest(text,images))throw expired();
   if(item.recheck)await item.recheck().catch(()=>{throw Error('协助附件已变更或上传凭据已过期，请重新上传');});
   if(manager.followups.get(requestId)!==item||!item.session||manager.session!==item.session||
      manager.changes!==item.generation||item.until<=Date.now())throw expired();
   return true;
  }catch(error){
   manager.followups.delete(requestId);
   throw error;
  }
 }
 async assistance(id:string,text:string,requestId?:string,images?:unknown,steer=false){
  if(!requestId?.startsWith('web-sshme-'))return;
  const manager=this.conversations.get(id);
  const followup=manager?.followups.get(requestId);
  const prepared=followup??manager?.prepared;
  const expired=()=>Error('协助请求已过期或目标已变，请重新确认 /sshme');
  if(!manager||!prepared||prepared.id!==requestId||prepared.until<=Date.now()||steer&&!followup)throw expired();
  if(requestId.startsWith('web-sshme-continue-')&&!followup?.admitted)throw expired();
  if(prepared.digest!==assistanceDigest(text,images))throw expired();
  if(prepared.recheck){
   try{await prepared.recheck();}
   catch{
    if(manager.prepared===prepared)manager.clearPrepared();
    manager.followups.delete(requestId);
    throw Error('协助附件已变更或上传凭据已过期，请重新上传');
   }
  }
  return manager.serial(async()=>{
   const session=prepared.session;
   if(followup){
    if(!session||manager.session!==session||!manager.followups.delete(requestId))throw expired();
   }else{
    if(manager.prepared!==prepared)throw expired();
    manager.clearPrepared();
   }
   const rows=await manager.rows(),row=rows[0];
   if(rows.length!==1||prepared.generation!==manager.changes||manager.revision(row)!==prepared.target)throw expired();
   const authority=session?.confirmation??prepared.desktop??prepared.command;
   if(!authority)throw expired();
   await manager.assistanceCredential(row,authority);
   if(prepared.generation!==manager.changes||prepared.until<=Date.now())throw expired();
   if(steer){
    // Insertion shares the active grant. It cannot create one or retire it.
    if(!manager.activeAssistance||session!==manager.session)throw expired();
    return manager.target(row,manager.activeAssistance,session);
   }
   // A command-only one-shot also needs revocation and credential pinning.
   // A continuous Windows session requires the desktop revision at creation.
   const grant={...authority,id:randomUUID(),desktopAuthorized:!!prepared.desktop||!!session&&row.platform==='windows'};
   manager.activeAssistance=grant;
   manager.session=session;
   const target=manager.target(row,grant,session);
   return {...target,confirmDelivery:async()=>{
    if(prepared.recheck)await prepared.recheck().catch(()=>{throw Error('协助附件已变更或上传凭据已过期，请重新上传');});
    if(prepared.until<=Date.now()||!await target.valid())throw expired();
   }};
  });
 }
 // A staging deployment may share a read-only SSH inventory. It never
 // inherits the dedicated machine policy from the installed Host.
 private permissionPath(row:Runner){return join(this.decisionRoot,'desktop-'+this.revision(row)+'.json');}
 private async credentialStamp(row:Runner){
  if(!row.credentialFile)return 'ssh-key';
  if(dirname(row.credentialFile)!==this.root)throw Error('无法核对 SSH 凭据');
  const file=await lstat(row.credentialFile,{bigint:true});
  if(!file.isFile()||file.nlink!==1n)throw Error('无法核对 SSH 凭据');
  return [file.dev,file.ino,file.ctimeNs,file.mtimeNs].join('/');
 }
 private async assistanceCredential(row:Runner,expected?:AssistanceConfirmation){
  const changed=()=>Error('连接配置或凭据已改变，请重新确认 /sshme');
  if(this.purpose!=='sshme'||(expected&&expected.revision!==this.revision(row)))throw changed();
  const stamp=await this.credentialStamp(row).catch(()=>{throw changed();});
  const password=row.credentialFile?await readFile(row.credentialFile,'utf8').catch(()=>{throw changed();}):undefined;
  const credential=stamp+'/'+createHash('sha256').update(password??'').digest('hex');
  if((expected&&expected.credential!==credential)||stamp!==await this.credentialStamp(row).catch(()=>''))throw changed();
  return {credential,password};
 }
 private async activePassword(row:Runner,id:string){
  const active=this.activeAssistance;
  if(!active||active.id!==id)throw Error('target_changed');
  const result=await this.assistanceCredential(row,active).catch(()=>undefined);
  if(!result||this.activeAssistance!==active){
   if(this.activeAssistance===active)this.activeAssistance=undefined;
   throw Error('target_changed');
  }
  return result.password;
 }
 private async decision(row:Runner):Promise<DesktopDecision|undefined>{
  if(this.purpose!=='testing'||row.platform!=='windows')return;
  // A dedicated runner is configured once. Ignore legacy checkbox files,
  // including an old 'off', without rewriting the inventory during upgrade.
  if(this.decisionRoot===this.root){
   try{
    if(typeof row.id!=='string'||!idPattern.test(row.id))return;
    validate(row);
    const revision=this.revision(row),credential=await this.credentialStamp(row);
    const id=createHash('sha256').update(JSON.stringify(['dedicated',this.root,revision,credential])).digest('hex');
    return {id,revision,credential,allowed:true};
   }catch{return;}
  }
  const path=this.permissionPath(row);
  try{
   const info=await lstat(path);
   if(!info.isFile()||info.nlink!==1||info.size>1024)return;
   const data=JSON.parse(await readFile(path,'utf8'));
   if(typeof data.id!=='string'||!idPattern.test(data.id)||data.revision!==this.revision(row)||
      typeof data.allowed!=='boolean'||data.credential!==(data.allowed?await this.credentialStamp(row):''))return;
   return data;
  }catch{return;}
 }
 private async webView(row:Runner,unique=true){
  if(!unique||this.purpose!=='testing'||row.platform!=='windows')return view(row);
  const decision=await this.decision(row);
  // Older clients use this opaque edit tag. It cannot enable or disable a dedicated target.
  const desktopVersion=createHash('sha256').update(this.revision(row)+(decision?.id??'')).digest('hex');
  return {...view(row),desktopAllowed:decision?.allowed===true,desktopVersion};
 }
 private async decide(row:Runner,allowed:boolean){
  try{
   const decision:DesktopDecision={id:randomUUID(),revision:this.revision(row),allowed,
    credential:allowed?await this.credentialStamp(row):''};
   await this.atomic(this.permissionPath(row),JSON.stringify(decision));
  }catch{throw Error('未能保存桌面授权，请重新核对设置');}
 }
 // A new Host must never turn "continue" into consent for foreground input.
 // Store only a restriction under an opaque task key, outside the checkout.
 async desktopLimit(key:string,requested:'view'|'background'|'control',release:boolean){
  return this.serial(async()=>{
   const path=join(this.decisionRoot,'limit-'+createHash('sha256').update(key).digest('hex')+'.json');
   const old=await readFile(path,'utf8').then(raw=>JSON.parse(raw),err=>{
    if(err.code==='ENOENT')return 'control';
    throw err;
   });
   if(!['view','background','control'].includes(old))throw Error('Invalid task restriction');
   const mode=release?'control':old==='view'||requested==='view'?'view':
    old==='background'||requested==='background'?'background':'control';
   if(old!==mode){
    await mkdir(this.decisionRoot,{recursive:true,mode:0o700});
    await this.atomic(path,JSON.stringify(mode));
   }
   return mode;
  });
 }
 async desktopPermission():Promise<{id:string;revision:string;current:()=>Promise<boolean>}|undefined>{
  if(this.purpose!=='testing')return;
  const read=async()=>{
   const rows=await this.rows();
   return rows.length===1?this.decision(rows[0]):undefined;
  };
  const grant=await this.serial(read).catch(()=>undefined);
  if(!grant?.allowed)return;
  let ended=false;
  return {id:grant.id,revision:grant.revision,current:async()=>{
   if(ended)return false;
   const now=await this.serial(read).catch(()=>undefined);
   if(!now?.allowed||now.id!==grant.id||now.revision!==grant.revision)ended=true;
   return !ended;
  }};
 }
 private target(row:Runner,grant?:AssistanceConfirmation,session?:PersonalSession,task?:string){
  const revision=this.revision(row), generation=this.changes;
  const revoke=()=>{if(grant&&this.activeAssistance===grant)this.activeAssistance=undefined;};
  const checkRow=async()=>{
   if(this.purpose==='testing'&&await this.testingRestriction(task,'dedicated',revision))throw Error('target_changed');
   if(session&&(session!==this.session||!await this.route()))throw Error('target_changed');
   const rows=await this.rows();
   if(generation!==this.changes||rows.length!==1||this.revision(rows[0])!==revision)throw Error('target_changed');
  };
  const valid=()=>this.serial(async()=>{
   await checkRow();
   if(grant)await this.activePassword(row,grant.id);
   return !grant||this.activeAssistance===grant;
  }).catch(()=>{revoke();return false;});
  return {purpose:this.purpose,revision,alias:row.id.slice(0,8),platform:row.platform,windows:row.platform==='windows',valid,
   ...(grant?{endPersonalTurn:revoke}:{}),
   ...(session?{restrictAssistance:(mode:AssistanceMode)=>{
    // A follow-up may narrow the initial desktop mode, never widen it.
    if(session!==this.session||grant!==this.activeAssistance)throw Error('target_changed');
    session.mode=mode==='view'||session.mode==='view'?'view':
     mode==='background'||session.mode==='background'?'background':'control';
    return session.mode;
   }}:{}),
   ...(grant?.desktopAuthorized&&row.platform==='windows'?{assistanceGrant:{id:grant.id,revision,runnerRoot:this.root,current:valid,revoke}}:{}),
   withConnection:async<T>(open:(r:Runner,knownHosts:string,password?:string)=>T)=>{
    return this.serial(async()=>{
     await checkRow().catch(()=>{revoke();throw Error('target_changed');});
     const password=grant?await this.activePassword(row,grant.id):row.credentialFile?await readFile(row.credentialFile,'utf8'):undefined;
     if(generation!==this.changes||grant&&this.activeAssistance!==grant)throw Error('target_changed');
     return open({...row,...validate(row)},join(this.root,'known_hosts'),password);
    });
   },
   runner:{stateRoot:this.decisionRoot,workdir:row.workdir,run:async(operation:RunnerOperation)=>{
    if(!await valid())throw Error('target_changed');
    if(grant)return this.run(row.id,operation,revision,grant.id);
    return this.run(row.id,operation,revision,undefined,task);
   }}};
 }
 async boundTarget(task?:string){
  if(this.purpose!=='testing')return;
  return this.serial(async()=>{
   const rows=await this.rows();
   if(!rows.length)return;
   if(rows.length!==1||typeof rows[0]?.id!=='string'||!idPattern.test(rows[0].id))throw Error('Invalid testing inventory');
   validate(rows[0]);
   return this.target(rows[0],undefined,undefined,task);
  });
 }
 private readonly conversations=new Map<string,RunnerManager>();
 constructor(root:string,private readonly purpose:'testing'|'sshme'='testing',private readonly decisionRoot=resolve(root)){this.root=resolve(root);this.configPath=join(this.root,'runners.json');}
 forConversation(id:unknown):RunnerManager {
  if(this.purpose!=='sshme'||typeof id!=='string'||! /^[a-zA-Z0-9_-]{1,128}$/.test(id))throw new Error('A valid conversation is required for SSHME');
  let manager=this.conversations.get(id);if(!manager){manager=new RunnerManager(join(this.root,'conversations',id),'sshme');this.conversations.set(id,manager);}return manager;
 }
 // Logout invalidates both prepared and consumed requests.
 revokeAssistance(){
  if(this.purpose!=='sshme')return;
  this.changes++;
  this.clearPrepared();this.clearSession();
  this.confirmation=this.activeAssistance=undefined;
  for(const manager of this.conversations.values())manager.revokeAssistance();
 }
 private testingInstruction():string {
  return `Read ${this.configPath} only when the current request requires remote execution or testing. Do not run tests on this Linux host.`;
 }
 // Compatibility token for an old page's resume_testing request. Neither
 // this preference nor the existence of a login controls testing policy.
 private async route(){
  const value=await readFile(this.configPath,'utf8').then(s=>JSON.parse(s),error=>{
   if(error.code==='ENOENT')return;
   throw error;
  });
  if(value===undefined)return;
  if(value?.version!==1||!Array.isArray(value.runners)||value.runners.length>1)throw Error('Invalid SSHME inventory');
  const row=value.runners[0];
  if(value.useTesting===true||(!row&&!value.routeRevision))return;
  return {row,token:createHash('sha256').update(JSON.stringify([this.root,this.revision(row),value.routeRevision])).digest('hex')};
 }
 // Operator-owned policy, read afresh for the authenticated scope. SSHME
 // cannot update this file. A task exception cannot relax an account pause.
 async testingRestriction(task?:string,destination:'dedicated'|'personal'='dedicated',revision?:string){
  const policy=await this.pauseReason(task,destination);
  if(policy||destination==='personal'||!revision)return policy;
  // Negative observations expire. Never open SSH during discovery or infer a
  // machine reservation from an unrelated task or a stale account setting.
  const path=join(this.decisionRoot,'testing-availability.json');
  const now=Date.now();
  try{
   const info=await lstat(path);
   if(!info.isFile()||info.nlink!==1||info.size>2048)return 'testing_policy_unknown' as const;
   const status=JSON.parse(await readFile(path,'utf8'));
   if(status.version!==1||!Number.isSafeInteger(status.until)||typeof status.revision!=='string'||
    !['busy','offline'].includes(status.state))return 'testing_policy_unknown' as const;
   if(status.until>now&&status.revision===revision)
    return status.state==='busy'?'runner_busy' as const:'runner_offline' as const;
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return 'testing_policy_unknown' as const;}
  if(this.lastOffline?.revision===revision&&this.lastOffline.until>now)return 'runner_offline' as const;
 }
 private async pauseReason(task?:string,destination:'dedicated'|'personal'='dedicated'):Promise<'testing_paused'|'testing_policy_unknown'|undefined>{
  if(this.purpose!=='testing')throw Error('Invalid testing scope');
  const path=join(this.decisionRoot,'testing-policy.json');
  try{
   const info=await lstat(path).catch(error=>{
    if(error.code!=='ENOENT')throw error;
   });
   if(!info)return;
   if(!info.isFile()||info.nlink!==1||info.size>65536)return 'testing_policy_unknown';
   const data=JSON.parse(await readFile(path,'utf8'));
   if(data?.version!==1||Object.keys(data).some(k=>!['version','pause','tasks'].includes(k))||
      data.tasks!==undefined&&(!data.tasks||typeof data.tasks!=='object'||Array.isArray(data.tasks)))return 'testing_policy_unknown';
   const local=task&&data.tasks&&Object.hasOwn(data.tasks,task)?data.tasks[task]:undefined;
   const scopes=[data.pause,local];
   if(scopes.includes('all')||destination==='dedicated'&&scopes.includes('dedicated'))return 'testing_paused';
   if(scopes.some(s=>s!==undefined&&s!=='dedicated'))return 'testing_policy_unknown';
  }catch{return 'testing_policy_unknown';}
 }
 // An older usage.command can point to an unguarded, retired release.
 // Update the entrypoint only, with a private backup, never the device rows.
 async refreshCli(){
  if(this.purpose!=='testing'||this.decisionRoot!==this.root)return;
  return this.serial(async()=>{
   const source=await readFile(this.configPath,'utf8').catch(error=>{
    if(error.code!=='ENOENT')throw error;
   });
   if(!source)return;
   const data=JSON.parse(source),command=data.usage?.command;
   const cli=fileURLToPath(new URL('./runner-cli.js',import.meta.url));
   if(!Array.isArray(command)||command[1]===cli)return;
   if(data.version!==1||!Array.isArray(data.runners)||command.length!==4||command[2]!=='--config'||
      command[3]!==this.configPath||typeof command[1]!=='string'||!command[1].endsWith('/runner-cli.js'))throw Error('Unknown runner CLI entrypoint');
   const info=await lstat(this.configPath);
   if(!info.isFile()||info.nlink!==1)throw Error('Invalid runner configuration file');
   await writeFile(this.configPath+'.before-'+randomUUID(),source,{mode:0o600,flag:'wx',flush:true});
   if(await readFile(this.configPath,'utf8')!==source)throw Error('Runner inventory changed');
   command[0]=process.execPath;command[1]=cli;
   await this.atomic(this.configPath,JSON.stringify(data,null,2)+'\n');
  });
 }
 private async rows():Promise<Runner[]>{
  try {const value=JSON.parse(await readFile(this.configPath,'utf8'));if(value.version!==1||!Array.isArray(value.runners))throw new Error('Unsupported runner configuration');return value.runners;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 }
 private async atomic(path:string,content:string){
  const temp=path+'.'+randomUUID()+'.tmp';
  try{await writeFile(temp,content,{mode:0o600,flag:'wx'});await rename(temp,path);}finally{await rm(temp,{force:true});}
 }
 private async persist(runners:Runner[],useTesting=false){
  const cli=fileURLToPath(new URL('./runner-cli.js',import.meta.url));
  await this.atomic(this.configPath,JSON.stringify({version:1,
   ...(this.purpose==='sshme'?{routeRevision:randomUUID(),useTesting}:{}),
   usage:{command:[process.execPath,cli,'--config',this.configPath],operations:['list','exec <id> [--env windows|wsl] -- <shell command>','upload <id> <local path> <absolute remote path>','download <id> <absolute remote path> <local path>'],notes:this.purpose==='sshme'
    ? 'This connection is exclusively for explicit assistance on the Web user computer; it is independent of test servers. Use the command array without concatenating unquoted shell arguments. Use the CLI to keep credentials out of command arguments. Match the confirmed endpoint and platform before each operation. Linux and macOS exec use the native POSIX shell; omit --env. Windows exec uses PowerShell; optionally use --env wsl for its default WSL distribution. WSL has no separate SSH endpoint. Upload/download use absolute native SFTP paths. Remote changes persist. Existing SSH agent/default keys are used when no password is stored.'
    : 'Read this file when remote testing is needed. Execute the command array without concatenating unquoted shell arguments. Use the CLI so credentials stay out of command arguments. One Windows computer provides both environments through the same Windows SSH connection. exec defaults to PowerShell; for Linux use exec <id> --env wsl -- <command>, which invokes wsl.exe and sh in the Windows SSH user’s default distribution. WSL needs no separate IP, credentials or SSH daemon. Test WSL readiness before Linux work. Upload/download use Windows SFTP paths; WSL accesses them through /mnt/c. Remote changes persist. Existing SSH agent/default keys are used when no password is stored.'},
   runners},null,2)+'\n');
 }
 private serial<T>(operation:()=>Promise<T>):Promise<T>{const next=this.writes.then(operation);this.writes=next.catch(()=>undefined);return next;}
 async instruction():Promise<string|undefined>{return this.serial(async()=>{
  if(this.purpose!=='testing')return undefined;
  const rows=await this.rows();if(!rows.length)return undefined;
  // A newly started native session resolves the CLI in the current Host release.
  await this.persist(rows);
  return this.testingInstruction();
 });}
 async list(){await this.writes;return {runners:(await this.rows()).map(view)};}
 async handle(input:Record<string,unknown>,bindUploads?:BindUploads):Promise<unknown>{
  return this.manage(input,false,bindUploads);
 }
 // Only the authenticated /api/runners route calls this entrypoint. CLI,
 // SSHME and registry requests cannot opt into it via their request body.
 async handleWeb(input:Record<string,unknown>):Promise<unknown>{
  if(this.purpose!=='testing')throw Error('仅支持 Windows 测试机');
  return this.manage(input,true);
 }
 private async manage(input:Record<string,unknown>,web:boolean,bindUploads?:BindUploads):Promise<unknown>{
  if(this.decisionRoot!==this.root&&!['list','desktop'].includes(String(input.action)))
   throw Error('共享的连接清单只允许读取设备及管理本实例的桌面授权');
  const continuous=Object.hasOwn(input,'continuous');
  const extend=Object.hasOwn(input,'continuation');
  const sessionRequest=Object.hasOwn(input,'sessionRevision');
  if((continuous||extend||sessionRequest)&&(this.purpose!=='sshme'||
    continuous&&(input.action!=='save'||input.continuous!==true)||
    extend&&(!['sshme','end_sshme','associate'].includes(String(input.action))||typeof input.continuation!=='string'||!idPattern.test(input.continuation))||
    sessionRequest&&(extend||input.action!=='sshme'||typeof input.sessionRevision!=='string'||!idPattern.test(input.sessionRevision))))
   throw Error('无效的连续协助请求');
  const asked=Object.hasOwn(input,'desktopAllowed');
  const desktopRequest=Object.hasOwn(input,'desktopForTurn')||Object.hasOwn(input,'desktopRevision');
  if(desktopRequest&&(this.purpose!=='sshme'||input.action!=='sshme'||input.desktopForTurn!==true||
     typeof input.desktopRevision!=='string'||!idPattern.test(input.desktopRevision)))throw Error('无效的本轮桌面授权请求');
  if((asked||input.action==='desktop')&&(!web||typeof input.desktopAllowed!=='boolean'||
      !['desktop','save'].includes(String(input.action))))throw Error('无效的桌面授权请求');
  // Older Web clients echo the complete runner view on edits. validate()
  // ignores those display fields.
  if(!web&&input.runner&&typeof input.runner==='object'&&Object.hasOwn(input.runner,'desktopAllowed'))
   throw Error('不支持桌面授权字段');
  if(input.action==='list'&&web)return this.serial(async()=>{
   const rows=await this.rows();
   return {runners:await Promise.all(rows.map(row=>this.webView(row,rows.length===1)))};
  });
  if(this.purpose==='sshme'&&input.action==='list')return this.serial(async()=>{
   const route=await this.route();
   return {supportsContinuous:true,supportsResources:true,runners:(await this.rows()).map(view),...(route?{resumeToken:route.token,...(!route.row?{pausedWithoutLogin:true}:{})}:{})};
  });
  if(input.action==='list')return this.list();
  if(this.purpose==='sshme'&&input.action==='end_sshme')return this.serial(async()=>{
   if(!extend)throw Error('请确认结束本页协助');
   const active=this.session??this.prepared?.session;
   if(!active)return {ok:true,inactive:true};
   if(input.continuation!==active.token)throw Error('协助已改变，请重新打开 /sshme');
   this.revokeAssistance();
   return {ok:true};
  });
  if(this.purpose==='sshme'&&input.action==='resume_testing')return this.serial(async()=>{
   const route=await this.route();
   if(!route||(route.row?.id??null)!==input.id||route.token!==input.resumeToken)throw Error('连接配置已改变，请重新打开 /sshme');
   await this.persist(route.row?[route.row]:[],true);
   this.changes++;this.clearPrepared();this.clearSession();this.confirmation=this.activeAssistance=undefined;
   return {ok:true};
  });

  const borrow=input.temporaryTest===true;
  if(Object.hasOwn(input,'temporaryTest')&&(!borrow||input.action!=='sshme'||input.multiResource!==true||extend))
   throw Error('仅可为本次明确确认的协助指定临时测试');
  const optional=input.action==='associate';
  if(optional&&!extend)throw Error('连续协助失效');
  if(input.action==='sshme'||optional){
   if(this.purpose!=='sshme')throw new Error('Use the separate SSHME connection');
   if(typeof input.request!=='string'||!input.request.trim()||input.request.length>65536||input.request.includes('\0'))throw new Error('请输入 /sshme 后需要协助的内容');
   if(/^\/[\w-]+(?:\s|$)/u.test(input.request.trim()))throw Error('请用一句话描述远程操作，不能在 /sshme 中嵌套命令');
   const started=this.changes;
   const prompt=input.request.trim(),manifest=input.manifest??'';
   if(typeof manifest!=='string'||manifest.length>65536||/(?:^|\n)\[已上传到工作目录的文件\](?:\r?\n|$)/u.test(prompt))throw Error('协助附件清单无效');
   let recheck:(()=>Promise<void>)|undefined;
   if(manifest||input.files!==undefined){
    if(!manifest||!bindUploads||!Array.isArray(input.files)||!input.files.length)throw Error('缺少协助附件上传凭据，请刷新后重新上传');
    try{recheck=await bindUploads(input.files,manifest);}
    catch{throw Error('协助附件已变更或上传凭据已过期，请重新上传');}
   }
   const digest=assistanceDigest(prompt+manifest,input.images);
   const changed=()=>Error('连接配置已改变，请重新确认 /sshme');
   if(extend)return this.serial(async()=>{
    const session=this.session;
    if(this.prepared?.session?.token===input.continuation)throw Error('首条协助请求尚未确认，请稍后发送');
    if(!session||session.token!==input.continuation||desktopRequest)throw changed();
    // Associating a page is not an SSH request. Resolve the account,
    // credentials and exact content only if the model requests this resource.
    if(optional){
     if(input.id!==session.device)throw changed();
     for(const [key,item] of this.followups)if(item.until<=Date.now())this.followups.delete(key);
     if(this.followups.size>=100)throw Error('协助队列已满');
     const requestId='web-sshme-continue-'+randomUUID();
     for(const key of this.ordinaryMessages.keys()){
      if(this.ordinaryMessages.size<200)break;
      this.ordinaryMessages.delete(key);
     }
     this.ordinaryMessages.set(requestId,{digest,recheck});
     this.followups.set(requestId,{id:requestId,generation:started,digest,until:Date.now()+600000,
      target:session.confirmation.revision,recheck,session});
     return {requestId};
    }
    const route=await this.route(),row=route?.row;
    if(!row||session.confirmation.revision!==this.revision(row)){
     if(session===this.session)this.revokeAssistance();
     throw changed();
    }
    if(row.id!==input.id)throw changed();
    try{await this.assistanceCredential(row,session.confirmation);}
    catch{if(session===this.session)this.revokeAssistance();throw changed();}
    if(session!==this.session||started!==this.changes)throw changed();
    for(const [key,item] of this.followups)if(item.until<=Date.now())this.followups.delete(key);
    if(this.followups.size>=100)throw Error('协助队列已满，请等待现有请求处理完成');
    const requestId='web-sshme-'+randomUUID();
    this.followups.set(requestId,{id:requestId,generation:started,digest,until:Date.now()+600000,
     target:session.confirmation.revision,recheck,session});
    return {prompt,requestId};
   });
   const {row,desktop,command,generation,session}=await this.serial(async()=>{
    const rows=await this.rows(),row=rows[0];
    if(rows.length!==1||row.id!==input.id||!['windows','linux','macos'].includes(row.platform))throw Error('请先配置你的电脑 SSH 连接');
    if(sessionRequest&&(input.sessionRevision!==this.pendingSession||!this.confirmation||desktopRequest!==(row.platform==='windows')))throw changed();
    const session:PersonalSession|undefined=sessionRequest?{token:randomUUID(),device:row.id,confirmation:this.confirmation!,mode:'control'}:undefined;
    const desktop=desktopRequest&&row.platform==='windows'?this.confirmation:undefined;
    if(session&&!desktop)await this.assistanceCredential(row,session.confirmation);
    if(desktopRequest){
     if(!desktop||desktop.id!==input.desktopRevision)throw changed();
     await this.assistanceCredential(row,desktop);
    }
    if(started!==this.changes)throw changed();
    const command=session||desktop?undefined:{id:randomUUID(),revision:this.revision(row),
     credential:(await this.assistanceCredential(row)).credential};
    return {row,desktop,command,generation:this.changes,session};
   });
   const tested=await this.handle({action:'test',id:row.id}) as {ok:boolean;message:string;wslReady?:boolean};
   if(!tested.ok)throw new Error(tested.message);
   return this.serial(async()=>{
    const current=await this.rows();
    if(generation!==this.changes||current.length!==1||this.revision(current[0])!==this.revision(row))throw changed();
    const authority=desktop??session?.confirmation;
    if(authority){
     if(this.confirmation!==authority)throw changed();
     await this.assistanceCredential(row,authority);
    }
    if(command)await this.assistanceCredential(row,command);
    await this.persist(current);
    if(generation!==this.changes)throw changed();
    const requestId=(borrow?'web-sshme-work-test-':input.multiResource===true?'web-sshme-work-':'web-sshme-')+randomUUID();
    this.clearPrepared();this.clearSession();
    this.activeAssistance=undefined;
    this.confirmation=undefined;
    this.prepared={id:requestId,generation,digest,until:Date.now()+600000,target:this.revision(row),recheck,desktop,command,session};
    this.expiry=setTimeout(()=>this.clearPrepared(),600000);
    this.expiry.unref();
    return {prompt,requestId,message:tested.message,...(session?{continuation:session.token}:{})};
   });
  }
  if(input.action==='test'){
   if(this.testing)throw new Error('A connection test is already running');this.testing=true;
   try{
    const ready=(result:{code:number;stdout:string})=>result.code===0&&result.stdout.split(/\r?\n/).includes('coffee-runner-ready');
    const probe=this.purpose==='testing'?(await this.rows()).find(r=>r.id===input.id):undefined;
    const result=await this.run(String(input.id),{kind:'test'});
    if(probe)this.lastOffline=ready(result)?undefined:{revision:this.revision(probe),until:Date.now()+15000};
    if(!ready(result))return {ok:false,code:result.code,message:'SSH 连接失败，请检查 SSH 地址、认证、工作目录和主机密钥。'};
    const row=(await this.rows()).find(r=>r.id===input.id);
    if(row?.platform!=='windows')return {ok:true,message:'SSH 连接正常。'};
    let wslReady=false;
    try{wslReady=ready(await this.run(String(input.id),{kind:'test',environment:'wsl'}));}catch{}
    return {ok:true,wslReady,message:wslReady?'Windows 连接正常；WSL 可用。':'Windows 连接正常；WSL 未就绪，请检查该 Windows 用户的默认发行版。'};
   }
   finally{this.testing=false;}
  }
  if(input.action!=='save'&&input.action!=='delete'&&input.action!=='desktop')throw new Error('Unknown runner action');
  return this.serial(async()=>{
   const rows=await this.rows();
   const verifyEdit=async(row:Runner)=>{
    const state=await this.webView(row,rows.length===1);
    if(!('desktopVersion' in state)||input.desktopVersion!==state.desktopVersion)
     throw Error('测试机或授权已改变，请重新打开设置后确认');
   };
   if(input.action==='desktop'){
    const row=rows[0];
    if(!row||row.id!==input.id)throw Error('请确认当前 Windows 测试机');
    await verifyEdit(row);
    if(this.decisionRoot!==this.root)await this.decide(row,input.desktopAllowed===true);
    else if(!input.desktopAllowed)throw Error('专用测试机随配置启用，清除配置即可停止使用。');
    return {runner:await this.webView(row)};
   }
   if(input.action==='delete'){
    const row=rows.find(r=>r.id===input.id);if(!row)throw new Error('Unknown runner');
    await this.persist(rows.filter(r=>r.id!==row.id));this.changes++;
    if(this.purpose==='testing')await rm(this.permissionPath(row),{force:true});
    if(this.purpose==='sshme'){this.clearPrepared();this.clearSession();this.confirmation=this.activeAssistance=undefined;}
    if(row.credentialFile)await rm(row.credentialFile,{force:true});return {ok:true};
   }
   const value=validate(input.runner),r=input.runner as Record<string,unknown>;
   if(this.purpose==='testing'&&value.platform!=='windows')throw new Error('请配置 Windows 电脑；Linux 通过这台电脑的 WSL 运行');
   if(this.purpose==='sshme'&&!['windows','linux','macos'].includes(value.platform))throw new Error('Choose Windows, Linux or macOS');
   if(r.password!==undefined&&(!text(r.password,4096)))throw new Error('Invalid SSH password');
   if(r.clearPassword!==undefined&&typeof r.clearPassword!=='boolean')throw new Error('Invalid password option');
   const existing=r.id===undefined?undefined:rows.find(row=>row.id===r.id);
   if(r.id!==undefined&&(!idPattern.test(String(r.id))||!existing))throw new Error('Unknown runner');
   if(asked&&existing)await verifyEdit(existing);
   if(existing?.credentialFile && !r.password && !r.clearPassword && ['host','port','username','platform'].some(key=>existing[key as keyof Runner]!==value[key as keyof typeof value]))throw new Error('SSH 地址或用户已改变，请重新输入密码或明确选择 SSH 密钥');
   if(!existing&&rows.length>=1)throw new Error('请编辑现有连接配置');
   await mkdir(this.root,{recursive:true,mode:0o700});await chmod(this.root,0o700);
   const id=existing?.id??randomUUID();
   // A replacement gets its own file so a failed config write cannot change the old credential.
   const replacement=typeof r.password==='string'&&r.password.length>0?join(this.root,`${id}.${randomUUID()}.password`):undefined;
   const credentialFile=replacement??(r.clearPassword?undefined:existing?.credentialFile);
   const row:Runner={id,...value,...(credentialFile?{credentialFile}:{})};
   if(existing?.generation)row.generation=existing.generation;
   if(this.revision(row)!==this.revision(existing))row.generation=randomUUID();
   const changed=this.revision(row)!==this.revision(existing);
   let confirmation:AssistanceConfirmation|undefined;
   try{
    if(replacement)await this.atomic(replacement,String(r.password));
    if(this.purpose==='sshme'&&(continuous||row.platform==='windows')){
     const {credential}=await this.assistanceCredential(row);
     confirmation={id:randomUUID(),revision:this.revision(row),credential};
    }
    await this.persist([...rows.filter(item=>item.id!==id),row]);
    if(changed||this.purpose==='sshme')this.changes++;
    if(this.purpose==='sshme'){
     this.clearPrepared();this.clearSession();this.activeAssistance=undefined;
     this.pendingSession=continuous?randomUUID():undefined;
     this.confirmation=confirmation;
    }
   }catch(error){
    if(replacement)await rm(replacement,{force:true});
    throw error;
   }
   if(existing&&changed&&this.purpose==='testing')await rm(this.permissionPath(existing),{force:true});
   if(existing?.credentialFile&&existing.credentialFile!==credentialFile)await rm(existing.credentialFile,{force:true});
   return {runner:web?await this.webView(row,rows.length===1||!existing):view(row),
    ...(this.pendingSession?{sessionRevision:this.pendingSession}:{}),
    ...(confirmation&&row.platform==='windows'?{desktopRevision:confirmation.id}:{})};
  });
 }
 async run(id:string,operation:RunnerOperation,expectedRevision?:string,assistanceId?:string,task?:string){
  // Serialize credential reads against replacement/deletion; execution itself does not block saves.
  const {runner,password}=await this.serial(async()=>{
   const rows=await this.rows(),row=rows.find(r=>r.id===id);if(!row)throw new Error('Unknown runner');
   if(expectedRevision&&(rows.length!==1||this.revision(row)!==expectedRevision))throw Error('target_changed');
   const password=assistanceId?await this.activePassword(row,assistanceId):row.credentialFile?await readFile(row.credentialFile,'utf8'):undefined;
   if(this.purpose==='testing'&&operation.kind!=='test'){
    const restriction=await this.testingRestriction(task,'dedicated',this.revision(row));
    if(restriction)throw Error(restriction);
   }
   return {runner:{...row,...validate(row)},password};
  });
  if(assistanceId&&this.activeAssistance?.id!==assistanceId)throw Error('target_changed');
  return runRunner(runner,password,join(this.root,'known_hosts'),operation);
 }
}
