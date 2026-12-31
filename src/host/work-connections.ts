import {isIP} from 'node:net';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import type {Runner} from './runners.js';

export const validSshHost=(value:unknown):value is string=>typeof value==='string'&&value.length<=253&&
 (/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(value)||isIP(value)===6&&/^[a-fA-F0-9:.]+$/.test(value));

// An S reference names one version of one connection in one Work project.
// No command, tool handle, page token, or desktop permission lives here.
export type SavedKey=`S${string}`;
export const isSavedKey=(value:unknown):value is SavedKey=>typeof value==='string'&&/^S[a-f0-9]{16}$/.test(value);
type Row=Pick<Runner,'host'|'username'|'platform'|'port'>&{target:SavedKey;name?:string;credential?:string};
export type SavedConnection=Omit<Row,'credential'>&{hasPassword:boolean};
export type ConnectionScope='conversation'|'project'|'account';
export type ConnectionStore={scope:ConnectionScope;project:string;store:WorkConnections};
export type TestPlatform='windows'|'linux';
// A preference can outlive an Agent login. Never accept credentials or
// turn this address into a saved connection or execution capability.
export type NativeTarget={host:string;port?:number;username?:string};
export function isNativeTarget(value:unknown):value is NativeTarget{
 if(!value||typeof value!=='object'||Array.isArray(value)||
    Object.keys(value).some(k=>!['host','port','username'].includes(k)))return false;
 const {host,port,username}=value as NativeTarget;
 return validSshHost(host)&&(port===undefined||Number.isInteger(port)&&port>=1&&port<=65535)&&
  (username===undefined||typeof username==='string'&&/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(username));
}
export type TestChoice={platform?:TestPlatform;native?:NativeTarget;target?:SavedKey|'testing'|'sshme';binding?:string;after?:number;job?:string;borrowId?:string};
export type TestChoices={revision:string;choices:TestChoice[]};
type NativeChoice={platform?:TestPlatform;native:NativeTarget};
const nativeChoiceFile='native-targets.json';
const choiceLimit=16384;
function isNativeChoice(value:unknown):value is NativeChoice{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const {platform,native}=value as NativeChoice;
 return (platform===undefined||platform==='windows'||platform==='linux')&&isNativeTarget(native)&&
  Object.keys(value).every(key=>key==='platform'||key==='native');
}
function legacySlot(choices:TestChoice[],platform?:TestPlatform){
 const slot=(purpose?:TestPlatform)=>{
  const value=choices.find(c=>!c.job&&c.platform===purpose);
  return value?[value.target,value.binding,value.after]:null;
 };
 return createHash('sha256').update(JSON.stringify([slot(),slot(platform)])).digest('hex');
}
export type ConnectionVersion=Readonly<{owner:symbol;sequence:number}>;
export type ConnectionEpoch=Partial<Record<ConnectionScope,ConnectionVersion>>;
export function connectionEpoch(stores:ConnectionStore[]):ConnectionEpoch{
 return Object.fromEntries(stores.map(({scope,store})=>[scope,store.epoch]));
}
type Snapshot={project:string;rows:SavedConnection[]};
const address=(r:Row|Runner)=>JSON.stringify([r.host.toLowerCase(),r.port,r.username]);
const fingerprint=(key:SavedKey,secret:string)=>createHash('sha256').update(key).update(secret).digest('hex');
const summary=({host,username,port,platform,target,name,credential}:Row):SavedConnection=>
 ({host,username,port,platform,target,name,hasPassword:!!credential});
const changed=()=>Error('connection_changed');
export class PendingConnectionCleanup extends Error {}
const missing=(e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw changed();};
async function privateFile(file:string,limit:number){
 const info=await lstat(file).catch(missing);
 if(!info)return;
 if(!info.isFile()||info.nlink!==1||info.size>limit||(info.mode&0o077))throw changed();
 return readFile(file,'utf8');
}
// The published index is authoritative. If cleanup is interrupted, its
// orphaned credentials remain visible only as retired IDs in settings.
async function pendingCleanup(folder:string,rows:Row[]){
 const keep=new Set(rows.map(r=>r.target));
 const files=await readdir(folder).catch(missing)??[];
 return files.map(file=>/^(S[a-f0-9]{16})\.password$/.exec(file)?.[1])
  .filter((key):key is SavedKey=>isSavedKey(key)&&!keep.has(key));
}
async function removeCredential(folder:string,target:SavedKey){
 await rm(join(folder,target+'.password'),{force:true}).catch(()=>{throw new PendingConnectionCleanup();});
}

export class WorkConnections {
 private revision:ConnectionVersion={owner:Symbol(),sequence:0};
 private introduced=new Map<SavedKey,number>();
 get epoch(){return this.revision;}
 // Pin admissions synchronously, even before a cold store's first read.
 // A named setting keeps its original sequence until its S key is retired.
 // Legacy submissions still require their whole snapshot to match.
 visible(row:SavedConnection,pin?:ConnectionVersion){
  if(this.retired||pin?.owner!==this.revision.owner)return false;
  return pin===this.revision||!!row.name&&(this.introduced.get(row.target)??Infinity)<=pin.sequence;
 }
 private retired=false;
 retire(){
  this.retired=true;
  this.revision={owner:Symbol(),sequence:0};
  this.retireEditors();
 }
 private editors=new Map<string,{generation:string;until:number}>();
 retireEditors(){this.editors=new Map();}
 editorFence(current:()=>boolean){
  const pages=this.editors;
  return ()=>!this.retired&&this.editors===pages&&current();
 }
 editToken(generation:string){
  while(this.editors.size>=32)this.editors.delete(this.editors.keys().next().value!);
  const token=randomUUID();
  this.editors.set(token,{generation,until:Date.now()+600000});
  return token;
 }
 claimEdit(token:unknown,generation:string){
  if(typeof token!=='string')throw changed();
  const edit=this.editors.get(token);
  if(!edit||edit.generation!==generation||edit.until<=Date.now())throw changed();
  this.editors.delete(token);
 }
 constructor(private readonly root:string,private readonly serial:<T>(fn:()=>Promise<T>)=>Promise<T>,
  private readonly atomic:(path:string,data:string)=>Promise<void>,private readonly validate:(row:Runner)=>unknown){}
 private async folder(project:string){
  if(!/^[a-f0-9]{64}$/.test(project))throw changed();
  const folder=join(this.root,'connections',project);
  for(const dir of [dirname(this.root),this.root,dirname(folder),folder]){
   const info=await lstat(dir).catch(missing);
   if(!info)break;
   if(!info.isDirectory())throw changed();
  }
  return folder;
 }
 private async open(project:string){
  const folder=await this.folder(project);
  const raw=await privateFile(join(folder,'index.json'),1024*1024);
  if(raw===undefined)return {folder,rows:[] as Row[]};
  const rows:Row[]=JSON.parse(raw);
  if(!Array.isArray(rows))throw changed();
  for(const row of rows){
   if(!isSavedKey(row.target)||row.platform==='wsl'||row.credential!==undefined&&
      (typeof row.credential!=='string'||!/^[a-f0-9]{64}$/.test(row.credential)))throw changed();
   this.validate({...summary(row),name:row.name??row.target,id:row.target,workdir:''});
  }
  if(new Set(rows.map(r=>r.target)).size!==rows.length||new Set(rows.map(address)).size!==rows.length)throw changed();
  return {folder,rows};
 }
 snapshot(project:string){
  return this.serial(async()=>({project,rows:this.retired?[]:(await this.open(project)).rows.map(summary)}));
 }
 settings(project:string){
  return this.serial(async()=>{
   const {folder,rows}=await this.open(project);
   return {rows:rows.map(summary),cleanup:await pendingCleanup(folder,rows)};
  });
 }
 private async recoverNativeChoices(folder:string,legacyChoices:TestChoice[]):Promise<NativeChoice[]>{
  const raw=await privateFile(join(folder,nativeChoiceFile),choiceLimit);
  if(raw===undefined)return [];
  const rows=JSON.parse(raw) as {choice:NativeChoice;slot:string}[];
  if(!Array.isArray(rows)||rows.some(row=>!row||!isNativeChoice(row.choice)||
     typeof row.slot!=='string'||!/^[a-f0-9]{64}$/.test(row.slot))||
     new Set(rows.map(row=>row.choice.platform)).size!==rows.length)throw changed();
  return rows.filter(({choice,slot})=>slot===legacySlot(legacyChoices,choice.platform)).map(({choice})=>choice);
 }
 private async readChoices(folder:string):Promise<TestChoices&{legacyChoices:TestChoice[]}>{
  const raw=await privateFile(join(folder,'targets.json'),choiceLimit);
  if(raw===undefined)return {revision:'',choices:[],legacyChoices:[]};
  const {revision,choices,nativeChoices}=JSON.parse(raw) as {revision:string;choices:TestChoice[];nativeChoices?:NativeChoice[]};
  if(typeof revision!=='string'||!/^[a-f0-9-]{36}$/.test(revision)||!Array.isArray(choices)||
     nativeChoices!==undefined&&(!Array.isArray(nativeChoices)||!nativeChoices.every(isNativeChoice)||
      new Set(nativeChoices.map(c=>c.platform)).size!==nativeChoices.length)||
     new Set(choices.map(c=>JSON.stringify([c.platform,c.job]))).size!==choices.length||choices.some(c=>
      c.platform!==undefined&&c.platform!=='windows'&&c.platform!=='linux'||
      c.job!==undefined&&(!c.platform||c.target!=='sshme'||typeof c.job!=='string'||!/^[a-zA-Z0-9_.-]{1,48}$/.test(c.job))||
      (c.job?typeof c.borrowId!=='string'||!/^[a-f0-9-]{36}$/.test(c.borrowId):c.borrowId!==undefined)||
      (c.target==='testing'||c.target==='sshme'?typeof c.binding!=='string'||!/^[a-f0-9]{64}$/.test(c.binding):
       c.binding!==undefined||c.target!==undefined&&!isSavedKey(c.target))||
      c.after!==undefined&&(c.target!==undefined||!Number.isSafeInteger(c.after)||c.after<1)||
      c.native!==undefined&&(!isNativeTarget(c.native)||c.target!==undefined||c.after!==undefined)||
      Object.keys(c).some(k=>!['platform','native','target','after','binding','job','borrowId'].includes(k))))throw changed();
  const legacyChoices=choices.filter(c=>!c.native);
  // The older writer strips top-level extensions. Recover only overrides
  // whose corresponding managed choice and default it has left alone.
  const independent=nativeChoices??(legacyChoices.length===choices.length?
   await this.recoverNativeChoices(folder,legacyChoices):[]);
  const overrides=new Set(independent.map(c=>c.platform));
  return {revision,choices:[...choices.filter(c=>c.job||!overrides.has(c.platform)),...independent],legacyChoices};
 }
 testChoices(project:string){
  return this.serial(async()=>{
   const {revision,choices}=await this.readChoices(await this.folder(project));
   return {revision,choices};
  });
 }
 updateTestChoices(project:string,previous:string,choices:TestChoice[],current:()=>boolean){
  return this.serial(async()=>{
   const folder=await this.folder(project);
   const before=await this.readChoices(folder);
   if(before.revision!==previous)throw Error('selection_changed');
   await mkdir(folder,{recursive:true,mode:0o700});
   if(this.retired||!current())throw Error('binding_changed');
   const revision=randomUUID();
   const nativeChoices=choices.filter(isNativeChoice);
   const legacyChoices=choices.flatMap(c=>c.native?
    before.legacyChoices.filter(old=>!old.job&&old.platform===c.platform):[c]);
   const data=JSON.stringify({revision,choices:legacyChoices,nativeChoices});
   const recovery=JSON.stringify(nativeChoices.map(choice=>({choice,slot:legacySlot(legacyChoices,choice.platform)})));
   if(Buffer.byteLength(data)>choiceLimit||Buffer.byteLength(recovery)>choiceLimit)throw changed();
   const backup=join(folder,nativeChoiceFile);
   const hasBackup=nativeChoices.length>0||!!await lstat(backup).catch(missing);
   if(this.retired||!current())throw Error('binding_changed');
   // Publish the authoritative decision first. Report a verified save only
   // after the compatibility copy is durable too.
   await this.atomic(join(folder,'targets.json'),data);
   if(hasBackup)await this.atomic(backup,recovery);
   return revision;
  });
 }
 async add(project:string,value:unknown,current:()=>boolean){
  if(!value||typeof value!=='object'||Object.keys(value).some(k=>
   !['name','host','username','platform','port','password','keyOnly'].includes(k)))throw changed();
  const {name,host,username,platform,port,password,keyOnly}=value as Runner&{password?:string;keyOnly?:boolean};
  if(typeof name!=='string'||!['linux','windows','macos'].includes(platform)||
     (keyOnly===true?password!==undefined:keyOnly!==undefined||typeof password!=='string'||!password||
      password.length>4096||/[\0\r\n]/.test(password)))throw changed();
  const runner={name:name.trim(),host,username,platform,port,id:randomUUID(),workdir:''};
  // An explicit addition can never substitute a login already at this address.
  await this.save({project,rows:[]},[{runner,password,keyOnly,name:runner.name}],current);
 }
 private async publish(folder:string,rows:Row[],previous:Row[]){
  const data=JSON.stringify(rows);
  if(Buffer.byteLength(data)>1024*1024)throw changed();
  await this.atomic(join(folder,'index.json'),data);
  const sequence=this.revision.sequence+1;
  const existing=new Set(previous.map(row=>row.target));
  this.introduced=new Map(rows.map(({target})=>[target,existing.has(target)?this.introduced.get(target)??0:sequence]));
  this.revision={owner:this.revision.owner,sequence};
  for(const target of await pendingCleanup(folder,rows))await removeCredential(folder,target);
 }
 // Compare only the addresses in this submission. Two queued additions
 // for different hosts must not invalidate one another.
 save(before:Snapshot,items:{runner:Runner;password?:string;keyOnly?:boolean;name?:string}[],current:()=>boolean){
  return this.serial(async()=>{
   const previous=this.revision;
   const {folder,rows}=await this.open(before.project);
   const added=items.map(({runner:r,password,keyOnly,name}):Row=>{
    this.validate(r);
    const same=(row:Row)=>address(row)===address(r);
    const old=rows.find(same);
    if(old?.target!==before.rows.find(same)?.target)throw changed();
    if(old&&password===undefined&&(!keyOnly||!old.credential)){
     if(old.platform===r.platform)return old;
     if(old.credential)throw changed();
    }
    const target:SavedKey=`S${randomBytes(8).toString('hex')}`;
    return {target,name:name??old?.name,host:r.host,username:r.username,port:r.port,platform:r.platform,
     credential:password===undefined?undefined:fingerprint(target,password)};
   });
   const keys=new Set(added.map(address));
   if(keys.size!==items.length||this.retired||!current())throw changed();
   await mkdir(folder,{recursive:true,mode:0o700});
   const written:string[]=[];
   try{
    for(const [index,row] of added.entries()){
     const secret=items[index].password;
     if(secret===undefined)continue;
     const path=join(folder,row.target+'.password');
     await this.atomic(path,secret);
     written.push(path);
    }
    if(this.retired||!current())throw changed();
    await this.publish(folder,[...rows.filter(r=>!keys.has(address(r))),...added],rows);
   }catch(error){
    // A failed cleanup after publication must not erase committed keys.
    const installed=await this.open(before.project);
    for(const path of written)if(!installed.rows.some(r=>path===join(folder,r.target+'.password')))
     await rm(path,{force:true});
    throw error;
   }
   return {rows:added.map(summary),previous,epoch:this.revision};
  });
 }
 forget(project:string,target:SavedKey,current:()=>boolean=()=>true){
  return this.serial(async()=>{
   const {folder,rows}=await this.open(project);
   if(!isSavedKey(target)||this.retired||!current())throw changed();
   if(rows.some(r=>r.target===target))await this.publish(folder,rows.filter(r=>r.target!==target),rows);
   else await removeCredential(folder,target);
  });
 }
 login(project:string,key:SavedKey){
  return this.serial(async()=>{
   const {folder,rows}=await this.open(project);
   const row=rows.find(r=>r.target===key);
   if(!row)throw changed();
   const password=row.credential?await privateFile(join(folder,key+'.password'),16384):undefined;
   if(this.retired||row.credential&&(!password||fingerprint(key,password)!==row.credential))throw changed();
   return {row:summary(row),password};
  });
 }
}

export async function connectionSettings(stores:ConnectionStore[],input:Record<string,unknown>,generation:string,active:()=>boolean){
 const local=stores[0];
 const current=local.store.editorFence(active);
 const {action,target,password,scope,editToken}=input;
 function fields(...allowed:string[]){
  if(Object.keys(input).some(k=>k!=='action'&&k!=='conversationId'&&!allowed.includes(k)))throw changed();
 }
 if(action==='connections'||action==='connection_settings'){
  fields();
  // The original client can only describe conversation-local connections.
  if(action==='connections'){
   const {rows}=await local.store.snapshot(local.project);
   if(!current())throw changed();
   return {connections:rows};
  }
  const groups=await Promise.all(stores.map(async({store,scope,project})=>{
   const {rows,cleanup}=await store.settings(project);
   return {connections:rows.map(row=>({...row,scope})),cleanup:cleanup.map(target=>({target,scope}))};
  }));
  if(!current())throw changed();
  return {connections:groups.flatMap(group=>group.connections),cleanup:groups.flatMap(group=>group.cleanup),
   scopes:stores.map(s=>s.scope),editToken:local.store.editToken(generation)};
 }
 const legacy=action!=='add_connection'&&scope===undefined&&editToken===undefined;
 const selected=legacy?local:stores.find(entry=>entry.scope===scope);
 if(!selected)throw changed();
 const {store,project}=selected;
 if(!legacy)local.store.claimEdit(editToken,generation);
 if(action==='add_connection'){
  fields('scope','editToken','connection');
  await store.add(project,input.connection,current);
 }else{
  fields('target','scope','editToken',...(action==='change_connection'?['password']:[]));
  if(!isSavedKey(target))throw changed();
  const previous=await store.snapshot(project);
  const row=previous.rows.find(r=>r.target===target);
  if(legacy&&(!row||row.name))throw changed();
  if(action==='forget_connection'){
   if(!row&&!(await store.settings(project)).cleanup.includes(target))throw changed();
   await store.forget(project,target,current);
  }
  else{
   if(!row||action!=='change_connection'||typeof password!=='string'||!password||password.length>4096||/[\0\r\n]/.test(password))
    throw changed();
   await store.save(previous,[{runner:{...row,name:row.name??row.target,id:row.target,workdir:''},password}],current);
  }
 }
 return {ok:true};
}
