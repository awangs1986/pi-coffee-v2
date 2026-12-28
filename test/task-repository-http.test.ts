import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket} from 'ws';
import {afterEach,expect,it,vi} from 'vitest';
import {TransferServer} from '../src/host/transfer.js';
import {HostServer} from '../src/host/server.js';
import {QueueStore} from '../src/host/queue-store.js';
import type {AgentSessionFactory} from '../src/host/agent-adapter.js';
import type {Conversation,Workspaces} from '../src/host/workspaces.js';

// This suite exercises real Host HTTP/WS admission with controlled checkout
// and adapter ports. No Linux kernel lease, platform user lookup or live CLI.
vi.mock('../src/host/execution-capability.js',()=>({inspectExecutionCapability:async()=>({})}));
vi.mock('../src/host/task-preparation.js',()=>({TaskPreparation:class {async ready(){} async close(){}}}));
vi.mock('pi-coffee-lsp',()=>({stopLspDaemon:async()=>{}}));

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn()});
function latch(){
 let release!:()=>void;
 const done=new Promise<void>(resolve=>{release=resolve});
 return {release,done};
}
async function setup(engine:'codex'|'pi'='codex',files=false){
 const root=await mkdtemp(join(tmpdir(),'coffee-repo-http-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true}));
 const id='repo-task';
 const scope=(name:string)=>{
  const dir=join(root,name);
  const task:Conversation={id,engine,workspaceKind:'project',projectId:'a',taskRoot:dir,cwd:join(dir,'workspace'),branch:'coffee/task',creationState:'ready',archived:false,createdAt:new Date().toISOString(),nativeBinding:{state:'bound',id:'unchanged'}};
  const activity={nativePending:0,background:0,streaming:false};
  const calls:string[]=[];
  const describe=()=>({revision:task.repositoryRevision??0,activeKey:task.projectId,items:[]});
  const change=vi.fn(async (_id:string,input:Record<string,unknown>)=>{
    calls.push('change');task.projectId=String(input.projectId);task.repositoryRevision=(task.repositoryRevision??0)+1;return describe();
  });
  const status=vi.fn(async()=>({state:'synced'}));
  const access=vi.fn(async()=>({}));
  const ws={
   root:dir,dataRoot:async()=>dir,inboxDirectory:async()=>join(dir,'attachments'),
   file:async(_id:string,name:string)=>join(task.cwd,name),list:async()=>({capabilities:{chatWorkspaces:true},conversations:[task],projects:[]}),
   lookup:async(key:string)=>key===id?task:undefined,assertPreparationReady:async()=>{},
   taskRepositories:async(key:string)=>{if(key!==id)throw Error('Unknown task');return describe()},
   changeTaskRepository:change,syncStatus:status,changes:access,changeFile:access,checkpoint:access,pushCheckpoint:access,openPullRequest:access,
   runStatuses:async()=>new Map(),settleRuns:async()=>{},isArchived:async()=>false,exportHistory:async()=>{},
  } as unknown as Workspaces;
  const factory:AgentSessionFactory={
   list:async()=>[],delete:async()=>false,
   async resetTaskRuntime(key){calls.push('reset:'+key)},
   async create({sessionId}){
    const project=task.projectId;
    calls.push('open:'+sessionId+':'+project);
    return {
     async getState(){return {isStreaming:activity.streaming,pendingMessageCount:activity.nativePending,messageCount:1}},
     async getHistory(){return {entries:[{kind:'user',id:'first',text:'original history'}],leafId:'first'}},
     async backgroundState(){return {known:true,active:activity.background}},
     async prompt(){throw Error('Unexpected prompt')},async steer(){},async followUp(){},async abort(){},
     async rename(){},async setModel(){},async setThinkingLevel(){},async getModels(){return {models:[],current:null,thinkingLevels:[],thinkingLevel:'off'}},
     async getCommands(){return []},async getExtensions(){return []},async getStats(){return {}},
     async compact(){},async respondUi(){},onEvent(){return ()=>{}},async stop(){calls.push('stop:'+project)}
    };
   }
  };
  return {task,calls,activity,change,status,access,workspaces:ws,factory,queue:new QueueStore(join(dir,'.coffee','input-queues'))};
 };
 const alice=scope('alice'),other=scope('other');
 const transfer=files?new TransferServer({host:'127.0.0.1',port:0,workdir:root,advertiseHost:'127.0.0.1'}):undefined;
 if(transfer){await transfer.start();cleanup.push(()=>transfer.close())}
 const host=new HostServer({port:0,token:'test',transfer,factory:alice.factory,requireUser:true,scopeForUser:user=>user==='other'?other:alice});
 await host.start();cleanup.push(()=>host.close());
 const {port}=host.address(),headers=(user:string)=>({authorization:'Bearer test','x-pi-coffee-user':user,'content-type':'application/json'});
 const call=async(input?:object,user='alice')=>{
  const response=await fetch('http://127.0.0.1:'+port+'/api/workspace',{method:input?'POST':'GET',headers:headers(user),...(input?{body:JSON.stringify(input)}:{})});
  return {status:response.status,body:await response.json()};
 };
 const open=async(user='alice')=>{
  const socket=new WebSocket('ws://127.0.0.1:'+port+'/host',{headers:headers(user)});
  cleanup.push(async()=>{socket.close()});
  const frames:any[]=[];socket.on('message',chunk=>frames.push(JSON.parse(String(chunk))));
  await once(socket,'open');
  socket.send(JSON.stringify({v:1,type:'open',sessionId:id,nativeProtocol:1}));
  await expect.poll(()=>frames.some(f=>f.type==='history'||f.type==='error')).toBe(true);
  return {socket,frames};
 };
 const change={action:'task_repository_change',id,operation:'switch',expectedRevision:0,projectId:'b'};
 return {id,alice,other,call,open,change};
}

it.each(['pi','codex'] as const)('reopens %s in the selected project and retires all matching sockets, preserving unrelated accounts',async engine=>{
 const {call,open,alice,other,change,id}=await setup(engine);
 expect((await call()).body.capabilities).toMatchObject({chatWorkspaces:true,taskRepositories:true});
 const first=await open(),second=await open('alias'),independent=await open('other');
 expect((await call({action:'task_repositories',id})).body.activeKey).toBe('a');
 expect(await call(change)).toMatchObject({status:200,body:{revision:1,activeKey:'b'}});
 await expect.poll(()=>[first.socket.readyState,second.socket.readyState]).toEqual([WebSocket.CLOSED,WebSocket.CLOSED]);
 expect(independent.socket.readyState).toBe(WebSocket.OPEN);
 expect(other.task.projectId).toBe('a');
 expect(alice.calls.slice(-4)).toEqual(['stop:a','stop:a','reset:'+id,'change']);
 expect((await open()).frames).toContainEqual(expect.objectContaining({type:'history',sessionId:id,entries:[{kind:'user',id:'first',text:'original history'}]}));
 expect(alice.calls.at(-1)).toBe('open:'+id+':b');
 expect(alice.task.nativeBinding?.id).toBe('unchanged');
 expect((await call(change)).status).toBe(409);
 expect(alice.change).toHaveBeenCalledTimes(1);
});

it('refuses queued input before native start and checks active or hidden background work on every shared registry',async()=>{
 const {call,alice,change,id,open}=await setup();
 await alice.queue.write(id,[{id:'q1',revision:1,status:'pending',text:'pending'}]);
 expect((await call(change)).status).toBe(409);
 expect(alice.calls).toEqual([]);
 await alice.queue.write(id,[]);
 const {socket}=await open('alias');
 for(const state of [{background:1,nativePending:0},{background:0,nativePending:2}]){
  Object.assign(alice.activity,state);
  expect((await call(change)).status).toBe(409);
 }
 expect(alice.calls).toEqual(['open:'+id+':a']);
 expect(socket.readyState).toBe(WebSocket.OPEN);
 expect(alice.change).not.toHaveBeenCalled();
});

it('drains a fetch by an alias, fences concurrent operations and refuses stale revision writes',async()=>{
 const {alice,id,call,change,open}=await setup();
 const fetchStarted=latch(),fetchDone=latch(),switchStarted=latch(),switchDone=latch();
 cleanup.push(async()=>{fetchDone.release();switchDone.release()});
 alice.status.mockImplementationOnce(async()=>{fetchStarted.release();await fetchDone.done;return {state:'synced'}});
 alice.change.mockImplementationOnce(async()=>{switchStarted.release();await switchDone.done;alice.task.repositoryRevision=1;return {revision:1,activeKey:'b',items:[]}});
 const fetchResult=call({action:'status',id},'alias');await fetchStarted.done;
 const switching=call(change);
 await expect.poll(async()=>(await call({action:'changes',id},'alias')).status).toBe(409);
 expect(alice.change).not.toHaveBeenCalled();
 fetchDone.release();
 expect((await fetchResult).status).toBe(200);await switchStarted.done;
 expect((await open()).frames).toContainEqual(expect.objectContaining({type:'error'}));
 for(const action of ['status','changes','change_file','checkpoint','sync','pull_request','task_repositories']){
  expect((await call({id,action,expectedRevision:0},'alias')).status).toBe(409);
 }
 switchDone.release();
 expect((await switching).status).toBe(200);
 for(const action of ['status','changes','change_file','checkpoint','sync','pull_request']){
  for(const expectedRevision of [undefined,0]){
   expect(await call({action,id,expectedRevision})).toMatchObject({status:409,body:{error:expect.stringMatching(/repository changed/i)}});
  }
 }
 expect((await call({action:'changes',id,expectedRevision:1})).status).toBe(200);
});

it('releases switch admission after staging failure, without changing the original binding',async()=>{
 const {alice,id,call,open,change}=await setup();
 alice.change.mockRejectedValueOnce(Error('Cannot clone remote'));
 const old=await open();
 expect(await call(change)).toMatchObject({status:409,body:{error:'Cannot clone remote'}});
 await expect.poll(()=>old.socket.readyState).toBe(WebSocket.CLOSED);
 expect((await call({id,action:'status'})).status).toBe(200);
 const reopened=await open();
 expect(reopened.frames.some(f=>f.type==='opened')).toBe(true);
 expect(alice.calls.at(-1)).toBe('open:'+id+':a');
 expect(alice.task.nativeBinding?.id).toBe('unchanged');
});

it('keeps in-flight downloads on the old checkout and revokes only the switched task grants',async()=>{
 const {alice,call,id,change}=await setup('codex',true);
 const fileRel='document.md',path=join(alice.task.cwd,fileRel);
 await mkdir(alice.task.cwd,{recursive:true});
 await writeFile(path,'first');
 const grant=async(user:string)=>{
  const {body}=await call({action:'files',id},user);
  return body.url+'/api/localsend/v2/download?'+new URLSearchParams({scope:body.scope,token:body.token,fileId:fileRel});
 };
 const old=await grant('alice'),shared=await grant('alias'),separate=await grant('other');
 const inspecting=latch(),finish=latch();
 cleanup.push(async()=>finish.release());
 const file=alice.workspaces.file.bind(alice.workspaces);
 vi.spyOn(alice.workspaces,'file').mockImplementation(async(key,name)=>{
  if(name===fileRel){inspecting.release();await finish.done}
  return file(key,name);
 });
 alice.change.mockImplementationOnce(async()=>{
  await writeFile(path,'second');
  alice.task.repositoryRevision=1;
  return {revision:1,activeKey:'b',items:[]};
 });
 const download=fetch(shared);await inspecting.done;
 const changing=call(change);
 await expect.poll(async()=>(await call({action:'files',id})).status).toBe(409);
 expect(alice.change).not.toHaveBeenCalled();
 finish.release();
 expect(await (await download).text()).toBe('first');
 expect((await changing).status).toBe(200);
 expect((await fetch(old)).status).toBe(401);
 expect((await fetch(shared)).status).toBe(401);
 expect((await fetch(separate)).status).toBe(404); // Valid grant, unrelated workspace has no file.
 expect(await (await fetch(await grant('alice'))).text()).toBe('second');
});

it('never forwards Git child command lines or credential-bearing URLs to the browser',async()=>{
 const {alice,call,change}=await setup();
 alice.change.mockRejectedValueOnce(Object.assign(Error('failed https://private@example.invalid/project'),{stderr:'private'}));
 const response=await call(change);
 expect(response.status).toBe(409);
 expect(response.body.error).not.toMatch(/private|example\.invalid/);
});

it('keeps parked checkout metadata private on legacy responses and still exposes public review repositories',async()=>{
 const {alice,call,id}=await setup();
 const parked={activeKey:'primary',slots:[{key:'primary',projectId:'a',branch:'coffee',baseBranch:'main',lastUsedAt:'now'}]};
 alice.task.repositories=parked;
 alice.workspaces.archive=async()=>alice.task;
 const result=await call({action:'restore',id});
 expect(result.status).toBe(200);
 expect(result.body).toMatchObject({id,projectId:'a'});
 expect(result.body).not.toHaveProperty('repositories');
 expect(alice.task.repositories).toBe(parked);
 alice.access.mockResolvedValueOnce({repositories:[{name:'a'}]});
 expect((await call({action:'changes',id})).body.repositories).toEqual([{name:'a'}]);
});
