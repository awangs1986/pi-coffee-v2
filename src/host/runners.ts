import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,rm,chmod,lstat} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runRunner, type RunnerOperation} from './runner-ssh.js';

export interface Runner {generation?:string;id:string;name:string;host:string;port:number;username:string;platform:'linux'|'macos'|'wsl'|'windows';workdir:string;credentialFile?:string;}
type RunnerView=Omit<Runner,'credentialFile'>&{hasPassword:boolean};
type DesktopDecision={id:string;revision:string;allowed:boolean;credential:string};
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
 private changes=0;
 private prepared?:{id:string;digest:string;until:number;target:string;generation:number;recheck?:()=>Promise<void>};
 private expiry?:ReturnType<typeof setTimeout>;
 private clearPrepared(){
  clearTimeout(this.expiry);
  this.expiry=undefined;
  this.prepared=undefined;
 }
 private revision(row:Runner|undefined){return createHash('sha256').update(JSON.stringify(row??null)).digest('hex');}
 async assistance(id:string,text:string,requestId?:string,images?:unknown){
  const manager=this.conversations.get(id),prepared=manager?.prepared;
  if(!requestId?.startsWith('web-sshme-'))return;
  const expired=()=>Error('协助请求已过期或目标已变，请重新确认 /sshme');
  if(!manager||!prepared||prepared.id!==requestId||prepared.until<=Date.now())throw expired();
  if(prepared.digest!==assistanceDigest(text,images))throw expired();
  if(prepared.recheck){
   try{await prepared.recheck();}
   catch{
    if(manager.prepared===prepared)manager.clearPrepared();
    throw Error('协助附件已变更或上传凭据已过期，请重新上传');
   }
  }
  const row=await manager.serial(async()=>(await manager.rows())[0]);
  if(manager.prepared!==prepared||prepared.generation!==manager.changes||prepared.until<=Date.now()||manager.revision(row)!==prepared.target)throw expired();
  manager.clearPrepared();
  return manager.target(row!);
 }
 // Keep the decision out of runners.json, which also contains the model's CLI
 // instructions. A new revision gets its own file before the atomic config swap.
 // A staging deployment may share a read-only SSH inventory but must
 // keep its consent separate from the installed Host and other accounts.
 private permissionPath(row:Runner){return join(this.decisionRoot,'desktop-'+this.revision(row)+'.json');}
 private async credentialStamp(row:Runner){
  if(!row.credentialFile)return 'ssh-key';
  if(dirname(row.credentialFile)!==this.root)throw Error('无法核对 SSH 凭据');
  const file=await lstat(row.credentialFile,{bigint:true});
  if(!file.isFile()||file.nlink!==1n)throw Error('无法核对 SSH 凭据');
  return [file.dev,file.ino,file.ctimeNs,file.mtimeNs].join('/');
 }
 private async decision(row:Runner):Promise<DesktopDecision|undefined>{
  if(this.purpose!=='testing'||row.platform!=='windows')return;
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
  // Rotate the edit tag even on revocation. A stale page must not be able to
  // restore a grant by reusing the pre-approval form after the user opted out.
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
 private target(row:Runner){
  const revision=this.revision(row), generation=this.changes;
  const valid=()=>this.serial(async()=>{
   const rows=await this.rows();
   return generation===this.changes&&rows.length===1&&this.revision(rows[0])===revision;
  });
  return {purpose:this.purpose,revision,alias:row.id.slice(0,8),platform:row.platform,windows:row.platform==='windows',valid,
   withConnection:async<T>(open:(r:Runner,knownHosts:string,password?:string)=>T)=>{
    if(!await valid())throw Error('target_changed');
    return this.serial(async()=>{
     if(this.changes!==generation||this.revision((await this.rows())[0])!==revision)throw Error('target_changed');
     return open({...row,...validate(row)},join(this.root,'known_hosts'),row.credentialFile?await readFile(row.credentialFile,'utf8'):undefined);
    });
   },
   runner:{stateRoot:this.decisionRoot,workdir:row.workdir,run:async(operation:RunnerOperation)=>{
    if(!await valid())throw Error('target_changed');
    return this.run(row.id,operation,revision);
   }}};
 }
 async boundTarget(){
  if(this.purpose!=='testing')return;
  return this.serial(async()=>{
   const rows=await this.rows();
   if(rows.length!==1)return;
   return this.target(rows[0]);
  });
 }
 private readonly conversations=new Map<string,RunnerManager>();
 constructor(root:string,private readonly purpose:'testing'|'sshme'='testing',private readonly decisionRoot=resolve(root)){this.root=resolve(root);this.configPath=join(this.root,'runners.json');}
 forConversation(id:unknown):RunnerManager {
  if(this.purpose!=='sshme'||typeof id!=='string'||! /^[a-zA-Z0-9_-]{1,128}$/.test(id))throw new Error('A valid conversation is required for SSHME');
  let manager=this.conversations.get(id);if(!manager){manager=new RunnerManager(join(this.root,'conversations',id),'sshme');this.conversations.set(id,manager);}return manager;
 }
 private testingInstruction():string {
  return `Read ${this.configPath} only when the current request requires remote execution or testing. Do not run tests on this Linux host.`;
 }
 private async rows():Promise<Runner[]>{
  try {const value=JSON.parse(await readFile(this.configPath,'utf8'));if(value.version!==1||!Array.isArray(value.runners))throw new Error('Unsupported runner configuration');return value.runners;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 }
 private async atomic(path:string,content:string){
  const temp=path+'.'+randomUUID()+'.tmp';
  try{await writeFile(temp,content,{mode:0o600,flag:'wx'});await rename(temp,path);}finally{await rm(temp,{force:true});}
 }
 private async persist(runners:Runner[]){
  const cli=fileURLToPath(new URL('./runner-cli.js',import.meta.url));
  await this.atomic(this.configPath,JSON.stringify({version:1,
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
  const asked=Object.hasOwn(input,'desktopAllowed');
  if((asked||input.action==='desktop')&&(!web||typeof input.desktopAllowed!=='boolean'||
      !['desktop','save'].includes(String(input.action))))throw Error('无效的桌面授权请求');
  // Older Web clients echo the complete runner view on edits. validate()
  // ignores those display fields. Only a separate top-level choice can grant.
  if(!web&&input.runner&&typeof input.runner==='object'&&Object.hasOwn(input.runner,'desktopAllowed'))
   throw Error('请在测试机设置中单独确认桌面授权');
  if(input.action==='list'&&web)return this.serial(async()=>{
   const rows=await this.rows();
   return {runners:await Promise.all(rows.map(row=>this.webView(row,rows.length===1)))};
  });
  if(input.action==='list')return this.list();

  if(input.action==='sshme'){
   if(this.purpose!=='sshme')throw new Error('Use the separate SSHME connection');
   if(typeof input.request!=='string'||!input.request.trim()||input.request.length>65536||input.request.includes('\0'))throw new Error('请输入 /sshme 后需要协助的内容');
   if(/^\/[\w-]+(?:\s|$)/u.test(input.request.trim()))throw Error('请用一句话描述远程操作，不能在 /sshme 中嵌套命令');
   const prompt=input.request.trim(),manifest=input.manifest??'';
   if(typeof manifest!=='string'||manifest.length>65536||/(?:^|\n)\[已上传到工作目录的文件\](?:\r?\n|$)/u.test(prompt))throw Error('协助附件清单无效');
   let recheck:(()=>Promise<void>)|undefined;
   if(manifest||input.files!==undefined){
    if(!manifest||!bindUploads||!Array.isArray(input.files)||!input.files.length)throw Error('缺少协助附件上传凭据，请刷新后重新上传');
    try{recheck=await bindUploads(input.files,manifest);}
    catch{throw Error('协助附件已变更或上传凭据已过期，请重新上传');}
   }
   const digest=assistanceDigest(prompt+manifest,input.images);
   await this.writes;
   const row=(await this.rows()).find(r=>r.id===input.id);
   if(!row||!['windows','linux','macos'].includes(row.platform))throw new Error('请先配置你的电脑 SSH 连接');
   const tested=await this.handle({action:'test',id:row.id}) as {ok:boolean;message:string;wslReady?:boolean};
   if(!tested.ok)throw new Error(tested.message);
   await this.serial(async()=>{const current=await this.rows();if(JSON.stringify(current.find(r=>r.id===row.id))!==JSON.stringify(row))throw new Error('连接配置已改变，请重新确认');await this.persist(current);});
   const requestId='web-sshme-'+randomUUID();
   this.clearPrepared();
   this.prepared={id:requestId,generation:this.changes,digest,until:Date.now()+600000,target:this.revision(row),recheck};
   this.expiry=setTimeout(()=>this.clearPrepared(),600000);
   this.expiry.unref();
   return {prompt,requestId,message:tested.message};
  }
  if(input.action==='test'){
   if(this.testing)throw new Error('A connection test is already running');this.testing=true;
   try{
    const ready=(result:{code:number;stdout:string})=>result.code===0&&result.stdout.split(/\r?\n/).includes('coffee-runner-ready');
    const result=await this.run(String(input.id),{kind:'test'});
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
    await this.decide(row,input.desktopAllowed===true);
    return {runner:await this.webView(row)};
   }
   if(input.action==='delete'){
    const row=rows.find(r=>r.id===input.id);if(!row)throw new Error('Unknown runner');
    await this.persist(rows.filter(r=>r.id!==row.id));this.changes++;
    if(this.purpose==='testing')await rm(this.permissionPath(row),{force:true});
    if(this.purpose==='sshme'){this.clearPrepared();}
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
   try{
    if(replacement)await this.atomic(replacement,String(r.password));
    if(asked&&changed)await this.decide(row,input.desktopAllowed===true);
    await this.persist([...rows.filter(item=>item.id!==id),row]);
    if(changed)this.changes++;
   }catch(error){
    if(replacement)await rm(replacement,{force:true});
    if(asked&&changed)await rm(this.permissionPath(row),{force:true});
    throw error;
   }
   if(asked&&!changed)await this.decide(row,input.desktopAllowed===true);
   if(existing&&changed&&this.purpose==='testing')await rm(this.permissionPath(existing),{force:true});
   if(existing?.credentialFile&&existing.credentialFile!==credentialFile)await rm(existing.credentialFile,{force:true});
   return {runner:web?await this.webView(row,rows.length===1||!existing):view(row)};
  });
 }
 async run(id:string,operation:RunnerOperation,expectedRevision?:string){
  // Serialize credential reads against replacement/deletion; execution itself does not block saves.
  const {runner,password}=await this.serial(async()=>{
   const row=(await this.rows()).find(r=>r.id===id);if(!row)throw new Error('Unknown runner');
   if(expectedRevision&&this.revision(row)!==expectedRevision)throw Error('target_changed');
   return {runner:{...row,...validate(row)},password:row.credentialFile?await readFile(row.credentialFile,'utf8'):undefined};
  });
  return runRunner(runner,password,join(this.root,'known_hosts'),operation);
 }
}
