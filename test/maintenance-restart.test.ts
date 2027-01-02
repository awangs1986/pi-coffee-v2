import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {expect,it,vi} from 'vitest';
import {WebSocket} from 'ws';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {observeMaintenance} from '../src/host/maintenance-evidence.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {QueueStore} from '../src/host/queue-store.js';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {MaintenanceGate} from '../src/shared/maintenance.js';

it('reopens an interrupted Codex task from its original store through replacement and rollback without replay',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-reopen-')),home=join(root,'native'),projectRoot=join(root,'projects');
 const gateFile=join(root,'gate'),gate=new MaintenanceGate(gateFile);
 const operationId='rollout',nativeId=randomUUID(),sessionId='original',store=join(home,'fake-threads.json');
 let generation=0,host:HostServer|undefined,ws:WebSocket|undefined;
 const publish=(phase:'ready'|'interrupting'|'complete',op=operationId,outcome?:'success'|'rolled_back')=>{
  gate.publish({operationId:op,generation:++generation,scope:'host',phase,observedAt:Date.now(),deadline:Date.now()+20000,outcome});
 };
 const open=async()=>{
  const workspaces=new Workspaces(projectRoot,{taskRoot:join(root,'tasks')});
  const factory=new NativeAgentFactory({workspaces,
   pi:{create:async()=>{throw Error('wrong runtime');},list:async()=>[],delete:async()=>false},
   codex:{command:process.execPath,args:[resolve('test/fixtures/fake-codex.mjs')]},
   codexSessionOptions:()=>({codexHome:home,cliPath:process.execPath,
    commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],mappingFile:join(root,'mapping.json')})});
  host=new HostServer({token:'fixture',port:0,host:'127.0.0.1',factory,workspaces,maintenanceFile:gateFile,
   maintenanceRoots:{workdir:root,projectRoot,runnerRoot:join(root,'runners'),desktopRoots:[]}});
  await host.start();
  ws=new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
  const frames:any[]=[];
  ws.on('message',bytes=>frames.push(JSON.parse(String(bytes))));
  await once(ws,'open');
  ws.send(JSON.stringify({v:1,type:'open',sessionId,nativeProtocol:1}));
  await expect.poll(()=>frames.find(row=>['history','error'].includes(row.type)),{timeout:8000}).toMatchObject({type:'history'});
  await expect.poll(()=>frames.find(row=>row.type==='queue_state')).toMatchObject({items:[{id:'draft',held:true}]});
  const prompt=(requestId:string,text:string)=>ws!.send(JSON.stringify({v:1,type:'prompt',requestId,text}));
  return {workspaces,host,frames,prompt};
 };
 const close=async()=>{ws?.terminate();await host?.close();host=undefined;};
 const native=async()=>JSON.parse(await readFile(store,'utf8'))[nativeId];
 try{
  publish('ready','init');
  const original=new Workspaces(projectRoot,{taskRoot:join(root,'tasks')});
  const task=await original.createChatConversation(sessionId,'codex');
  await original.setNativeBinding(sessionId,{state:'bound',id:nativeId});
  await mkdir(home);
  await writeFile(join(home,'start-waiting'),'fixture');
  await writeFile(store,JSON.stringify({[nativeId]:{id:nativeId,cwd:task.cwd,model:'gpt-fake',effort:'high',createdAt:1,
   updatedAt:2,turns:[{id:'earlier',status:'completed',startedAt:1,items:[
    {id:'u',type:'userMessage',content:[{type:'text',text:'question'}]},{id:'a',type:'agentMessage',text:'confirmed output'}]}]}}));
  const queue=new QueueStore(join(projectRoot,'.coffee','input-queues'));
  const draft={id:'draft',revision:3,text:'held text',status:'failed' as const,held:true as const,delivery:'unsent' as const,imageCount:0};
  await queue.write(sessionId,[draft]);
  const source=await open();
  source.prompt('command','run delayed final tracking');
  await expect.poll(()=>source.host.maintenanceWork(),{timeout:6000}).toMatchObject({busy:1,interruptible:true});
  const preview=await source.host.maintenanceWork();
  expect(preview.continuity).toMatch(/^[a-f0-9]{64}$/);
  publish('interrupting');
  const stop=source.host.maintenanceWork({operationId,generation,turns:preview.turns,queues:preview.queues.digest});
  await expect.poll(()=>readFile(join(home,'interrupt-log'),'utf8').catch(()=>''),{timeout:6000}).toContain(nativeId);
  await writeFile(join(home,'allow-final'),'1');
  await stop;
  const after=await source.host.maintenanceWork();
  expect(after).toMatchObject({interruptReceipt:{phase:'acknowledged'},continuity:preview.continuity});
  publish('complete',operationId,'success');
  await close();
  for(const phase of ['replacement','rollback']){
   if(phase==='rollback')publish('complete','back','rolled_back');
   const next=await open();
   const proof=await next.host.maintenanceWork();
   expect(proof).toMatchObject({continuity:preview.continuity,queues:preview.queues,busy:0,writes:false});
   expect(proof.interruptReceipt).toBeUndefined();
   expect(await next.workspaces.lookup(sessionId)).toMatchObject({cwd:task.cwd,lastRunStatus:phase==='replacement'?'interrupted':'settled',nativeBinding:{id:nativeId}});
   expect(await next.host.executorIdentity(undefined,sessionId)).toMatchObject({expectedNativeId:nativeId});
   expect(JSON.stringify(next.frames.find(row=>row.type==='history'))).toContain('confirmed output');
   const prior=phase==='replacement'?['completed','interrupted']:['completed','interrupted','completed'];
   expect((await native()).turns.map((t:any)=>t.status)).toEqual(prior);
   if(phase==='rollback')expect(JSON.stringify(next.frames.find(row=>row.type==='history'))).toContain('echo: after replacement');
   expect(await queue.read(sessionId)).toEqual([draft]);
   if(phase==='replacement'){
    next.prompt('command','run delayed final tracking');
    await expect.poll(()=>next.frames.find(row=>row.type==='error'&&row.requestId==='command')).toBeDefined();
    expect((await native()).turns).toHaveLength(2);
   }
   const text=phase==='replacement'?'after replacement':'continue once';
   next.prompt('manual-'+phase,text);
   await expect.poll(async()=>(await native()).turns.map((t:any)=>t.status),{timeout:5000}).toEqual([...prior,'completed']);
   await expect.poll(async()=>(await next.workspaces.lookup(sessionId))?.lastRunStatus).toBe('settled');
   expect((await native()).turns.at(-1).items).toContainEqual(expect.objectContaining({type:'agentMessage',text:'echo: '+text}));
   expect(await queue.read(sessionId)).toEqual([draft]);
   await close();
  }
  expect((await readFile(join(home,'interrupt-log'),'utf8')).trim().split('\n')).toHaveLength(1);
 }finally{await close();await rm(root,{recursive:true,force:true});}
},30000);

it('allows first Pi use but never starts a same-ID replacement for missing interrupted native history',async()=>{
 const root=await mkdtemp(join(tmpdir(),'missing-pi-'));
 const workspaces=new Workspaces(join(root,'projects'));
 const task=await workspaces.createChatConversation('fake-session','pi');
 const pi=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:task.cwd,sessionDir:join(root,'sessions')});
 const factory=new NativeAgentFactory({pi,workspaces});
 try{
  const first=await factory.create({sessionId:task.id});
  try{expect(first.executionIdentity?.()).toMatchObject({nativeId:task.id,state:'connected'});}
  finally{await first.stop();}
  // The offline RPC fixture intentionally leaves no native session file.
  await workspaces.recordRunStatus(task.id,'interrupted');
  await expect(factory.create({sessionId:task.id}).then(async replacement=>{await replacement.stop();})).rejects.toThrow();
 }finally{await factory.close();await rm(root,{recursive:true,force:true});}
});

it.each(['wrong','unknown','changed'] as const)('does not expose an interrupted task with %s native ownership',async fault=>{
 const root=await mkdtemp(join(tmpdir(),'mismatch-pi-'));
 const workspaces=new Workspaces(join(root,'projects'));
 const task=await workspaces.createChatConversation('original','pi');
 if(fault!=='changed')await workspaces.setNativeBinding(task.id,{state:'bound',id:'native-thread',writers:fault==='unknown'?'unknown':'idle'});
 await workspaces.recordRunStatus(task.id,'interrupted');
 let starts=0,stops=0;
 const pi={create:async()=>{
  starts++;
  if(fault==='changed')await workspaces.setNativeBinding(task.id,{state:'bound',id:'other'});
  return {executionIdentity:()=>({engine:'pi',nativeId:'other',state:'connected'}),
  stop:async()=>{stops++;}};},list:async()=>[],delete:async()=>false} as any;
 const factory=new NativeAgentFactory({workspaces,pi});
 try{
  await expect(factory.create({sessionId:task.id})).rejects.toThrow();
  expect(starts).toBe(fault==='unknown'?0:1);
  expect(stops).toBe(starts);
 }finally{await factory.close();await rm(root,{recursive:true,force:true});}
});

it('detects silent path replacement and native rebinding even with no sessions loaded',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-identity-'));
 try{
  const projectRoot=join(root,'projects'),workspaces=new Workspaces(projectRoot);
  const task=await workspaces.createChatConversation('cold','pi');
  const sample=async()=>(await observeMaintenance({workdir:root,projectRoot,runnerRoot:join(root,'runners'),desktopRoots:[]},new Map())).continuity;
  const original=await sample();
  await workspaces.setNativeBinding(task.id,{state:'bound',id:'replacement'});
  const rebound=await sample();
  expect(rebound).not.toBe(original);
  await rename(task.cwd,task.cwd+'.previous');
  await mkdir(task.cwd);
  expect(await sample()).not.toBe(rebound);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('rereads a briefly locked command journal and never treats a locked or unknown command as clear',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {sha}=await import('../src/host/restore-files.js');
 const {chmod}=await import('node:fs/promises');
 const root=await mkdtemp(join(tmpdir(),'maintenance-lock-'));
 const projectRoot=join(root,'projects'),workspaces=new Workspaces(projectRoot);
 const task=await workspaces.createChatConversation('journal','pi');
 const folder=join(projectRoot,'.coffee','command-journal');
 await mkdir(folder,{recursive:true});
 const file=join(folder,sha('\0'+task.id)+'.sqlite');
 const writer=new DatabaseSync(file);
 const observe=()=>observeMaintenance({workdir:root,projectRoot,runnerRoot:join(root,'runners'),desktopRoots:[]},new Map());
 // Release only after a real read has encountered the writer's lock.
 const prepare=DatabaseSync.prototype.prepare;
 let release:NodeJS.Immediate|undefined;
 const observer=vi.spyOn(DatabaseSync.prototype,'prepare').mockImplementation(function(this:InstanceType<typeof DatabaseSync>,sql:string){
  try{return prepare.call(this,sql);}
  catch(error){
   if(!release&&(error as {errcode?:number}).errcode===5)release=setImmediate(()=>writer.exec('COMMIT'));
   throw error;
  }
 });
 try{
  await chmod(file,0o600);
  writer.exec('CREATE TABLE receipts(id TEXT,body TEXT,inputDigest TEXT,generation TEXT);BEGIN EXCLUSIVE');
  writer.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run('old',JSON.stringify({requestId:'old',state:'running'}),'proof','');
  expect((await observe()).queues.unknown).toBe(1);
  expect(release).toBeDefined();
  writer.exec('BEGIN EXCLUSIVE');
  await expect(observe()).rejects.toMatchObject({errcode:5});
  writer.exec('ROLLBACK');
  expect((await observe()).queues.unknown).toBe(1);
 }finally{observer.mockRestore();clearImmediate(release);writer.close();await rm(root,{recursive:true,force:true});}
});
