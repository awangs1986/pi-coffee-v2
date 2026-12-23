// Real App Server, loopback-only Responses fixture. Run only in an isolated test account.
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {rename,readFile} from 'node:fs/promises';
import {HostServer} from '../dist/src/host/server.js';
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
let workspaces=new Workspaces(join(userRoot,'work'));
const options={cliPath,codexHome:home,env,sandbox:'read-only',approvalPolicy:'never',model:'gpt-6.2-sol',reasoningEffort:'medium'};
const createFactory=()=>new NativeAgentFactory({agentIds:releaseAgentIds,pi:new RpcPiSessionFactory({cwd:root,sessionDir:join(root,'pi')}),workspaces,
  codex:{command:cliPath,env},legacyCodex:new CodexSessionFactory({...options,cwd:root,mappingFile:join(root,'legacy.json')}),
  codexSessionOptions:id=>({...options,allowEmptyRecovery:()=>workspaces.canRecoverEmptyCodex(id),mappingFile:join(userRoot,id+'.json')})});
const factory=createFactory();


import {codexRecoveryVersion} from '../dist/src/host/codex-recovery-version.js';
import {CodexNativeRecoveryAdapter} from '../dist/src/host/codex-recovery.js';
import {CombinedNativeRecoveryAdapter} from '../dist/src/host/combined-recovery.js';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {PiNativeRecoveryAdapter} from '../dist/src/host/pi-recovery.js';
import {GroupedRecoveryAdapter} from '../dist/src/host/grouped-recovery.js';
import {BackupCoordinator,WriterAdmissionFence} from '../dist/src/host/backup.js';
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
 const fence=new WriterAdmissionFence({writerClasses:['native'],uncoveredWriters:[],probe:async()=>({known:true,active:false})});

 const sessionDir=join(userRoot,'pi-fc');await mkdir(sessionDir,{mode:0o700});
 const task=await workspaces.createChatConversation('a-pi','pi');
 const pm=SessionManager.create(task.cwd,sessionDir);pm.appendMessage({role:'user',content:'synthetic note',timestamp:1000});
 await workspaces.setNativeBinding('a-pi',{state:'bound',id:pm.getSessionId()});
 const agentDir=join(userRoot,'pi-config');await mkdir(agentDir,{mode:0o700});
 function createAdapters(){
 const common={scope,workspaces,sourceCustody:async()=>({known:true}),fence};
 const pi=new PiNativeRecoveryAdapter({...common,agentDir,sessionDir,restoreConfiguration:true});
 const codex=new CodexNativeRecoveryAdapter({...common,codexHome:home,cliVersion,restoreConfiguration:true});
 return new CombinedNativeRecoveryAdapter({workspaces,pi,codex,fence});
 }
 const combo=createAdapters();
 let both=false;
 const inventory=async()=>[ {scope,taskId:'a-pi',engine:'pi'}, ...(both?[{scope,taskId,engine:'codex'}]:[]) ];
 const grouped=new GroupedRecoveryAdapter({groupId:'personal',fence,inventory,resolve:(s,id)=>combo.resolve(s,id)});
 const coord=new BackupCoordinator({root:join(root,'checkpoints'),adapter:grouped});
 const before=await coord.capture(scope,'a-pi','pi');
 assert.equal(before.state,'protected');
 both=true;
 const mix=await coord.capture(scope,'a-pi','pi');
 assert.equal(mix.state,'protected',mix.reason);
 assert.notEqual(before.checkpointId,mix.checkpointId);
 await writeFile(join(task.cwd,'note.txt'),'pi revision 2');
 await writeFile(join((await workspaces.lookup(taskId)).cwd,'note.txt'),'codex revision 2');
 const second=await coord.capture(scope,taskId,'codex');
 assert.equal(second.state,'protected',second.reason);
 assert.equal(requests,1);
 assert.notEqual(mix.checkpointId,second.checkpointId);
 console.log('mixed group protected',cliVersion);
 const material=join(root,'relocated-point'),target=join(root,'mounted-user');
 await mkdir(material,{mode:0o700});
 const point=await coord.sealedCheckpoint(scope,taskId);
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
 const job=await repository.backup([{scope,taskId}]);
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
     cwd:kit,env:{HOME:root,PATH:'/usr/bin:/bin'},timeout:120000});
   return JSON.parse(res.stdout);
 };
 const offline=(command,...args)=>cli('backup',command,'--root',rescued,...args);
 const nativeTask=await workspaces.lookup(taskId),originalId=nativeTask.nativeBinding.id;
 // Quarantine the entire synthetic user tree. Only the encrypted repository
 // and the independent recovery kit are used to import the job.
 await rename(userRoot,join(root,'original'));
 await mkdir(userRoot,{mode:0o700});
 workspaces=new Workspaces(join(userRoot,'work'));
 // The installed Pi plugin provisions these two empty, private directories.
 for(const folder of [sessionDir,agentDir])await mkdir(folder,{mode:0o700});
 assert.ok((await offline('offline-open','--recovery',keyfile,'--destination',disk,'--binary',join(kit,'restic'))).opened);
 const catalog=await offline('offline-list');
 assert.equal(catalog.length,1);
 assert.equal(catalog[0].jobId,job.id);
 await offline('offline-import','--snapshot',catalog[0].snapshotId);
 console.log('sealed mixed job imported through offline CLI');
 const recovered=new BackupRepository({root:join(rescued,'repository-runtime'),coordinator:new BackupCoordinator({root:join(rescued,'checkpoints')})});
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
     await session.stop();
   }finally{await other.close();}
 }
 const adapter=createAdapters(),authorize=async(actor,s)=>actor==='fixtureadmin'&&s===scope;
 const restore=new RestoreCoordinator({root:join(rescued,'operations'),repository:recovered,authorize,
   scope:async()=>({workspaces,adapter})});
 const localFactory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('unexpected prompt');}};
 const token=randomUUID();
 const host=new HostServer({host:'127.0.0.1',port:0,token,requireUser:true,factory:localFactory,
   scopeForUser:()=>({workspaces,factory:localFactory}),
   backup:{personal:true,administrator:'fixtureadmin',scopes:[scope],coordinator:coord,repository:recovered,restore}});
 await host.start();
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
 } finally {await host.close();}
 assert.equal((await workspaces.lookup(taskId)).nativeBinding.id,originalId);
 assert.equal((await workspaces.lookup('a-pi')).nativeBinding.id,pm.getSessionId());
 assert.equal(await readFile(join(task.cwd,'note.txt'),'utf8'),'pi revision 2');
 assert.equal(await readFile(join(nativeTask.cwd,'note.txt'),'utf8'),'codex revision 2');
 const restoredPi=(await SessionManager.list(task.cwd,sessionDir)).find(t=>t.id===pm.getSessionId());
 assert.equal(SessionManager.open(restoredPi.path).buildSessionContext().messages[0].content,'synthetic note');
 const reopened=createFactory();
 try {
   const resumed=await reopened.create({sessionId:taskId});
   assert.deepEqual((await resumed.getHistory()).entries.map(e=>[e.kind,e.text]),history.entries.map(e=>[e.kind,e.text]));
   await resumed.stop();
   if(neighbor){
     assert.equal((await workspaces.lookup('neighbor')).nativeBinding.id,neighbor.id);
     const other=await reopened.create({sessionId:'neighbor'});
     assert.deepEqual((await other.getHistory()).entries.map(e=>[e.kind,e.text]),neighbor.messages);
     await other.stop();
   }
   assert.equal(requests,neighbor?2:1);
 }finally{await reopened.close();}
 console.log('original IDs, updated files and native histories restored; no replay; neighbor checked:',!!neighbor);
}finally{
 await factory.close();server.closeAllConnections();server.close();
 await rm(root,{recursive:true,force:true});
}
