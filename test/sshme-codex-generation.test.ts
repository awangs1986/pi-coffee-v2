import {it,expect,vi} from 'vitest';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {RunnerManager} from '../src/host/runners.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {relayGeneration} from '../src/host/conversation-relay.js';
import type {CoffeeEndpoint} from '../src/host/tool-registry/client.js';

// The real SSHME authorization and WS dispatch paths, with synthetic Codex and
// Windows probes. No external account, remote connection or desktop input.
async function fixture(work:boolean,run:(f:any)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'coffee-sshme-generation-'));
 const native=join(root,'native'),id=randomUUID(),trace=join(root,'turns.jsonl');
 const ws=new Workspaces(join(root,'work'));
 const sshme=new RunnerManager(join(root,'personal'),'sshme'),manager=sshme.forConversation(id);
 const runners=new RunnerManager(join(root,'testing'));
 manager.run=vi.fn(async()=>({code:0,stdout:'coffee-runner-ready',stderr:''}));
 const pi={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('unexpected Pi session');}};
 let host:HostServer,endpoint:CoffeeEndpoint|undefined;
 const factory=new NativeAgentFactory({workspaces:ws,pi,
  codex:{command:process.execPath,args:['-e','console.log("codex-cli 0.177.3")','--']},
  codexSessionOptions:()=>({
   commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],cliPath:process.execPath,
   model:'gpt-fake',reasoningEffort:'medium',codexHome:native,
   env:{FAKE_CODEX_EMPTY_NOT_DURABLE:'1',FAKE_MODE_TRACE:trace},
   mappingFile:join(root,'mapping.json'),
   coffeeTools:async()=>endpoint=await host.coffeeForTask(undefined,id,true),
   allowEmptyRecovery:()=>ws.canRecoverEmptyCodex(id)
  })
 });
 host=new HostServer({host:'127.0.0.1',port:0,token:'fixture',workspaces:ws,factory,sshme,runners});
 const sockets:WebSocket[]=[];
 try{
  if(work){
   const src=join(root,'source');await mkdir(src);
   const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd:src});
   await git('init','-b','main');await writeFile(join(src,'file.txt'),'fixture');await git('add','.');await git('commit','-m','fixture');
   const project=await ws.registerProject('fixture',src);
   await ws.createConversation(project.id,undefined,id,'codex');
  }else await ws.createChatConversation(id,'codex');
  // The preparation CLI leaves an empty binding but no materialized rollout.
  const prepared=await factory.create({sessionId:id});await prepared.stop();await factory.resetTaskRuntime(id);
  const task=async()=> (await ws.lookup(id))!;
  const first=(await task()).nativeBinding!.id;
  await host.start();
  const base='http://127.0.0.1:'+host.address().port;
  const open=async()=>{
   const socket=new WebSocket(base.replace('http:','ws:')+'/host',{headers:{authorization:'Bearer fixture'}});
   sockets.push(socket);const frames:any[]=[];
   socket.on('message',data=>frames.push(JSON.parse(String(data))));
   await once(socket,'open');
   const send=(value:object)=>socket.send(JSON.stringify({v:1,...value}));
   const until=async(predicate:(f:any)=>boolean)=>{
    await expect.poll(()=>frames.find(predicate),{timeout:7000}).toBeTruthy();
    return frames.find(predicate);
   };
   send({type:'open',sessionId:id,nativeProtocol:1});
   expect(await until(f=>f.type==='history'||f.type==='error')).toMatchObject({type:'history'});
   return {socket,send,until,frames};
  };
  const assistance=async()=>{
   const {runner,desktopRevision}=await manager.handle({action:'save',runner:{name:'fixture',host:'personal.invalid',port:22,username:'test',platform:'windows',workdir:''}}) as any;
   return manager.handle({action:'sshme',id:runner.id,request:'report speech instructions',desktopForTurn:true,desktopRevision}) as any;
  };
  const turns=async()=> (await readFile(trace,'utf8').catch(()=>'' )).split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(e=>e.kind==='turn');
  await run({open,task,id,first,assistance,turns,ws,endpoint:()=>endpoint,manager,sshme});
 }finally{
  for(const socket of sockets)socket.terminate();
  await host.close();await factory.close();await rm(root,{recursive:true,force:true});
 }
}

for(const work of [false,true]){
 it('retains a scoped SSHME channel after empty Codex recovery and context replacement in '+(work?'Work':'Chat'),async()=>{
  await fixture(work,async({open,task,first,assistance,turns,id,endpoint,manager,sshme})=>{
   const preparedGeneration=relayGeneration(await task());
   const initial=await open(),bound=(await task()).nativeBinding.id;
   const recoveredGeneration=relayGeneration(await task());
   expect(recoveredGeneration).not.toBe(preparedGeneration);
   expect(bound).not.toBe(first);
   expect((await task()).retainedNativeIds).toContain(first);
   const channel=endpoint();
   initial.send({type:'set_context',requestId:'resize',preset:'maximum'});
   expect(await initial.until((f:any)=>f.requestId==='resize'&&['ack','error'].includes(f.type))).toMatchObject({type:'ack'});
   const now=await task();expect(now.nativeBinding.id).not.toBe(bound);
   expect(relayGeneration(now)).not.toBe(recoveredGeneration);
   expect(now.retainedNativeIds).toEqual([first,bound]);
   initial.send({type:'prompt',requestId:'ordinary',text:'ordinary'});
   await initial.until((f:any)=>f.event?.type==='agent_settled');
   initial.socket.close();await once(initial.socket,'close');
   const next=await open();expect(endpoint()).toBe(channel);
   const {prompt,requestId}=await assistance();
   next.send({type:'prompt',requestId,text:prompt});
   const outcome=await next.until((f:any)=>f.type==='error'||f.event?.type==='agent_settled');
   expect(outcome).toMatchObject({event:{type:'agent_settled'}});
   expect((await turns()).map((e:any)=>e.id)).toEqual([now.nativeBinding.id,now.nativeBinding.id]);
   expect(manager.run).toHaveBeenCalled();
   expect(id).toBe(now.id);
   await expect(sshme.assistance(id,prompt,requestId)).rejects.toThrow();
  });
 },30000);
}

for(const change of ['context reset','recovery','takeover','wrong predecessor','skipped binding']){
 it('refuses to renew an existing SSHME channel across '+change,async()=>{
  await fixture(false,async({open,task,ws,id,endpoint,assistance,turns})=>{
   const socket=await open(),channel=endpoint();
   expect(channel?.codexBound).toBeTypeOf('function');
   const generation=relayGeneration(await task());
   const previous=(await task()).nativeBinding.id,next=randomUUID();
   if(change==='context reset'){
    await ws.commitContextReset(id,{id:randomUUID(),expectedNativeId:previous},next);
   }else{
    const intermediate=change==='skipped binding'?randomUUID():previous;
    if(intermediate!==previous)await ws.rebindCodexThread(id,previous,intermediate);
    await ws.rebindCodexThread(id,intermediate,next);
    // Simulate each independent generation change with an otherwise exact
    // append of the old binding, so the retained-ID check alone cannot pass.
    if(change==='recovery')(await task()).recoveryReceipt={operationId:randomUUID(),digest:'fixture'};
    if(change==='takeover')(await task()).takeover={id:randomUUID(),from:'pi',to:'codex',at:new Date().toISOString(),status:'completed'};
   }
   expect(relayGeneration(await task())).not.toBe(generation);
   await channel.codexBound(next,change==='wrong predecessor'?randomUUID():previous);
   const {prompt,requestId}=await assistance();
   socket.send({type:'prompt',requestId,text:prompt});
   const outcome=await socket.until((f:any)=>f.type==='error'||f.event?.type==='agent_settled');
   expect(outcome).toMatchObject({type:'error'});
   expect(await turns()).toEqual([]);
  });
 },30000);
}
