import {expect,it,vi} from 'vitest';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {throughWorkTools} from './fixtures/work-tool-bridge.js';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {RunnerManager} from '../src/host/runners.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {connectionIdentity} from '../src/host/sshme-continuity.js';
import {relayGeneration} from '../src/host/conversation-relay.js';
import {reserveOperation,settleOperation} from '../src/host/tool-registry/operations.js';
import {targetId} from '../src/host/tool-registry/runner.js';
import type {CoffeeEndpoint} from '../src/host/tool-registry/client.js';
import type {WorkStatus} from '../src/host/work-status.js';

vi.mock('node:dns/promises',async original=>{
 const api=await original<typeof import('node:dns/promises')>();
 const aliases=[{address:'192.0.2.83',family:4},{address:'192.0.2.70',family:4}];
 return {...api,lookup:(name:string,options:any)=>name==='alias.invalid'?
  Promise.resolve(options?.all?aliases:aliases[0]):api.lookup(name,options)};
});

it.each(['pi','codex'] as const)('%s preserves a Host refusal and never turns a lost reply into permission to retry',async engine=>{
 const secret='SYNTHETIC-ERROR-PRIVATE';
 let count=0;
 const server=createServer(async(req,res)=>{
  for await(const _part of req){} // read to the end before dropping a response
  count++;
  if(count===1){
   res.writeHead(403,{'content-type':'application/json'});
   res.end(JSON.stringify({status:'refused',reason:'expired_session',dispatch:'not_sent',canReplay:false,next:secret,detail:secret}));
  }else if(count===2||count===4){
   res.writeHead(502,{'content-type':'application/json'});
   res.end(JSON.stringify({reason:'sshme_reconfirmation_required',dispatch:'not_sent',operationId:secret}));
  }else res.destroy();
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  await throughWorkTools(engine,{url:'http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools',token:'synthetic'},async({invoke})=>{
   const first=await invoke('search',{query:'runner.inspect',origin:'sshme'});
   expect(first).toMatchObject({isError:true,report:{phase:'session',reason:'expired_session',dispatch:'not_sent',canReplay:false}});
   expect(JSON.stringify(first)).not.toMatch(/SYNTHETIC-ERROR-PRIVATE|\/sshme/);
   for(const phase of ['gateway','transport']){
    const result=await invoke('exec',{handle:'old',arguments:{environment:'windows',command:'example'}});
    expect(result).toMatchObject({isError:true,report:{phase,dispatch:'unknown',canReplay:false}});
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC-ERROR-PRIVATE|sshme_reconfirmation_required|\/sshme/);
   }
   for(const phase of ['gateway','transport']){
    const result=await invoke('search',{query:'runner.inspect',intent:'test',platform:'linux'});
    expect(result).toMatchObject({isError:true,report:{phase,dispatch:'not_sent',canReplay:false}});
    expect(result.report.next).toContain('independent SSH login');
    expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC-ERROR-PRIVATE|original receipt/);
   }
   const target=await invoke('target',{handle:'read.example',arguments:{}});
   expect(target.report).toMatchObject({dispatch:'not_sent',phase:'transport',canReplay:false});
  });
  expect(count).toBe(6);
 }finally{server.closeAllConnections();server.close();}
},15000);

it.each(['registered','absent in Pi','absent in Codex'])('reports only a live Work target through the Host with the normal registry %s',async mode=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-recovery-'));
 const missing=mode!=='registered',codex=mode==='absent in Codex';
 let host:HostServer|undefined,socket:WebSocket|undefined,native:CodexSessionFactory|undefined;
 try{
  const source=join(root,'source');await mkdir(source);
  const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=test@localhost',...args],{cwd:source});
  await git('init','-b','main');await git('commit','--allow-empty','-m','fixture');
  const workspaces=new Workspaces(join(root,'workspaces')),project=await workspaces.registerProject('fixture',source);
  const work=await workspaces.createConversation(project.id,undefined,randomUUID(),codex?'codex':'pi');
  const chat=await workspaces.createChatConversation();
  const runners=new RunnerManager(join(root,'runners')),sshme=new RunnerManager(join(root,'sshme'),'sshme');
  const saved=sshme.connectionStores(work.id,connectionIdentity(work),project.id)[0];
  const add=async()=>{
   await saved.store.add(saved.project,{name:'private',host:'192.0.2.73',port:2222,username:'fixture',platform:'linux',keyOnly:true},()=>true);
   return (await saved.store.snapshot(saved.project)).rows[0].target;
  };
  const original=await add();
  const password='SYNTHETIC-RECOVERY-PASSWORD';
  const machine={host:'192.0.2.70',platform:'windows',port:22,username:'fixture',name:'test',workdir:''};
  const {runner}=await runners.handleWeb({action:'save',runner:{...machine,password}}) as any;
  let service:CoffeeEndpoint|undefined,standalone:WorkStatus|undefined;
  const callbacks={env:{PI_COFFEE_INITIAL_MODE:'work',...(!codex&&missing?{FIXTURE_FORK_RPC_LOG:join(root,'jobs')}: {})},
   coffeeTools:async(id=work.id)=>service=await host!.coffeeForTask(undefined,id,true),
   workStatus:async(id=work.id)=>standalone=await host!.workStatusForTask(undefined,id)};
  if(codex)native=new CodexSessionFactory({...callbacks,cliPath:process.execPath,cwd:work.cwd,codexHome:root,
   commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],mappingFile:join(root,'mapping.json'),model:'gpt-fake'});
  const factory=native??new RpcPiSessionFactory({...callbacks,cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
  // A client without a reliable background receipt stays in read-only
  // recovery. Let the fixture prove idle only on a later fresh input.
  let uncertain=missing;
  let pause:{blocked:ReturnType<typeof Promise.withResolvers<void>>;release:ReturnType<typeof Promise.withResolvers<void>>}|undefined;
  const create=factory.create.bind(factory);
  if(missing)vi.spyOn(factory,'create').mockImplementation(async options=>{
   const session=await create(options),background=session.backgroundState?.bind(session);
   session.backgroundState=async()=>{
    if(pause){pause.blocked.resolve();await pause.release.promise;}
    return uncertain||!background?{known:false,active:0}:background();
   };
   return session;
  });
  host=new HostServer({port:0,token:'fixture',factory,runners,sshme,workspaces});await host.start();
  const base='http://127.0.0.1:'+host.address().port;
  // Simulate a missing registry listener at session creation. Leave the
  // independent Host HTTP and WS lifecycle endpoints running.
  const absent=missing?vi.spyOn((host as unknown as {mishuHttp:Server}).mishuHttp,'address').mockReturnValue(null):undefined;
  socket=new WebSocket(base.replace('http','ws')+'/host',{headers:{authorization:'Bearer fixture'}});
  const frames:any[]=[];socket.on('message',data=>frames.push(JSON.parse(String(data))));
  await once(socket,'open');
  const send=(frame:object)=>socket!.send(JSON.stringify({v:1,...frame}));
  send({type:'open',sessionId:work.id,nativeProtocol:1});
  await expect.poll(()=>frames.find(f=>f.type==='error')?.code??frames.some(f=>f.type==='history'),{timeout:6000}).toBe(true);
  const status=service?.workStatus??standalone;
  expect(status?.url).toBe(base+'/work-status');
  expect(!!service).toBe(mode==='registered');
  expect(!!standalone).toBe(missing);
  expect((await host.coffeeForTask(undefined,chat.id,true))?.workStatus).toBeUndefined();
  const query=async(input:object,token=status!.token)=>{
   const res=await fetch(status!.url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(input)});
   const text=await res.text();
   expect(text.includes(password)||text.includes(runners.root)).toBe(false);
   return JSON.parse(text);
  };
  const testing={origin:'testing'};
  const registry=async(tool:string,args:object)=>{
   const result=await fetch(service!.url,{method:'POST',headers:{authorization:'Bearer '+service!.token},
    body:JSON.stringify({tool,args})});
   return result.json() as Promise<any>;
  };
  const select=async(change:object,scope='conversation')=>{
   const search=await registry('search',{query:'runner.select'});
   const result=await registry('call',{handle:search.matches[0].handle,arguments:{...change,scope}});
   expect(result.status).toBe('verified');
  };
  expect(await query(testing)).toMatchObject({reason:'expired_session'});
  const start=async()=>{
   const offset=frames.length,requestId='web-'+randomUUID();
   send({type:'prompt',requestId,text:codex?'fixture:hold-first-delta':'hold: original Work'});
   await expect.poll(()=>frames.slice(offset).some(f=>f.event?.type==='agent_start'),{timeout:5000}).toBe(true);
   return requestId;
  };
  const stop=async()=>{
   const offset=frames.length;
   if(codex)await writeFile(join(root,'allow-remaining-deltas'),'1');
   else send({type:'abort',requestId:randomUUID(),controlEpoch:frames.findLast(f=>f.event?.type==='agent_start').controlEpoch});
   await expect.poll(()=>frames.slice(offset).some(f=>f.event?.type==='agent_settled'),{timeout:5000}).toBe(true);
  };
  await start();
  if(missing){
   expect(await host.workStatusForTask(undefined,chat.id)).toBeUndefined();
   expect(await query({origin:original})).toMatchObject({status:'observed',origin:original,intent:'maintain'});
   absent!.mockRestore();
   // An in-flight operation must not be migrated. At the next safe Work
   // boundary the same open browser should regain the ordinary entry.
   expect(service).toBeUndefined();
   expect(await query({origin:original})).toMatchObject({status:'observed'});
   await stop();
   expect(await query({origin:original})).toMatchObject({reason:'expired_session'});
   if(codex)await rm(join(root,'allow-remaining-deltas'));
   await start();
   expect(service).toBeUndefined();
   expect(await query({origin:original})).toMatchObject({status:'observed'});
   await stop();
   uncertain=false;
   if(codex)await rm(join(root,'allow-remaining-deltas'));
   // Suspend the idle proof after a new Web message has arrived. Stop
   // and logout must still invalidate that exact unadmitted message.
   pause={blocked:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()};
   const cancelled='web-'+randomUUID(),cancelId=randomUUID(),before=frames.length;
   send({type:'prompt',requestId:cancelled,text:'never deliver'});
   try{
    await pause.blocked.promise;
    if(codex){
     send({type:'abort',requestId:cancelId,promptRequestId:cancelled});
     await expect.poll(()=>frames.find(f=>f.requestId===cancelId)?.type,{timeout:3000}).toBe('ack');
    }else{
     const logout=await fetch(base+'/api/revoke-files',{method:'POST',headers:{authorization:'Bearer fixture'}});
     expect(logout.status).toBe(200);
    }
   }finally{pause.release.resolve();pause=undefined;}
   await expect.poll(()=>frames.slice(before).find(f=>f.requestId===cancelled)?.type,{timeout:4000}).toBe('error');
   expect(frames.slice(before).some(f=>f.event?.type==='agent_start')).toBe(false);
   expect(service).toBeUndefined();
   await start();
   expect(!!service,'registry restored for this Work').toBe(true);
   expect(await query({origin:original})).toMatchObject({reason:'expired_session'});
   const restored=await registry('search',{query:'runner.inspect',origin:'testing'});
   expect(restored.matches?.[0]).toMatchObject({name:'runner.inspect'});
   const result=await registry(codex?'target':'call',{handle:restored.matches[0].handle,arguments:{}});
   expect(result).toMatchObject({status:'observed',origin:'testing'});
   await stop();
   expect(frames.filter(f=>f.event?.type==='agent_start')).toHaveLength(3);
   return;
  }
  expect(await query(testing,service!.token)).toMatchObject({reason:'expired_session'});
  expect(await query({...testing,task:chat.id})).toMatchObject({reason:'invalid_request'});
  expect(await query({origin:'sshme'})).toMatchObject({reason:'sshme_input_not_associated'});
  expect(await query({origin:original})).toMatchObject({status:'observed',origin:original,intent:'maintain',
   host:'192.0.2.73',port:2222,login:'independent_required',gui:false,canReplay:false});
  await select({action:'set',target:'testing',platform:'windows'},'project');
  await select({action:'set',target:original});
  expect(await query({origin:original,intent:'test'})).toMatchObject({status:'observed',origin:original,intent:'test'});
  await select({action:'clear'});
  await select({action:'clear'},'project');
  await select({action:'set',target:original,platform:'linux'});
  const linux={intent:'test',job:'core',platform:'linux'};
  expect(await query({origin:original,...linux})).toMatchObject({status:'observed',origin:original,intent:'test',
   address:'192.0.2.73',port:2222,login:'independent_required',gui:false,canReplay:false});
  expect(await query({...testing,...linux})).toMatchObject({status:'refused',reason:'target_changed'});
  expect(await query(testing)).toMatchObject({status:'refused',reason:'ambiguous_work'});
  await writeFile(join(runners.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
  expect(await query({origin:original,...linux})).toMatchObject({reason:'testing_paused'});
  expect(await query({origin:original})).toMatchObject({status:'observed',intent:'maintain'});
  await rm(join(runners.root,'testing-policy.json'));
  // A selection may be replaced between checking policy and returning
  // the address. A still-live key alone cannot validate an old decision.
  const policy=runners.testingRestriction.bind(runners);
  const changed=vi.spyOn(runners,'testingRestriction').mockImplementationOnce(async(...args)=>{
   await select({action:'clear',platform:'linux'});
   return policy(...args);
  });
  try{
   const result=await query({origin:original,...linux});
   expect(result).toMatchObject({status:'refused',reason:'binding_changed'});
   expect(result.host).toBeUndefined();
  }finally{changed.mockRestore();}
  await select({action:'set',target:original,platform:'linux'});
  await saved.store.forget(saved.project,original);
  const replacement=await add();
  for(const key of [original,replacement]){
   const result=await query({origin:key});
   expect(result.status).toBe('refused');expect(result.host).toBeUndefined();
  }
  expect((await query({origin:replacement,...linux})).status).toBe('refused');
  expect((await query({...testing,...linux})).status).toBe('refused');
  await select({action:'clear',platform:'linux'});
  expect(await query(testing)).toMatchObject({reason:'managed_login_only',origin:'testing',canReplay:false,gui:false});
  await writeFile(join(runners.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
  expect(await query(testing)).toMatchObject({reason:'testing_paused'});
  await rm(join(runners.root,'testing-policy.json'));
  await runners.handleWeb({action:'save',runner:{...runner,password:'synthetic-replaced'}});
  expect((await query(testing)).status).toBe('refused');
  await stop();
  await runners.handleWeb({action:'save',runner:{...runner,host:'localhost',clearPassword:true}});
  await start();
  expect(await query(testing)).toMatchObject({reason:'local_target',status:'refused'});
  await stop();
  await runners.handleWeb({action:'save',runner:{...runner,clearPassword:true}});
  await saved.store.add(saved.project,{name:'same-machine',host:machine.host,port:22,username:'other',platform:'windows',keyOnly:true},()=>true);
  const alias=(await saved.store.snapshot(saved.project)).rows.at(-1)!.target;
  await saved.store.add(saved.project,{name:'dns-alias',host:'alias.invalid',port:22,username:'other',platform:'windows',keyOnly:true},()=>true);
  const dnsAlias=(await saved.store.snapshot(saved.project)).rows.at(-1)!.target;
  const operationRequest=await start();
  expect(await query(testing)).toMatchObject({status:'observed',host:machine.host,address:machine.host,port:22,
   login:'independent_required',gui:false,canReplay:false});
  vi.stubEnv('PI_COFFEE_PUBLIC_URL','https://'+machine.host+'/coffee');
  try{expect(await query(testing)).toMatchObject({reason:'local_target',status:'refused'});}
  finally{vi.unstubAllEnvs();}
  // A missing desktop reply on the dedicated Windows machine is a
  // receipt obligation there. Only an independent login may proceed.
  const owner={scope:'',task:work.id,root:runners.root,generation:relayGeneration(work),engine:'pi' as const,requestId:randomUUID()};
  const active={target:targetId(await runners.boundTarget(work.id)),turn:randomUUID(),mode:'control' as const};
  const gui=randomUUID();
  await reserveOperation({...owner,work:{origin:'testing',intent:'test',round:randomUUID()}},active,'desktop.run',{},gui);
  expect(await query(testing)).toMatchObject({reason:'reconcile_required',operationId:gui});
  expect(await query({origin:alias})).toMatchObject({status:'refused',reason:'reconcile_required'});
  expect(await query({origin:dnsAlias})).toMatchObject({status:'refused',reason:'reconcile_required'});
  expect(await query({origin:replacement})).toMatchObject({status:'observed',intent:'maintain',canReplay:false});
  expect(await query({origin:replacement,operationId:gui})).toMatchObject({status:'refused',reason:'receipt_unavailable'});
  await select({action:'set',target:replacement,platform:'linux'});
  expect(await query({origin:replacement,...linux})).toMatchObject({status:'observed',address:'192.0.2.73'});
  expect((await query({...testing,...linux})).status).toBe('refused');
  await settleOperation(owner,gui,{status:'verified',dispatch:'sent'});
  let delivered=0;
  runners.run=async()=>{delivered++;return {code:255,stdout:'COFFEE_TEST_CASE_STARTED_V1\n',stderr:'',
   execution:{phase:'command',businessStarted:'started',directory:'existing'}};};
  const {handle}=(await registry('search',{query:'runner.exec',origin:'testing',intent:'test'})).matches[0];
  const {operationId,workRef,dispatch}=await registry('call',{handle,arguments:{command:'synthetic-operation',environment:'windows'}});
  expect(dispatch).toBe('unknown');expect(operationId).toBeTruthy();
  expect(await query(testing)).toMatchObject({status:'refused',reason:'reconcile_required',operationId,workRef,dispatch:'unknown'});
  expect(await query({...testing,operationId})).toMatchObject({status:'refused',reason:'reconcile_required',operationId,workRef,
   dispatch:'unknown',canReplay:false,phase:'command',businessStarted:'started',directory:'existing',testStarted:true});
  expect(await query({origin:replacement,operationId})).not.toHaveProperty('businessStarted');
  expect(await query({origin:replacement})).toMatchObject({status:'observed',intent:'maintain'});
  await stop();
  await runners.handleWeb({action:'save',runner:{...runner,host:'192.0.2.78',clearPassword:true}});
  await start();
  expect(await query(testing)).toMatchObject({status:'refused',reason:'target_changed'});
  expect((await query({...testing,operationId})).host).toBeUndefined();
  await settleOperation({...owner,requestId:operationRequest},operationId,{status:'verified',dispatch:'sent'});
  expect(await query({origin:replacement})).toMatchObject({status:'observed',intent:'maintain'});
  // A legacy receipt without route evidence cannot be called unrelated.
  await reserveOperation({...owner,requestId:randomUUID()},active,'runner.exec',{command:'legacy'},randomUUID());
  expect((await query({origin:replacement})).status).toBe('refused');
  expect(delivered).toBe(1);
  await host.revokeTools(undefined,work.id);
  expect((await query(testing)).status).toBe('refused');
 }finally{socket?.terminate();await host?.close();await native?.close();await rm(root,{recursive:true,force:true});}
},20000);
