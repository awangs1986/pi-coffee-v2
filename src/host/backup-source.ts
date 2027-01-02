import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readFile, realpath, rm} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {normalizeUsername} from '../shared/identity.js';
import {
  BackupError, LEGACY_BACKUP_SCOPE, copySource, validateNativeRecoveryGroup, verifySealedTree,
  type CheckpointObject, type NativeRecoveryGroup, type RecoverySource, type WriterAdmissionFence,
} from './backup.js';
import {backupOperationId} from './backup-plugin.js';
import {acquireFileLease} from './linux-file-lease.js';
import {durableFile, durableJson, exists, privateDir, readJson, sha, syncDir} from './restore-files.js';
import {projectCodexIndex} from './codex-format.js';
import type {CodexStoreSnapshot} from './codex-recovery.js';
import type {GroupedRecoveryMember} from './grouped-recovery.js';

export const bundleFormat = 'coffee-source-bundle-v1';
export const sourceDescription = {apiVersion:1, formats:[bundleFormat], engines:['pi','codex']};
type Task = {scope:string;taskId:string};
type Selection = {kind:'all'}|{kind:'account';scope:string}|{kind:'tasks';tasks:Task[]};
type Result = {bundleId:string;bundleDirectory:string;manifestSha256:string};
type Reply = {
  schemaVersion:1; operationId:string; state:'unknown'|'running'|'failed'|'succeeded';
  result?:Result; released?:boolean; manualAll?:boolean; dispatch?:'not_sent'; error?:{code:string};
};
interface Options {
  root:string;
  scopes:string[];
  fence:WriterAdmissionFence;
  assertOwner:()=>void;
  inventory:()=>Promise<GroupedRecoveryMember[]>;
  resolve:(scope:string,taskId:string,wholeSite:boolean)=>Promise<NativeRecoveryGroup>;
  account:(scope:string)=>Promise<Uint8Array>;
  version:()=>Promise<{version:string;commit:string}>;
  receipt:(operationId:string)=>Promise<Record<string,unknown>>;
  limits?:{maxBytes:number;maxFiles:number;captureTimeoutMs:number};
}
const fail = (code:string):never => {throw new BackupError(code,'Backup source unavailable');};
const key = (task:Task)=>task.scope+'\0'+task.taskId;
const compare = (a:Task,b:Task)=>key(a)<key(b)?-1:key(a)===key(b)?0:1;
const exact = (value:any,keys:string[])=>value && typeof value==='object' && !Array.isArray(value) &&
  keys.length===Object.keys(value).length && keys.every(k=>Object.hasOwn(value,k));

function selection(input:any,allowed:string[]):Selection {
  if(!exact(input,['schemaVersion','operationId','format','selection']) || input.schemaVersion!==1 ||
    input.format!==bundleFormat || !backupOperationId(input.operationId)) return fail('invalid_request');
  const s = input.selection;
  if(s?.kind==='all' && exact(s,['kind']) && allowed.length) return {kind:'all'};
  if(s?.kind==='account' && exact(s,['kind','scope']) && allowed.includes(s.scope)) return {kind:'account',scope:s.scope};
  if(s?.kind!=='tasks'||!exact(s,['kind','tasks'])||!Array.isArray(s.tasks)||!s.tasks.length||s.tasks.length>10000)
    return fail('invalid_selection');
  const seen = new Set<string>();
  const tasks = s.tasks.map((task:Task)=>{
    if(!exact(task,['scope','taskId'])||!allowed.includes(task.scope)||typeof task.taskId!=='string'||
       !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(task.taskId)||seen.has(key(task))) return fail('invalid_selection');
    seen.add(key(task));
    return {scope:task.scope,taskId:task.taskId};
  });
  return {kind:'tasks',tasks:tasks.sort(compare)};
}

function selected(s:Selection,scopes:string[],items:GroupedRecoveryMember[]) {
  const wanted = s.kind==='tasks'?new Set(s.tasks.map(key)):undefined;
  const tasks = items.filter(t=>scopes.includes(t.scope)&&['pi','codex'].includes(t.engine)&&
    (!wanted||wanted.has(key(t)))).sort(compare);
  if(tasks.length>10000 || new Set(tasks.map(key)).size!==tasks.length || wanted&&wanted.size!==tasks.length)
    return fail('incomplete_selection');
  return tasks;
}

// Only object paths allocated here are returned. Never send the plugin a live
// path or a credential in the manifest, the operation record or a diagnostic.
export class BackupSource {
  private readonly active = new Set<string>();
  constructor(private readonly o:Options){}
  get managedScopes(){return [...new Set(this.o.scopes)].sort();}
  private path(id:string){
    if(!backupOperationId(id))return fail('invalid_operation');
    return join(this.o.root,id);
  }
  private async record(id:string){
    const dir=this.path(id);
    if(!await exists(dir))return;
    await privateDir(dir);
    const file=join(dir,'receipt.json');
    if(!await exists(file))return;
    // A simultaneous dispatch can atomically replace the file between the
    // reader's lstat and open. Retry just that read, with all checks intact.
    const record=await readJson(file).catch(error=>{
      if(!(error instanceof BackupError)||error.code!=='journal_changed')throw error;
      return readJson(file);
    }) as {request:string;reply:Reply;releasing?:boolean};
    const reply=record?.reply;
    if(reply?.schemaVersion!==1||reply.operationId!==id||
      reply.result && reply.result.bundleDirectory!==join(dir,'bundle')) return fail('receipt_mismatch');
    return record;
  }
  async status(id:string):Promise<Reply>{
    const prior=await this.record(id);
    if(!prior || prior.releasing || prior.reply.state==='running'&&!this.active.has(id))
      return {schemaVersion:1,operationId:id,state:'unknown'};
    return prior.reply;
  }
  async export(input:any):Promise<Reply>{
    return (await this.claim(input)).reply;
  }
  async claim(input:any,manual=false):Promise<{reply:Reply;fresh:boolean}>{
    const allowed=this.managedScopes;
    if(allowed.some(s=>!s||s!==LEGACY_BACKUP_SCOPE&&normalizeUsername(s)!==s))return fail('invalid_scope');
    const set=selection(input,allowed);
    const scopes=set.kind==='all'?allowed:set.kind==='account'?[set.scope]:[...new Set(set.tasks.map(t=>t.scope))];
    const request=sha(JSON.stringify({set,scopes}));
    const id:string=input.operationId;
    const dir=this.path(id);
    this.o.assertOwner();
    await privateDir(this.o.root,true);
    // Exclusive directory creation claims the capture only. A crash before
    // publishing the receipt leaves an unknown operation, never a fresh export.
    try{await mkdir(dir,{mode:0o700});}
    catch(error){
      if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
      const prior=await this.record(id);
      // A directory can appear before its request digest. Do not adopt a
      // later receipt without first comparing the original selection.
      if(!prior)return {reply:{schemaVersion:1,operationId:id,state:'unknown'},fresh:false};
      if(prior.request!==request)return fail('operation_conflict');
      return {reply:await this.status(id),fresh:false};
    }
    const reply:Reply={schemaVersion:1,operationId:id,state:'running',...(manual&&set.kind==='all'?{manualAll:true}:{})};
    const save=()=>durableJson(join(dir,'receipt.json'),{request,reply});
    this.active.add(id);
    try{
      await syncDir(this.o.root);
      await save();
      try{
        reply.result=await seal(this.o,set,scopes,join(dir,'bundle'));
        reply.state='succeeded';
        // Only a new Host-owned manual cut can prove it has never been sent.
        // Scheduled exports and legacy receipts carry no such authority.
        if(manual)reply.dispatch='not_sent';
      }catch(error){
        reply.state='failed';
        reply.error={code:error instanceof BackupError?error.code:'capture_failed'};
        // No material has been published to a consumer on this path.
        await rm(join(dir,'bundle'),{recursive:true,force:true});
      }
      await save();
      return {reply,fresh:true};
    }finally{this.active.delete(id);}
  }
  // Consume the proof durably before crossing the process boundary. Another
  // Host request (or a restart) must never infer permission from Rust's unknown.
  async consumeManual(id:string,expected:Result,launch?:()=>Promise<boolean>){
    const dir=this.path(id),lease=acquireFileLease(join(dir,'manual.lock'),'exclusive');
    if(!lease)return false;
    try{
      const record=await this.record(id),reply=record?.reply;
      if(!record||record.releasing||reply?.dispatch!=='not_sent'||reply.state!=='succeeded'||!reply.result)return false;
      const {bundleId,bundleDirectory,manifestSha256}=reply.result;
      if(bundleId!==expected.bundleId||bundleDirectory!==expected.bundleDirectory||manifestSha256!==expected.manifestSha256)
        return fail('receipt_mismatch');
      if(launch){
        await privateDir(bundleDirectory);
        if(sha(await readFile(join(bundleDirectory,'manifest.json')))!==manifestSha256||
          await readFile(join(bundleDirectory,'seal'),'utf8')!==manifestSha256+'\n')return fail('receipt_mismatch');
      }
      const save=()=>durableJson(join(dir,'receipt.json'),record);
      this.o.assertOwner();
      lease.assertHeld();
      delete reply.dispatch;
      await save();
      lease.assertHeld();
      this.o.assertOwner();
      if(launch&&!await launch()){
        // spawn itself was rejected. An exit, timeout or signal after spawn
        // cannot take this branch, even when no Rust job appears afterwards.
        reply.dispatch='not_sent';
        await save();
      }
      return true;
    }finally{lease.release();}
  }
  async release(id:string):Promise<Reply>{
    const record=await this.record(id), reply=record?.reply;
    if(!record||!reply||reply.state!=='succeeded'||this.active.has(id))return fail('release_refused');
    if(reply.released)return reply;
    const result=reply.result;
    if(!result)return fail('release_refused');
    this.active.add(id);
    try{
      const receipt=await this.o.receipt(id);
      if(receipt.state!=='succeeded'||receipt.operationId!==id||receipt.jobId!==id||reply.manualAll&&receipt.serviceCovered!==true||
        receipt.bundleId!==result.bundleId||receipt.manifestSha256!==result.manifestSha256||
        receipt.verification!=='snapshot-read'||receipt.releaseEligible!==true) return fail('release_refused');
      this.o.assertOwner();
      if(await exists(result.bundleDirectory)){
        await privateDir(result.bundleDirectory);
        // Persist the release intent before unlinking anything. If interrupted,
        // never hand the caller a stale success with an incomplete directory.
        if(!record.releasing){
          const manifest=await readFile(join(result.bundleDirectory,'manifest.json'));
          if(sha(manifest)!==result.manifestSha256)return fail('release_refused');
          record.releasing=true;
          await durableJson(join(this.path(id),'receipt.json'),record);
        }
        await rm(result.bundleDirectory,{recursive:true});
      }else if(!record.releasing)return fail('release_refused');
      delete record.releasing;
      delete reply.result;
      reply.released=true;
      await durableJson(join(this.path(id),'receipt.json'),record);
      return reply;
    }finally{this.active.delete(id);}
  }
}

interface Material {
  scope:string; category:'pi'|'codex'|'task'|'account'|'coffee-config';
  source:RecoverySource; owner?:number;
}
type Member = {scope:string;taskId:string;engine:string;nativeBindings:string[];adapterVersion:string;
  objects:string[];groupIds:string[];sources:{id:string;role:string;recoveryKey:string;objectId:string}[]};

function classify(engine:string,source:RecoverySource):Material['category'] {
  if(source.role!=='native')return 'task';
  if(source.recoveryKey.startsWith('native-config/')||source.recoveryKey.startsWith('codex/resource/'))
    return 'coffee-config';
  if(engine==='pi'||engine==='codex')return engine;
  return fail('forbidden');
}

// The native adapter reads SQLite once under the writer lease. Only rows
// attributable to the selected rollout graph may cross the export boundary.
function projectDatabase(bytes:Uint8Array,allowed:Set<string>){
  const image=JSON.parse(Buffer.from(bytes).toString()) as CodexStoreSnapshot;
  const db=image.databases, state=db['state_5.sqlite'].tables;
  const selected=state.threads.filter(row=>allowed.has(String(row.id)));
  const partial=selected.length!==state.threads.length;
  const projects=new Set(selected.map(t=>t.project_id));
  const sections=new Set(selected.map(t=>t.thread_section_id));
  const turns=new Set(db['turn_metadata_1.sqlite']?.tables.turns
    .filter(row=>allowed.has(String(row.rollout))).map(row=>row.id));
  for(const [name,store] of Object.entries(db)){
    for(const [table,rows] of Object.entries(store.tables)){
      store.tables[table]=rows.filter(row=>{
        switch(table){
          case 'threads':return allowed.has(String(row.id));
          case 'thread_sections':return sections.has(row.id);
          case 'projects':return projects.has(row.id);
          case 'project_roots':return projects.has(row.project_id);
          case 'thread_spawn_edges':return allowed.has(String(row.parent_thread_id))&&allowed.has(String(row.child_thread_id));
          case 'session_model_ids':return allowed.has(String(row.session_id));
          case 'turns':return turns.has(row.id);
          case 'facts':return turns.has(row.turn);
          case 'jobs':return row.kind==='memory_stage1'?allowed.has(String(row.job_key)):
            !partial && row.kind==='memory_consolidate_global';
          case 'consolidation_progress':return !partial;
          default:return name!=='logs_2.sqlite' && typeof row.thread_id==='string' && allowed.has(row.thread_id);
        }
      });
    }
  }
  return {data:Buffer.from(JSON.stringify(image)),partial};
}

function exportBindings(materials:Material[]){
  const databases=new Map<Uint8Array,Set<string>>(),indexes=new Map<string,Set<string>>();
  const owners=new Map<number,string[]>();
  for(const {owner,source} of materials){
    const prefix='codex/rollout/';
    if(owner===undefined||!source.recoveryKey.startsWith(prefix))continue;
    const ids=owners.get(owner)??[];
    ids.push(source.recoveryKey.slice(prefix.length));
    owners.set(owner,ids);
  }
  for(const {owner,source} of materials){
    if(owner===undefined)continue;
    const ids=owners.get(owner);
    if(source.recoveryKey==='codex/group-v1'){
      if(!ids||!source.data)return fail('closure_incomplete');
      const set=databases.get(source.data)??new Set<string>();
      for(const id of ids)set.add(id);
      databases.set(source.data,set);
    }
    if(['codex/resource/history.jsonl','codex/resource/session_index.jsonl'].includes(source.recoveryKey)){
      if(!ids||!source.path)return fail('closure_incomplete');
      const set=indexes.get(resolve(source.path))??new Set<string>();
      for(const id of ids)set.add(id);
      indexes.set(resolve(source.path),set);
    }
  }
  const projected=new Map([...databases].map(([bytes,ids])=>[bytes,projectDatabase(bytes,ids)]));
  const partial=new Set<number>();
  for(const item of materials){
    const source=item.source;
    if(source.recoveryKey!=='codex/group-v1')continue;
    if(!source.data)return fail('closure_incomplete');
    const subset=projected.get(source.data)!;
    if(subset.partial)partial.add(item.owner!);
    item.source={...source,data:subset.data};
  }
  if(materials.some(m=>m.source.recoveryKey==='codex/resource/memories'&&partial.has(m.owner!)))
    return fail('shared_memory_conflict');
  return indexes;
}

async function filteredIndex(path:string,ids:Set<string>,limit:number){
  const stat=await lstat(path);
  if(!stat.isFile()||stat.size>limit||await realpath(path)!==path)return fail('unsafe_source');
  const selected=projectCodexIndex(await readFile(path,'utf8'),ids);
  if(selected===undefined)return fail('closure_incomplete');
  return Buffer.from(selected);
}

const exclude=(name:string)=>['node_modules','.cache','.npm','.pnpm-store','__pycache__','.venv'].includes(name);

// Use the original native recovery adapters and the original writer lease for
// the entire inventory, including deferred SQLite snapshots and final checks.
async function seal(o:Options,set:Selection,scopes:string[],directory:string):Promise<Result>{
  const limits=o.limits??{maxBytes:1024**3,maxFiles:100000,captureTimeoutMs:30000};
  const deadline=Date.now()+limits.captureTimeoutMs;
  const lease=await o.fence.lease();
  try{
    const check=()=>{
      lease.assertValid();
      if(Date.now()>deadline)fail('capture_timeout');
    };
    check();
    o.assertOwner();
    const version=await o.version();
    if(version.commit==='unknown'||version.version==='unknown')return fail('source_version_unknown');
    const captureAt=new Date().toISOString();
    const tasks=selected(set,scopes,await o.inventory());
    const materials:Material[]=[],members:Member[]=[],children:NativeRecoveryGroup[]=[];
    const accounts=new Map<string,string>();
    for(const scope of scopes){
      check();
      const data=await o.account(scope);
      if(!data.byteLength)return fail('identity_unavailable');
      accounts.set(scope,sha(data));
      materials.push({scope,category:'account',source:{id:'account',role:'registry',recoveryKey:'account/v1',data}});
    }
    for(const task of tasks){
      check();
      const header=await o.resolve(task.scope,task.taskId,set.kind==='all');
      if(header.fence!==o.fence)return fail('closure_incomplete');
      const group=header.materialize?await header.materialize(lease):header;
      check();
      validateNativeRecoveryGroup(group,task.scope,task.taskId);
      if(group.materialize||group.fence!==o.fence||header.groupId!==group.groupId||group.members.length!==1)
        return fail('closure_incomplete');
      const member=group.members[0],adapterVersion=member.adapterVersion??group.adapterVersion;
      if(!adapterVersion||task.engine!==member.engine||member.nativeBindings.some(id=>!/^[\w.@:-]{1,256}$/.test(id)))
        return fail('closure_incomplete');
      await group.validate();
      children.push(group);
      const owner=members.length;
      members.push({...member,adapterVersion,objects:[],groupIds:[],sources:[]});
      for(const source of group.sources){
        if(source.owner&&key(source.owner)!==key(task))return fail('closure_incomplete');
        materials.push({scope:task.scope,category:classify(task.engine,source),owner,source});
      }
      // Native restore adapters verify the exact original Pi / Codex location.
      // Keep these private paths in a scoped payload, never in the manifest.
      const locations=group.sources.flatMap(source=>source.path?[{id:source.id,path:resolve(source.path)}]:[]);
      if(group.sources.some(source=>source.id==='coffee-locations'||source.recoveryKey==='coffee/locations-v1'))
        return fail('closure_incomplete');
      materials.push({scope:task.scope,category:'task',owner,source:{id:'coffee-locations',
        recoveryKey:'coffee/locations-v1',role:'registry',data:Buffer.from(JSON.stringify({schemaVersion:1,...task,locations}))}});
      if(materials.length>limits.maxFiles)return fail('resource_limit');
    }
    const indexes=exportBindings(materials);
    await mkdir(directory,{mode:0o700});
    await mkdir(join(directory,'objects'),{mode:0o700});
    const objects:Record<string,unknown>[]=[],tree:CheckpointObject[]=[];
    const groups:{id:string;adapterVersion:string;objects:string[]}[]=[];
    const budget={bytes:0,files:0};
    const unique=new Map<string,{paths:Map<string,string>;ids:string[];owners:Set<number>;first:number}>();
    const paths=new Map<string,string>();
    // Capture an enclosing task root first. A nested workspace or a second
    // member referencing a shared native object then needs only an object ID.
    for(const item of materials.sort((a,b)=>(a.source.path?.length??0)-(b.source.path?.length??0))){
      const {scope,category,source,owner}=item;
      check();
      const path=source.path!==undefined?resolve(source.path):undefined;
      if(path && (path==='/'||path===o.root||path.startsWith(o.root+'/')||o.root.startsWith(path+'/')))
        return fail('unsafe_source');
      // Native configuration can be one physical file, and the adapter can
      // return the same logical database for multiple authorized accounts.
      // Task data and individual native bindings never share ownership.
      const shared=category==='coffee-config'&&path!==undefined||source.recoveryKey==='codex/group-v1';
      const prefix=(shared?'':scope)+'\0'+category+'\0';
      let root=path;
      while(root&&!paths.has(root))root=root==='/'?undefined:dirname(root);
      if(root&&paths.get(root)!==prefix)return fail('scope_conflict');
      const identity=prefix+(root??path??'data:'+sha(source.data!));
      let saved=unique.get(identity);
      if(!saved){
        const base='objects/'+sha(identity);
        const target=join(directory,base);
        const copied:CheckpointObject[]=[];
        const ids=path&&indexes.get(path);
        if(path&&!ids){
          paths.set(path,prefix);
          await copySource(path,target,base,source.role,copied,budget,
            {...limits,...(category==='task'?{exclude}:{})},check);
        }else{
          const bytes=path&&ids?await filteredIndex(path,ids,limits.maxBytes-budget.bytes):source.data!;
          budget.bytes+=bytes.byteLength;
          if(++budget.files>limits.maxFiles||budget.bytes>limits.maxBytes)return fail('resource_limit');
          await durableFile(target,bytes);
          copied.push({path:base,kind:'file',role:source.role,size:bytes.byteLength,sha256:sha(bytes),mode:0o600});
        }
        saved={paths:new Map(),ids:[],owners:new Set(),first:objects.length};
        unique.set(identity,saved);
        for(const entry of copied){
          check();
          const actual=join(directory,entry.path);
          const mode=(await lstat(actual)).mode&0o777;
          if(entry.kind==='symlink'&&!(await realpath(actual)).startsWith(target+'/'))return fail('unsafe_source');
          const id=sha(entry.path);
          saved.paths.set(entry.path.slice(base.length),id);
          saved.ids.push(id);
          const {size,mode:sourceMode,role,...fields}=entry;
          objects.push({...fields,id,scope,category,mode,sourceMode,bytes:size});
          tree.push(entry);
        }
      }
      if(owner===undefined){
        for(const member of members)if(member.scope===scope)member.objects.push(...saved.ids);
      }else{
        const objectId=saved.paths.get(root?path!.slice(root.length):'');
        if(!objectId)return fail('closure_incomplete');
        saved.owners.add(owner);
        members[owner].sources.push({id:source.id,recoveryKey:source.recoveryKey,role:source.role,objectId});
      }
    }
    for(const {owners,ids,first} of unique.values()){
      if(owners.size===1)members[[...owners][0]].objects.push(...ids);
      if(owners.size>1){
        if(new Set([...owners].map(owner=>members[owner].scope)).size>1){
          for(let index=0;index<ids.length;index++)delete objects[first+index].scope;
        }
        const group={id:ids[0],adapterVersion:bundleFormat,objects:ids};
        groups.push(group);
        for(const owner of owners)members[owner].groupIds.push(group.id);
      }
    }
    const bundleId=randomUUID();
    const raw=JSON.stringify({schemaVersion:1,format:bundleFormat,bundleId,captureAt,
      sourceVersion:{hostCommit:version.commit,hostVersion:version.version},groups,members,services:[],objects})+'\n';
    if(Buffer.byteLength(raw)>32*1024*1024)return fail('resource_limit');
    const manifestSha256=sha(raw);
    await durableFile(join(directory,'manifest.json'),raw);
    await durableFile(join(directory,'seal'),manifestSha256+'\n');
    await syncDir(join(directory,'objects'));
    await syncDir(directory);
    await verifySealedTree(directory,tree);
    check();
    for(const child of children){await child.validate();check();}
    for(const scope of scopes)if(sha(await o.account(scope))!==accounts.get(scope))return fail('capture_revoked');
    if(JSON.stringify(tasks)!==JSON.stringify(selected(set,scopes,await o.inventory())))return fail('capture_revoked');
    o.assertOwner();
    check();
    return {bundleId,bundleDirectory:directory,manifestSha256};
  }finally{lease.release();}
}
