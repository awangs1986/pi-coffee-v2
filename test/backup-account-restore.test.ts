import {once} from 'node:events';
import {createServer} from 'node:http';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {localProvider} from './fixtures/v2-provider.mjs';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {expect,it,onTestFinished,vi} from 'vitest';
import {BackupSource,bundleFormat} from '../src/host/backup-source.js';
import {BackupRestore} from '../src/host/backup-restore.js';
import {CombinedNativeRecoveryAdapter} from '../src/host/combined-recovery.js';
import {PiNativeRecoveryAdapter} from '../src/host/pi-recovery.js';
import {Workspaces} from '../src/host/workspaces.js';
import {codexFixture,nativeReadResume} from './codex-recovery-fixture.js';

async function fixture(){
 const f=await codexFixture();
 onTestFinished(()=>rm(f.root,{recursive:true,force:true}));
 const piHome=join(f.root,'pi-native'),agentDir=join(f.root,'pi-agent');
 for(const dir of [piHome,agentDir])await mkdir(dir,{mode:0o700});
 const other=new Workspaces(join(f.root,'bob','projects')),empty=new Workspaces(join(f.root,'empty','projects'));
 await other.createChatConversation('pi-task');
 const bob=await other.lookup('pi-task');
 await f.store.createChatConversation('pi-task','pi');
 await f.store.createChatConversation('healthy','pi');
 const piTask=(await f.store.lookup('pi-task'))!,healthy=(await f.store.lookup('healthy'))!;
 const native=SessionManager.create(piTask.cwd,piHome,{id:piTask.id});
 native.appendMessage({role:'user',content:'original Pi',timestamp:1});
 const kept=SessionManager.create(healthy.cwd,piHome,{id:healthy.id});
 kept.appendMessage({role:'user',content:'preserved',timestamp:1});
 await writeFile(join(piTask.cwd,'draft'),'Pi draft');
 await writeFile(join(f.task.cwd,'draft'),'Codex draft');
 await writeFile(join(healthy.cwd,'draft'),'before');
 const pi=new PiNativeRecoveryAdapter({scope:'alice',workspaces:f.store,sessionDir:piHome,agentDir,fence:f.fence,
  sourceCustody:async()=>({known:true})});
 const adapter=new CombinedNativeRecoveryAdapter({workspaces:f.store,pi,codex:f.adapter,fence:f.fence});
 const account=vi.fn(async(scope:string)=>Buffer.from(JSON.stringify({schemaVersion:1,scope,taskAccount:scope,
  account:{login:scope,userId:scope==='alice'?42:43,token:'private'}})));
 const source=new BackupSource({root:join(f.root,'exports'),scopes:['alice','empty'],account,fence:f.fence,
  assertOwner:()=>{},version:async()=>({version:'2.1.2',commit:'a'.repeat(40)}),receipt:async()=>({}),
  inventory:async()=>(await f.store.list()).conversations.map(task=>({scope:'alice',taskId:task.id,engine:task.engine??'pi'})),
  resolve:(scope,id)=>adapter.resolve(scope,id)});
 const jobId=randomUUID();
 const reply=await source.export({schemaVersion:1,format:bundleFormat,operationId:jobId,selection:{kind:'all'}});
 expect(reply.state,JSON.stringify(reply.error)).toBe('succeeded');
 const request=(scope:string)=>({schemaVersion:1,operationId:randomUUID(),jobId,selection:{kind:'account',scope},
  materialDirectory:reply.result!.bundleDirectory,manifestSha256:reply.result!.manifestSha256});
 execFileSync('/usr/bin/python3',['-c',
  'import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);c.execute("DELETE FROM threads WHERE id=?",(sys.argv[2],));c.commit();c.close()',
  join(f.sql,'state_5.sqlite'),f.id]);
 for(const [task,path] of [[f.task,f.rollout],[piTask,native.getSessionFile()!]] as const){
  await f.store.archive(task.id,true);await f.store.deleteWorkspace(task.id,task.id,()=>rm(path),true);
 }
 await writeFile(join(healthy.cwd,'draft'),'current');
 const publish=vi.fn();
 const pin={extractionId:randomUUID(),snapshotId:'a'.repeat(64),assertHeld:()=>{}};
 const open=()=>new BackupRestore({root:f.root,account,assertOwner:()=>{},
  withExtraction:async(input,run)=>run(pin),
  authorize:async(actor,scope)=>actor==='fixtureadmin'&&['alice','empty'].includes(scope),
  scope:async scope=>({workspaces:scope==='alice'?f.store:empty,adapter,
   withPublication:async(id,run,op,preparation)=>{
    await preparation.preflight();await preparation.commitIntent();publish(id,op);return run();
   }})});
 return {f,other,bob,open,request,account,publish,pin,piTask,healthy,native,piHome,agentDir};
}

it('restores one approved account, keeps healthy neighbors and never lends its native members to an empty account',async()=>{
 const {f,other,bob,open,request,account,publish,pin,piTask,healthy,native,piHome,agentDir}=await fixture();
 const none=await open().preview('fixtureadmin',request('empty'));
 expect(none).toMatchObject({scope:'empty',rows:[],vector:[]});
 expect(JSON.stringify(none)).not.toContain('alice');
 const original=request('alice');
 await expect(open().preview('other',original)).rejects.toThrow();
 const preview=await open().preview('fixtureadmin',original);
 expect(preview,JSON.stringify(preview)).toMatchObject({state:'staged',blocked:false,operationId:original.operationId});
 expect(preview.rows).toEqual(expect.arrayContaining([expect.objectContaining({taskId:'healthy',state:'preserved'})]));
 expect(preview.vector).toHaveLength(1);
 expect(JSON.stringify(preview)).not.toContain(f.root);
 await expect(open().preview('fixtureadmin',{...original,selection:{kind:'account',scope:'empty'}})).rejects.toThrow();
 const confirm={schemaVersion:1,operationId:original.operationId,revision:preview.revision,digest:preview.digest};
 await expect(open().confirm('fixtureadmin',{...confirm,scope:'empty'})).rejects.toThrow();
 await expect(open().confirm('fixtureadmin',{...confirm,digest:'0'.repeat(64)})).rejects.toThrow();
 const id=pin.extractionId;pin.extractionId=randomUUID();
 await expect(open().confirm('fixtureadmin',confirm)).rejects.toThrow();
 pin.extractionId=id;
 account.mockResolvedValueOnce(Buffer.from('{"scope":"bob"}'));
 await expect(open().confirm('fixtureadmin',confirm)).rejects.toThrow();
 expect(publish).not.toHaveBeenCalled();
 const result=await open().confirm('fixtureadmin',confirm);
 expect(result,JSON.stringify(result)).toMatchObject({state:'completed',scope:'alice',scopeComplete:true});
 expect(await open().confirm('fixtureadmin',confirm)).toEqual(result);
 expect(await open().status('fixtureadmin',confirm.operationId)).toEqual(result);
 expect(publish).toHaveBeenCalledTimes(2);
 expect(await readFile(join(f.task.cwd,'draft'),'utf8')).toBe('Codex draft');
 expect(await readFile(join(piTask.cwd,'draft'),'utf8')).toBe('Pi draft');
 expect(await readFile(join(healthy.cwd,'draft'),'utf8')).toBe('current');
 expect(await other.lookup('pi-task')).toEqual(bob);
 // The existing native runtimes use only the synthetic loopback model.
 const calls:{engine:string}[]=[],server=createServer(localProvider(calls));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 onTestFinished(()=>{server.closeAllConnections();server.close();});
 const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1';
 await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:url,
  api:'openai-completions',apiKey:'synthetic',models:[{id:'fixture',name:'fixture',reasoning:false,
   input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
 const factory=new RpcPiSessionFactory({cwd:piTask.cwd,agentDir,sessionDir:piHome,model:'fixture',provider:'fixture',
  env:{HOME:f.root,PI_OFFLINE:'1'},args:['--offline','--no-skills','--no-extensions']});
 const session=await factory.create({sessionId:piTask.id,requireExisting:true});
 try{
  let settled=0;
  const off=session.onEvent((event:any)=>{if(event.type==='agent_settled')settled++;});
  try{
   await session.prompt('continued Pi');
   await expect.poll(()=>settled,{timeout:20000}).toBe(1);
  }finally{off();}
 }finally{await session.stop();}
 const reopened=SessionManager.open(native.getSessionFile()!);
 expect(reopened.getSessionId()).toBe('pi-task');
 const history=JSON.stringify(reopened.buildSessionContext());
 for(const text of ['original Pi','continued Pi','V2-34 pi'])expect(history).toContain(text);
 if(process.env.PI_COFFEE_TEST_CODEX_ROOT){
  await nativeReadResume(f,{prompt:'continued Codex',url});
  expect(calls.map(row=>row.engine)).toEqual(['pi','codex']);
 }
},150000);
