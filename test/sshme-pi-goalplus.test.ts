import {expect,it,vi} from 'vitest';
import {createServer,type ServerResponse} from 'node:http';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {HostSession} from '../src/host/session.js';
import {Workspaces} from '../src/host/workspaces.js';
import {RunnerManager} from '../src/host/runners.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {resolveHostPiExtensions} from '../src/host/pi-extensions.js';
import type {CoffeeEndpoint} from '../src/host/tool-registry/client.js';
import {ordinary,workContinuity} from './fixtures/work-continuity.js';

it.each(['waiting','queued','running','resumed','race'])('keeps Pi GoalPlus alive through tool restoration (%s)',async phase=>{
 const root=await mkdtemp(join(tmpdir(),'pi-goal-recovery-')),trace=join(root,'inputs');
 let online=false;
 const dispose=vi.fn();
 const factory=new RpcPiSessionFactory({
  cliPath:resolve('test/fixtures/pi-goalplus-recovery.mjs'),cwd:root,sessionDir:join(root,'sessions'),
  extensions:resolveHostPiExtensions({PI_COFFEE_XAI_OAUTH:'off',PI_COFFEE_SUBAGENTS:'off',PI_COFFEE_WEB:'off',
   PI_COFFEE_LSP:'off',PI_COFFEE_HANDOFF:'off',PI_COFFEE_GOALPLUS:'on'}),
  env:{PI_COFFEE_INITIAL_MODE:'work',FIXTURE_PI_GOAL:phase,FIXTURE_PI_INPUTS:trace},
  coffeeTools:async()=>online?{url:'http://127.0.0.1:1/coffee-tools',token:'synthetic'}:undefined,
  workStatus:async()=>({url:'http://127.0.0.1:1/work-status',token:'fixture',toolsRestored:()=>online,dispose})
 });
 const session=new HostSession({factory});
 const send=async(text:string)=>{
  const id='web-'+randomUUID();
  await session.preparePrompt(id,false,undefined,0,undefined,'web');
  await session.prompt(id,text);
 };
 try{
  await session.start();
  const original=session.execution()?.ownerEpoch;
  expect(original).toBeTruthy();
  await send(phase);
  online=true;
  const end=phase==='waiting'||phase==='running'?'complete':'paused';
  await send(end);
  expect(dispose).not.toHaveBeenCalled();
  expect(session.execution()?.ownerEpoch).toBe(original);
  await send('next');
  expect(dispose).toHaveBeenCalledOnce();
  expect(session.execution()?.ownerEpoch).not.toBe(original);
  expect((await readFile(trace,'utf8')).trim().split('\n')).toEqual([phase,end,'next']);
 }finally{await session.stop();await rm(root,{recursive:true,force:true});}
},15000);

// The real CLI, bundled GoalPlus, Work tool extension and Host run intact.
// The completion stream and target receivers are synthetic.
it.each(['uninterrupted','reordered RPC, reconnect and Stop','one-use and revocation'])('renews Work on self-triggered Pi GoalPlus turns (%s)',async mode=>{
 const reordered=mode.startsWith('reordered'),onceOnly=mode.startsWith('one-use');
 const root=await mkdtemp(join(tmpdir(),'coffee-goalplus-'));
 const agentDir=join(root,'agent'),id=randomUUID();
 const requests:{res:ServerResponse;last:any;tools:string[]}[]=[];
 let steered=0;
 const password='SYNTHETIC-PRIVATE-GOAL-LOGIN';
 let leaked=false,calls=0;
 const model=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;
  leaked||=raw.includes(password);
  const {messages,tools}=JSON.parse(raw);
  const last=messages.at(-1);
  const steering=last.role==='user'&&(typeof last.content==='string'?last.content:last.content[0].text)===ordinary;
  if(steering)steered++;
  requests.push({res,last:steering?messages.at(-2):last,tools:tools.map((t:any)=>t.function.name)});
 });
 model.listen(0,'127.0.0.1');await once(model,'listening');
 let host:HostServer|undefined,socket:WebSocket|undefined,endpoint:CoffeeEndpoint|undefined;
 try{
  await mkdir(agentDir);
  await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{
   baseUrl:'http://127.0.0.1:'+(model.address() as any).port+'/v1',api:'openai-completions',apiKey:'synthetic',
   models:[{id:'fixture',name:'fixture',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024}]
  }}}));
  await writeFile(join(agentDir,'settings.json'),JSON.stringify({retry:{enabled:false},compaction:{enabled:false}}));
  const src=join(root,'source');await mkdir(src);
  const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=test@localhost',...args],{cwd:src});
  await git('init','-b','main');await git('commit','--allow-empty','-m','fixture');
  const workspaces=new Workspaces(join(root,'projects'));
  const project=await workspaces.registerProject('fixture',src);
  const task=await workspaces.createConversation(project.id,undefined,id,'pi');
  const sshme=new RunnerManager(join(root,'personal'),'sshme'),personal=sshme.forConversation(id);
  const runners=new RunnerManager(join(root,'testing'));
  const machine={platform:'windows',username:'fixture',port:22,workdir:''};
  await runners.handleWeb({action:'save',runner:{...machine,name:'lab',host:'lab.invalid'}});
  runners.run=vi.fn(async()=>{throw Error('unexpected test dispatch');});
  const received:string[]=[];
  personal.run=async (target,op)=>{
   if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
   received.push(target+':'+op.kind);
   return {code:255,stdout:'',stderr:''};
  };
  const open=vi.fn(async()=>{throw Error('discovery must not open a desktop');});
  const factory=new RpcPiSessionFactory({
   ...(reordered?{cliPath:resolve('test/fixtures/pi-goalplus-order.mjs')}:{}),
   agentDir,cwd:task.cwd,sessionDir:join(root,'sessions'),provider:'fixture',model:'fixture',
   env:{PI_OFFLINE:'1',PI_COFFEE_INITIAL_MODE:'work'},args:['--offline','--no-skills','--no-extensions'],
   extensions:resolveHostPiExtensions({PI_COFFEE_XAI_OAUTH:'off',PI_COFFEE_SUBAGENTS:'off',PI_COFFEE_WEB:'off',PI_COFFEE_LSP:'off',
    PI_COFFEE_HANDOFF:'off',PI_COFFEE_GOALPLUS:'on'}),
   coffeeTools:async taskId=>endpoint=await host!.coffeeForTask(undefined,taskId)
  });
  host=new HostServer({host:'127.0.0.1',port:0,token:'fixture',workspaces,factory,sshme,runners,
   desktopProvider:{id:'desktop-runner',version:'0.16.0-rc.1',open,capabilities:[
    {name:'desktop.inspect',effect:'observe',description:'Read a window',inputSchema:{type:'object',
     additionalProperties:false,properties:{window:{type:'string'}}}}
   ]}});
  await host.start();
  const frames:any[]=[];
  const send=(value:object)=>socket!.send(JSON.stringify({v:1,...value}));
  const attach=async()=>{
   const start=frames.length;
   socket=new WebSocket('ws://127.0.0.1:'+host!.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
   socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
   await once(socket,'open');
   send({type:'open',sessionId:id,nativeProtocol:1});
   await expect.poll(()=>frames.slice(start).some(f=>f.type==='history'),{timeout:20000}).toBe(true);
  };
  const count=(event:string)=>frames.filter(f=>f.event?.type===event).length;
  const wait=async()=>{await expect.poll(()=>frames.find(f=>f.type==='error')?.code??requests.length,
    {timeout:10000,interval:20}).toBe(1);return requests[0];};
  const reply=(tool?:string,args:object={})=>{
   const {res,tools}=requests.shift()!;
   if(tool)expect(tools).toContain(tool);
   const call='call-'+(++calls);
   const delta=tool?{role:'assistant',tool_calls:[{index:0,id:call,type:'function',
    function:{name:tool,arguments:JSON.stringify(args)}}]}:{role:'assistant',content:'Stage finished.'};
   const chunk=(data:object,finish:string|null)=>'data: '+JSON.stringify({id:call,object:'chat.completion.chunk',
    created:1,model:'fixture',choices:[{index:0,delta:data,finish_reason:finish}]})+'\n\n';
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end(chunk(delta,null)+chunk({},tool?'tool_calls':'stop')+'data: [DONE]\n\n');
  };
  const invoke=async(name:string,args:object={})=>{
   reply(name,args);
   const {last}=await wait();
   expect(last.role).toBe('tool');
   const text=typeof last.content==='string'?last.content:last.content[0].text;
   try{return JSON.parse(text);}catch{return {reason:text.slice(0,120)};}
  };
  const readGoal=async()=>{
   const {goalId,revision,runId,reason}=await invoke('goalplus_read');
   expect(reason).toBeUndefined();expect(runId).toBeTruthy();
   return {goalId,revision,runId};
  };
  const block=async(identity:object)=>{
   const result=await invoke('goalplus_block',{...identity,dependency:'user',reason:'Waiting for login',evidence:'No permission'});
   expect(result.status).toBe('blocked');
   reply();
  };
  await attach();
  const journey=mode==='uninterrupted'?await workContinuity('http://127.0.0.1:'+host.address().port,id,root,personal,endpoint!):undefined;
  // Prepare a real paused native goal. The single authenticated Work input
  // resumes it. A plain steer joins that first run before three automatic starts.
  send({type:'prompt',requestId:'prepare-goal',text:'/goal Check the configured remote machines'});
  await wait();await block(await readGoal());
  await expect.poll(()=>count('agent_settled'),{timeout:5000}).toBe(1);
  const saved=await personal.handle({action:'save',...(!onceOnly?{continuous:true}:{}),runner:{...machine,name:'home',host:'home.invalid',password}}) as any;
  expect(saved.runner.hasPassword).toBe(true);
  const input=await personal.handle({action:'sshme',id:saved.runner.id,request:'继续',multiResource:true,
   ...(onceOnly?{temporaryTest:true}:{resumable:true,desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision})}) as any;
  send({type:'prompt',requestId:input.requestId,text:input.prompt});
  const runIds=new Set<string>();
  let previous:string|undefined;
  let uncertain:{workRef:string;operationId:string}|undefined;
  for(let step=0;step<4;step++){
   await wait();
   if(reordered&&step===2)await attach();
   let identity=await readGoal();runIds.add(identity.runId);
   if(step===0){
    const plan=[1,2,3,4].map(n=>({title:'Verify remote stage '+n,criteria:['c1']}));
    expect((await invoke('goalplus_tasks',{...identity,plan})).status).toBe('planned');
    identity=await readGoal();
   }
   const align={number:step+1,rationale:'Verify the configured destinations with isolated receivers.'};
   expect((await invoke('goalplus_tasks',{...identity,align})).status).toBe('aligned');
   if(step===0){
    const audit=await invoke('goalplus_checkpoint',{...identity,stage:'Review previously blocked setup',
     criteria:[{id:'c1',state:'reopen'}],constraints:[]});
    expect(audit.status).toBe('audited');
   }
   const find=async(query:string,origin:string)=>{
    const result=await invoke('coffee_tools_search',{query,origin,intent:origin==='testing'||onceOnly?'test':'assist'});
    const hit=result.matches?.find((m:any)=>m.name===query&&m.origin===origin);
    const lifecycle=frames.flatMap(({event:e})=>e?.entry?.customType==='pi-goalplus:state'?
     [e.entry.data.goal?.dispatch?.phase??e.entry.data.goal?.status]:
     ['agent_start','agent_settled'].includes(e?.type)?[e.type]:[]);
    expect(hit?.handle?'ok':result.reason,'Pi step '+step+' '+origin+' '+query+' '+lifecycle.join('/')).toBe('ok');
    return hit.handle;
   };
   const target=(handle:string)=>invoke('coffee_tools_call',{handle,arguments:{}});
   if(onceOnly&&step===2){
    const revoked=await invoke('coffee_tools_search',{query:'runner.exec',origin:'testing'});
    expect(revoked).toMatchObject({reason:'permission_revoked',matches:[],dispatch:'not_sent'});
    await block(identity);break;
   }
   if(previous)expect(await target(previous)).toMatchObject({reason:'stale_handle',dispatch:'not_sent'});
   if(onceOnly&&step===1){
    const expired=await invoke('coffee_tools_search',{query:'runner.exec',intent:'test'});
    expect(expired).toMatchObject({matches:[],reason:'temporary_target_expired',dispatch:'not_sent'});
   }else{
    const home=await find('runner.inspect','sshme');
    expect(home===previous).toBe(false);
    expect(await target(home)).toMatchObject({status:'observed',purpose:'sshme',alias:saved.runner.id.slice(0,8)});
    previous=home;
    if(!onceOnly)await find('desktop.inspect','sshme');
   }
   expect(await target(await find('runner.inspect','testing'))).toMatchObject({status:'observed',purpose:'testing',testingPolicy:'allowed'});
   if(journey)await journey.step(step,(tool,args)=>invoke(tool==='search'?'coffee_tools_search':'coffee_tools_call',args),saved.runner.id,async()=>{
    const requestId='web-'+randomUUID();
    send({type:'prompt',mode:'steer',text:ordinary,requestId,sshmeRelation:input.relation});
    await expect.poll(()=>frames.some(f=>f.type==='ack'&&f.requestId===requestId),{timeout:5000}).toBe(true);
    socket!.close();await once(socket!,'close');await attach();
   });
   if(journey&&step===0){
    // GoalPlus requires a fresh goal read and alignment after steering.
    expect(await readGoal()).toEqual(identity);
    expect((await invoke('goalplus_tasks',{...identity,align})).status).toBe('aligned');
   }
   if(onceOnly&&step===1)await host.revokeTools(undefined,id);
   if(reordered&&step>0){
    const execute=async()=>invoke('coffee_tools_call',{handle:await find('runner.exec','sshme'),
     arguments:{environment:'windows',command:'synthetic-command'}});
    if(step===1){
     expect(frames.some(f=>f.event?.fixtureReplayed===true)).toBe(true);
     expect([count('agent_start'),count('agent_settled')]).toEqual([3,2]);
     uncertain=await execute();
     expect(uncertain).toMatchObject({dispatch:'unknown',operationId:expect.any(String),workRef:expect.any(String)});
    }else{
     const {workRef,operationId}=uncertain!;
     const lookup=await invoke('coffee_tools_search',{query:'runner.exec',resume:workRef});
     expect(lookup).toMatchObject({matches:[],reason:'reconcile_required',operationId,workRef,dispatch:'not_sent'});
     expect(await execute()).toMatchObject({operationId,workRef,replay:true,status:'effect_unknown'});
     const steer='补充合成状态';
     send({type:'prompt',mode:'steer',text:steer,requestId:'web-'+randomUUID(),sshmeRelation:input.relation});
     await expect.poll(()=>frames.some(f=>f.type==='ack'&&f.operation==='steer'),{timeout:5000}).toBe(true);
     reply();
     expect(JSON.stringify((await wait()).last).includes(steer)).toBe(true);
     const inspect=async()=>{
      const res=await fetch(endpoint!.url,{method:'POST',headers:{authorization:'Bearer '+endpoint!.token},
       body:JSON.stringify({tool:'call',args:{handle:previous,arguments:{}}})});
      return res.json();
     };
     expect(await inspect()).toMatchObject({status:'observed',purpose:'sshme'});
     const controlEpoch=frames.findLast(f=>f.controlEpoch)?.controlEpoch;
     const starts=count('agent_start');
     send({type:'abort',requestId:'stop-goal',controlEpoch});
     await expect.poll(()=>frames.some(f=>f.type==='ack'&&f.requestId==='stop-goal'),{timeout:5000}).toBe(true);
     await expect.poll(()=>frames.some(f=>f.event?.fixtureLateStart===true),{timeout:5000}).toBe(true);
     expect(await inspect()).toMatchObject({reason:'expired_session',dispatch:'not_sent'});
     expect(count('agent_start')).toBe(starts);
     break;
    }
   }
   if(step===3){await block(identity);break;}
   const audit=await invoke('goalplus_checkpoint',{...identity,taskCompleted:step+1,stage:'Observed targets',
    next:'Inspect the next stage',criteria:[{id:'c1',state:'reopen'}],constraints:[]});
   expect(audit.status).toBe('audited');
   if(reordered&&step===1){socket!.close();await once(socket!,'close');}
   reply();
  }
  if(onceOnly){
   await expect.poll(()=>count('agent_settled'),{timeout:5000}).toBe(4);
  }else if(!reordered){
   await expect.poll(()=>count('agent_settled'),{timeout:5000}).toBe(5);
   expect(steered).toBe(1);
   expect(runIds.size).toBe(4);
   const starts=frames.filter(f=>f.event?.type==='agent_start');
   expect(starts.map(f=>f.requestId)).toEqual(['prepare-goal',input.requestId,undefined,undefined,undefined]);
  }
  expect(leaked||JSON.stringify(frames).includes(password)).toBe(false);
  expect(open).not.toHaveBeenCalled();expect(runners.run).not.toHaveBeenCalled();
  expect(received).toEqual(reordered?[saved.runner.id+':exec']:[]);
 }finally{
  socket?.terminate();model.closeAllConnections();model.close();
  await host?.close();await rm(root,{recursive:true,force:true});
 }
},70000);
