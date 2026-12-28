import {expect} from 'vitest';
import {once} from 'node:events';
import {MessageChannel} from 'node:worker_threads';
import {join} from 'node:path';
import {request} from 'node:http';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {HostServer} from '../src/host/server.js';
import {TransferServer} from '../src/host/transfer.js';
import {Workspaces} from '../src/host/workspaces.js';
import {WebServer} from '../src/web/server.js';
import {GiteaAuth} from '../src/web/auth.js';
import {observeGroup,primeGroup} from '../scripts/lib/rolling-owner.mjs';
import {RollingController} from '../scripts/lib/rolling-controller.mjs';
import * as members from '../scripts/lib/release-members.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';
import type {rollingFixture} from './rolling-fixture.js';
import {openTools} from './rolling-tools.js';
import {openPages} from './rolling-pages.js';

const engines={alice:'codex',bob:'pi'} as const;
type User=keyof typeof engines;
type Group=Awaited<ReturnType<typeof rollingFixture>>;

// The synthetic child is local. Each dispatch reaching its port creates a
// distinct run, even if an earlier delivery had the same parent and request.
function childReceiver(){
 const {port1:agent,port2:receiver}=new MessageChannel();
 const received:{parent:object;id:string;startedAt:number}[]=[];
 function report(tokens:number,complete=false){
  const {id,startedAt}=received.at(-1)!;
  receiver.postMessage({type:'subagent_count',count:complete?0:1,
   subagents:[{id,startedAt,tokens,status:complete?'completed':'running'}]});
 }
 receiver.on('message',parent=>{
  received.push({parent,id:randomUUID(),startedAt:Date.now()});
  report(1);
 });
 return {received,report,
  dispatch(parent:object,emit:(event:object)=>void){
   agent.on('message',emit);
   agent.postMessage(parent);
  },
  close(){agent.close();receiver.close();},
 };
}

async function login(base:string,user:User){
 const start=await fetch(base+'/auth/login',{redirect:'manual'});
 const state=new URL(start.headers.get('location')!).searchParams.get('state');
 const finish=await fetch(base+'/auth/callback?code='+user+'&state='+state,{redirect:'manual',headers:{cookie:start.headers.get('set-cookie')!.split(';')[0]}});
 expect(finish.status).toBe(303);
 return finish.headers.get('set-cookie')!.split(';')[0];
}

export async function runJourney(f:Group){
 const {root,receipt,options,controllers,active,target}=f;
 const correlation='release-'+randomUUID();
 const trace={correlation,generations:[] as number[],prompts:{alice:0,bob:0},answers:0,get childStarts(){return children.received.length;},uploads:0};
 const progress=Promise.withResolvers<void>();
 const transfer=new TransferServer({host:'127.0.0.1',port:0,advertiseHost:'127.0.0.1',workdir:root,onEvent:(_,e:any)=>{
  if(e.type==='transfer_progress')progress.resolve();
  if(e.type==='transfer_complete')trace.uploads++;
 }});
 await primeGroup(controllers,receipt,options,'active');
 const gate=new RollingController({root:join(root,'journal'),controllers,members,minimumBytes:1,
  data:{assertHeld(){},observe:()=>({ownerEpoch:correlation,mount:'fixture',format:1,writer:'held',checkpoint:'idle',recovery:'idle',rollbackProtected:true})},
  probe:()=>observeGroup(controllers)});
 const change=async(side:'target'|'active',plugin?:string)=>{
  const result=await gate.apply({receipt,options,expectedGeneration:trace.generations.length,operationId:correlation+'-'+(plugin?'plugin':side),side,plugin});
  expect(result.status).toBe('active');trace.generations.push(result.generation);
 };
 const calls=new Map<string,{delta:(s:string)=>void;end:()=>void}>();
 const slots=new Map();
 const sockets:WebSocket[]=[];
 function adapter(user:User,id:string,version='A'){
  const name=user+'-'+id;
  const listeners=new Set<(event:object)=>void>();
  let streaming=false;
  const emit=(event:object)=>{for(const send of listeners)send(event);};
  const delta=(text:string)=>emit({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:text}});
  const end=()=>{streaming=false;emit({type:'agent_settled'});};
  const history=[{id:'seed',kind:'assistant',text:user+' prior answer'}];
  calls.set(name,{delta,end});
  return {
   getHistory:async()=>({entries:history,leafId:'seed'}),
   getState:async()=>({isStreaming:streaming,messageCount:1}),
   getModels:async()=>({current:{provider:'local',id:'model'},models:[],thinkingLevel:'low',thinkingLevels:['low']}),
   getCommands:async()=>[],getExtensions:async()=>[],
   executionIdentity:()=>({engine:engines[user],nativeId:id,state:'connected'}),
   backgroundState:async()=>({known:true,active:0}),
   onEvent(fn:(e:object)=>void){listeners.add(fn);return ()=>listeners.delete(fn);},
   async prompt(){
    trace.prompts[user]++;streaming=true;emit({type:'agent_start'});
    if(id!=='task'){delta('new-'+version);end();return;}
    if(user==='alice'){
     const {conversationId,requestId,nativeId,ownerEpoch,workerInstance}=await executionOf(user,id);
     children.dispatch({user,conversationId,requestId,nativeId,ownerEpoch,workerInstance},emit);
     delta('alpha-first ');
    }else emit({type:'extension_ui_request',method:'confirm',id:'question',title:'Continue?',message:'Verify receipt'});
   },
   async respondUi(){trace.answers++;end();},
   async stop(){listeners.clear();},
   async abort(){throw Error('unexpected abort');},
  };
 }
 for(const user of ['alice','bob'] as const){
  const workdir=join(root,user),workspaces=new Workspaces(join(workdir,'projects'),{taskRoot:join(workdir,'tasks')});
  await workspaces.createChatConversation('task',engines[user]);
  await workspaces.setNativeBinding('task',{state:'bound',id:'task'});
  const factory={create:async({sessionId}:any)=>adapter(user,sessionId),list:async()=>[],delete:async()=>false,
   engines:async()=>[{id:engines[user],available:true}],engineAvailability:async(id:string)=>({id,available:true})};
  slots.set(user,{workdir,workspaces,factory});
 }
 const host=new HostServer({port:0,token:'transport',requireUser:true,transfer,factory:slots.get('alice').factory,
  business:controllers.host,scopeForUser:user=>slots.get(user)});
 const executionOf=async(user:User,id:string)=>(await fetch(
  'http://127.0.0.1:'+host.address().port+'/api/conversations/'+id+'/execution',
  {headers:{authorization:'Bearer transport','x-pi-coffee-user':user}})).json();
 const auth=new GiteaAuth({giteaUrl:'http://fixture.invalid',clientId:'synthetic',clientSecret:correlation,allowedUsers:['alice','bob'],
  fetch:async(url,init)=>String(url).endsWith('access_token')?Response.json({access_token:JSON.parse(String(init?.body)).code})
   :Response.json({login:new Headers(init?.headers).get('authorization')?.split(' ')[1]})});
 const children=childReceiver();
 let web:WebServer|undefined,pages,tools,upload;
 try{
  await transfer.start();await host.start();
  const backend='127.0.0.1:'+host.address().port;
  web=new WebServer({port:0,auth,hostToken:'transport',hostUrl:'ws://'+backend+'/host',business:controllers.web,browser:controllers.browser});
  await web.start();
  const url='http://127.0.0.1:'+web.address().port;
  const cookies={alice:await login(url,'alice'),bob:await login(url,'bob')};
  const headers=(user:User)=>({origin:url,cookie:cookies[user]});
  const api=(user:User,action:object)=>fetch(url+'/api/workspace',{method:'POST',headers:{...headers(user),'content-type':'application/json'},body:JSON.stringify(action)});
  const attach=async(user:User,id='task')=>{
   const ws=new WebSocket(url.replace('http:','ws:')+'/ws',{headers:headers(user)});
   sockets.push(ws);
   const frames:any[]=[];
   ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
   const send=(row:any)=>ws.send(JSON.stringify({v:1,...row}));
   const wait=(fn:(frame:any)=>boolean)=>expect.poll(()=>frames.find(fn),{timeout:10000});
   await once(ws,'open');
   send({type:'open',nativeProtocol:1,sessionId:id});
   await wait(row=>row.type==='history'||row.type==='error').toMatchObject({type:'history',entries:[{text:user+' prior answer'}]});
   return {frames,send,wait,async disconnect(){const closed=once(ws,'close');ws.close();await closed;}};
  };
  const alice=await attach('alice'),bob=await attach('bob'),viewer=await attach('alice');
  pages=await openPages({url,cookies,build:active.parts.client.digest});
  const prompt=async(link:typeof alice,id:string,expected:string)=>{
   link.send({type:'prompt',requestId:id,text:correlation});
   await link.wait(row=>row.requestId===id).toMatchObject({type:'ack',businessDigest:expected});
  };
  await prompt(alice,'first',active.parts.logic.digest);await prompt(bob,'ask',active.parts.logic.digest);
  await bob.wait(row=>row.event?.id==='question').toBeDefined();
  const stream=calls.get('alice-task')!;
  const original=alice.frames.find(row=>row.type==='opened');
  const childEvent=(row:any)=>row.event?.type==='subagent_count';
  await alice.wait(childEvent).toBeDefined();
  const firstChild=alice.frames.find(childEvent);
  expect(firstChild).toMatchObject({sessionId:'task',requestId:'first',event:{count:1,
   subagents:[{status:'running',tokens:1}]}});
  const child=firstChild.event.subagents[0];
  const parent=await executionOf('alice','task');
  expect(parent).toMatchObject({state:'connected',engine:'codex',ownerEpoch:original.ownerEpoch,
   requestId:'first',workerInstance:expect.any(String)});
  const sent=[{parent:{user:'alice',conversationId:'task',requestId:'first',nativeId:'task',
   ownerEpoch:original.ownerEpoch,workerInstance:parent.workerInstance},id:child.id,startedAt:child.startedAt}];
  expect(children.received).toEqual(sent);
  await viewer.wait(childEvent).toMatchObject({requestId:'first',event:{subagents:[child]}});
  await viewer.disconnect();
  await pages.hold();
  const grant=await (await api('bob',{action:'files',id:'task'})).json();
  const path=url+'/api/localsend/v2/';
  const payload='one-two';
  const prepare=await fetch(path+'prepare-upload?'+new URLSearchParams({scope:grant.scope,token:grant.token}),{
   method:'POST',headers:headers('bob'),body:JSON.stringify({files:{f:{fileName:'proof.txt',size:payload.length,sha256:sha256(payload)}}})});
  expect(prepare.status).toBe(200);
  const ready=await prepare.json(),endpoint=path+'upload?'+new URLSearchParams({sessionId:ready.sessionId,fileId:'f',token:ready.files.f});
  expect((await fetch(endpoint,{headers:headers('alice'),method:'POST',body:payload})).status).toBe(403);
  const published=Promise.withResolvers<any>();
  upload=request(endpoint,{method:'POST',headers:{...headers('bob'),'content-length':payload.length}},res=>{
   let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>published.resolve({code:res.statusCode,text}));
  });
  upload.on('error',()=>published.resolve({code:0}));
  upload.write('one');
  await Promise.race([progress.promise,uploadTimeout(8000)]);
  tools=await openTools(f,correlation);await tools.hold();
  await change('target');
  await tools.switched();
  stream.delta('alpha-next ');
  upload.end('-two');
  const saved=await published.promise;
  expect(saved.code).toBe(200);
  expect(JSON.parse(saved.text).sha256).toBe(sha256(payload));
  await pages.wake(target.parts.client.digest);
  const reattached=await attach('alice');
  expect(reattached.frames.find(row=>row.type==='opened')).toMatchObject({ownerEpoch:original.ownerEpoch,
   state:{subagents:[child],runningSubagents:1}});
  children.report(13);
  await reattached.wait(row=>row.event?.subagents?.[0]?.tokens===13).toMatchObject({requestId:'first',
   event:{subagents:[{...child,tokens:13}]}});
  expect(children.received).toEqual(sent);
  bob.send({type:'ui_response',requestId:'answer',id:'question',confirmed:true});
  await bob.wait(row=>row.requestId==='answer').toMatchObject({type:'ack'});
  const created=await api('alice',{action:'conversation',workspaceKind:'chat',engine:'codex',id:'next'});
  expect(created.status).toBe(200);
  expect(created.headers.get('x-pi-coffee-web-handler')).toBe(target.parts.handler.digest);
  const next=await attach('alice','next');
  await prompt(next,'new',target.parts.logic.digest);
  // Only the admission code changes in this group, not the new-task CLI.
  await next.wait(row=>row.event?.type==='agent_settled').toBeDefined();
  expect(next.frames.flatMap(row=>row.event?.assistantMessageEvent?.delta??[])).toEqual(['new-A']);
  await tools.fault(()=>change('active','runner.inspect'));
  const restoredPlugin=controllers.tools.current('runner.inspect');
  expect(restoredPlugin?.digest).toBe(active.parts['runner.inspect'].digest);
  expect(controllers.web.observe().activeDigest).toBe(target.parts.handler.digest);
  expect(controllers.host.observe().activeDigest).toBe(target.parts.logic.digest);
  stream.delta('alpha-last');stream.end();
  await alice.wait(row=>row.event?.type==='agent_settled').toBeDefined();
  const drain=host.drainExecutor({user:'alice',taskId:'task',engine:'codex',expectedNativeId:'task',expectedOwnerEpoch:original.ownerEpoch},
    {engine:'codex',version:'B',preflight:async()=>{},writers:async()=>'quiescent',resume:async()=>adapter('alice','task','B') as any},{intervalMs:50});
  await expect.poll(()=>drain.observe().reason).toBe('children');
  children.report(25);
  await alice.wait(row=>row.event?.subagents?.[0]?.tokens===25).toMatchObject({
   event:{count:1,subagents:[{...child,tokens:25}]}});
  expect(await executionOf('alice','task')).toMatchObject({ownerEpoch:original.ownerEpoch,workerInstance:parent.workerInstance});
  expect(drain.observe().reason).toBe('children');
  children.report(30,true);
  await alice.wait(row=>row.event?.subagents?.[0]?.tokens===30).toMatchObject({
   event:{count:0,subagents:[{...child,tokens:30,status:'completed'}]}});
  await expect.poll(async()=>{
   const task=await slots.get('alice').workspaces.lookup('task');
   const {status,version,reason}=drain.observe();
   return {status,version,reason,run:task.runState,last:task.lastRunStatus};
  },{timeout:5000}).toEqual({status:'retired',version:'B',run:'idle',last:'settled'});
  const execution=await executionOf('alice','task');
  expect(execution).toMatchObject({nativeId:'task',version:'B',state:'connected'});
  expect(execution.ownerEpoch).not.toBe(original.ownerEpoch);
  await change('active');await tools.restored();
  expect(controllers.tools.current('runner.inspect')).toBe(restoredPlugin);
  const restored=await api('bob',{action:'conversation',workspaceKind:'chat',engine:'pi',id:'post-rollback'});
  expect(restored.status).toBe(200);
  expect(restored.headers.get('x-pi-coffee-web-handler')).toBe(active.parts.handler.digest);
  const after=await attach('bob','post-rollback');
  await prompt(after,'after',active.parts.logic.digest);
  await after.wait(row=>row.event?.type==='agent_settled').toBeDefined();
  expect(after.frames.flatMap(row=>row.event?.assistantMessageEvent?.delta??[])).toEqual(['new-A']);
  await pages.back(active.parts.client.digest);
  expect(children.received).toEqual(sent);
  expect(alice.frames.filter(childEvent).map(row=>row.event.subagents[0].tokens)).toEqual([1,13,25,30]);
  expect(bob.frames.some(childEvent)).toBe(false);
  expect(alice.frames.flatMap(row=>row.event?.assistantMessageEvent?.delta??[])).toEqual(['alpha-first ','alpha-next ','alpha-last']);
  expect(bob.frames.some(row=>row.event?.assistantMessageEvent?.delta)).toBe(false);
  expect((await fetch(endpoint,{headers:headers('bob'),method:'POST',body:payload})).status).toBe(409);
  console.log(JSON.stringify({...trace,entry:[active.parts.client.digest,target.parts.client.digest],
    host:[active.parts.logic.digest,target.parts.logic.digest],web:[active.parts.handler.digest,target.parts.handler.digest],
    tool:[active.parts['runner.inspect'].digest,target.parts['runner.inspect'].digest],handoff:execution.version}));
  return trace;
 }finally{
  children.close();upload?.destroy();
  for(const socket of sockets)socket.terminate();
  await pages?.close();await tools?.close();await web?.close();await host.close();await transfer.close();
 }
}
function uploadTimeout(ms:number){return new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Upload not admitted')),ms);timer.unref();});}
