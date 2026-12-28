import {it,expect} from 'vitest';
import {chmodSync} from 'node:fs';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {Workspaces} from '../src/host/workspaces.js';
import {HostServer} from '../src/host/server.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {RunnerManager} from '../src/host/runners.js';
import {CodexExecutorReplacement} from '../plugin/runtime/codex/codex-executor.js';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {sourceHash} from '../src/host/native/history-source.js';

async function fixture(kind:'chat'|'project',resident:boolean|'native'=false){
 const root=await mkdtemp(join(tmpdir(),'codex-executor-')),home=join(root,'native');
 const ws=new Workspaces(join(root,'projects')),taskId='sample',nativeId=randomUUID();
 if(kind==='project'){
  const repo=join(root,'fixture');await mkdir(repo);
  const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd:repo});
  await git('init','-b','main');await writeFile(join(repo,'test.txt'),'fixture');
  await git('add','.');await git('commit','-m','initial');
  const project=await ws.registerProject('fixture',repo);
  await ws.createConversation(project.id,undefined,taskId,'codex');
 }else await ws.createChatConversation(taskId,'codex');
 await ws.setNativeBinding(taskId,{state:'bound',id:nativeId});
 const {cwd}=(await ws.lookup(taskId))!;
 const store=join(home,'fake-threads.json');
 const thread={id:nativeId,cwd,model:'gpt-fake',effort:'high',createdAt:1,updatedAt:240,
  turns:Array.from({length:205},(_,i)=>({id:'turn-'+i,status:'completed',startedAt:i+1,items:[
   {id:'u'+i,type:'userMessage',content:[{type:'text',text:'question '+i}]},
   {id:'a'+i,type:'agentMessage',text:'answer '+i}]}))};
 await mkdir(home);
 await writeFile(store,JSON.stringify({[nativeId]:thread}));
 await writeFile(join(home,'capture-history-requests'),'1');
 const channels:Array<{url:string;token:string;ready:boolean[];disposed:boolean}>=[];
 let onDispose:(()=>void)|undefined;
 let host:HostServer;
 const runtime={cwd,codexHome:home,cliPath:process.execPath,commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],
  mappingFile:join(root,'mapping.json'),coffeeTools:async()=>{
   const endpoint=await host.coffeeForTask(undefined,taskId,true);
   if(!endpoint)throw Error('No task endpoint');
   const record={url:endpoint.url,token:endpoint.token,ready:[] as boolean[],disposed:false};channels.push(record);
   return {...endpoint,dispose(){record.disposed=true;endpoint.dispose?.();onDispose?.();},
    updateClient(state:{ready:boolean;images:boolean}){record.ready.push(state.ready);endpoint.updateClient?.(state);}};
  }};
 const nativeCustody=new NativeWriterCustody(join(root,'custody'));
 const path=join(root,'codex');
 const log=join(root,'candidate-starts');
 const content='#!/bin/sh\n'+(resident?'echo opened >> "'+log+'"\n':'')+'exec "'+process.execPath+'" "'+runtime.commandArgs[0]+'" "$@"\n';
 await writeFile(path,content,{mode:0o700});
 const cli={path,sha256:sourceHash(content)};
 const source=new CodexSessionFactory({...runtime,nativeCustody});
 const factory=resident?new NativeAgentFactory({
  workspaces:ws,commandCustody:nativeCustody,
  pi:{list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No Pi runtime');}},
  codex:{command:process.execPath,args:[resolve('test/fixtures/fake-codex.mjs')]},
  codexSessionOptions:id=>id!==taskId?{...runtime,mappingFile:join(root,id+'.json'),
   coffeeTools:async()=>host.coffeeForTask(undefined,id,true)}:resident==='native'?{...runtime,cliPath:path,commandArgs:undefined}:runtime,
 }):{create:async()=>{
  const session=await source.create({sessionId:nativeId,requireExisting:true});
  await session.setContextPreset!('maximum');await session.setSpeed!('fast');
  return session;
 },list:async()=>[],delete:async()=>false,resetTaskRuntime:async()=>source.close()};
 host=new HostServer({workspaces:ws,factory,idleTimeoutMs:resident?200:0,port:0,token:'fixture',runners:new RunnerManager(join(root,'testing')),
  sshme:new RunnerManager(join(root,'sshme'),'sshme')});
 await host.start();
 const connect=()=>new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
 let socket=connect();
 const frames:any[]=[];
 socket.on('message',data=>frames.push(JSON.parse(String(data))));
 await once(socket,'open');
 const send=(row:object)=>socket.send(JSON.stringify({v:1,...row}));
 const until=(predicate:(e:any)=>boolean)=>expect.poll(()=>frames.find(predicate),{timeout:8000});
 send({type:'open',sessionId:taskId,nativeProtocol:1});
 await until(f=>f.type==='history'||f.type==='error').toMatchObject({type:'history'});
 const target={user:undefined,taskId,engine:'codex' as const,expectedOwnerEpoch:frames.find(f=>f.type==='opened').ownerEpoch,expectedNativeId:nativeId};
 const binding={...target,cwd,workspaceKind:kind};
 const options={version:'candidate',taskId,workspaces:ws,cli,nativeCustody,runtime:{...runtime,commandArgs:undefined},
  writers:async()=>source.serverRunning?'active' as const:(await nativeCustody.state()).state};
 const replacement=()=>new CodexExecutorReplacement(options);
 return {options,host,source,send,until,home,store,ws,channels,taskId,nativeId,runtime,target,binding,replacement,log,
  onClosing(action:()=>void){onDispose=action;},
  async reopen(){
   const closing=once(socket,'close');socket.close();await closing;
   await expect.poll(async()=>{
    const response=await fetch('http://127.0.0.1:'+host!.address().port+'/api/conversations/'+taskId+'/execution',
     {headers:{authorization:'Bearer fixture'}});
    await response.body?.cancel();
    return response.status;
   },{timeout:15000}).toBe(404);
   // The retiring session drops live identity before its supervisor exits.
   await expect.poll(async()=>(await nativeCustody.state()).state,{timeout:10000}).toBe('quiescent');
   frames.length=0;
   socket=connect();
   socket.on('message',data=>frames.push(JSON.parse(String(data))));
   await once(socket,'open');
   send({type:'open',sessionId:taskId,nativeProtocol:1});
   await until(f=>f.type==='history'||f.type==='error').toMatchObject({type:'history'});
  },
  async close(){socket.terminate();await host.close();await source.close();await rm(root,{recursive:true,force:true});}};
}

it('launches a new Codex task on the approved CLI while an original thread retains its binding and pending turn',async()=>{
 const f=await fixture('project','native');
 let second:WebSocket|undefined;
 try{
  const fallback={engine:'codex' as const,version:'2.0.7',cli:f.options.cli};
  const path=fallback.cli.path+'-new';
  const script=(await readFile(fallback.cli.path,'utf8')).replace('echo opened','echo candidate');
  await writeFile(path,script,{mode:0o700});
  const release={engine:'codex' as const,version:'2.0.8',cli:{path,sha256:sourceHash(script)}};
  f.send({type:'prompt',requestId:'existing',text:'fixture:hold-first-delta'});
  await f.until(row=>row.event?.type==='agent_start').toBeTruthy();
  await expect(f.host.prepareExecutorAdmission(undefined,{...release,cli:{...release.cli,sha256:'0'.repeat(64)}})).rejects.toThrow();
  await expect(f.host.prepareExecutorAdmission(undefined,release,{target:f.target,
    fallback:{...release,version:'2.0.7'}})).rejects.toThrow('Unverified previous executor');
  const install=await f.host.prepareExecutorAdmission(undefined,release,{target:f.target,fallback});
  const job=await f.host.drainRelease(f.target,release,{fallback,authorize:async()=>true,intervalMs:80});
  install();
  const fresh=await f.ws.createChatConversation(randomUUID(),'codex');
  const frames:any[]=[];
  second=new WebSocket('ws://127.0.0.1:'+f.host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
  second.on('message',data=>frames.push(JSON.parse(String(data))));
  await once(second,'open');
  second.send(JSON.stringify({v:1,type:'open',sessionId:fresh.id,nativeProtocol:1}));
  await expect.poll(()=>frames.find(row=>row.type==='history'||row.type==='error'),{timeout:15000}).toMatchObject({type:'history'});
  expect(await readFile(f.log,'utf8')).toBe('opened\ncandidate\n');
  expect(job.observe()).toMatchObject({status:'draining'});
  expect(await f.host.executorIdentity(undefined,f.taskId)).toMatchObject(f.target);
  const current=await f.host.executorIdentity(undefined,fresh.id);
  expect(current?.engine).toBe('codex');
  expect(current?.expectedNativeId).not.toBe(f.nativeId);
  expect(await f.host.executorActivity(undefined,release,f.taskId)).toMatchObject({current:1,previous:1,busy:1,admitting:true,selectedTask:false});
  expect(await f.host.executorActivity(undefined,release,fresh.id)).toMatchObject({selectedTask:true});
  expect(await f.host.handoffTask(f.target)).toMatchObject({status:'blocked'});
  await writeFile(join(f.home,'allow-remaining-deltas'),'');
  await f.until(row=>row.event?.type==='agent_settled').toBeTruthy();
  await expect.poll(()=>job.observe(),{timeout:15000}).toMatchObject({status:'retired',version:release.version});
  const after=await f.host.executorIdentity(undefined,f.taskId);
  expect(after?.expectedNativeId).toBe(f.nativeId);
  expect(after?.expectedOwnerEpoch).not.toBe(f.target.expectedOwnerEpoch);
  expect(await f.host.executorActivity(undefined,release,f.taskId)).toMatchObject({current:2,previous:0,selectedTask:true});
  expect(await readFile(f.log,'utf8')).toBe('opened\ncandidate\ncandidate\n');
  const records=JSON.parse(await readFile(f.store,'utf8'));
  expect(records[f.nativeId].turns).toHaveLength(206);
  expect(records[f.nativeId].turns[204].items[1].text).toBe('answer 204');
 }finally{second?.terminate();await f.close();}
},40000);

it.each(['chat','project'] as const)('hands an idle Codex %s to a fresh app-server with the same thread, long history and settings',async kind=>{
 const f=await fixture(kind);
 try{
  const result=await f.host.handoffTask(f.target,f.replacement());
  expect(result).toMatchObject({status:'switched',version:'candidate'});
  expect(result.ownerEpoch).not.toBe(f.target.expectedOwnerEpoch);
  expect(f.channels).toHaveLength(2);
  expect(f.channels[0].disposed).toBe(true);
  expect(f.channels[0].token).not.toBe(f.channels[1].token);
  const retired=await fetch(f.channels[0].url,{method:'POST',headers:{authorization:'Bearer '+f.channels[0].token},
   body:JSON.stringify({tool:'search',args:{query:'runner.exec'}})});
  expect(retired.status).toBe(403);
  expect(f.channels[1].ready).toEqual(kind==='project'?[false,true]:[]);
  const resume=JSON.parse(await readFile(join(f.home,'resume-request.json'),'utf8'));
  expect(resume).toMatchObject({threadId:f.nativeId,cwd:f.binding.cwd,serviceTier:'fast',config:{model_context_window:500000}});
  f.send({type:'prompt',requestId:'next',text:'report model settings'});
  await f.until(row=>row.event?.type==='agent_settled'||row.type==='error').toMatchObject({event:{type:'agent_settled'}});
  const data=JSON.parse(await readFile(f.store,'utf8'));
  expect(Object.keys(data)).toEqual([f.nativeId]);
  expect(data[f.nativeId].turns).toHaveLength(206);
  expect(data[f.nativeId].turns[204].items[1].text).toBe('answer 204');
  expect(data[f.nativeId].turns[205].items.at(-1).text).toContain('model=gpt-fake;effort=high');
 }finally{await f.close();}
 expect(f.channels[1].disposed).toBe(true);
},30000);

it('refuses a changed release or scope before stopping the original owner',async()=>{
 const f=await fixture('chat');
 try{
  for(const change of [{user:'other'},{taskId:'other'},{cli:{...f.options.cli,sha256:'f'.repeat(64)}}]){
   const replacement=new CodexExecutorReplacement({...f.options,...change});
   expect(await f.host.handoffTask(f.target,replacement)).toMatchObject({status:'blocked'});
   expect(f.source.serverRunning).toBe(true);
   expect(f.channels).toHaveLength(1);
  }
 }finally{await f.close();}
},30000);

it.each(['thread','workspace','missing','history','model','writers'] as const)(
 'refuses changed %s evidence without silently creating or leaving an executor',async mismatch=>{
 const f=await fixture('chat');
 try{
  const trace=join(f.home,'resume-request.json');
  const replacement=new CodexExecutorReplacement({...f.options,writers:async()=>{
   if(mismatch==='writers')return 'unknown';
   const rows=JSON.parse(await readFile(f.store,'utf8'));
   const row=rows[f.nativeId];
   if(mismatch==='thread')row.id=randomUUID();
   if(mismatch==='workspace')row.cwd=f.home;
   if(mismatch==='history')row.turns[0].items[1].text='changed older entry';
   if(mismatch==='model')row.model='gpt-fake-mini';
   if(mismatch==='missing')delete rows[f.nativeId];
   await writeFile(f.store,JSON.stringify(rows));
   await writeFile(trace,'not resumed');
   return 'quiescent';
  }});
  const result=await f.host.handoffTask(f.target,replacement);
  expect(result.status).toBe('unknown');
  expect(f.channels).toHaveLength(mismatch==='writers'?1:2);
  expect(f.channels.every(channel=>channel.disposed)).toBe(true);
  await expect.poll(async()=>(await f.options.nativeCustody.state()).state).toBe('quiescent');
  if(['thread','workspace','missing'].includes(mismatch))expect(await readFile(trace,'utf8')).toBe('not resumed');
  const rows=JSON.parse(await readFile(f.store,'utf8'));
  expect(Object.keys(rows)).toEqual(mismatch==='missing'?[]:[f.nativeId]);
  expect((await f.ws.lookup(f.taskId))?.nativeBinding?.id).toBe(f.nativeId);
 }finally{await f.close();}
},30000);

it('does not issue a second writer permission for a completed attempt',async()=>{
 const f=await fixture('chat');
 try{
  let saved!:Parameters<CodexExecutorReplacement['preflight']>[0];
  const replacement=new CodexExecutorReplacement({...f.options,writers:async ctx=>{saved=ctx;return 'quiescent';}});
  expect(await f.host.handoffTask(f.target,replacement)).toMatchObject({status:'switched'});
  expect(await replacement.writers(saved,'source')).toBe('unknown');
  await expect(replacement.resume(saved)).rejects.toThrow('writer not released');
  expect(f.channels).toHaveLength(2);
 }finally{await f.close();}
},30000);

it('will not mistake the same cyclic history cursor on both executors for a complete thread',async()=>{
 const f=await fixture('chat');
 try{
  await writeFile(join(f.home,'fork-evidence-volume.json'),JSON.stringify({
   threadId:f.nativeId,turns:300,bytesPerTurn:4,stuck:true
  }));
  expect((await f.host.handoffTask(f.target,f.replacement())).status).not.toBe('switched');
 }finally{await f.close();}
},30000);

it('only reopens an approved compatible predecessor after the failed candidate and all writers have exited',async()=>{
 const f=await fixture('project');
 try{
  const fallback=new CodexExecutorReplacement({...f.options,version:'previous'});
  let saved!:Parameters<CodexExecutorReplacement['preflight']>[0];
  const replacement=new CodexExecutorReplacement({...f.options,fallback,
   verifyRollback:async()=>({compatible:true,unchanged:true,pending:false}),
   runtime:{...f.options.runtime,env:{FAKE_FORCE_NATIVE_GUI:'yes'}},
   writers:async context=>{saved=context;return f.options.writers();}});
  expect(replacement.rollbackVersion).toBe('previous');
  const result=await f.host.handoffTask(f.target,replacement);
  expect(result).toMatchObject({status:'rolled_back',version:'previous'});
  expect(result.ownerEpoch).not.toBe(f.target.expectedOwnerEpoch);
  expect(await f.host.handoffTask(f.target)).toMatchObject({status:'blocked'});
  const live=await fetch('http://127.0.0.1:'+f.host.address().port+'/api/conversations/'+f.taskId+'/execution',
   {headers:{authorization:'Bearer fixture'}});
  expect(await live.json()).toMatchObject({ownerEpoch:result.ownerEpoch,nativeId:f.nativeId,version:'previous',state:'connected'});
  expect(f.channels.map(c=>c.disposed)).toEqual([true,true,false]);
  expect(new Set(f.channels.map(c=>c.token)).size).toBe(3);
  expect(f.channels[2].ready).toEqual([false,true]);
  expect(JSON.parse(await readFile(f.store,'utf8'))[f.nativeId].turns).toHaveLength(205);
  f.send({type:'prompt',requestId:'after',text:'report model settings'});
  await f.until(row=>row.event?.type==='agent_settled'||row.type==='error').toMatchObject({event:{type:'agent_settled'}});
  const rows=JSON.parse(await readFile(f.store,'utf8'));
  expect(Object.keys(rows)).toEqual([f.nativeId]);
  expect(rows[f.nativeId].turns).toHaveLength(206);
  expect(rows[f.nativeId].turns[205].items.at(-1).text).toContain('model=gpt-fake;effort=high');
  expect(await replacement.rollback(saved)).toBeUndefined();
 }finally{await f.close();}
},30000);

it.each([{compatible:false},{unchanged:false},{pending:true}])(
 'keeps Codex frozen when rollback proof is negative (%j)',async fault=>{
  const f=await fixture('project');
  try{
   const fallback=new CodexExecutorReplacement({...f.options,version:'previous'});
   let checked=0;
   const replacement=new CodexExecutorReplacement({...f.options,fallback,
    verifyRollback:async()=>{
     checked++;
     return {compatible:true,unchanged:true,pending:false,...fault};
    },
    runtime:{...f.options.runtime,env:{FAKE_FORCE_NATIVE_GUI:'yes'}}});
   expect(await f.host.handoffTask(f.target,replacement)).toMatchObject({status:'unknown'});
   expect(checked).toBe(1);
   expect(f.channels.map(c=>c.disposed)).toEqual([true,true]);
   f.send({type:'prompt',requestId:'after',text:'never replay'});
   await f.until(row=>row.type==='error'||row.type==='ack').toMatchObject({type:'error'});
   expect(JSON.parse(await readFile(f.store,'utf8'))[f.nativeId].turns).toHaveLength(205);
  }finally{await f.close();}
 },30000);

it('refuses a Work replacement without the complete named inventory, retaining the original thread',async()=>{
 const f=await fixture('project');
 try{
  await writeFile(join(f.home,'coffee-tools-incomplete'),'1');
  expect(await f.host.handoffTask(f.target,f.replacement())).toMatchObject({status:'unknown'});
  expect(f.channels[1]).toMatchObject({ready:[false,false],disposed:true});
  expect((await f.ws.lookup(f.taskId))?.nativeBinding?.id).toBe(f.nativeId);
  expect(JSON.parse(await readFile(f.store,'utf8'))[f.nativeId].turns).toHaveLength(205);
 }finally{await f.close();}
},30000);

const installed=process.env.PI_COFFEE_MODE_TEST_CLI;
it.skipIf(!installed).each([['chat','switch'],['project','switch'],['project','rollback']] as const)(
 'resumes the exact installed Codex %s rollout on %s without sending a second model request until prompted',async (kind,mode)=>{
 const {CodexExecutorReplacement}=await import('../dist/plugin/runtime/codex/codex-executor.js');
 const {CodexSessionFactory}=await import('../dist/plugin/runtime/codex/codex-adapter.js');
 const {NativeWriterCustody}=await import('../dist/src/host/native-custody.js');
 const {CoffeeTools}=await import('../dist/src/host/tool-registry/service.js');
 const {realpath}=await import('node:fs/promises');
 const {createServer}=await import('node:http');
 const {localProvider}=await import('./fixtures/v2-provider.mjs');
 const root=await mkdtemp(join(tmpdir(),'codex-live-handoff-')),codexHome=join(root,'home');
 const workspaces=new Workspaces(join(root,'tasks'));
 if(kind==='project'){
  const repo=join(root,'source');await mkdir(repo);
  await promisify(execFile)('git',['init','-b','main'],{cwd:repo});
  await promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','--allow-empty','-m','initial'],{cwd:repo});
  const project=await workspaces.registerProject('fixture',repo);
  await workspaces.createConversation(project.id,undefined,'handoff','codex');
 }else await workspaces.createChatConversation('handoff','codex');
 const task=(await workspaces.lookup('handoff'))!;
 const tools=new CoffeeTools();
 const endpoint=createServer((req,res)=>void tools.handle(req,res));
 endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
 const inventories:boolean[]=[];
 await mkdir(codexHome);
 const calls:unknown[]=[];
 const server=createServer(localProvider(calls));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const path=await realpath(installed!),cli={path,sha256:sourceHash(await readFile(path))};
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:codexHome};
 for(const key of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(key))env[key]='';
 const nativeCustody=new NativeWriterCustody(join(root,'custody'));
 const runtime={codexHome,env,model:'gpt-6.3-astra',reasoningEffort:'high',
  coffeeTools:async()=>{
   const url='http://127.0.0.1:'+(endpoint.address() as any).port+'/coffee-tools';
   const channel=tools.open(url,{task:task.id,engine:'codex',scope:'',generation:'1',workspace:task.cwd,
    assistanceOnly:kind==='chat',current:async()=>true});
   return {...channel,updateClient(state:{ready:boolean;images:boolean}){inventories.push(state.ready);channel.updateClient(state);}};
  },
  sandbox:'read-only' as const,approvalPolicy:'never' as const,mappingFile:join(root,'mapping.json')};
 const source=new CodexSessionFactory({...runtime,cwd:task.cwd,cliPath:path,nativeCustody});
 let replacement:import('../src/host/agent-adapter.js').AgentSession|undefined;
 try{
  await writeFile(join(codexHome,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const old=await source.create({sessionId:task.id});
  const nativeId=old.getHistoryBinding!();
  await workspaces.setNativeBinding(task.id,{id:nativeId,state:'bound'});
  await old.prompt('first');
  await expect.poll(async()=>calls.length===1&&!(await old.getState()).isStreaming,{timeout:15000}).toBe(true);
  const ctx={engine:'codex' as const,taskId:task.id,cwd:task.cwd,workspaceKind:kind,expectedOwnerEpoch:'old',
   expectedNativeId:nativeId,history:await old.getHistory(),models:await old.getModels()};
  const options={taskId:task.id,version:'real-cli',cli,runtime,nativeCustody,workspaces,
   writers:async()=>(await nativeCustody.state()).state};
  const owner=new CodexExecutorReplacement(options);
  if(mode==='rollback'){
   const {treeDigest}=await import('../src/host/restore-files.js');
   const {rename}=await import('node:fs/promises');
   const factory={create:async()=>old,list:async()=>[],delete:async()=>false,resetTaskRuntime:async()=>source.close()};
   const host=new HostServer({workspaces,factory,port:0,token:'fixture'});
   await host.start();
   const url='http://127.0.0.1:'+host.address().port;
   const headers={authorization:'Bearer fixture'};
   const socket=new WebSocket(url.replace('http:','ws:')+'/host',{headers});
   try{
    const frames:any[]=[];
    socket.on('message',data=>frames.push(JSON.parse(String(data))));
    await once(socket,'open');
    const send=(frame:object)=>socket.send(JSON.stringify({v:1,...frame}));
    send({type:'open',sessionId:task.id,nativeProtocol:1});
    await expect.poll(()=>frames.find(r=>r.type==='history'||r.type==='error')).toMatchObject({type:'history'});
    const expectedOwnerEpoch=frames.find(r=>r.type==='opened').ownerEpoch;
    const pinned=join(root,'candidate'),content='#!/bin/sh\nexit 1\n';
    await writeFile(pinned,content,{mode:0o700});
    const sessions=join(codexHome,'sessions');
    let snapshot:string|undefined;
    const candidate=new CodexExecutorReplacement({...options,version:'unavailable',fallback:owner,
     cli:{path:pinned,sha256:sourceHash(content)},
     writers:async(_context,phase)=>{
      const state=await options.writers();
      // Lose the pinned candidate only after the real source released its writer.
      if(phase==='source'&&!snapshot&&state==='quiescent'){
       snapshot=await treeDigest(sessions);
       await rename(pinned,pinned+'.held');
      }
      return state;
     },
     verifyRollback:async()=>({compatible:!!snapshot,unchanged:await treeDigest(sessions)===snapshot,pending:calls.length!==1})});
    const result=await host.handoffTask({taskId:task.id,engine:'codex',expectedNativeId:nativeId,expectedOwnerEpoch},candidate);
    expect(result).toMatchObject({status:'rolled_back',version:'real-cli'});
    expect(result.ownerEpoch).not.toBe(expectedOwnerEpoch);
    const live=await fetch(url+'/api/conversations/'+task.id+'/execution',{headers});
    expect(await live.json()).toMatchObject({ownerEpoch:result.ownerEpoch,nativeId,version:'real-cli',state:'connected'});
    expect(calls).toHaveLength(1);
    expect(inventories).toEqual([false,true,false,true]);
    send({type:'prompt',requestId:'next',text:'second'});
    await expect.poll(()=>frames.find(r=>r.event?.type==='agent_settled'||r.type==='error'),{timeout:15000})
     .toMatchObject({event:{type:'agent_settled'}});
    expect(calls).toHaveLength(2);
   }finally{socket.terminate();await host.close();}
   return;
  }
  await owner.preflight(ctx);
  await old.stop();await source.close();
  await expect.poll(async()=>(await nativeCustody.state()).state).toBe('quiescent');
  expect(await owner.writers(ctx,'source')).toBe('quiescent');
  replacement=await owner.resume(ctx);
  expect(await replacement.getHistory()).toEqual(ctx.history);
  expect(replacement.getHistoryBinding?.()).toBe(nativeId);
  expect(calls).toHaveLength(1);
  expect(inventories).toEqual(kind==='project'?[false,true,false,true]:[]);
  await replacement.prompt('second');
  await expect.poll(async()=>calls.length===2&&!(await replacement!.getState()).isStreaming,{timeout:15000}).toBe(true);
  expect((await replacement.getHistory()).entries.filter(item=>item.kind==='user').map(item=>item.text)).toEqual(['first','second']);
 }finally{
  await replacement?.stop();await source.close();await tools.close();endpoint.closeAllConnections();endpoint.close();
  server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});
 }
},60000);

it('probes Codex handoff readiness without fetching the entire long thread',async()=>{
 const f=await fixture('chat');
 try{
  const history=join(f.home,'history-requests.jsonl');
  const before=await readFile(history,'utf8');
  await writeFile(join(f.home,'capture-handoff-reads'),'1');
  const probe=await f.host.handoffTask(f.target);
  const reads=(await readFile(join(f.home,'handoff-reads.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(reads.some(row=>row.includeTurns!==false)).toBe(false);
  expect(await readFile(history,'utf8')).toBe(before);
  expect(probe.status).toBe('blocked');
  expect(f.channels).toHaveLength(1);
  expect(await f.host.handoffTask(f.target,f.replacement())).toMatchObject({status:'switched'});
  expect((await readFile(join(f.home,'handoff-reads.jsonl'),'utf8')).split('\n')
   .some(line=>line&&JSON.parse(line).includeTurns===true)).toBe(true);
 }finally{await f.close();}
},30000);

it('reopens an upgraded Codex Work task through the pinned executable after retiring the live session',async()=>{
 const f=await fixture('project',true);
 try{
  const release={engine:'codex' as const,version:'codex-next',cli:f.options.cli};
  const drain=await f.host.drainRelease(f.target,release,{intervalMs:35});
  await expect.poll(()=>drain.observe(),{timeout:10000}).toMatchObject({status:'retired',version:'codex-next'});
  expect(await readFile(f.log,'utf8')).toBe('opened\n');
  await f.reopen();
  expect(await readFile(f.log,'utf8')).toBe('opened\nopened\n');
  expect(f.channels.map(c=>c.disposed)).toEqual([true,true,false]);
  expect(f.channels[2].ready).toEqual([false,true]);
  const live=await f.host.executorIdentity(undefined,f.taskId);
  expect(live).toMatchObject({engine:'codex',expectedNativeId:f.nativeId});
  expect(live!.expectedOwnerEpoch).not.toBe(f.target.expectedOwnerEpoch);
  f.send({type:'prompt',requestId:'after',text:'report model settings'});
  await f.until(row=>row.event?.type==='agent_settled'||row.type==='error').toMatchObject({event:{type:'agent_settled'}});
  const saved=JSON.parse(await readFile(f.store,'utf8'));
  expect(Object.keys(saved)).toEqual([f.nativeId]);
  expect(saved[f.nativeId].turns).toHaveLength(206);
 }finally{await f.close();}
},45000);

it.each(['before-start','started','launched','unrelated','first-launch'] as const)(
 'requalifies the resident Codex predecessor only with proof of no candidate execution (%s)',async fault=>{
 const f=await fixture('project',fault==='first-launch'?'native':true);
 try{
  const fallback={engine:'codex' as const,version:'pinned',cli:f.options.cli};
  if(fault!=='first-launch'){
   const first=await f.host.drainRelease(f.target,fallback,{intervalMs:35});
   await expect.poll(()=>first.observe().status,{timeout:10000}).toBe('retired');
  }
  const source=(await f.host.executorIdentity(undefined,f.taskId))!;
  const path=f.options.cli.path+'-other';
  const output=fault==='launched'?f.log+'.other':join(f.home,'startup-write');
  const script='#!/bin/sh\necho wrote >> "'+output+'"\nexit 1\n';
  await writeFile(path,script,{mode:0o700});
  const release={engine:'codex' as const,version:'next',cli:{path,sha256:sourceHash(script)}};
  if(fault==='before-start'||fault==='first-launch')f.onClosing(()=>chmodSync(path,0o600));
  const drain=await f.host.drainRelease(source,release,{intervalMs:30,
   fallback:fault==='unrelated'?{...fallback,version:'other'}:fallback});
  await expect.poll(()=>drain.observe().status,{timeout:15000}).not.toBe('draining');
  expect(JSON.parse(await readFile(f.store,'utf8'))[f.nativeId].turns).toHaveLength(205);
  if(fault==='unrelated'){
   expect(drain.observe().status).toBe('blocked');
   expect(await f.host.executorIdentity(undefined,f.taskId)).toEqual(source);
   expect(f.channels.map(c=>c.disposed)).toEqual([true,false]);
   return;
  }
  if(fault==='started'||fault==='launched'){
   expect(drain.observe().status).toBe('unknown');
   expect(await readFile(output,'utf8')).toBe('wrote\n');
   expect(await f.host.executorIdentity(undefined,f.taskId)).toBeUndefined();
   expect(await readFile(f.log,'utf8')).toBe('opened\n');
   return;
  }
  expect(drain.observe()).toMatchObject({status:'rolled_back',version:'pinned',candidateVersion:'next'});
  const live=(await f.host.executorIdentity(undefined,f.taskId))!;
  expect(live.expectedOwnerEpoch).not.toBe(source.expectedOwnerEpoch);
  expect(live.expectedNativeId).toBe(f.nativeId);
  expect(f.channels.map(c=>c.disposed)).toEqual(fault==='first-launch'?[true,false]:[true,true,false]);
  expect(new Set(f.channels.map(c=>c.token)).size).toBe(f.channels.length);
  await f.reopen();
  expect(await readFile(f.log,'utf8')).toBe('opened\nopened\nopened\n');
  f.send({type:'prompt',requestId:'after',text:'report model settings'});
  await f.until(row=>row.event?.type==='agent_settled'||row.type==='error').toMatchObject({event:{type:'agent_settled'}});
  const rows=JSON.parse(await readFile(f.store,'utf8'));
  expect(Object.keys(rows)).toEqual([f.nativeId]);
  expect(rows[f.nativeId].turns).toHaveLength(206);
  expect(rows[f.nativeId].turns[205].items.at(-1).text).toContain('model=gpt-fake;effort=high');
 }finally{await f.close();}
},45000);
