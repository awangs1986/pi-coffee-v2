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
import type {DesktopProvider} from '../src/host/desktop-provider.js';
import type {CoffeeEndpoint} from '../src/host/tool-registry/client.js';
import {ordinary,workContinuity} from './fixtures/work-continuity.js';

// The real SSHME authorization and WS dispatch paths, with synthetic Codex and
// Windows probes. No external account, remote connection or desktop input.
async function fixture(work:boolean,run:(f:any)=>Promise<void>,desktopProvider?:DesktopProvider){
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
 host=new HostServer({host:'127.0.0.1',port:0,token:'fixture',workspaces:ws,factory,sshme,runners,desktopProvider});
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
  await run({open,task,id,first,assistance,turns,ws,endpoint:()=>endpoint,manager,sshme,native,runners,base,root,
   revoke:()=>host.revokeTools(undefined,id)});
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

async function goalFixture(run:(f:any)=>Promise<void>,login:'continuous'|'borrow'|'once'='continuous',multi=false){
 const openDevice=vi.fn(async()=>{throw Error('discovery must not open a desktop');});
 await fixture(true,async f=>{
  const {open,manager,runners,endpoint,native}=f;
  const page=await open(),{send,frames,until}=page;
  const machine={platform:'windows',username:'fixture',port:22,workdir:''};
  await runners.handleWeb({action:'save',runner:{...machine,name:'lab',host:'lab.invalid'}});
  runners.run=vi.fn(async()=>{throw Error('unexpected SSH dispatch');});
  const journey=multi?await workContinuity(f.base,f.id,f.root,manager,endpoint()):undefined;
  const saved=await manager.handle({action:'save',...(login==='continuous'?{continuous:true}:{}),runner:{...machine,name:'personal',host:'personal.invalid'}});
  const first=await manager.handle({action:'sshme',id:saved.runner.id,request:'connect',multiResource:true,
   ...(login==='borrow'?{temporaryTest:true}:{desktopForTurn:true,desktopRevision:saved.desktopRevision}),
   ...(login==='continuous'?{resumable:true,sessionRevision:saved.sessionRevision}:{})});
  send({type:'agent_command',requestId:'set-goal',name:'goal',args:'fixture:remote-continuation'});
  expect(await until((m:any)=>m.type==='agent_command_result'||m.type==='error')).toMatchObject({type:'agent_command_result'});
  const request=async(tool:string,args:unknown)=>{
   const channel=endpoint();
   const response=await fetch(channel.url,{method:'POST',headers:{authorization:'Bearer '+channel.token,'content-type':'application/json'},
    body:JSON.stringify({tool,args})});
   const value=await response.json() as any;
   return {value,http:response.status};
  };
  const check=async(query:string,origin:'testing'|'sshme')=>{
   const {value,http}=await request('search',{query,origin,intent:origin==='testing'?'test':'assist'});
   const match=value.matches?.find((m:any)=>m.name===query);
   const result=match?.name===query&&match.origin===origin&&match.handle?'ok':http+' '+(value.reason??'wrong_resource');
   return {result,handle:match?.handle};
  };
  const events=(name:string)=>frames.filter((m:any)=>m.event?.type===name).length;
  const finish=async(step:number)=>{
   await writeFile(join(native,'finish-remote-'+step),'1');
   await expect.poll(()=>events('agent_settled'),{timeout:5000}).toBe(step+1);
  };
  const next=async(step:number)=>{
   await finish(step);
   await writeFile(join(native,'next-remote-'+step),'1');
   await expect.poll(()=>events('agent_start'),{timeout:5000}).toBe(step+2);
  };
  send({type:'prompt',requestId:first.requestId,text:first.prompt});
  await until((m:any)=>m.event?.type==='agent_start');
  await run({...f,...page,first,saved,events,request,check,next,finish,journey});
  expect(openDevice).not.toHaveBeenCalled();
  expect(runners.run).not.toHaveBeenCalled();
 },{id:'desktop-runner',version:'0.16.0-rc.1',open:openDevice,capabilities:[
  {name:'desktop.inspect',effect:'observe',description:'Read a window',inputSchema:{type:'object',additionalProperties:false,
   required:['window'],properties:{window:{type:'string'}}}},
  {name:'desktop.run',effect:'write',description:'Edit a window',inputSchema:{type:'object',additionalProperties:false,properties:{}}}
 ]});
}

// RS-11. A manual "continue" would mask a missing native turn by running
// beforeDelivery again. Drive the actual Work WS and Host HTTP boundaries.
it('keeps SSH and Computer Use discovery available across three autonomous Codex goal turns',async()=>{
 await goalFixture(async({send,events,request,check,native,turns,first,saved,finish,journey,until})=>{
  const evidence:Array<{step:number;personal:string;lab:string;desktop:string}>=[];
  let previous:string|undefined;
  for(let step=0;step<=4;step++){
   if(step===4){
    // Positive control: the same saved relationship, no re-pairing, no
    // credentials, no fresh /sshme. Only this turn receives Web input.
    expect(await turns()).toHaveLength(1);
    expect(first.relation).toBeTruthy();
    send({type:'prompt',requestId:'web-'+randomUUID(),text:'fixture:manual-after-goal',sshmeRelation:first.relation});
   }
   await expect.poll(()=>events('agent_start'),{timeout:5000}).toBe(step+1);
   const [personal,lab,desktop]=await Promise.all([
    check('runner.inspect','sshme'),check('runner.inspect','testing'),check('desktop.inspect','sshme')
   ]);
   evidence.push({step,personal:personal.result,lab:lab.result,desktop:desktop.result});
   if(personal.handle){
    if(previous){
     expect(personal.handle).not.toBe(previous);
     expect((await request('target',{handle:previous,arguments:{}})).value).toMatchObject({reason:'stale_handle',dispatch:'not_sent'});
    }
    const target=(await request('target',{handle:personal.handle,arguments:{}})).value;
    expect(target).toMatchObject({status:'observed',purpose:'sshme',alias:saved.runner.id.slice(0,8)});
    previous=personal.handle;
   }
   if(lab.handle){
    const target=(await request('target',{handle:lab.handle,arguments:{}})).value;
    expect(target).toMatchObject({status:'observed',purpose:'testing',testingPolicy:'allowed'});
   }
   if(step<4)await journey.step(step,async(tool:string,args:object)=>(await request(tool,args)).value,saved.runner.id,async()=>{
    await writeFile(join(native,'hold-skills'),'1');
    const requestId='web-'+randomUUID();
    send({type:'prompt',mode:'steer',text:ordinary,requestId,sshmeRelation:first.relation});
    await until((m:any)=>m.type==='ack'&&m.requestId===requestId);
   });
   await finish(step);
   if(step<3)await writeFile(join(native,'next-remote-'+step),'1');
  }
  expect(await turns()).toHaveLength(2);
  const steering=(await readFile(join(native,'steer-log'),'utf8')).trim().split('\n').map(row=>JSON.parse(row));
  expect(steering).toMatchObject([{input:[{type:'text',text:ordinary}]}]);
  expect(evidence).toEqual([0,1,2,3,4].map(step=>({step,personal:'ok',lab:'ok',desktop:'ok'})));
 },'continuous',true);
},30000);

it('steers the same Codex goal run and renews a narrowed login in view-only mode',async()=>{
 await goalFixture(async({next,check,request,first,send,until,finish,turns})=>{
  await next(0);
  const {handle}=await check('runner.inspect','sshme');
  const target=async()=>(await request('target',{handle,arguments:{}})).value;
  const steer=async(text:string)=>{
   send({type:'prompt',mode:'steer',requestId:'web-'+randomUUID(),text,sshmeRelation:first.relation});
   const event=await until((m:any)=>m.type==='error'||m.event?.steering?.includes(text));
   expect(event).toMatchObject({event:{type:'queue_update',steering:[text]}});
  };
  expect((await check('desktop.run','sshme')).result).toBe('ok');
  await steer('补充两句说明');
  expect(await target()).toMatchObject({status:'observed',purpose:'sshme'});
  await steer('只看');
  expect(await target()).toMatchObject({status:'refused',dispatch:'not_sent'});
  await next(1);
  expect((await check('desktop.inspect','sshme')).result).toBe('ok');
  expect((await request('search',{query:'desktop.run',origin:'sshme'})).value.matches).toEqual([]);
  expect((await check('desktop.inspect','testing')).result).toBe('ok');
  expect((await request('search',{query:'desktop.run',origin:'testing'})).value.matches).toEqual([]);
  expect(await turns()).toHaveLength(1);
  await finish(2);
 });
},30000);

it('ignores duplicate starts and late completions, then fences a late native run after Stop',async()=>{
 await goalFixture(async({next,check,request,send,until,frames,events,native,finish})=>{
  await writeFile(join(native,'noisy-goal'),'1');
  await next(0);
  const {handle}=await check('runner.inspect','sshme');
  await writeFile(join(native,'repeat-goal-start'),'1');
  await until((m:any)=>m.event?.type==='goal_updated'&&m.event?.goal?.tokensUsed===42);
  expect([events('agent_start'),events('agent_settled')]).toEqual([2,1]);
  expect((await request('target',{handle,arguments:{}})).value).toMatchObject({status:'observed',purpose:'sshme'});
  await writeFile(join(native,'late-goal'),'1');
  const turn=frames.findLast((m:any)=>m.event?.type==='agent_start');
  send({type:'abort',controlEpoch:turn.controlEpoch,requestId:'stop-current'});
  expect(await until((m:any)=>m.requestId==='stop-current'&&['ack','error'].includes(m.type))).toMatchObject({type:'ack'});
  await next(1);
  expect((await request('target',{handle,arguments:{}})).value).toMatchObject({reason:'expired_session',dispatch:'not_sent'});
  expect((await check('runner.inspect','testing')).result).toBe('403 expired_session');
  expect((await check('runner.inspect','sshme')).result).toBe('403 expired_session');
  await finish(2);
 });
},30000);

it.each(['once','borrow'] as const)('expires the %s login and its handles at the goal boundary',async login=>{
 await goalFixture(async({next,check,request,finish})=>{
  const args={query:'runner.inspect',origin:'sshme',intent:login==='borrow'?'test':'assist'};
  const {handle}=(await request('search',args)).value.matches[0];
  expect((await request('target',{handle,arguments:{}})).value).toMatchObject({purpose:'sshme',status:'observed'});
  await next(0);
  expect((await request('target',{handle,arguments:{}})).value).toMatchObject({reason:'stale_handle',dispatch:'not_sent'});
  expect((await request('search',args)).value).toMatchObject({matches:[],dispatch:'not_sent'});
  if(login==='borrow'){
   const {matches,reason,dispatch}=(await request('search',{query:'runner.exec',intent:'test'})).value;
   expect([matches.length,reason,dispatch]).toEqual([0,'temporary_target_expired','not_sent']);
  }
  expect((await check('runner.inspect','testing')).result).toBe('ok');
  await finish(1);
 },login);
},30000);

it('retains the original unsettled command across browser detachment and native goal continuation',async()=>{
 await goalFixture(async({next,request,check,socket,open,manager,native,saved,turns})=>{
  const accepted:string[]=[];
  manager.run=async(id:string,op:any)=>{
   accepted.push(id+':'+op.kind);
   return {code:255,stdout:'',stderr:''};
  };
  const command=async()=>{
   const {handle}=await check('runner.exec','sshme');
   return (await request('exec',{handle,arguments:{command:'synthetic-operation',environment:'windows'}})).value;
  };
  await next(0);
  const original=await command();
  expect(original).toMatchObject({dispatch:'unknown',workRef:expect.any(String),operationId:expect.any(String)});
  const {handle}=await check('runner.inspect','sshme');
  // The next run starts with no attached Web client.
  socket.close();await once(socket,'close');
  await writeFile(join(native,'finish-remote-1'),'1');
  await writeFile(join(native,'next-remote-1'),'1');
  await expect.poll(async()=>(await request('target',{handle,arguments:{}})).value.reason,{timeout:5000}).toBe('stale_handle');
  // Follow the server's normal reconnect path. No additional prompt is sent.
  const viewer=await open();
  expect(viewer.frames.some((m:any)=>m.type==='error')).toBe(false);
  const {workRef,operationId}=original;
  const lookup=(await request('search',{query:'runner.exec',resume:workRef})).value;
  expect(lookup).toMatchObject({workRef,operationId,reason:'reconcile_required',matches:[],dispatch:'not_sent'});
  expect(await command()).toMatchObject({workRef,operationId,status:'effect_unknown',replay:true,canReplay:false});
  expect(await turns()).toHaveLength(1);
  expect(accepted).toEqual([saved.runner.id+':exec']);
  await writeFile(join(native,'finish-remote-2'),'1');
  await viewer.until((m:any)=>m.event?.type==='agent_settled');
 });
},30000);

it('does not grant a refreshed project the old goal run even when the native generation has not changed',async()=>{
 await goalFixture(async({task,next,request,check,finish,manager})=>{
  const before=relayGeneration(await task());
  const {handle}=await check('runner.exec','testing');
  // Model an out-of-band repository update with the same task and native binding.
  (await task()).repositoryRevision=42;
  expect(relayGeneration(await task())).toBe(before);
  await next(0);
  const result=(await request('search',{query:'runner.exec',origin:'testing'})).value;
  expect([result.matches?.length,result.dispatch,result.reason]).toEqual([0,'not_sent','binding_changed']);
  expect((await request('exec',{handle,arguments:{environment:'windows',command:'old-project'}})).value)
   .toMatchObject({dispatch:'not_sent'});
  expect(manager.run.mock.calls.filter(([,op]:any)=>op.kind==='exec')).toHaveLength(0);
  await finish(1);
 });
},30000);

it('starts one queued Web input after a goal without rotating the current handles at admission',async()=>{
 await goalFixture(async({next,check,request,first,send,until,finish,turns,events,native})=>{
  await next(0);
  const {handle}=await check('runner.inspect','sshme');
  const requestId='web-'+randomUUID();
  send({type:'prompt',mode:'follow_up',requestId,text:'fixture:manual-after-goal',sshmeRelation:first.relation});
  expect(await until((m:any)=>m.requestId===requestId&&['ack','error'].includes(m.type))).toMatchObject({type:'ack',operation:'follow_up'});
  expect((await request('target',{handle,arguments:{}})).value).toMatchObject({status:'observed',purpose:'sshme'});
  await finish(1);
  await until((m:any)=>m.event?.type==='agent_start'&&m.requestId===requestId);
  expect((await check('runner.inspect','sshme')).result).toBe('ok');
  expect((await request('target',{handle,arguments:{}})).value).toMatchObject({reason:'stale_handle'});
  await writeFile(join(native,'finish-remote-4'),'1');
  await expect.poll(()=>events('agent_settled'),{timeout:5000}).toBe(3);
  expect(await turns()).toHaveLength(2);
 });
},30000);

it('cannot restore revoked tools on a subsequent goal turn',async()=>{
 await goalFixture(async({next,revoke,check,request,finish})=>{
  await next(0);
  const {handle}=await check('runner.exec','testing');
  await revoke();
  await next(1);
  for(const origin of ['sshme','testing'])
   expect((await request('search',{query:'runner.exec',origin})).value).toMatchObject({reason:'permission_revoked',dispatch:'not_sent'});
  expect((await request('exec',{handle,arguments:{environment:'windows',command:'after-revocation'}})).value)
   .toMatchObject({reason:'permission_revoked',dispatch:'not_sent'});
  await finish(2);
 });
},30000);
