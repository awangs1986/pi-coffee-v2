import {it,expect,onTestFinished} from 'vitest';
import {join} from 'node:path';
import {mkdir,rename,readFile,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {giteaBackupFixture} from './gitea-backup-fixture.js';
import {codexFixture,nativeReadResume} from './codex-recovery-fixture.js';
import {localProvider} from './fixtures/v2-provider.mjs';
import {BackupPlugin} from '../src/host/backup-plugin.js';
import {BackupRestore} from '../src/host/backup-restore.js';
import {BackupSource,bundleFormat} from '../src/host/backup-source.js';
import {CodexNativeRecoveryAdapter} from '../src/host/codex-recovery.js';
import {PiNativeRecoveryAdapter} from '../src/host/pi-recovery.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {Workspaces} from '../src/host/workspaces.js';
import {sha} from '../src/host/restore-files.js';

const rust=process.env.PI_COFFEE_TEST_SITE_BACKUP, restic=process.env.PI_COFFEE_TEST_RESTIC;
it.skipIf(!rust||!restic||!process.env.PI_COFFEE_TEST_GITEA||!process.env.PI_COFFEE_TEST_CODEX_ROOT)(
 'rebuilds the two-account site from one offline key, independently confirms Gitea and continues both native sessions',async()=>{
 const g=await giteaBackupFixture();
 onTestFinished(()=>g.close());
 const f=await codexFixture({personalConfiguration:true});
 const {root,fence}=f;
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const users=[await g.api('user'),await g.api('users/second')];
 const scopes=users.map(u=>'gitea-'+u.id);
 await g.api('user/repos',{name:'restored',private:true,auto_init:true});
 const issue=await g.api('repos/owner/restored/issues',{title:'offline'});
 const form=new FormData();
 form.set('attachment',new Blob(['attachment from before recovery']),'report.txt');
 const url='http://127.0.0.1:'+g.port;
 const credentials=(name:string)=>({authorization:'Basic '+Buffer.from(name+':Synthetic-fixture-password-123!').toString('base64')});
 const upload=await fetch(url+'/api/v1/repos/owner/restored/issues/'+issue.number+'/assets',
   {method:'POST',headers:credentials('owner'),body:form});
 expect(upload.status).toBe(201);
 const attachment=await upload.json();
 const oauth=await g.api('user/applications/oauth2',{name:'recovery',redirect_uris:['http://127.0.0.1:9/auth/callback'],confidential_client:true});
 const config=join(g.work,'custom','conf','coffee.json');
 await writeFile(config,JSON.stringify({oauth:oauth.client_id,bindings:users.map(({id,login},i)=>({
  schemaVersion:1,scope:scopes[i],taskAccount:i?'bob':'alice',account:{userId:id,login},
 }))}),{mode:0o600});
 const account=async(scope:string)=>{
  const entry=JSON.parse(await readFile(config,'utf8')).bindings.find((b:any)=>b.scope===scope);
  if(!entry)throw Error('unknown binding');
  return Buffer.from(JSON.stringify(entry));
 };
 const sessionDir=join(root,'pi-sessions'),agentDir=join(root,'pi-agent');
 for(const path of [sessionDir,agentDir])await mkdir(path,{mode:0o700});
 const piRoot=join(root,'bob','projects'),piStore=new Workspaces(piRoot);
 await piStore.createChatConversation('parent');
 const parent=(await piStore.lookup('parent'))!;
 await writeFile(join(parent.cwd,'draft.md'),'forked workspace');
 await piStore.beginFork('parent','fork','handoff','Fork',{});
 await piStore.copyForkWorkspace('fork',{entries:[],leafId:null});
 await piStore.finishFork('fork');
 const piTask=(await piStore.lookup('fork'))!;
 let forkSession='';
 for(const c of [parent,piTask]){
  const session=SessionManager.create(c.cwd,sessionDir,{id:c.id});
  session.appendMessage({role:'user',content:'original '+c.id,timestamp:1});
  if(c.id===piTask.id)forkSession=session.getSessionFile()!;
 }
 for(const name of ['attachments','images']){
  const folder=join(piTask.cwd,name);
  await mkdir(folder,{recursive:true});await writeFile(join(folder,'result.png'),'synthetic '+name);
 }
 const piFor=(workspaces:Workspaces)=>new PiNativeRecoveryAdapter({scope:scopes[1],workspaces,sessionDir,agentDir,
   restoreConfiguration:true,fence,sourceCustody:async()=>({known:true})});
 const codexFor=(workspaces:Workspaces)=>new CodexNativeRecoveryAdapter({...f.adapter.options,workspaces,scope:scopes[0]});
 const pi=piFor(piStore),codex=codexFor(f.store);
 const source=new BackupSource({root:join(root,'exports'),scopes,fence,assertOwner:()=>{},account,
  version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),receipt:async()=>({}),
  inventory:async()=>[{scope:scopes[0],taskId:f.task.id,engine:'codex'},...['parent','fork'].map(taskId=>({scope:scopes[1],taskId,engine:'pi' as const}))],
  resolve:(scope,id)=>(scope===scopes[0]?codex:pi).resolve(scope,id)});
 const jobId=randomUUID();
 const sealed=await source.export({schemaVersion:1,operationId:jobId,format:bundleFormat,selection:{kind:'all'}});
 expect(sealed.state,sealed.error?.code).toBe('succeeded');
 const profile=join(root,'approved.json'),policy=join(root,'policy.json'),key=join(root,'emergency'),disk=join(root,'disk');
 await writeFile(profile,JSON.stringify({schema:1,binary:g.binary,version:'1.27.3',url:url+'/',workPath:g.work,appIni:g.config,
  roots:{gitea:g.work},allowServicePause:true,
  coffee:{configurationFiles:[g.config,config],bindings:users.map((u,i)=>({accountId:String(u.id),scope:scopes[i],projects:i?piRoot:f.store.root}))},
  checkStopped:['/usr/bin/python3',g.control,'check'],start:['/usr/bin/python3',g.control,'start'],stop:['/usr/bin/python3',g.control,'stop']}),{mode:0o600});
 await writeFile(policy,JSON.stringify({schema:1,enabled:false,revision:'original',scopes,giteaProfile:profile}),{mode:0o600});
 await mkdir(disk,{mode:0o700});
 let runtime=join(root,'writer');
 const run=async(command:string,...args:string[])=>{
  const options=command==='verify-offline'?[]:['--root',runtime];
  const result=await promisify(execFile)(rust!,[command,...options,...args],{env:{PATH:process.env.PATH,HOME:root}});
  return JSON.parse(result.stdout);
 };
 await run('configure','--binary',restic!,'--destination',disk);
 await run('export','--output',key);await run('verify','--recovery',key);
 await run('schedule-configure','--policy',policy);
 const backup=await run('run','--bundle',sealed.result!.bundleDirectory,'--operation-id',jobId,'--manual-all','true');
 expect(backup).toMatchObject({state:'succeeded',serviceCovered:true,verification:'snapshot-read'});
 // Preserve the original isolated directories. No previous writer, model or
 // runtime is consulted when opening the blank recovery directory.
 await g.run('stop');
 for(const path of [g.work,join(root,'alice'),join(root,'bob'),f.home,f.sql,sessionDir,agentDir,runtime]){
  await rename(path,path+'-offline-original');
 }
 for(const path of [sessionDir,agentDir,f.home])await mkdir(path,{mode:0o700});
 runtime=join(root,'cold');
 const open=['--binary',restic!,'--destination',disk,'--recovery',key];
 expect((await run('verify-offline',...open)).verification).toBe('repository-read');
 await run('offline-open',...open);
 expect(await run('offline-list')).toHaveLength(2);
 for(const snap of [backup.snapshotId,backup.gitea.snapshotId])await run('offline-import','--snapshot',snap);
 const extractionId=randomUUID(),materialDirectory=join(root,'extracted');
 await mkdir(materialDirectory,{mode:0o700});
 const extracted=await run('offline-extract','--job',jobId,'--output',materialDirectory,'--operation-id',extractionId);
 expect(extracted).toMatchObject({state:'succeeded',manifestSha256:sealed.result!.manifestSha256,snapshotId:backup.snapshotId});
 const service=await run('gitea-preview','--profile',profile,'--job',backup.gitea.operationId);
 expect(service.state).toBe('staged');
 const operationId=service.id;
 const serviceResult=await run('gitea-confirm','--profile',profile,'--id',operationId,'--digest',service.digest);
 expect(serviceResult).toMatchObject({state:'completed',serviceState:'healthy',publicationComplete:true});
 await g.ready();
 for(const user of users){
  const login=await fetch(url+'/api/v1/user',{headers:credentials(user.login)});
  expect(login.status).toBe(200);
  expect(await login.json()).toMatchObject({id:user.id,login:user.login});
 }
 expect((await g.api('repos/owner/restored')).name).toBe('restored');
 expect((await g.api('user/applications/oauth2')).some((item:any)=>item.client_id===oauth.client_id)).toBe(true);
 expect(JSON.parse(await readFile(config,'utf8')).oauth).toBe(oauth.client_id);
 const restoredFile=await fetch(attachment.browser_download_url,{headers:credentials('owner')});
 expect(await restoredFile.text()).toBe('attachment from before recovery');

 const plugin=new BackupPlugin(rust!,runtime);
 const recoveredPi=new Workspaces(piRoot),recoveredCodex=new Workspaces(f.store.root);
 const openRestore=()=>new BackupRestore({root:join(root,'restore'),account,assertOwner:()=>{},
  authorize:async(actor,scope)=>actor==='fixtureadmin'&&scopes.includes(scope),
  scope:async scope=>scope===scopes[0]?{workspaces:recoveredCodex,adapter:codexFor(recoveredCodex)}:
    {workspaces:recoveredPi,adapter:piFor(recoveredPi)},
  site:{scopes,service:id=>plugin.servicePlan(id,profile)},withExtraction:plugin.withExtraction.bind(plugin)});
 const input={schemaVersion:1,operationId,jobId,materialDirectory,manifestSha256:sealed.result!.manifestSha256,selection:{kind:'all'}};
 const preview=await openRestore().preview('fixtureadmin',input);
 expect(preview.state).toBe('staged');
 const confirm={schemaVersion:1,operationId,revision:preview.revision,digest:preview.digest};
 const completed=await openRestore().confirm('fixtureadmin',confirm);
 expect(completed,JSON.stringify(completed)).toMatchObject({state:'completed',service:{state:'completed',jobId:backup.gitea.operationId}});
 expect(await openRestore().status('fixtureadmin',operationId)).toEqual(completed);
 expect((await recoveredCodex.lookup(f.task.id))?.nativeBinding?.id).toBe(f.id);
 expect((await recoveredPi.lookup('fork'))?.fork).toMatchObject({sourceId:'parent',status:'completed'});
 expect(await readFile(join(piTask.cwd,'draft.md'),'utf8')).toBe('forked workspace');
 for(const name of ['attachments','images'])expect(await readFile(join(piTask.cwd,name,'result.png'),'utf8')).toBe('synthetic '+name);
 await run('offline-extract','--job',jobId,'--release',extractionId);
 expect(await openRestore().confirm('fixtureadmin',confirm)).toEqual(completed);
 console.info('site publication',operationId,jobId,backup.gitea.operationId,sha(JSON.stringify(completed)));

 const calls:{engine:string}[]=[],provider=createServer(localProvider(calls));
 provider.listen(0,'127.0.0.1');await once(provider,'listening');
 onTestFinished(()=>{provider.closeAllConnections();provider.close();});
 const endpoint='http://127.0.0.1:'+(provider.address() as {port:number}).port+'/v1';
 await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:endpoint,
  api:'openai-completions',apiKey:'synthetic',models:[{id:'fixture',name:'fixture',reasoning:false,
   input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
 const factory=new RpcPiSessionFactory({cwd:piTask.cwd,agentDir,sessionDir,model:'fixture',provider:'fixture',
  env:{HOME:root,PI_OFFLINE:'1'},args:['--offline','--no-skills','--no-extensions']});
 const session=await factory.create({sessionId:'fork',requireExisting:true});
 try{
  let settled=0;
  const off=session.onEvent((event:any)=>{if(event.type==='agent_settled')settled++;});
  try{await session.prompt('continued Pi');await expect.poll(()=>settled,{timeout:20000}).toBe(1);}finally{off();}
 }finally{await session.stop();}
 const reopened=SessionManager.open(forkSession);
 expect(reopened.getSessionId()).toBe('fork');
 for(const text of ['original fork','continued Pi','V2-34 pi'])expect(JSON.stringify(reopened.buildSessionContext())).toContain(text);
 await nativeReadResume(f,{prompt:'continued Codex',url:endpoint});
 expect(calls.map(row=>row.engine)).toEqual(['pi','codex']);
},220000);
