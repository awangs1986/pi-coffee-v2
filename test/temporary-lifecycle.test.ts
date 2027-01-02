import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {tmpdir} from 'node:os';
import {HostServer} from '../src/host/server.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {WebServer} from '../src/web/server.js';
import {Workspaces,type Conversation} from '../src/host/workspaces.js';
import {RunnerManager} from '../src/host/runners.js';
import {connectionIdentity} from '../src/host/sshme-continuity.js';
import type {CoffeeTools} from '../src/host/tool-registry/service.js';
import {HostSessionRegistry} from '../src/host/session.js';
import {InputQueue} from '../src/host/input-queue.js';
import {DeliveryCancelledError} from '../src/host/agent-adapter.js';
import {MAX_FRAME_BYTES} from '../src/shared/protocol.js';

const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native process');}};
const text='请在 T1 测试';
const target={host:'remote.test',username:'runner',platform:'linux',port:22,password:'synthetic-only'};
const input={action:'temporary',conversationId:'work',text,targets:[target]};
let root="",host:HostServer,web:WebServer;
afterEach(async()=>{
 if(root){
  await web?.close();await host?.close();
  await rm(root,{recursive:true,force:true});
  root='';
 }
 vi.restoreAllMocks();
});
async function setup(){
 root=await mkdtemp(join(tmpdir(),'coffee-temporary-'));
 const task:Conversation={id:'work',cwd:root,workspaceKind:'project',engine:'codex',projectId:'project-a',
  archived:false,branch:'main',createdAt:'2026-12-27T12:00:00Z',repositoryRevision:1};
 const workspaces=new Workspaces(join(root,'projects'));
 const tasks=new Map([[task.id,task]]);
 vi.spyOn(workspaces,'lookup').mockImplementation(async id=>structuredClone(tasks.get(id)));
 const personal=new RunnerManager(join(root,'alice','personal'),'sshme');
 host=new HostServer({port:0,token:'fixture',factory,requireUser:true,
   scopeForUser:user=>({factory,workspaces,runners:new RunnerManager(join(root,user,'runners')),
    sshme:user==='alice'?personal:new RunnerManager(join(root,user,'personal'),'sshme')})});
 await host.start();
 const base='http://127.0.0.1:'+host.address().port;
 web=new WebServer({port:0,hostUrl:base.replace('http:','ws:')+'/host',hostToken:'fixture',defaultUser:'alice',allowUnauthenticated:true});
 await web.start();
 const origin='http://127.0.0.1:'+web.address().port;
 const post=(value:object|string,direct=false,user='alice')=>fetch((direct?base:origin)+'/api/runners',{method:'POST',
  headers:{origin,'content-type':'application/json',...(direct?{authorization:'Bearer fixture','x-pi-coffee-user':user}:{})},
  body:typeof value==='string'?value:JSON.stringify(value)});
 const reserve=async(value:object=input)=>{
  const res=await post(value);
  expect(res.status).toBe(200);
  const body=await res.json();
  expect(body.requestId).toMatch(/^web-temporary-[a-f0-9-]{36}$/);
  expect(JSON.stringify(body)).not.toContain(target.password);
  return body.requestId as string;
 };
 const tools=(host as unknown as {coffee:CoffeeTools}).coffee;
 return {task,tasks,tools,reserve,post,workspaces,origin,personal,base};
}

it('round-trips a full prompt with images and eight credentials through Web and Host, including first Codex bind',async()=>{
 const {task,tools,reserve}=await setup();
 const images=[{type:'image' as const,mimeType:'image/png',data:'A'.repeat(128*1024)}];
 const large=text+'x'.repeat(MAX_FRAME_BYTES-images[0].data.length-1024);
 const targets=Array.from({length:8},(_,i)=>({...target,host:'machine-'+i+'.test',password:'\\'.repeat(4096)}));
 const requestId=await reserve({...input,text:large,targets,images:[{...images[0],preview:'browser-only'}]});
 const endpoint=await host.coffeeForTask('alice',task.id);
 expect(endpoint).toBeDefined();
 task.nativeBinding={state:'bound',id:'first-thread'};
 if(endpoint&&'codexBound' in endpoint)await endpoint.codexBound('first-thread');
 const begin=()=>tools.begin('alice',task.id,large,requestId,images);
 await expect(begin()).resolves.toBe(false);
 await expect(begin()).rejects.toThrow('temporary_target_expired');
});

it('rejects edited attachments, a changed checkout and a changed project revision before native delivery',async()=>{
 const {task,tools,reserve}=await setup();
 await host.coffeeForTask('alice',task.id);
 const withImage=await reserve({...input,images:[{type:'image',mimeType:'image/png',data:'a'}]});
 await expect(tools.begin('alice',task.id,text,withImage,[{type:'image',mimeType:'image/png',data:'b'}])).rejects.toThrow('temporary_target_expired');
 const revision=await reserve();
 task.repositoryRevision=2;
 await expect(tools.begin('alice',task.id,text,revision)).rejects.toThrow('temporary_target_expired');
 const moved=await reserve();
 task.cwd=join(root,'different-checkout');
 await expect(tools.begin('alice',task.id,text,moved)).rejects.toThrow('temporary_target_expired');
});

it('rejects malformed and oversized requests without reflecting raw credentials and scopes withdrawal',async()=>{
 const {tools,post,reserve}=await setup();
 for(const direct of [false,true]){
  const bad=await post('{"password":"'+target.password+'" invalid}',direct);
  expect(bad.ok).toBe(false);expect(await bad.text()).not.toContain(target.password);
  expect((await post({...input,images:[{type:'file'}]},direct)).status).toBe(400);
  expect((await post({...input,text:'x'.repeat(MAX_FRAME_BYTES)},direct)).status).toBe(400);
  expect((await post({...input,text:'/help'},direct)).status).toBe(400);
  expect((await post({...input,action:'list',text:'x'.repeat(65537)},direct)).ok).toBe(false);
 }
 const revoke=vi.spyOn(tools.temporary,'revoke');
 await reserve();
 await host.revokeTools('alice','work');
 expect(revoke).toHaveBeenCalledWith('alice','work');
});

it.each(['missing','undefined','slash','accepted'] as const)('never downgrades a temporary target to an ordinary prompt (%s)',async scenario=>{
 const sent:string[]=[];
 const registry=new HostSessionRegistry({factory:{create:async()=>({
  getState:async()=>({isStreaming:false,messageCount:1}),onEvent:()=>()=>{},stop:async()=>{},
  prompt:async(value:string)=>{sent.push(value);}
 })} as any,beforeDelivery:scenario==='missing'?undefined:async()=>scenario==='undefined'?undefined:false});
 try{
  const session=await registry.connect('work'),requestId='web-temporary-fixture';
  await session.preparePrompt(requestId);
  const delivery=session.prompt(requestId,scenario==='slash'?'/help':text);
  if(scenario==='accepted')await delivery;
  else await expect(delivery).rejects.toBeInstanceOf(DeliveryCancelledError);
  expect(sent).toEqual(scenario==='accepted'?[text]:[]);
 }finally{await registry.close();}
});

it.each(['clear','pause','stop','holdAfterStop'] as const)('withdraws only pending temporary credentials on queue %s',async action=>{
 const dropped:string[]=[];
 const q=new InputQueue({busy:()=>true,changed:()=>{},validate:async()=>{},deliver:async()=>{},
  releaseTemporary:id=>dropped.push(id)});
 await q.add(text,undefined,'web-temporary-a');
 await q.add('ordinary',undefined,'ordinary');
 await q.add(text,undefined,'web-temporary-b');
 await q.change({...q.items[0],action:'cancel'});
 expect(dropped).toEqual(['web-temporary-a']);
 q[action]();
 expect(dropped).toEqual(['web-temporary-a','web-temporary-b']);
});

it('drops a cancelled reservation even if the queue checkpoint cannot be saved',async()=>{
 const dropped:string[]=[];
 const q=new InputQueue({busy:()=>true,changed:()=>{},validate:async()=>{},deliver:async()=>{},
  persist:async rows=>{if(!rows.length)throw Error('write failed');},releaseTemporary:id=>dropped.push(id)});
 await q.add(text,undefined,'web-temporary-fixture');
 await expect(q.change({...q.items[0],action:'cancel'})).rejects.toThrow('write failed');
 expect(dropped).toEqual(['web-temporary-fixture']);
});

it('withdraws an unaccepted WS ticket without invalidating an already accepted ticket',async()=>{
 const releaseTemporary=vi.fn();
 const registry=new HostSessionRegistry({releaseTemporary,factory:{create:async()=>({
  getState:async()=>({isStreaming:false,messageCount:1}),onEvent:()=>()=>{},stop:async()=>{},
  prompt:async()=>{},abort:async()=>{}
 })} as any});
 try{
  const session=await registry.connect('work');
  await session.preparePrompt('active');
  await session.enqueue('steer',text,undefined,'web-temporary-queued');
  session.discardUnacceptedTemporary('web-temporary-queued');
  session.discardUnacceptedTemporary('web-ordinary');
  expect(releaseTemporary).not.toHaveBeenCalled();
  session.discardUnacceptedTemporary('web-temporary-rejected');
  expect(releaseTemporary).toHaveBeenCalledWith('work','web-temporary-rejected');
  await session.abort(undefined,true);
  expect(releaseTemporary).toHaveBeenCalledWith('work','web-temporary-queued');
 }finally{await registry.close();}
});


it('archives one task without retiring unrelated channels or reviving a ticket on restore',async()=>{
 const {task,tools,reserve,workspaces,origin}=await setup();
 vi.spyOn(workspaces,'archive').mockImplementation(async(_id,archived)=>{task.archived=archived;return structuredClone(task);});
 await host.coffeeForTask('alice',task.id);
 const requestId=await reserve();
 const revoke=vi.spyOn(tools,'revokeTemporary'),end=vi.spyOn(tools,'end');
 for(const action of ['archive','restore']){
  const res=await fetch(origin+'/api/workspace',{method:'POST',headers:{origin,'content-type':'application/json'},
   body:JSON.stringify({action,id:task.id})});
  expect(res.status).toBe(200);
  await res.text();
 }
 expect(revoke).toHaveBeenCalledWith('alice',task.id);
 expect(end).not.toHaveBeenCalled();
 await expect(tools.begin('alice',task.id,text,requestId)).rejects.toThrow('temporary_target_expired');
});

it('adds two private Work logins without sending a prompt or changing the default test runner',async()=>{
 const {task,post}=await setup();
 const settings=async()=>{
  const response=await post({action:'connection_settings',conversationId:task.id});
  expect(response.status).toBe(200);
  const raw=await response.text();
  expect(raw).not.toContain(target.password);
  expect(raw).not.toContain(root);
  return JSON.parse(raw);
 };
 const first=await settings();
 expect(first.connections).toEqual([]);
 for(const [name,platform] of [['日志','windows'],['构建','linux']]){
  const {editToken}=await settings();
  const request={action:'add_connection',conversationId:task.id,scope:'conversation',editToken,
   connection:{...target,name,host:platform+'.test',platform}};
  const response=await post(request);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ok:true});
  expect((await post(request)).ok).toBe(false);
 }
 const {connections}=await settings();
 expect(connections).toMatchObject([
  {scope:'conversation',name:'日志',platform:'windows',hasPassword:true},
  {scope:'conversation',name:'构建',platform:'linux',hasPassword:true},
 ]);
 expect(connections[0].target).not.toBe(connections[1].target);
 expect((await (await post({action:'list'})).json()).runners).toEqual([]);
});

it.each(['pi','codex'] as const)('%s keeps private Work login material out of the durable queue, native records and exports',async engine=>{
 const dir=await mkdtemp(join(tmpdir(),'coffee-private-work-'));
 let server:HostServer|undefined,socket:WebSocket|undefined,factory:NativeAgentFactory|undefined;
 try{
  const source=join(dir,'source');await mkdir(source);
  const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=test@localhost',...args],{cwd:source});
  await git('init','-b','main');await git('commit','--allow-empty','-m','fixture');
  const workspaces=new Workspaces(join(dir,'registry'),{taskRoot:join(dir,'tasks')});
  const project=await workspaces.registerProject('fixture',source);
  const task=await workspaces.createConversation(project.id,undefined,randomUUID(),engine);
  const sshme=new RunnerManager(join(dir,'personal'),'sshme'),runners=new RunnerManager(join(dir,'testing'));
  const codex=engine==='codex',native=join(dir,codex?'fake-threads.json':'pi-entries.jsonl');
  const pi=new RpcPiSessionFactory({cwd:task.cwd,sessionDir:dir,
   cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),env:{FAKE_PI_ENTRY_TRACE:native}});
  factory=new NativeAgentFactory({workspaces,pi,
   codex:{command:process.execPath,args:['-e','console.log("codex-cli 0.177.3")','--']},
   codexSessionOptions:()=>({codexHome:dir,cliPath:process.execPath,
    commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],model:'gpt-fake',mappingFile:join(dir,'mapping.json')})});
  server=new HostServer({port:0,token:'fixture',workspaces,sshme,runners,factory});await server.start();
  const base='http://127.0.0.1:'+server.address().port,headers={authorization:'Bearer fixture'};
  const post=async(action:string,args:object={})=>{
   const response=await fetch(base+'/api/runners',{method:'POST',headers:{...headers,'content-type':'application/json'},
    body:JSON.stringify({action,conversationId:task.id,...args})});
   expect(response.status).toBe(200);
   return response.json();
  };
  const password='SYNTHETIC-PRIVATE-RA26';
  await post('add_connection',{scope:'conversation',editToken:(await post('connection_settings')).editToken,
   connection:{...target,name:'logs',password}});
  const [saved]=(await post('connection_settings')).connections;
  expect(saved.hasPassword).toBe(true);
  const folder=join(sshme.forConversation(task.id).root,'connections',connectionIdentity(task));
  const filename=saved.target+'.password';
  expect(await readFile(join(folder,filename),'utf8').then(value=>value===password,()=>false),'saved credential').toBe(true);
  const clean=(raw:string,source:string)=>{
   // Only booleans enter failure reports, never captured records or private paths.
   expect(raw.includes(password),source+' password').toBe(false);
   expect(raw.includes(filename)||raw.includes(folder),source+' credential path').toBe(false);
  };
  socket=new WebSocket(base.replace('http:','ws:')+'/host',{headers});
  const frames:any[]=[];socket.on('message',data=>frames.push(JSON.parse(String(data))));
  await once(socket,'open');
  const send=(frame:object)=>socket!.send(JSON.stringify({v:1,...frame}));
  const until=(ready:()=>boolean)=>expect.poll(()=>frames.find(f=>f.type==='error')?.code??ready(),{timeout:7000}).toBe(true);
  send({type:'open',sessionId:task.id,nativeProtocol:1});
  await until(()=>frames.some(f=>f.type==='history'));
  const channel=(await server.coffeeForTask(undefined,task.id))!;
  // Keep the first turn open until the second has been observed on disk.
  send({type:'prompt',requestId:'web-'+randomUUID(),text:codex?'fixture:hold-first-delta':'ask: Continue?'});
  const question=()=>frames.find(f=>f.event?.type==='extension_ui_request');
  await until(()=>codex?frames.some(f=>f.event?.type==='agent_start'):!!question());
  const inventory=await fetch(channel.url,{method:'POST',headers:{authorization:'Bearer '+channel.token},
   body:JSON.stringify({tool:'search',args:{query:'connections'}})}).then(r=>r.text());
  clean(inventory,'registry');
  expect(JSON.parse(inventory).connections?.some((row:any)=>row.target===saved.target)).toBe(true);
  const requestId='web-'+randomUUID(),text='Review logs '+randomUUID();
  send({type:'prompt',mode:'follow_up',requestId,text});
  await until(()=>frames.some(f=>f.type==='ack'&&f.requestId===requestId&&f.operation==='follow_up'));
  const path=join(workspaces.root,'.coffee','input-queues',createHash('sha256').update(task.id).digest('hex')+'.json');
  const queue=await readFile(path,'utf8');
  clean(queue,'durable queue');
  expect(JSON.parse(queue).rows.some((r:any)=>r.requestId===requestId&&r.status==='pending'&&r.text===text)).toBe(true);
  if(codex)await writeFile(join(dir,'allow-remaining-deltas'),'1');
  else send({type:'ui_response',requestId:randomUUID(),id:question().event.id,confirmed:true,
   controlEpoch:question().controlEpoch,dialogCursor:question().cursor});
  await until(()=>frames.filter(f=>f.event?.type==='agent_settled').length===2);
  clean(JSON.stringify(frames),'WS');
  const records=await readFile(native,'utf8');
  clean(records,'native records');
  expect(records.includes(JSON.stringify(text))).toBe(true);
  const display=()=>readFile(join(task.taskRoot!,'history','conversation.json'),'utf8');
  await expect.poll(async()=>(await display()).includes(text),{timeout:5000}).toBe(true);
  const exported=await display();
  clean(exported,'display history');
  const history=JSON.parse(exported);
  expect(history).toMatchObject({role:'display-export-only',conversationId:task.id,engine});
  expect(history.entries.some((e:any)=>e.kind==='user'&&e.text===text)).toBe(true);
  if(codex){
   const response=await fetch(base+'/api/conversations/'+task.id+'/native-export',{headers});
   expect(response.status).toBe(200);
   const markdown=await response.text();
   clean(markdown,'native export');
   expect(markdown.includes('## User\n\n'+text)).toBe(true);
  }
 }finally{
  socket?.terminate();await server?.close();await factory?.close();await rm(dir,{recursive:true,force:true});
 }
},25000);

it('shares only the requested private login scope across Work tasks, repository changes and accounts',async()=>{
 const {post,task,tasks}=await setup();
 tasks.set('fork',{...task,id:'fork',cwd:join(root,'fork')});
 tasks.set('other',{...task,id:'other',projectId:'project-b',cwd:join(root,'other')});
 const settings=async(conversationId=task.id,user='alice')=>{
  const response=await post({action:'connection_settings',conversationId},user!=='alice',user);
  expect(response.status).toBe(200);
  return response.json();
 };
 const scopes=(rows:any[])=>rows.map(row=>row.scope);
 for(const scope of ['conversation','project','account']){
  const {editToken}=await settings();
  const response=await post({action:'add_connection',conversationId:task.id,scope,editToken,connection:{...target,name:scope}});
  expect(response.status).toBe(200);
 }
 const original=await settings();
 expect(scopes(original.connections)).toEqual(['conversation','project','account']);
 const [privateLogin,shared,global]=original.connections;
 expect((await settings('fork')).connections).toEqual([shared,global]);
 expect((await settings('other')).connections).toEqual([global]);
 expect((await settings(task.id,'bob')).connections).toEqual([]);
 const edit={action:'change_connection',conversationId:'fork',scope:'project',target:shared.target,password:'new-synthetic'};
 expect((await post({...edit,editToken:original.editToken})).ok).toBe(false);
 expect((await post({...edit,editToken:(await settings('fork')).editToken})).ok).toBe(true);
 const latest=await settings();
 expect(latest.connections[0]).toEqual(privateLogin);
 expect(latest.connections[1].target).not.toBe(shared.target);
 expect(latest.connections[2]).toEqual(global);
 const remove={action:'forget_connection',conversationId:task.id,scope:'account',editToken:latest.editToken,target:global.target};
 expect((await post(remove,true,'bob')).ok).toBe(false);
 task.projectId='project-b';task.repositoryRevision=2;
 expect((await post(remove)).ok).toBe(false);
 expect((await settings()).connections).toEqual([global]);
 expect((await post({...remove,editToken:(await settings()).editToken})).ok).toBe(true);
 expect((await settings()).connections).toEqual([]);
 expect((await settings('fork')).connections).toEqual([latest.connections[1]]);
});

it('edits the same test choices from Work settings and tools without exposing login details or overwriting a newer choice',async()=>{
 const {task,post,tools,personal}=await setup(),conversationId=task.id;
 const list=async()=> (await post({action:'connection_settings',conversationId})).json();
 const scope='project',platform='linux';
 expect((await post({action:'add_connection',conversationId,scope,editToken:(await list()).editToken,
  connection:{...target,name:'build'}})).ok).toBe(true);
 const page=await list(),stale=await list(),id=page.connections[0].target;
 const write=(page:any,action='set')=>post({action:'select_target',conversationId,editToken:page.editToken,
  version:page.testChoices.version,choice:{action,scope,platform,...(action==='set'?{target:id}:{})}});
 expect(page.testChoices).toMatchObject({choices:[],version:expect.any(String)});
 expect((await write(page)).status).toBe(200);
 expect((await write(stale,'clear')).ok).toBe(false);
 const after=await list();
 expect(after.testChoices.choices).toEqual([{scope,platform,target:id}]);
 expect(JSON.stringify(after.testChoices)).not.toContain(target.password);
 expect(JSON.stringify(after.testChoices)).not.toContain(root);
 const endpoint=(await host.coffeeForTask('alice',conversationId))!;
 endpoint.updateClient({ready:true,images:false});
 tools.rememberInput('alice',conversationId,'web-select',personal)?.();
 await tools.begin('alice',conversationId,'Run tests','web-select');
 const search=async()=>{
  const response=await fetch(endpoint.url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token},
   body:JSON.stringify({tool:'search',args:{query:'runner.exec',intent:'test',platform}})});
  return (await response.json()).matches[0];
 };
 expect(await search()).toMatchObject({selection:'project',target:id});
 expect((await write(after,'clear')).status).toBe(200);
 expect(await search()).toMatchObject({origin:'testing'});
});

it('reports a retired credential that could not be removed and retries only its cleanup',async()=>{
 const {task,personal,post}=await setup();
 const list=async()=> (await post({action:'connection_settings',conversationId:task.id})).json();
 const scope='conversation',conversationId=task.id;
 expect((await post({action:'add_connection',conversationId,scope,editToken:(await list()).editToken,
  connection:{...target,name:'logs'}})).ok).toBe(true);
 const page=await list(),saved=page.connections[0];
 const file=join(personal.forConversation(conversationId).root,'connections',connectionIdentity(task),saved.target+'.password');
 await rename(file,file+'.held');await mkdir(file);
 const remove={action:'forget_connection',conversationId,scope,target:saved.target};
 const failed=await post({...remove,editToken:page.editToken});
 expect(failed.status).toBe(409);
 expect(await failed.json()).toEqual({error:'connection_cleanup_pending'});
 await rm(file,{recursive:true});await rename(file+'.held',file);
 const pending=await list();
 expect(pending.connections).toEqual([]);
 expect(pending.cleanup).toEqual([{scope,target:saved.target}]);
 expect(JSON.stringify(pending)).not.toContain(root);
 expect((await post({...remove,editToken:pending.editToken})).ok).toBe(true);
 expect((await list()).cleanup).toEqual([]);
 await expect(stat(file)).rejects.toMatchObject({code:'ENOENT'});
});

it('retires unused private editor tickets on logout, expiry and archive even after restore',async()=>{
 const {task,post,base,origin,workspaces}=await setup();
 const list=async()=> (await post({action:'connection_settings',conversationId:task.id})).json();
 const add=(editToken:string)=>post({action:'add_connection',conversationId:task.id,scope:'account',
  editToken,connection:{...target,name:'logs'}});
 const login=await list();
 const logout=await fetch(base+'/api/revoke-files',{method:'POST',headers:{authorization:'Bearer fixture','x-pi-coffee-user':'alice'}});
 expect(logout.ok).toBe(true);await logout.text();
 expect((await add(login.editToken)).ok).toBe(false);
 const expired=await list();
 const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+601000);
 try{expect((await add(expired.editToken)).ok).toBe(false);}finally{clock.mockRestore();}
 const archived=await list();
 vi.spyOn(workspaces,'archive').mockImplementation(async(_id,value)=>{task.archived=value;return structuredClone(task);});
 for(const action of ['archive','restore']){
  const response=await fetch(origin+'/api/workspace',{method:'POST',headers:{origin,'content-type':'application/json'},
   body:JSON.stringify({action,id:task.id})});
  expect(response.ok).toBe(true);await response.text();
 }
 expect((await add(archived.editToken)).ok).toBe(false);
 const fresh=await list();
 expect(fresh.connections).toEqual([]);
 expect((await add(fresh.editToken)).ok).toBe(true);
});

it('uses the same scoped logins from Pi and Codex and fences old handles on replacement and repository change',async()=>{
 const {post,task,tasks,tools,personal}=await setup();
 tasks.set('fork',{...task,id:'fork',engine:'pi',cwd:join(root,'fork')});
 const settings=async()=> (await post({action:'connection_settings',conversationId:task.id})).json();
 for(const scope of ['conversation','project','account']){
  const response=await post({action:'add_connection',conversationId:task.id,scope,editToken:(await settings()).editToken,
   connection:{...target,name:scope,host:scope+'.test'}});
  expect(response.status).toBe(200);
 }
 const seen:string[]=[];
 tools.temporary.run=async(row,password)=>{
  seen.push(row.host);
  return {code:0,stdout:row.host+' '+password,stderr:''};
 };
 const client=async(id:string)=>{
  const endpoint=(await host.coffeeForTask('alice',id))!;
  endpoint.updateClient({ready:true,images:false});
  const begin=async()=>{
   const requestId='web-'+randomUUID();
   tools.rememberInput('alice',id,requestId,personal)?.();
   await tools.begin('alice',id,'fetch status',requestId);
  };
  const request=async(tool:string,args:object)=>{
   const response=await fetch(endpoint.url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token},
    body:JSON.stringify({tool,args,callId:randomUUID().replaceAll('-','').repeat(2)})});
   const raw=await response.text();
   expect(raw).not.toContain(target.password);
   expect(raw).not.toContain(root);
   return JSON.parse(raw);
  };
  await begin();
  return {begin,list:async()=> (await request('search',{query:'connections'})).connections,
   handle:async(target:string)=> (await request('search',{query:'runner.exec',intent:'maintain',target})).matches[0]?.handle,
   run:(handle:string)=>request(id==='fork'?'call':'exec',{handle,arguments:{environment:'posix',command:'uptime'}})};
 };
 const codex=await client(task.id),pi=await client('fork');
 const rows=await codex.list();
 expect(rows).toEqual(['conversation','project','account'].map(scope=>({target:expect.stringMatching(/^S[0-9a-f]{16}$/),
  name:scope,scope,platform:'linux'})));
 const [local,shared,global]=rows;
 expect(await pi.list()).toEqual([shared,global]);
 expect(await pi.handle(local.target)).toBeUndefined();
 for(const engine of [pi,codex]){
  expect(await engine.run(await engine.handle(shared.target))).toMatchObject({status:'verified',stdout:'project.test [redacted]'});
 }
 const stale=await pi.handle(shared.target);
 expect((await post({action:'change_connection',conversationId:task.id,scope:'project',target:shared.target,
  editToken:(await settings()).editToken,password:target.password})).ok).toBe(true);
 expect((await pi.run(stale)).status).toBe('refused');
 expect(await pi.handle(shared.target)).toBeUndefined();
 expect((await pi.run(await pi.handle(global.target))).status).toBe('verified');
 await pi.begin();
 const [replacement]=await pi.list();
 expect(replacement.target).not.toBe(shared.target);
 expect((await pi.run(await pi.handle(replacement.target))).status).toBe('verified');
 const before=await codex.handle(local.target);
 task.repositoryRevision=2;
 expect((await codex.run(before)).status).toBe('refused');
 expect(seen).toEqual(['project.test','project.test','account.test','project.test']);
});

it('changes and forgets one connection through Web + Host, without letting an old reference delete the replacement',async()=>{
 const {task,tools,post,reserve}=await setup();
 const list=async()=>{
  const raw=await (await post({action:'connections',conversationId:task.id})).text();
  expect(raw).not.toContain(target.password);expect(raw).not.toContain(root);
  return JSON.parse(raw).connections;
 };
 await host.coffeeForTask('alice',task.id);
 const queued=await reserve({...input,retention:'conversation'});
 expect(await list()).toEqual([]);
 tools.temporary.admitted('alice',task.id,queued);
 await tools.begin('alice',task.id,text,queued);
 const [saved]=await list();
 expect(saved).toMatchObject({host:target.host,platform:target.platform,username:target.username});
 const update={action:'change_connection',conversationId:task.id,target:saved.target,password:'new-random-test-value'};
 expect((await post(update)).ok).toBe(true);
 const [replacement]=await list();
 expect(replacement.target).not.toBe(saved.target);
 expect(JSON.stringify(replacement)).not.toContain(update.password);
 expect((await post(update)).ok).toBe(false);
 const forget={action:'forget_connection',conversationId:task.id,target:saved.target};
 await post(forget);
 expect(await list()).toEqual([replacement]);
 expect((await post({...forget,target:replacement.target})).ok).toBe(true);
 expect(await list()).toEqual([]);
});

it('consumes one mixed reservation without promoting its single-use passwords',async()=>{
 const {task,tools,post}=await setup();
 const endpoint=await host.coffeeForTask('alice',task.id);
 expect(endpoint).toBeDefined();
 const list=async()=> (await (await post({action:'connections',conversationId:task.id})).json()).connections;
 const targets=[target,{...target,host:'other.test'},{...target,host:'one.test'}];
 for(const retention of [['once'],['once','unknown','once'],['once',null,'once']])
  expect((await post({...input,targets,retention})).status).toBe(400);
 const retention=['once','conversation','once'];
 const res=await post({...input,targets,retention});
 expect(res.status).toBe(200);
 const body=await res.json();
 expect(body).toMatchObject({targets:['T1','T2','T3'],retention});
 expect(await list()).toEqual([]);
 await tools.begin('alice',task.id,text,body.requestId);
 expect(await list()).toMatchObject([{host:'other.test'}]);
 await expect(tools.begin('alice',task.id,text,body.requestId)).rejects.toThrow('temporary_target_expired');
});
