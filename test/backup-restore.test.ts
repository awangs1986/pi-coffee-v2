import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {expect,it,onTestFinished,vi} from 'vitest';
import {WriterAdmissionFence} from '../src/host/backup.js';
import {BackupSource,bundleFormat} from '../src/host/backup-source.js';
import {PiNativeRecoveryAdapter} from '../src/host/pi-recovery.js';
import {Workspaces} from '../src/host/workspaces.js';
import {codexFixture,nativeReadResume} from './codex-recovery-fixture.js';
import {BackupPlugin} from '../src/host/backup-plugin.js';
import {HostServer} from '../src/host/server.js';
import {BackupRestore} from '../src/host/backup-restore.js';

async function fixture(keep=false){
 const root=await mkdtemp(join(tmpdir(),'cu-recovery-')),nativeDir=join(root,'native'),agentDir=join(root,'agent');
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 for(const dir of [nativeDir,agentDir])await mkdir(dir,{mode:0o700});
 const workspaces=new Workspaces(join(root,'alice','projects')),other=new Workspaces(join(root,'bob','projects'));
 await workspaces.createChatConversation('lost');
 await workspaces.createChatConversation('healthy');
 await other.createChatConversation('lost');
 const task=(await workspaces.lookup('lost'))!;
 const healthy=(await workspaces.lookup('healthy'))!;
 const session=SessionManager.create(task.cwd,nativeDir,{id:'lost'});
 session.appendMessage({role:'user',content:'historical',timestamp:1});
 await writeFile(join(task.cwd,'work.md'),'saved');
 for(const name of ['attachments','artifacts']){
  const folder=join(task.taskRoot??task.cwd,name);
  await mkdir(folder,{recursive:true});await writeFile(join(folder,'item.png'),'synthetic-'+name);
 }
 await writeFile(join(healthy.cwd,'healthy'),'retained');
 const fence=new WriterAdmissionFence({writerClasses:['platform','native'],uncoveredWriters:[],probe:async()=>({known:true})});
 const adapter=new PiNativeRecoveryAdapter({scope:'alice',workspaces,sessionDir:nativeDir,agentDir,
  fence,sourceCustody:async()=>({known:true})});
 const account=vi.fn(async(scope:string)=>Buffer.from(JSON.stringify({schemaVersion:1,scope,taskAccount:scope,
  account:{login:scope,userId:42,token:'private-token'}})));
 const source=new BackupSource({root:join(root,'exports'),scopes:['alice'],fence,
  assertOwner:()=>{},account,receipt:async()=>({}),
  inventory:async()=>[{scope:'alice',taskId:'lost',engine:'pi'}],
  resolve:(scope,id)=>adapter.resolve(scope,id),version:async()=>({version:'2.1.2',commit:'a'.repeat(40)})});
 const jobId=randomUUID();
 const selection={kind:'tasks',tasks:[{scope:'alice',taskId:'lost'}]};
 const exported=await source.export({schemaVersion:1,format:bundleFormat,operationId:jobId,selection});
 expect(exported.state,JSON.stringify(exported.error)).toBe('succeeded');
 const {manifestSha256,bundleDirectory:materialDirectory}=exported.result!;
 expect(await readFile(join(materialDirectory,'manifest.json'),'utf8')).not.toContain(root);
 const request={schemaVersion:1,operationId:randomUUID(),jobId,selection,materialDirectory,manifestSha256};
 if(!keep){
  await workspaces.archive('lost',true);
  await workspaces.deleteWorkspace('lost','lost',async()=>rm(session.getSessionFile()!),true);
 }
 const publish=vi.fn();
 const pin={extractionId:randomUUID(),snapshotId:'b'.repeat(64),assertHeld:()=>{}};
 const safetyId=randomUUID();
 const open=(plugin?:BackupPlugin,syntheticInput=false)=>new BackupRestore({root,account,
  safety:async({scope,taskId,jobId,extractionId,materialDirectory})=>{
   if(plugin)return plugin.replacementPoint(source,{scope,taskId,jobId,extractionId,materialDirectory});
   const snapshot=await source.export({schemaVersion:1,operationId:jobId,format:bundleFormat,selection});
   return {scope,taskId,jobId,manifestSha256:snapshot.result!.manifestSha256,materialDirectory:snapshot.result!.bundleDirectory};
  },
  acquire:plugin?input=>plugin.acquireExtraction(input):async input=>({...pin,extractionId:safetyId,release:()=>{}}),
  authorize:async(actor,scope)=>actor==='fixtureadmin'&&scope==='alice',
  assertOwner:()=>{},scope:async()=>({workspaces,adapter,withPublication:async(id,run,op,preparation)=>{
   await preparation.preflight();await preparation.commitIntent();publish(id,op);return run();
  }}),
  withExtraction:plugin&&!syntheticInput?plugin.withExtraction.bind(plugin):async(_input,run)=>run(pin)});
 return {open,root,request,task,healthy,session,other,workspaces,publish,pin,account,source,fence};
}

it('reuses the native Pi adapter from a sealed scope and confirms the original operation once',async()=>{
 const f=await fixture(),bridge=f.open(),{request}=f;
 await expect(bridge.preview('other',request)).rejects.toThrow();
 const preview=await bridge.preview('fixtureadmin',request);
 expect(preview).toMatchObject({operationId:request.operationId,state:'staged',mode:'missing-only'});
 expect(JSON.stringify(preview)).not.toContain(f.root);
 expect(JSON.stringify(preview)).not.toContain('private-token');
 await expect(bridge.preview('fixtureadmin',{...request,mode:'replace'})).rejects.toThrow();
 const confirm={schemaVersion:1,operationId:request.operationId,revision:preview.revision,digest:preview.digest};
 await expect(bridge.confirm('fixtureadmin',{...confirm,selection:request.selection})).rejects.toThrow();
 await expect(bridge.confirm('fixtureadmin',{...confirm,digest:'d'.repeat(64)})).rejects.toThrow();
 expect(f.publish).not.toHaveBeenCalled();
 const completed=await f.open().confirm('fixtureadmin',confirm);
 expect(completed.state).toBe('completed');
 expect(await bridge.confirm('fixtureadmin',confirm)).toEqual(completed);
 expect(await f.open().status('fixtureadmin',request.operationId)).toEqual(completed);
 expect(f.publish).toHaveBeenCalledExactlyOnceWith('lost',request.operationId);
 expect(await readFile(join(f.task.cwd,'work.md'),'utf8')).toBe('saved');
 expect(await readFile(join(f.healthy.cwd,'healthy'),'utf8')).toBe('retained');
 for(const name of ['attachments','artifacts'])
  expect(await readFile(join(f.task.taskRoot??f.task.cwd,name,'item.png'),'utf8')).toBe('synthetic-'+name);
 expect((await f.other.lookup('lost'))?.cwd).not.toBe(f.task.cwd);
 const continued=SessionManager.open(f.session.getSessionFile()!);
 expect(continued.getSessionId()).toBe('lost');
 continued.appendMessage({role:'user',content:'after recovery',timestamp:2});
 expect(continued.getEntries()).toHaveLength(2);
});

it('refuses changed source, extraction or account identity before publication',async()=>{
 const f=await fixture(),{request}=f;
 const preview=await f.open().preview('fixtureadmin',request);
 const confirm={schemaVersion:1,operationId:request.operationId,revision:preview.revision,digest:preview.digest};
 const pin=f.pin.extractionId;f.pin.extractionId=randomUUID();
 await expect(f.open().confirm('fixtureadmin',confirm)).rejects.toThrow();
 f.pin.extractionId=pin;
 f.account.mockResolvedValueOnce(Buffer.from('{"userId":10}'));
 await expect(f.open().confirm('fixtureadmin',confirm)).rejects.toThrow();
 await writeFile(join(request.materialDirectory,'seal'),'untrusted');
 await expect(f.open().confirm('fixtureadmin',confirm)).rejects.toThrow();
 expect(f.publish).not.toHaveBeenCalled();
});

const rust=process.env.PI_COFFEE_TEST_RUST_BACKUP;
it.skipIf(!rust||!process.env.PI_COFFEE_TEST_RESTIC)('keeps a Pi writer moving across a revoked export and a same-scope Rust increment',async()=>{
 const f=await fixture(true),root=join(f.root,'plugin'),key=join(f.root,'key'),disk=join(f.root,'media');
 await mkdir(disk,{mode:0o700});
 const run=async(action:string,...args:string[])=>JSON.parse((await promisify(execFile)(rust!,[action,'--root',root,...args],
  {env:{PATH:process.env.PATH,HOME:f.root}})).stdout);
 await run('configure','--binary',process.env.PI_COFFEE_TEST_RESTIC!,'--destination',disk);
 await run('export','--output',key);
 await run('verify','--recovery',key);
 const save=async(id:string,dir:string)=>{
  await run('run','--bundle',dir,'--operation-id',id);
  const result=await run('status','--operation-id',id);
  expect(result).toMatchObject({operationId:id,state:'succeeded',verification:'snapshot-read',bytesAdded:expect.any(Number)});
  return result;
 };
 const first=await save(f.request.jobId,f.request.materialDirectory);
 const next=()=>({schemaVersion:1,operationId:randomUUID(),format:bundleFormat,selection:f.request.selection});
 const interrupted=next(),account=f.account.getMockImplementation()!;
 f.account.mockImplementationOnce(async scope=>{
  await f.fence.runWriter('native',async()=>{
   f.session.appendMessage({role:'user',content:'during export',timestamp:2});
  });
  return account(scope);
 });
 const rejected=await f.source.export(interrupted);
 expect(rejected).toMatchObject({state:'failed',error:{code:'capture_revoked'}});
 expect(await f.source.export(interrupted)).toEqual(rejected);
 expect(await run('status','--operation-id',f.request.jobId)).toEqual(first);
 const input=next(),saved=await f.source.export(input);
 expect(saved.state).toBe('succeeded');
 const dir=saved.result!.bundleDirectory;
 const manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
 const sessionId=manifest.members[0].sources.find((s:any)=>s.recoveryKey==='native-session/lost').objectId;
 const sealed=SessionManager.open(join(dir,manifest.objects.find((o:any)=>o.id===sessionId).path));
 expect(sealed.getSessionId()).toBe('lost');
 expect(sealed.buildSessionContext().messages.map(m=>m.content)).toEqual(['historical','during export']);
 const pending=save(input.operationId,dir);
 await f.fence.runWriter('native',async()=>{
  f.session.appendMessage({role:'user',content:'after cut',timestamp:3});
 });
 const second=await pending;
 expect(second.snapshotId).not.toBe(first.snapshotId);
 expect(await run('offline-list')).toHaveLength(2);
 const current=SessionManager.open(f.session.getSessionFile()!);
 expect(current.getSessionId()).toBe('lost');
 expect(current.buildSessionContext().messages.map(m=>m.content)).toEqual(['historical','during export','after cut']);
 console.info('two Pi snapshots',first.operationId,first.bytesAdded,second.operationId,second.bytesAdded);
},120000);

it.skipIf(!rust||!process.env.PI_COFFEE_TEST_RESTIC)('checks the real Rust extraction pin through the local Host CLI before restoring the Pi binding',async()=>{
 const f=await fixture(),root=join(f.root,'plugin'),key=join(f.root,'key'),disk=join(f.root,'media');
 const directory=join(f.root,'extraction'),extractionId=randomUUID(),{jobId}=f.request;
 for(const dir of [disk,directory])await mkdir(dir,{mode:0o700});
 const run=async(action:string,...args:string[])=>{
  const result=await promisify(execFile)(rust!,[action,'--root',root,...args],{env:{PATH:process.env.PATH,HOME:f.root}});
  return JSON.parse(result.stdout);
 };
 await run('configure','--binary',process.env.PI_COFFEE_TEST_RESTIC!,'--destination',disk);
 await run('export','--output',key);
 await run('verify','--recovery',key);
 const job=await run('run','--bundle',f.request.materialDirectory,'--operation-id',jobId);
 expect(job).toMatchObject({operationId:jobId,state:'succeeded'});
 const extracted=await run('offline-extract','--job',jobId,'--output',directory,'--operation-id',extractionId);
 expect(extracted).toMatchObject({extractionId,state:'succeeded'});
 const plugin=new BackupPlugin(rust!,root);
 const host=new HostServer({port:0,token:'fixture',requireUser:true,
  factory:{create:async()=>{throw Error('unexpected');},delete:async()=>false,list:async()=>[]},
  backupSource:f.source,backupRestore:f.open(plugin)});
 await host.start();onTestFinished(()=>host.close());
 const cli=async(action:string,input:string|object)=>{
  const file=join(f.root,randomUUID());
  if(typeof input!=='string')await writeFile(file,JSON.stringify(input),{mode:0o600});
  const {stdout}=await promisify(execFile)(process.execPath,['scripts/pi-coffee','backup-source',action,
   ...(typeof input==='string'?['--operation-id',input]:['--request',file])],
   {env:{PATH:process.env.PATH,PI_COFFEE_HOST_TOKEN:'fixture',PI_COFFEE_BACKUP_ADMIN:'fixtureadmin',PI_COFFEE_HOST_PORT:String(host.address().port)}});
  return JSON.parse(stdout);
 };
 const preview=await cli('restore-preview',{...f.request,materialDirectory:directory});
 expect(preview).toMatchObject({operationId:f.request.operationId,state:'staged'});
 const release=()=>run('offline-extract','--job',jobId,'--release',extractionId);
 // No callback or open flock between preflight and confirmation.
 await expect(release()).rejects.toThrow();
 await plugin.withExtraction({...f.request,materialDirectory:directory,scope:'alice'},async pin=>{
  expect(pin.extractionId).toBe(extractionId);
  await expect(release()).rejects.toThrow();
 });
 const confirmed=await cli('restore-confirm',{schemaVersion:1,operationId:preview.operationId,
  digest:preview.digest,revision:preview.revision});
 expect(confirmed.state).toBe('completed');
 expect((await release()).released).toBe(true);
 expect(await cli('restore-status',preview.operationId)).toEqual(confirmed);
 expect(await readFile(join(f.task.cwd,'work.md'),'utf8')).toBe('saved');
 expect(f.publish).toHaveBeenCalledOnce();
},150000);

it.skipIf(!process.env.PI_COFFEE_TEST_CODEX_ROOT)('recovers only the selected Codex thread and resumes the original CLI history',async()=>{
 const f=await codexFixture();
 onTestFinished(()=>rm(f.root,{recursive:true,force:true}));
 await f.store.createChatConversation('neighbor','codex');
 const neighbor=await f.store.lookup('neighbor');
 const account=async(scope:string)=>Buffer.from(JSON.stringify({schemaVersion:1,scope,taskAccount:scope,
  account:{login:scope,userId:10}}));
 const source=new BackupSource({root:join(f.root,'exports'),scopes:['alice'],fence:f.fence,assertOwner:()=>{},
  account,receipt:async()=>({}),inventory:async()=>[{scope:'alice',taskId:f.task.id,engine:'codex'}],
  resolve:(scope,id)=>f.adapter.resolve(scope,id),version:async()=>({version:'2.1.2',commit:'a'.repeat(40)})});
 const jobId=randomUUID(),selection={kind:'tasks',tasks:[{scope:'alice',taskId:f.task.id}]};
 const bundle=await source.export({schemaVersion:1,format:bundleFormat,operationId:jobId,selection});
 expect(bundle.state,JSON.stringify(bundle.error)).toBe('succeeded');
 await promisify(execFile)('/usr/bin/python3',['-c',
  'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("DELETE FROM threads WHERE id=?",(sys.argv[2],));c.commit();c.close()',
  join(f.sql,'state_5.sqlite'),f.id]);
 await f.store.archive(f.task.id,true);
 await f.store.deleteWorkspace(f.task.id,f.task.id,()=>rm(f.rollout),true);
 const pin={extractionId:randomUUID(),snapshotId:'d'.repeat(64),assertHeld:()=>{}};
 const restore=new BackupRestore({root:f.root,account,authorize:async(actor,scope)=>actor==='fixtureadmin'&&scope==='alice',
  assertOwner:()=>{},scope:async()=>({workspaces:f.store,adapter:f.adapter}),
  withExtraction:async(_material,run)=>run(pin)});
 const request={schemaVersion:1,operationId:randomUUID(),jobId,selection,materialDirectory:bundle.result!.bundleDirectory,
  manifestSha256:bundle.result!.manifestSha256};
 const preview=await restore.preview('fixtureadmin',request);
 const completed=await restore.confirm('fixtureadmin',{schemaVersion:1,revision:preview.revision,digest:preview.digest,
   operationId:request.operationId});
 expect(completed.state).toBe('completed');
 expect(await f.store.lookup('neighbor')).toEqual(neighbor);
 await nativeReadResume(f);
},70000);

it.each([true,false])('requires a fresh safety point and refuses target drift on replacement (%s)',async drift=>{
 const f=await fixture(true),{request}=f;
 const path=join(f.task.cwd,'work.md');
 await writeFile(path,'changed');
 const preview=await f.open().preview('fixtureadmin',{...request,mode:'replace'});
 expect(preview.safetyCheckpoint?.jobId).toBeTruthy();
 expect(await readFile(path,'utf8')).toBe('changed');
 const confirm={schemaVersion:1,revision:preview.revision,operationId:request.operationId,digest:preview.digest};
 if(drift){
  await writeFile(path,'newer');
  await expect(f.open().confirm('fixtureadmin',confirm)).rejects.toThrow();
  expect(await readFile(path,'utf8')).toBe('newer');
 }else{
  expect((await f.open().confirm('fixtureadmin',confirm)).state).toBe('completed');
  expect(await readFile(path,'utf8')).toBe('saved');
 }
 expect(await readFile(join(f.healthy.cwd,'healthy'),'utf8')).toBe('retained');
});

it.skipIf(!rust||!process.env.PI_COFFEE_TEST_RESTIC)('takes a new encrypted replacement checkpoint through the only Rust writer',async()=>{
 const f=await fixture(true),root=join(f.root,'plugin'),key=join(f.root,'key'),disk=join(f.root,'media');
 const run=(action:string,...args:string[])=>promisify(execFile)(rust!,[action,'--root',root,...args],
  {env:{PATH:process.env.PATH,HOME:f.root}});
 await mkdir(disk,{mode:0o700});
 await run('configure','--binary',process.env.PI_COFFEE_TEST_RESTIC!,'--destination',disk);
 await run('export','--output',key);
 await run('verify','--recovery',key);
 const plugin=new BackupPlugin(rust!,root);
 await writeFile(join(f.task.cwd,'work.md'),'latest draft');
 const preview=await f.open(plugin,true).preview('fixtureadmin',{...f.request,mode:'replace'});
 expect(preview.safetyCheckpoint?.jobId).toBeTruthy();
 expect((await plugin.status(preview.safetyCheckpoint!.jobId)).verification).toBe('snapshot-read');
 expect((await f.open(plugin,true).confirm('fixtureadmin',{schemaVersion:1,operationId:f.request.operationId,
   digest:preview.digest,revision:preview.revision})).state).toBe('completed');
 expect(await readFile(join(f.task.cwd,'work.md'),'utf8')).toBe('saved');
},150000);

it.each(['unchanged','selected drift during safety','neighbor drift after preview','missing-only conflict'])(
 'replaces a single Codex task with shared JSONL indexes (%s)',async scenario=>{
 const f=await codexFixture();
 onTestFinished(()=>rm(f.root,{recursive:true,force:true}));
 const {secondCodexAccount}=await import('./codex-recovery-fixture.js');
 const {bobId,bobTask,bob}=await secondCodexAccount(f);
 const indexes=[['session_index.jsonl','id'],['history.jsonl','session_id']].map(([name,key])=>({
  path:join(f.home,name),neighbor:JSON.stringify({[key]:bobId,text:'foreign-only'})+'\n',
  selected:(text:string)=>JSON.stringify({id:'entry-id',[key]:f.id,text})+'\n'
 }));
 const write=async(text:string)=>{
  for(const {path,neighbor,selected} of indexes)await writeFile(path,neighbor+selected(text));
 };
 const account=async(scope:string)=>Buffer.from(JSON.stringify({schemaVersion:1,scope,taskAccount:scope,account:{login:scope,userId:10}}));
 const source=new BackupSource({root:join(f.root,'exports'),scopes:['alice','bob'],fence:f.fence,assertOwner:()=>{},
  account,receipt:async()=>({}),inventory:async()=>[{scope:'alice',taskId:f.task.id,engine:'codex'},{scope:'bob',taskId:bobTask.id,engine:'codex'}],
  resolve:(scope,id)=>f.adapter.resolve(scope,id),version:async()=>({version:'2.1.2',commit:'a'.repeat(40)})});
 const selection={kind:'tasks',tasks:[{scope:'alice',taskId:f.task.id}]};
 const capture=async(jobId:string)=>{
  const bundle=await source.export({schemaVersion:1,format:bundleFormat,operationId:jobId,selection});
  expect(bundle.state,JSON.stringify(bundle.error)).toBe('succeeded');
  const {bundleDirectory:materialDirectory,manifestSha256}=bundle.result!;
  const manifest=JSON.parse(await readFile(join(materialDirectory,'manifest.json'),'utf8'));
  for(const item of manifest.objects)if(item.kind==='file'){
   const bytes=await readFile(join(materialDirectory,item.path),'utf8');
   expect(bytes).not.toContain(bobId);
   expect(bytes).not.toContain('foreign-only');
  }
  return {jobId,materialDirectory,manifestSha256};
 };
 await write('saved');
 const saved=await capture(randomUUID());
 await write('online');
 const pin={extractionId:randomUUID(),snapshotId:'c'.repeat(64),assertHeld:()=>{}},safetyId=randomUUID();
 const restore=new BackupRestore({root:f.root,account,authorize:async(actor,scope)=>actor==='fixtureadmin'&&scope==='alice',
  assertOwner:()=>{},scope:async()=>({workspaces:f.store,adapter:f.adapter}),
  withExtraction:async(_material,run)=>run(pin),acquire:async()=>({...pin,extractionId:safetyId,release(){}}),
  safety:async({scope,taskId,jobId})=>{
   if(scenario==='selected drift during safety')await write('unexpected');
   return {scope,taskId,...await capture(jobId)};
  }});
 const operationId=randomUUID();
 if(scenario==='missing-only conflict'){
  // Only the history row still belongs to this session. Its id is an event id.
  await writeFile(indexes[0].path,indexes[0].neighbor);
  await promisify(execFile)('/usr/bin/python3',['-c',
   'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("DELETE FROM threads WHERE id=?",(sys.argv[2],));c.commit();c.close()',
   join(f.sql,'state_5.sqlite'),f.id]);
  await f.store.archive(f.task.id,true);
  await f.store.deleteWorkspace(f.task.id,f.task.id,()=>rm(f.rollout),true);
  await expect(restore.preview('fixtureadmin',{schemaVersion:1,operationId,selection,...saved})).rejects.toThrow('native_index_conflict');
  return;
 }
 const preview=restore.preview('fixtureadmin',{schemaVersion:1,operationId,selection,mode:'replace',...saved});
 if(scenario==='selected drift during safety'){
  await expect(preview).rejects.toThrow('replacement_safety_changed');
  return;
 }
 const {revision,digest,safetyCheckpoint}=await preview;
 expect(safetyCheckpoint?.jobId).toBeTruthy();
 const drift=scenario==='neighbor drift after preview';
 if(drift)await writeFile(indexes[0].path,indexes[0].neighbor.replace('foreign-only','foreign-edit')+indexes[0].selected('online'));
 const result=restore.confirm('fixtureadmin',{schemaVersion:1,operationId,revision,digest});
 if(drift)await expect(result).rejects.toThrow('native_index_changed');
 else expect((await result).state).toBe('completed');
 for(const {path,neighbor,selected} of indexes){
  const expected=drift&&path===indexes[0].path?neighbor.replace('foreign-only','foreign-edit'):neighbor;
  expect(await readFile(path,'utf8')).toBe(expected+selected('online')+(drift?'':selected('saved')));
 }
 expect(await bob.lookup(bobTask.id)).toEqual(bobTask);
},60000);
