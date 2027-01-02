import {cp,lstat,mkdir,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {verifySealedTree,verifySealedCheckpoint,type CheckpointManifest,type CheckpointObject} from './backup.js';
import {backupOperationId} from './backup-plugin.js';
import {bundleFormat} from './backup-source.js';
import type {RepositoryJob} from './backup-repository.js';
import type {RecoveryPin} from './backup-retention.js';
import type {RestoreMaterialSource} from './restore.js';
import {durableFile,privateDir,readJson,restoreFail,sha,syncDir} from './restore-files.js';

export type Material={jobId:string;materialDirectory:string;manifestSha256:string;scope:string;taskId?:string};
export type Extraction={extractionId:string;snapshotId:string;repositoryId?:string;scopes?:string[];createdAt?:string;protect?(operationId:string):Promise<void>;complete?(operationId:string):Promise<void>;assertHeld():void};
type Role=CheckpointObject['role'];
type Item=Omit<CheckpointObject,'role'|'size'>&{id:string;bytes:number;sourceMode?:number;scope?:string;category:string};
type Source={id:string;recoveryKey:string;role:Role;objectId:string};
type Member=CheckpointManifest['members'][number]&{objects:string[];groupIds:string[];sources:Source[]};
type Bundle={schemaVersion:number;format:string;captureAt:string;bundleId:string;
 sourceVersion:{hostCommit:string;hostVersion:string};members:Member[];objects:Item[];groups:{id:string;objects:string[]}[]};

function valid(condition:unknown):asserts condition{
 if(!condition)throw restoreFail('invalid_recovery_bundle');
}
const token=(id:string)=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
const object=(entry:Item,path:string,role:Role):CheckpointObject=>({
 path,role,kind:entry.kind,size:entry.bytes,mode:entry.sourceMode??entry.mode,
 sha256:entry.sha256,linkTarget:entry.linkTarget
});
async function verify(input:Material){
 const dir=input.materialDirectory;
 await privateDir(dir);
 for(const name of ['manifest.json','seal']){
  const info=await lstat(join(dir,name));
  valid(info.isFile()&&info.nlink===1&&info.size<=(name==='seal'?65:32*1024*1024));
 }
 const bytes=await readFile(join(dir,'manifest.json'));
 valid(sha(bytes)===input.manifestSha256&&await readFile(join(dir,'seal'),'utf8')===input.manifestSha256+'\n');
 const bundle=JSON.parse(bytes.toString('utf8')) as Bundle;
 valid(bundle.schemaVersion===1&&bundle.format===bundleFormat&&backupOperationId(bundle.bundleId)&&
  Number.isFinite(Date.parse(bundle.captureAt))&&Array.isArray(bundle.objects)&&Array.isArray(bundle.members)&&
  Array.isArray(bundle.groups)&&bundle.members.length<=10000&&bundle.objects.length<=100000);
 for(const o of bundle.objects)valid(o.id===sha(o.path)&&Number.isSafeInteger(o.bytes)&&o.bytes>=0);
 await verifySealedTree(dir,bundle.objects.map(o=>object(o,o.path,'task-data')));
 return bundle;
}

// Translate authenticated object references into the existing native adapter
// view. No plugin or manifest supplies a publication path to the Data Owner.
export async function openMaterial(input:Material,pin:Extraction,account:(scope:string)=>Promise<Uint8Array>){
 const {materialDirectory:dir,scope,taskId,jobId}=input;
 pin.assertHeld();
 const bundle=await verify(input);
 const identities=bundle.objects.filter(o=>o.category==='account'&&o.scope===scope);
 valid(identities.length===1&&identities[0].kind==='file');
 const identity=await readJson(join(dir,identities[0].path));
 const current=JSON.parse(Buffer.from(await account(scope)).toString('utf8'));
 if(identity.schemaVersion!==1||identity.scope!==scope||current.scope!==scope||
    !identity.taskAccount||identity.taskAccount!==current.taskAccount||!identity.account?.userId||
    identity.account.userId!==current.account?.userId||!identity.account.login||identity.account.login!==current.account.login)
  throw restoreFail('account_binding_changed');
 const members=bundle.members.filter(m=>m.scope===scope&&(!taskId||m.taskId===taskId));
 if(taskId&&members.length!==1)throw restoreFail('checkpoint_scope_mismatch');
 valid(new Set(members.map(m=>m.taskId)).size===members.length);
 const byId=new Map(bundle.objects.map(o=>[o.id,o]));
 const groups=new Map(bundle.groups.map(g=>[g.id,g.objects]));
 const trees=new Map<string,Item[]>();
 for(const item of bundle.objects){
  const key=item.path.split('/')[1];
  const tree=trees.get(key)??[];
  tree.push(item);trees.set(key,tree);
 }
 valid(byId.size===bundle.objects.length&&groups.size===bundle.groups.length);
 const manifest:CheckpointManifest={schemaVersion:1,coverage:'complete',epoch:1,adapterVersion:'coffee-shared-native-cut-v1',
  groupId:bundle.bundleId,checkpointId:bundle.bundleId,captureAt:bundle.captureAt,
  runtime:{serverVersion:bundle.sourceVersion.hostVersion,commit:bundle.sourceVersion.hostCommit},
  members:[],sources:[],objects:[],totalBytes:0};
 const copies=new Map<string,string>();
 for(const member of members){
  valid(token(member.taskId)&&['pi','codex'].includes(member.engine)&&member.adapterVersion&&
   Array.isArray(member.nativeBindings)&&member.nativeBindings.length&&Array.isArray(member.sources)&&
   Array.isArray(member.objects)&&Array.isArray(member.groupIds));
  const owner={scope,taskId:member.taskId};
  manifest.members.push({...owner,engine:member.engine,nativeBindings:member.nativeBindings,adapterVersion:member.adapterVersion});
  const direct=new Set(member.objects),shared=new Set(member.groupIds.flatMap(id=>{
   const refs=groups.get(id);valid(refs);return refs;
  }));
  const locations=member.sources.filter(s=>s.recoveryKey==='coffee/locations-v1');
  const map=byId.get(locations[0]?.objectId);
  valid(locations.length===1&&map&&map.category==='task'&&map.scope===scope&&direct.has(map.id)&&map.kind==='file');
  const record=await readJson(join(dir,map.path));
  valid(record.schemaVersion===1&&record.scope===scope&&record.taskId===member.taskId&&Array.isArray(record.locations));
  const paths=new Map<string,string>();
  for(const {id,path} of record.locations){
   valid(token(id)&&!paths.has(id)&&typeof path==='string'&&isAbsolute(path)&&resolve(path)===path);
   paths.set(id,path);
  }
  const keys=new Set<string>();
  for(const source of member.sources){
   if(source===locations[0])continue;
   const entry=byId.get(source.objectId),role=source.role;
   valid(entry&&entry.kind!=='symlink'&&token(source.id)&&!keys.has(source.recoveryKey)&&
    ['task-data','workspace','registry','native'].includes(role));
   keys.add(source.recoveryKey);
   const id='s-'+sha(scope+'\0'+member.taskId+'\0'+source.id);
   valid(!copies.has(id));
   const originalPath=paths.get(source.id);
   paths.delete(source.id);
   const root=entry.path.split('/')[1];
   if(originalPath){
    const suffix=entry.path.slice('objects/'.length+root.length);
    const prefix=entry.category==='coffee-config'||source.recoveryKey==='codex/group-v1'?'':scope;
    valid(originalPath.endsWith(suffix)&&root===sha(prefix+'\0'+entry.category+'\0'+
     originalPath.slice(0,originalPath.length-suffix.length)));
   }
   manifest.sources.push({id,recoveryKey:source.recoveryKey,role,owner,...(originalPath?{originalPath}:{})});
   copies.set(id,entry.path);
   for(const item of trees.get(root)??[]){
    if(item.path!==entry.path&&!item.path.startsWith(entry.path+'/'))continue;
    valid((direct.has(item.id)&&item.scope===scope||shared.has(item.id)&&(!item.scope||item.scope===scope))&&
     item.category===entry.category&&(role==='native'?item.category===member.engine||item.category==='coffee-config':item.category==='task'));
    valid(manifest.objects.length<100000);
    manifest.objects.push(object(item,'objects/'+id+item.path.slice(entry.path.length),role));
    if(item.kind==='file')manifest.totalBytes+=item.bytes;
   }
  }
  valid(!paths.size);
 }
 const raw=JSON.stringify(manifest),digest=sha(raw);
 valid(Buffer.byteLength(raw)<=32*1024*1024);
 const job:RepositoryJob={schema:1,id:jobId,state:'succeeded',startedAt:bundle.captureAt,snapshotId:pin.snapshotId,
  verification:'snapshot-read',selection:members.map(m=>({scope,taskId:m.taskId})),
  points:members.map(m=>({scope,taskId:m.taskId,engine:m.engine,captureAt:bundle.captureAt,
   checkpointId:manifest.checkpointId,manifestSha256:digest}))};
 pin.assertHeld();
 return {scope,job,manifest,pin,async extract(destination:string){
  pin.assertHeld();
  const base=join(destination,manifest.checkpointId);
  await mkdir(destination,{mode:0o700});
  await mkdir(base,{mode:0o700});
  await mkdir(join(base,'objects'),{mode:0o700});
  for(const [id,path] of copies){
   const source=join(dir,path);
   valid(await realpath(source)===source);
   await cp(source,join(base,'objects',id),{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  }
  await durableFile(join(base,'manifest.json'),raw);
  await durableFile(join(base,'seal'),digest+'\n');
  await syncDir(base);
  await verifySealedCheckpoint(base,digest);
  pin.assertHeld();
 }};
}

type Opened=Awaited<ReturnType<typeof openMaterial>>;
// Shared flock ownership lives outside the coordinator and lasts until its
// final read or publication exits. The durable Rust pin survives an unknown
// outcome. Only the explicit Rust release command retires that reference.
export type MaterialSource=Required<Pick<RestoreMaterialSource,
 'jobs'|'extract'|'recoveryJob'|'pinRecoveryJob'|'releaseRecoveryPin'|'withRecoveryPins'>>&{readonly snapshotScope:string};
export function materialSource(sets:Map<string,Opened>):MaterialSource{
 const snapshotScope=sets.values().next().value?.scope;
 if(!snapshotScope)throw restoreFail('checkpoint_scope_mismatch');
 const select=(id:string)=>{const item=sets.get(id);if(!item||item.scope!==snapshotScope)throw restoreFail('checkpoint_scope_mismatch');
  item.pin.assertHeld();return item;};
 return {
  snapshotScope,
  async jobs(){return [...sets.keys()].map(id=>select(id).job);},
  async recoveryJob(id,scope){
   const {job}=select(id);
   if(scope&&scope!==snapshotScope)throw restoreFail('checkpoint_scope_mismatch');
   return job;
  },
  async extract(id,destination){await select(id).extract(destination);},
  async pinRecoveryJob(id,{operationId,revision,ttlMs}):Promise<RecoveryPin>{
   // A renewal may extend the expiry, but must retain the original creation
   // evidence. The next account verifies the entire predecessor plan digest.
   const {pin,job}=select(id);
   return {schema:1,id:pin.extractionId,jobId:id,operationId,revision,snapshotId:pin.snapshotId,
    scopes:[snapshotScope],createdAt:pin.createdAt??job.startedAt,expiresAt:new Date(Date.now()+(ttlMs??86400000)).toISOString()};
  },
  async releaseRecoveryPin(){},
  async withRecoveryPins(ids,run){
   const assertHeld=()=>{for(const id of ids){
    const match=[...sets.values()].find(item=>item.scope===snapshotScope&&item.pin.extractionId===id);
    if(!match)throw restoreFail('recovery_pin_changed');
    match.pin.assertHeld();
   }};
   assertHeld();return run({assertHeld});
  }
 };
}
