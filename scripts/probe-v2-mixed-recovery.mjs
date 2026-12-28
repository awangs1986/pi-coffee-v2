// Real App Server, loopback-only Responses fixture. Run only in an isolated test account.
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {rename,readFile,readdir} from 'node:fs/promises';
import {HostServer} from '../dist/src/host/server.js';
import {WebServer} from '../dist/src/web/server.js';
import {GiteaAuth} from '../dist/src/web/auth.js';
import {relocateColdCheckpoint} from '../dist/src/host/cold-enrollment-mapping.js';
import {RestoreCoordinator} from '../dist/src/host/restore.js';
import {BackupRepository} from '../dist/src/host/backup-repository.js';
import {until} from '../test/fixtures/v2-work.mjs';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {NativeAgentFactory} from '../dist/src/host/native/agent-factory.js';
import {discoverAgents} from '../dist/src/host/agent-registry.js';
import {releaseAgentIds} from '../dist/plugin/agents/builtins.js';
await discoverAgents(releaseAgentIds);
import {CodexSessionFactory} from '../dist/plugin/runtime/codex/codex-adapter.js';
import {RpcPiSessionFactory} from '../dist/plugin/runtime/pi/pi-adapter.js';
import {Workspaces} from '../dist/src/host/workspaces.js';
import {PersonalBackup} from '../dist/src/host/personal-backup.js';
import {treeDigest} from '../dist/src/host/restore-files.js';
import {readRestoreConflict,restoreConflict} from '../dist/src/host/restore-conflict.js';

const cliPath=resolve(process.argv[2]),root=await mkdtemp(join(tmpdir(),'v2-codex-'));
const userRoot=join(root,'user');
await mkdir(userRoot,{mode:0o700});
const home=join(userRoot,'home');
await mkdir(home,{mode:0o700}); // Match the real Host regardless of the operator's shell umask.
let requests=0;
const server=createServer(async(req,res)=>{
  if(!req.url.endsWith('/responses')){res.writeHead(404).end();return;}
  for await(const chunk of req)void chunk;
  requests++;
  if(requests>5){res.writeHead(400).end();return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const item={type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'COFFEE_LOCAL_OK',annotations:[]}]};
  const response={id:'resp_1',object:'response',status:'completed',output:[item],usage:{input_tokens:20,output_tokens:3,total_tokens:23}};
  for(const event of [
    {type:'response.created',response:{...response,status:'in_progress',output:[]}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
    {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'COFFEE_LOCAL_OK'},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response}
  ])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
  res.end();
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const configure=()=>writeFile(join(home,'config.toml'),`model = "gpt-6.2-sol"
model_provider = "fixture"
check_for_update_on_startup = false
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`);
await configure();
const env={HOME:home,CODEX_HOME:home,CODEX_SQLITE_HOME:home};
const taskRoot=join(userRoot,'tasks');
let workspaces=new Workspaces(join(userRoot,'work'),{taskRoot});
// The CLI wrapper can exit before its writer descendants. Keep custody outside
// both source trees so moving the synthetic account cannot reset writer proof.
const origin=await PersonalBackup.open(join(root,'origin-backup'));
let {custody,fence}=origin;
async function writersSettled(stage){
 const before=(await custody.state()).state;
 // A quiescent receipt is durably written just before the supervisor releases
 // its lock. Poll only that read barrier, never the restore operation.
 await until(async()=>{
   const {state}=await custody.state();
   if(state!=='quiescent')return state;
   let cut;
   try{cut=await fence.lease();cut.assertValid();return 'released';}
   catch(error){if(error.code==='writers_active')return 'active';throw error;}
   finally{cut?.release();}
 },state=>state==='released',stage+' writer release');
 const files=await readdir(home);
 console.log(JSON.stringify({stage,before,after:'quiescent',
   wal:files.filter(file=>file.endsWith('.sqlite-wal')).length,
   shm:files.filter(file=>file.endsWith('.sqlite-shm')).length}));
}
const options={cliPath,codexHome:home,env,sandbox:'read-only',approvalPolicy:'never',model:'gpt-6.2-sol',reasoningEffort:'medium'};
const createFactory=(piRoot=join(root,'pi'),piCwd=root)=>new NativeAgentFactory({agentIds:releaseAgentIds,commandCustody:custody,writerFence:fence,
  pi:new RpcPiSessionFactory({cwd:piCwd,sessionDir:piRoot,nativeCustody:custody,writerFence:fence}),workspaces,
  codex:{command:cliPath,env},legacyCodex:new CodexSessionFactory({...options,cwd:root,nativeCustody:custody,mappingFile:join(root,'legacy.json')}),
  codexSessionOptions:id=>({...options,allowEmptyRecovery:()=>workspaces.canRecoverEmptyCodex(id),mappingFile:join(userRoot,id+'.json')})});
const factory=createFactory();


import {codexRecoveryVersion} from '../dist/src/host/codex-recovery-version.js';
import {CodexNativeRecoveryAdapter} from '../dist/src/host/codex-recovery.js';
import {CombinedNativeRecoveryAdapter} from '../dist/src/host/combined-recovery.js';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {PiNativeRecoveryAdapter} from '../dist/src/host/pi-recovery.js';
import {GroupedRecoveryAdapter} from '../dist/src/host/grouped-recovery.js';
import {BackupCoordinator} from '../dist/src/host/backup.js';
const scope='alice',taskId='fc-codex-backup';
try {
 const e=await factory.engineAvailability('codex',true);
 const cliVersion=await codexRecoveryVersion(cliPath);
 assert.equal(cliVersion,'0.177.3');
 assert.equal(e.status,'ready');
 await workspaces.createChatConversation(taskId,'codex');
 const session=await factory.create({sessionId:taskId});
 const result=await session.prompt('Reply with COFFEE_LOCAL_OK');
 await until(()=>session.getState(),s=>requests===1&&!s.isStreaming,'settled');
 const history=await session.getHistory();
 assert.ok(result.nativeRunId);
 assert.equal(history.entries.filter(e=>e.kind==='assistant').length,1);
 await session.stop();await factory.close();
 await writersSettled('source');

 const sessionDir=join(userRoot,'pi-fc');await mkdir(sessionDir,{mode:0o700});
 const task=await workspaces.createChatConversation('a-pi','pi');
 const pm=SessionManager.create(task.cwd,sessionDir);pm.appendMessage({role:'user',content:'synthetic note',timestamp:1000});
 pm.appendMessage({role:'user',content:'synthetic follow-up',timestamp:2000});
 const piHistory=pm.buildSessionContext().messages.map(message=>[message.role,message.content]);
 assert.equal(piHistory.length,2);
 await workspaces.setNativeBinding('a-pi',{state:'bound',id:pm.getSessionId()});
 const agentDir=join(userRoot,'pi-config');await mkdir(agentDir,{mode:0o700});
 const sourceWork=workspaces.root;
 origin.registerSources(scope,async()=>[sourceWork,taskRoot,home,sessionDir,agentDir]);
 function createAdapters(personal){
 const common={scope,workspaces,sourceCustody:()=>personal.sourceProof(),fence};
 const pi=new PiNativeRecoveryAdapter({...common,agentDir,sessionDir,restoreConfiguration:true});
 const codex=new CodexNativeRecoveryAdapter({...common,codexHome:home,cliVersion,restoreConfiguration:true});
 return new CombinedNativeRecoveryAdapter({workspaces,pi,codex,fence});
 }
 const combo=createAdapters(origin);
 let both=false;
 const inventory=async()=>[ {scope,taskId:'a-pi',engine:'pi'}, ...(both?[{scope,taskId,engine:'codex'}]:[]) ];
 const grouped=new GroupedRecoveryAdapter({groupId:'personal',fence,inventory,resolve:(s,id)=>combo.resolve(s,id)});
 const coord=new BackupCoordinator({root:join(root,'checkpoints'),adapter:grouped});
 const before=await coord.capture(scope,'a-pi','pi');
 assert.equal(before.state,'protected');
 both=true;
 await origin.uncoordinatedWriter();
 const marker=join(origin.root,'unmanaged-writer-seen');
 const warning=await treeDigest(marker);
 const blocked=await coord.capture(scope,'a-pi','pi');
 assert.equal(blocked.state,'unavailable');
 assert.equal(blocked.checkpointId,before.checkpointId);
 assert.equal((await origin.sourceProof()).known,false);
 // The probe owns this entire synthetic source and there is no scheduler.
 // Both native clients have stopped before the isolated operator decision.
 const qualification=await origin.requalify(async()=>{
   assert.equal(requests,1);
   assert.equal((await custody.state()).state,'quiescent');
   assert.equal(await treeDigest(marker),warning);
   return true;
 });
 assert.ok(qualification.known && qualification.requalifiedAt);
 const mix=await coord.capture(scope,'a-pi','pi');
 assert.equal(mix.state,'protected',mix.reason);
 assert.notEqual(before.checkpointId,mix.checkpointId);
 await writeFile(join(task.cwd,'note.txt'),'pi revision 2');
 await writeFile(join((await workspaces.lookup(taskId)).cwd,'note.txt'),'codex revision 2');
 const attachments=new Map();
 for(const id of ['a-pi',taskId]){
   const input=join(await workspaces.inboxDirectory(id),'attachment.bin');
   await writeFile(input,Buffer.from(randomUUID()),{mode:0o600,flag:'wx'});
   const workspace=(await workspaces.lookup(id)).cwd;
   attachments.set(id,{input,digest:await treeDigest(input),workspace,tree:await treeDigest(workspace)});
 }
 const second=await coord.capture(scope,taskId,'codex');
 assert.equal(second.state,'protected',second.reason);
 assert.equal(requests,1);
 assert.notEqual(mix.checkpointId,second.checkpointId);
 console.log('mixed group protected',cliVersion);
 const material=join(root,'relocated-point'),target=join(root,'mounted-user');
 await mkdir(material,{mode:0o700});
 const point=await coord.sealedCheckpoint(scope,taskId);
 assert.equal(point.manifest.checkpointId,second.checkpointId);
 assert.ok(Date.parse(point.manifest.captureAt)>=qualification.requalifiedAt);
 assert.equal(await treeDigest(marker),warning);
 const relocated=await relocateColdCheckpoint(point,point.manifest.members.map(({scope,taskId})=>({
   scope,taskId,roots:[{from:userRoot,to:target}]})),material);
 assert.ok(relocated.rewrites.some(r=>r.field==='session_meta.runtime_workspace_roots'&&r.to.startsWith(target+'/')));
 console.log('mixed checkpoint remapped to new private roots');
 const disk=join(root,'disk'),kit=join(root,'relocated'),rescued=join(root,'rescued');
 await mkdir(disk,{mode:0o700});
 const repository=new BackupRepository({root:join(root,'repository'),coordinator:coord});
 const restic=process.env.PI_COFFEE_TEST_RESTIC;
 assert.ok(restic,'Set PI_COFFEE_TEST_RESTIC to the pinned binary');
 await repository.configure({destination:disk,binary:restic});
 const key=await repository.exportRecoveryPackage(),keyfile=join(root,'offline-key');
 await repository.verifyRecoveryPackage(key);
 await writeFile(keyfile,key,{mode:0o600});
 const job=await repository.backup([{scope,taskId,expectedCheckpointId:second.checkpointId}]);
 assert.equal(job.state,'succeeded');
 assert.equal(job.verification,'repository-read');
 const run=promisify(execFile);
 // The metadata store is versioned by PRAGMA, not by SQLx. A future layout
 // must not advance either member's recovery point.
 const metadata=join(home,'turn_metadata_1.sqlite');
 await run('/usr/bin/python3',['-c','import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute("PRAGMA user_version=4097"); db.close()',metadata]);
 const refused=await coord.capture(scope,'a-pi','pi');
 assert.equal(refused.state,'unavailable');
 assert.equal(refused.checkpointId,second.checkpointId);
 assert.match(refused.reason,/schema/i);
 await rename(metadata,join(root,'detached-metadata.sqlite'));
 const partial=await coord.capture(scope,taskId,'codex');
 assert.equal(partial.state,'unavailable','omitting a required turn store loses metadata');
 assert.equal(partial.checkpointId,second.checkpointId);
 console.log('unknown or missing metadata keeps the previous point');
 await run(process.execPath,['scripts/package-recovery.mjs','--restic',restic,'--output',kit]);
 const cli=async(name,...args)=>{
   const res=await run(process.execPath,[join(kit,'src',name+'-cli.js'),...args],{
     cwd:kit,env:{HOME:root,PATH:'/usr/bin:/bin'},timeout:120000}).catch(error=>{
       // execFile exceptions contain argv, absolute paths and the entire stderr.
       const detail=name==='restore'&&readRestoreConflict(args[0],error.stderr);
       throw Error(detail?'recovery '+detail.stage+': '+detail.code:'isolated '+name+' CLI failed');
     });
   return JSON.parse(res.stdout);
 };
 const offline=(command,...args)=>cli('backup',command,'--root',rescued,...args);
 const nativeTask=await workspaces.lookup(taskId),originalId=nativeTask.nativeBinding.id;
 // Quarantine the entire synthetic user tree. Only the encrypted repository
 // and the independent recovery kit are used to import the job.
 await rename(userRoot,join(root,'original'));
 await mkdir(userRoot,{mode:0o700});
 await mkdir(taskRoot,{mode:0o700});
 workspaces=new Workspaces(join(userRoot,'work'),{taskRoot});
 // The destination has independent custody and cannot inherit source approval.
 const destination=await PersonalBackup.open(join(root,'destination-backup'));
 ({custody,fence}=destination);
 // The installed Pi plugin provisions these two empty, private directories.
 for(const folder of [sessionDir,agentDir])await mkdir(folder,{mode:0o700});
 assert.ok((await offline('offline-open','--recovery',keyfile,'--destination',disk,'--binary',join(kit,'restic'))).opened);
 const catalog=await offline('offline-list');
 assert.equal(catalog.length,1);
 assert.equal(catalog[0].jobId,job.id);
 await offline('offline-import','--snapshot',catalog[0].snapshotId);
 console.log('sealed mixed job imported through offline CLI');
 const recovered=new BackupRepository({root:join(rescued,'repository-runtime'),coordinator:new BackupCoordinator({root:join(rescued,'checkpoints')})});
 assert.equal((await workspaces.list()).conversations.length,0);
 let neighbor;
 if(process.argv.includes('--neighbor')){
   // A different healthy task has already begun using the replacement disk.
   // Its SQLite rowids can overlap with those assigned on the original disk.
   await mkdir(home,{mode:0o700});
   await configure();
   await workspaces.createChatConversation('neighbor','codex');
   const other=createFactory();
   try{
     const session=await other.create({sessionId:'neighbor'});
     await session.prompt('healthy neighbor');
     await until(()=>session.getState(),s=>requests===2&&!s.isStreaming,'neighbor settled');
     neighbor={id:(await workspaces.lookup('neighbor')).nativeBinding.id,
       messages:(await session.getHistory()).entries.map(e=>[e.kind,e.text])};
     await assert.rejects(fence.lease(),{code:'writers_active'});
     await session.stop();
   }finally{await other.close();}
   await writersSettled('neighbor');
   const otherTask=await workspaces.lookup('neighbor');
   await writeFile(join(otherTask.cwd,'neighbor.txt'),randomUUID(),{mode:0o600,flag:'wx'});
   neighbor.workspace=await treeDigest(otherTask.cwd);
 }
 const requestBaseline=requests;
 assert.equal(requestBaseline,neighbor?2:1);
 const adapter=createAdapters(destination),authorize=async(actor,s)=>actor==='fixtureadmin'&&s===scope;
 const restore=new RestoreCoordinator({root:join(rescued,'operations'),repository:recovered,authorize,
   scope:async()=>({workspaces,adapter})});
 // Keep the exact first failure for diagnosis without printing error text,
 // native rows or retrying an operation whose outcome might be unknown.
 for(const method of ['request','operate']){
   const invoke=restore[method].bind(restore);
   restore[method]=async(...args)=>{
     try{return await invoke(...args);}
     catch(error){
       const stage=method==='request'?'request':args[2].action==='plan'?'plan':'confirm';
       const frames=String(error.stack).match(/\b(?:codex-restore|codex-recovery|restore|backup-repository|grouped-recovery)\.js:\d+:\d+/g);
       console.error(JSON.stringify({stage,code:restoreConflict(error.code,stage).code,frames:frames?.slice(0,6)}));
       throw error;
     }
   };
 }
 // Use the real native readers against the restored locations. Rendering must
 // not create a new native session or issue a provider request.
 let readers;
 const localFactory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('unexpected prompt');},
   readHistory:async id=>{assert.ok(readers);return readers.readHistory(id);}};
 const token=randomUUID();
 const host=new HostServer({host:'127.0.0.1',port:0,token,requireUser:true,factory:localFactory,
   scopeForUser:user=>{assert.equal(user,scope);return {workspaces,factory:localFactory};},
   backup:{personal:true,administrator:'fixtureadmin',scopes:[scope],coordinator:coord,repository:recovered,restore}});
 await host.start();
 const code=randomUUID(),access=randomUUID(),webOrigin='http://recovery.test';
 let exchanged=false;
 const auth=new GiteaAuth({giteaUrl:'http://gitea.test',publicUrl:webOrigin,allowedUsers:[scope],
   clientId:'fixture',clientSecret:randomUUID(),fetch:async(url,options)=>{
     if(String(url).endsWith('/access_token')){
       assert.ok(!exchanged&&JSON.parse(options.body).code===code);
       exchanged=true;
       return Response.json({access_token:access});
     }
     assert.ok(exchanged&&String(url).endsWith('/api/v1/user')&&
       new Headers(options.headers).get('authorization')==='token '+access);
     return Response.json({login:scope});
   }});
 const web=new WebServer({port:0,host:'127.0.0.1',hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',
   hostToken:token,auth});
 try {
   const profile=join(root,'profile');
   await writeFile(profile,JSON.stringify({schema:3,scope,token,endpoint:'http://127.0.0.1:'+host.address().port}),{mode:0o600});
   for(const id of [taskId,'a-pi']){
     const preview=await cli('restore','preview','--profile',profile,'--task',id,'--job',job.id);
     assert.ok(preview.digest,preview.failure??preview.state);
     const published=await cli('restore','confirm','--profile',profile,'--id',preview.id,
       '--revision',String(preview.revision),'--digest',preview.digest);
     assert.equal(published.state,'completed',published.failure);
   }
   readers=createFactory(sessionDir,task.cwd);
   await web.start();
   const base='http://127.0.0.1:'+web.address().port;
   const page=id=>base+'/api/conversations/'+encodeURIComponent(id)+'/page';
   assert.equal((await fetch(page(taskId),{headers:{'x-pi-coffee-user':scope}})).status,401);
   const start=await fetch(base+'/auth/login',{redirect:'manual'});
   assert.equal(start.status,302);
   const state=new URL(start.headers.get('location')).searchParams.get('state');
   assert.ok(state);
   const callback=await fetch(base+'/auth/callback?'+new URLSearchParams({state,code}),
     {redirect:'manual',headers:{cookie:start.headers.get('set-cookie').split(';')[0]}});
   assert.equal(callback.status,303);
   const headers={cookie:callback.headers.getSetCookie().find(h=>h.startsWith('pi_coffee_session=')).split(';')[0],origin:webOrigin};
   const account=await fetch(base+'/auth/me',{headers});
   assert.equal(account.status,200);
   assert.equal((await account.json()).user,scope);
   const response=await fetch(base+'/api/workspace',{headers});
   assert.equal(response.status,200);
   const visible=(await response.json()).conversations.map(task=>task.id).sort();
   assert.deepEqual(visible,['a-pi',taskId,...(neighbor?['neighbor']:[])].sort());
   const messages=entries=>entries.filter(([kind])=>kind==='user'||kind==='assistant');
   const expectedPages=[['a-pi',piHistory],[taskId,history.entries.map(e=>[e.kind,e.text])]];
   if(neighbor)expectedPages.push(['neighbor',neighbor.messages]);
   for(const [id,entries] of expectedPages){
     const expected=messages(entries);
     assert.ok(expected.length>0);
     // The first read starts the cold index audit. Keep plaintext out of a
     // timeout or assertion failure, even for a synthetic conversation.
     await until(async()=>{
       const result=await fetch(page(id),{headers});
       assert.equal(result.status,200);
       const body=await result.json();
       assert.equal(body.conversationId,id);
       if(body.sourceFreshness!=='current')return false;
       const actual=messages(body.entries.map(e=>[e.kind,e.text]));
       return actual.length===expected.length&&actual.every(([kind,text],i)=>
         kind===expected[i][0]&&text===expected[i][1]);
     },Boolean,'authenticated restored timeline');
   }
   assert.equal(requests,requestBaseline);
 } finally {await web.close();await host.close();await readers?.close();}
 for(const [id,expected] of attachments){
   const restored=await workspaces.lookup(id);
   assert.equal(restored.cwd,expected.workspace);
   assert.equal(join(restored.taskRoot,'attachments','attachment.bin'),expected.input);
   assert.equal(await treeDigest(expected.input),expected.digest);
   assert.equal(await treeDigest(restored.cwd),expected.tree);
 }
 assert.equal((await workspaces.lookup(taskId)).nativeBinding.id,originalId);
 assert.equal((await workspaces.lookup('a-pi')).nativeBinding.id,pm.getSessionId());
 assert.equal(await readFile(join(task.cwd,'note.txt'),'utf8'),'pi revision 2');
 assert.equal(await readFile(join(nativeTask.cwd,'note.txt'),'utf8'),'codex revision 2');
 const restoredPi=(await SessionManager.list(task.cwd,sessionDir)).find(t=>t.id===pm.getSessionId());
 assert.deepEqual(SessionManager.open(restoredPi.path).buildSessionContext().messages.map(message=>[message.role,message.content]),piHistory);
 const reopened=createFactory();
 try {
   const resumed=await reopened.create({sessionId:taskId});
   assert.deepEqual((await resumed.getHistory()).entries.map(e=>[e.kind,e.text]),history.entries.map(e=>[e.kind,e.text]));
   await resumed.stop();
   if(neighbor){
     assert.equal((await workspaces.lookup('neighbor')).nativeBinding.id,neighbor.id);
     assert.equal(await treeDigest((await workspaces.lookup('neighbor')).cwd),neighbor.workspace);
     const other=await reopened.create({sessionId:'neighbor'});
     assert.deepEqual((await other.getHistory()).entries.map(e=>[e.kind,e.text]),neighbor.messages);
     await other.stop();
   }
   assert.equal(requests,requestBaseline);
 }finally{await reopened.close();}
 console.log(JSON.stringify({stage:'personal-recovery',target:neighbor?'with-neighbor':'empty',
   sourceRequalified:true,warningRetained:true,repositoryRead:true,originalBindings:2,workspaceTrees:2,authenticatedTimelines:neighbor?3:2,
   attachments:attachments.size,piMessages:piHistory.length,codexEntries:history.entries.length,
   requests,additionalRequestsDuringRecovery:requests-requestBaseline,neighborPreserved:neighbor?true:null}));
}finally{
 await factory.close();server.closeAllConnections();server.close();
 await rm(root,{recursive:true,force:true});
}
