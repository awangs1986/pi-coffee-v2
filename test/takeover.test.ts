import {mkdtemp, mkdir, writeFile, readFile, rm, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {afterEach, expect, it} from 'vitest';
import {HostServer,type HostServerOptions} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import type {AgentSession,AgentSessionFactory} from '../src/host/agent-adapter.js';
import type {HistoryEntry} from '../src/shared/protocol.js';
import {WebSocket} from 'ws';
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const f of cleanup.reverse())await f();cleanup.length=0;});
async function setup(transfer?:HostServerOptions['transfer']){
 const root=await mkdtemp(join(tmpdir(),'takeover-'));cleanup.push(()=>rm(root,{recursive:true,force:true}));
 const source=join(root,'source');await mkdir(source);const git=promisify(execFile);
 const run=(args:string[])=>git('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd:source});
 await run(['init','-b','main']);await writeFile(join(source,'file.txt'),'base');await run(['add','.']);await run(['commit','-m','base']);await run(['clone','--bare',source,join(root,'repo.git')]);
 const workspaces=new Workspaces(join(root,'projects'));const project=await workspaces.registerProject('test',join(root,'repo.git'));const task=await workspaces.createConversation(project.id);
 const records=new Map<string,HistoryEntry[]>();records.set(task.id,[{id:'u1',kind:'user',text:'Keep the uncommitted fix. Continue testing.'},{id:'a1',kind:'assistant',text:'The fix needs verification.'}]);
 const calls:Array<{id:string;text:string;model?:string;effort?:string}>=[];let sequence=0;let fail=false;let hold:Promise<void>|undefined;let sourceStop:undefined|(()=>Promise<void>);let reconstructionEvents:unknown[]=[];const live=new Set<AgentSession>();
 const factoryFor=(onBound?:(id:string)=>Promise<void>):AgentSessionFactory=>({
 async create({sessionId,requireExisting}){const id=onBound&&!requireExisting?'codex-'+(++sequence):sessionId;await onBound?.(id);const entries=records.get(id)??[];records.set(id,entries);const listeners=new Set<(event:unknown)=>void>();let streaming=false;let model:string|undefined,effort:string|undefined;
 const session:AgentSession={async prompt(text){calls.push({id,text,model,effort});if(text==='hold'){streaming=true;for(const l of listeners)l({type:'agent_start'});return;}if(hold)await hold;if(fail)throw new Error('provider unavailable');for(const event of reconstructionEvents)for(const listener of listeners)listener(event);entries.push({id:'u'+entries.length,kind:'user',text});entries.push({id:'a'+entries.length,kind:'assistant',text:'Verified current files; next: run tests.\n[TAKEOVER_READY]'});for(const l of listeners)l({type:'agent_settled'});},async steer(){},async followUp(){},async abort(){streaming=false;},async getState(){return {isStreaming:streaming,messageCount:entries.length};},async getHistory(){return {entries:[...entries],leafId:entries.at(-1)?.id??null};},async rename(){},async getModels(){return {models:[],current:null,thinkingLevel:'off',thinkingLevels:[]};},async setModel(_provider,id){model=id;},async setThinkingLevel(value){effort=value;},async getCommands(){return [];},async getExtensions(){return [];},async getStats(){return {};},async compact(){},async respondUi(){},onEvent(l){listeners.add(l);return ()=>listeners.delete(l);},async stop(){if(id===task.id)await sourceStop?.();live.delete(session);},async backgroundState(){return {known:true,active:0};}};live.add(session);return session;},async list(){return [];},async delete(){return false;}});
 const factory=new NativeAgentFactory({workspaces,pi:factoryFor(),codex:{command:'fixture'},codexSessionFactory:(_id,_cwd,bound)=>factoryFor(bound)});
 factory.engines=async()=>[{id:'pi',name:'Pi',available:true},{id:'codex',name:'Codex',available:true}];
 factory.engineAvailability=async id=>({id,name:id,available:id==='pi'||id==='codex'});
 const host=new HostServer({port:0,token:'test',factory,workspaces,transfer,scopeForUser:async user=>({factory,workspaces:user==='owner'?workspaces:new Workspaces(join(root,user))})});await host.start();cleanup.push(()=>host.close());
 const request=(body?:unknown)=>fetch(`http://127.0.0.1:${host.address().port}/api/workspace`,{method:body?'POST':'GET',headers:{authorization:'Bearer test','content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 const readTask=async()=>((await (await request()).json()).conversations as any[]).find(c=>c.id===task.id);
 const restart=async()=>{
  await host.close();
  const store=new Workspaces(join(root,'projects'));
  const nextFactory=new NativeAgentFactory({workspaces:store,pi:factoryFor(),codex:{command:'fixture'},codexSessionFactory:(_id,_cwd,bound)=>factoryFor(bound)});
  nextFactory.engines=factory.engines;
  nextFactory.engineAvailability=factory.engineAvailability;
  const next=new HostServer({port:0,token:'test',factory:nextFactory,workspaces:store});await next.start();cleanup.push(()=>next.close());return next;
 };
 return {root,task,host,request,readTask,calls,workspaces,records,restart,live,factory,setSourceStop:(value:()=>Promise<void>)=>{sourceStop=value;},setHold:(value:Promise<void>|undefined)=>{hold=value;},setFail:(value:boolean)=>{fail=value;},setReconstructionEvents:(events:unknown[])=>{reconstructionEvents=events;}};
}
// Durable takeover commit precedes Host session adoption/export and lock release.
// Observe the public running state before asking for another lifecycle mutation.
async function waitForTakeoverIdle(host:HostServer,id:string){
 const socket=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer test'}});
 let sessions:Array<{id:string;running:boolean}>|undefined;
 socket.on('message',raw=>{const frame=JSON.parse(String(raw));if(frame.type==='sessions')sessions=frame.sessions;});
 try{
  await new Promise<void>((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
  await expect.poll(()=>{socket.send(JSON.stringify({v:1,type:'list_sessions'}));return sessions?.find(row=>row.id===id)?.running;}).toBe(false);
 }finally{socket.close();}
}
it('takes over the same Work directory and preserves its old history without replaying old prompts',async()=>{
 const app=await setup();await writeFile(join(app.task.cwd,'file.txt'),'uncommitted fix');
 const response=await app.request({action:'takeover',id:app.task.id,engine:'codex',acceptDrift:true,expectedEngine:'pi'});
 expect(response.status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('completed');
 const task=await app.readTask();expect(task.engine).toBe('codex');expect(task.cwd).toBe(app.task.cwd);expect(await readFile(join(task.cwd,'file.txt'),'utf8')).toBe('uncommitted fix');
 expect(app.calls).toHaveLength(1);expect(app.calls[0].text).toContain('read-only');
 expect(app.calls[0]).toMatchObject({model:'gpt-6.1-sol',effort:'medium'});
 const socket=new WebSocket(`ws://127.0.0.1:${app.host.address().port}/host`,{headers:{authorization:'Bearer test'}});cleanup.push(async()=>{socket.close();});
 const history=await new Promise<any>((resolve,reject)=>{socket.on('error',reject);socket.on('open',()=>socket.send(JSON.stringify({v:1,type:'open',sessionId:task.id,nativeProtocol:1})));socket.on('message',raw=>{const frame=JSON.parse(String(raw));if(frame.type==='history')resolve(frame);});});
 expect(history.entries).toEqual(expect.arrayContaining([expect.objectContaining({kind:'user',text:'Keep the uncommitted fix. Continue testing.'})]));
 expect(history.entries.filter((e:any)=>e.kind==='user')).toHaveLength(1);
});
it('waits for its read-only history audit before Host shutdown returns',async()=>{
 const app=await setup();let release!:()=>void;let reached!:()=>void;let finished!:()=>void;
 const blocked=new Promise<void>(resolve=>{release=resolve;});
 const reading=new Promise<void>(resolve=>{reached=resolve;});
 const readFinished=new Promise<void>(resolve=>{finished=resolve;});
 const readHistory=app.factory.readHistory.bind(app.factory);
 app.factory.readHistory=async id=>{reached();await blocked;try{return await readHistory(id);}finally{finished();}};
 const response=await fetch(`http://127.0.0.1:${app.host.address().port}/api/conversations/${app.task.id}/meta`,{headers:{authorization:'Bearer test'}});
 expect(response.status).toBe(200);await reading;
 let closed=false;const closing=app.host.close().then(()=>{closed=true;});
 await new Promise(resolve=>setTimeout(resolve,30));const closedBeforeAuditFinished=closed;
 release();await readFinished;await closing;
 expect(closedBeforeAuditFinished).toBe(false);
 expect(app.live.size).toBe(0);expect(app.calls).toHaveLength(0);
});
it('drains a disconnected socket open tail before Host shutdown releases its workspace',async()=>{
 let release!:()=>void;let reached!:()=>void;let finished!:()=>void;
 const blocked=new Promise<void>(resolve=>{release=resolve;});
 const preparing=new Promise<void>(resolve=>{reached=resolve;});
 const prepared=new Promise<void>(resolve=>{finished=resolve;});
 const transfer={issueToken:()=> 'fixture',publicUrl:()=> 'http://fixture',limits:{maxFileBytes:1024,maxBatchBytes:1024},inbox:async()=>{reached();await blocked;await mkdir(join(app.root,'projects','late-inbox'),{recursive:true});finished();return 'inbox';}} as unknown as HostServerOptions['transfer'];
 const app=await setup(transfer);
 // Isolate the socket operation from source audits, which have their own drain.
 app.factory.readHistory=undefined as any;
 const socket=new WebSocket(`ws://127.0.0.1:${app.host.address().port}/host`,{headers:{authorization:'Bearer test'}});
 const history=new Promise<void>((resolve,reject)=>{socket.on('error',reject);socket.on('open',()=>socket.send(JSON.stringify({v:1,type:'open',sessionId:app.task.id,nativeProtocol:1})));socket.on('message',raw=>{if(JSON.parse(String(raw)).type==='history')resolve();});});
 await history;await preparing;const detached=new Promise<void>(resolve=>socket.once('close',()=>resolve()));socket.close();await detached;
 let closed=false;const closing=app.host.close().then(()=>{closed=true;});
 await new Promise(resolve=>setTimeout(resolve,30));const closedBeforePreparationFinished=closed;
 release();await prepared;await closing;
 expect(closedBeforePreparationFinished).toBe(false);expect(app.live.size).toBe(0);expect(app.calls).toHaveLength(0);
});
it('keeps the original Agent after provider failure and permits an explicit later retry',async()=>{
 const app=await setup();app.setFail(true);
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('failed');
 expect((await app.readTask()).engine).toBe('pi');expect(app.calls).toHaveLength(1);
 app.setFail(false);expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).engine).toBe('codex');expect(app.calls).toHaveLength(2);
});
it('switches back into a fresh Pi session and retains both previous segments',async()=>{
 const app=await setup();
 for(const [from,to] of [['pi','codex'],['codex','pi']]){
  const response=await app.request({action:'takeover',id:app.task.id,engine:to,expectedEngine:from,acceptDrift:true});
  expect(response.status,await response.clone().text()).toBe(202);
  await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('completed');
  await waitForTakeoverIdle(app.host,app.task.id);
 }
 const task=await app.readTask();expect(task.engine).toBe('pi');expect(task.takeoverSegments).toHaveLength(2);
 expect(app.calls).toHaveLength(2);expect(app.calls[1].id).not.toBe(app.task.id);
 expect(app.records.get(app.task.id)?.[0]).toMatchObject({text:'Keep the uncommitted fix. Continue testing.'});
});
it('allows Pi RPC notifications during Codex to Pi takeover',async()=>{
 const app=await setup();
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('completed');
 await waitForTakeoverIdle(app.host,app.task.id);
 app.setReconstructionEvents(['notify','setStatus','setWidget','setTitle','set_editor_text'].map(method=>({type:'extension_ui_request',id:method,method})));
 expect((await app.request({action:'takeover',id:app.task.id,engine:'pi',expectedEngine:'codex',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).not.toBe('preparing');
 const task=await app.readTask();
 expect(task.takeover?.status).toBe('completed');
 expect(task.engine).toBe('pi');
});
it.each([
 ['Pi question',{type:'extension_ui_request',id:'question',method:'select'}],
 ['unknown Pi UI request',{type:'extension_ui_request',id:'question',method:'future_request'}],
 ['native request',{type:'native_request',id:'request'}],
 ['process interruption',{type:'agent_interrupted'}],
])('retains the source binding when takeover encounters a %s',async(_name,event)=>{
 const app=await setup();
 app.setReconstructionEvents([event]);
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('failed');
 expect((await app.readTask()).engine).toBe('pi');
});
it('requires explicit consent, rejects Chat and stale Agent selection',async()=>{
 const app=await setup();const chat=await app.workspaces.createChatConversation();
 for(const input of [{id:app.task.id},{id:chat.id,acceptDrift:true},{id:app.task.id,acceptDrift:true,expectedEngine:'codex'}]){
  expect((await app.request({action:'takeover',engine:'codex',expectedEngine:'pi',...input})).status).toBe(409);
 }
 expect(app.calls).toHaveLength(0);
});
it('rejects a symlink takeover directory without changing Agent or sending a model request',async()=>{
 const app=await setup();const {symlink}=await import('node:fs/promises');const data=await app.workspaces.dataRoot(app.task.id);const outside=join(app.root,'outside');await mkdir(outside);await symlink(outside,join(data,'takeover'));
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('failed');expect((await app.readTask()).engine).toBe('pi');expect(app.calls).toHaveLength(0);
});
it('rejects foreign-scope task IDs before starting a candidate',async()=>{
 const app=await setup();const response=await fetch(`http://127.0.0.1:${app.host.address().port}/api/workspace`,{method:'POST',headers:{authorization:'Bearer test','x-pi-coffee-user':'other','content-type':'application/json'},body:JSON.stringify({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})});
 expect(response.status).toBe(409);expect(app.calls).toHaveLength(0);expect((await app.readTask()).engine).toBe('pi');
});
it('rejects concurrent takeover and native input while preparation is pending',async()=>{
 const app=await setup();let release!:()=>void;app.setHold(new Promise<void>(r=>{release=r;}));
 const socket=new WebSocket(`ws://127.0.0.1:${app.host.address().port}/host`,{headers:{authorization:'Bearer test'}});cleanup.push(async()=>socket.close());
 const frames:any[]=[];socket.on('message',raw=>frames.push(JSON.parse(String(raw))));await new Promise(r=>socket.once('open',r));socket.send(JSON.stringify({v:1,type:'open',sessionId:app.task.id,nativeProtocol:1}));await expect.poll(()=>frames.some(f=>f.type==='opened')).toBe(true);
 const input={action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true};
 expect((await app.request(input)).status).toBe(202);
 expect((await app.request(input)).status).toBe(409);
 socket.send(JSON.stringify({v:1,type:'prompt',requestId:'during',text:'must not run'}));await expect.poll(()=>frames.find(f=>f.type==='error'&&f.requestId==='during')?.message).toContain('lifecycle');
 for(const frame of [{type:'set_model',provider:'codex',id:'other'},{type:'set_thinking',level:'high'},{type:'set_context',preset:'maximum'},{type:'compact'},{type:'abort'},{type:'rename_session',name:'Changed'},{type:'queue_action',id:'q1',revision:1,action:'cancel'}]){
  const requestId='during-'+frame.type;socket.send(JSON.stringify({v:1,...frame,requestId}));await expect.poll(()=>frames.find(f=>f.type==='error'&&f.requestId===requestId)?.message).toContain('lifecycle');
 }

 release();await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('completed');expect(app.calls).toHaveLength(1);
});
it('blocks takeover while a foreground turn and pending follow-up exist',async()=>{
 const app=await setup();const socket=new WebSocket(`ws://127.0.0.1:${app.host.address().port}/host`,{headers:{authorization:'Bearer test'}});cleanup.push(async()=>socket.close());const frames:any[]=[];socket.on('message',raw=>frames.push(JSON.parse(String(raw))));await new Promise(r=>socket.once('open',r));socket.send(JSON.stringify({v:1,type:'open',sessionId:app.task.id,nativeProtocol:1}));await expect.poll(()=>frames.some(f=>f.type==='opened')).toBe(true);
 socket.send(JSON.stringify({v:1,type:'prompt',requestId:'run',text:'hold'}));await expect.poll(()=>app.calls.length).toBe(1);
 socket.send(JSON.stringify({v:1,type:'prompt',requestId:'queue',mode:'follow_up',text:'later'}));await expect.poll(()=>frames.find(f=>f.type==='queue_state')?.items.length).toBe(1);
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(409);expect(app.calls).toHaveLength(1);
});
it('reopens a round-trip task after Host restart with both boundaries and no extra model call',async()=>{
 const app=await setup();
 const taskId=app.task.id, originalBranch=app.task.branch;
 const attached=join(await app.workspaces.inboxDirectory(taskId),'notes.txt');
 const edited=join(app.task.cwd,'file.txt');
 await writeFile(attached,'keep attachment');
 await writeFile(edited,'keep edits');
 const usedBindings=new Set([app.task.nativeBinding?.id??taskId]);
 for(const [from,to] of [['pi','codex'],['codex','pi']]){
  const response=await app.request({action:'takeover',id:taskId,engine:to,expectedEngine:from,acceptDrift:true});
  expect(response.status,await response.clone().text()).toBe(202);
  await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('completed');
  await waitForTakeoverIdle(app.host,taskId);
  const updated=await app.readTask();
  expect(updated).toMatchObject({id:taskId,engine:to,branch:originalBranch,cwd:app.task.cwd});
  const nativeId=updated.nativeBinding?.id;
  expect(typeof nativeId).toBe('string');
  expect(usedBindings.has(nativeId)).toBe(false);
  usedBindings.add(nativeId);
  expect(await readFile(attached,'utf8')).toBe('keep attachment');
  expect(await readFile(edited,'utf8')).toBe('keep edits');
 }
 const host=await app.restart();const socket=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer test'}});cleanup.push(async()=>socket.close());const frames:any[]=[];socket.on('message',raw=>frames.push(JSON.parse(String(raw))));await new Promise(r=>socket.once('open',r));socket.send(JSON.stringify({v:1,type:'open',sessionId:app.task.id,nativeProtocol:1}));
 await expect.poll(()=>frames.some(f=>f.type==='history')).toBe(true);const history=frames.find(f=>f.type==='history').entries;
 expect(frames.find(f=>f.type==='opened').engine).toBe('pi');expect(history.filter((e:any)=>e.kind==='user')).toEqual([expect.objectContaining({text:'Keep the uncommitted fix. Continue testing.'})]);expect(history.filter((e:any)=>e.kind==='note'&&e.text.startsWith('Agent 交接：'))).toHaveLength(2);expect(app.calls).toHaveLength(2);
 socket.send(JSON.stringify({v:1,type:'list_sessions'}));await expect.poll(()=>frames.some(f=>f.type==='sessions')).toBe(true);
 const sessions=frames.filter(f=>f.type==='sessions').at(-1).sessions;expect(sessions).toEqual([expect.objectContaining({id:app.task.id,engine:'pi',preview:'Keep the uncommitted fix. Continue testing.'})]);
});

it('finishes pending takeover recovery before Host shutdown returns and does not reopen a stopped source',async()=>{
 const app=await setup();let release!:()=>void;let reached!:()=>void;let stops=0;
 const stopped=new Promise<void>(r=>{reached=r;});const blocked=new Promise<void>(r=>{release=r;});
 app.setSourceStop(async()=>{if(++stops===1){reached();await blocked;}});
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await stopped;
 let closed=false;const closing=app.host.close().then(()=>{closed=true;});
 // Give shutdown a complete event-loop turn while source termination is pending.
 await new Promise(r=>setTimeout(r,50));
 const returnedBeforeSourceStopped=closed;
 release();await closing;
 const host=await app.restart();
 const response=await fetch(`http://127.0.0.1:${host.address().port}/api/workspace`,{headers:{authorization:'Bearer test'}});
 const task=(await response.json()).conversations.find((c:any)=>c.id===app.task.id);
 expect(returnedBeforeSourceStopped).toBe(false);
 expect(task.engine).toBe('pi');expect(task.takeover.status).toBe('failed');
 expect(app.live.size).toBe(0);expect(app.calls).toHaveLength(1);
});

it('retains the original binding and history when publishing the prepared takeover fails',async()=>{
 const app=await setup();const registry=join(app.root,'projects','.coffee','state.json');const backup=registry+'.saved';
 let blocked=false;
 app.setSourceStop(async()=>{if(blocked)return;blocked=true;await rename(registry,backup);await mkdir(registry);});
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('failed');
 await rm(registry,{recursive:true});await rename(backup,registry);
 app.setSourceStop(async()=>{});
 const task=await app.readTask();
 expect(task.engine).toBe('pi');expect(task.nativeBinding).toBeUndefined();expect(task.takeoverSegments??[]).toEqual([]);
 const socket=new WebSocket(`ws://127.0.0.1:${app.host.address().port}/host`,{headers:{authorization:'Bearer test'}});cleanup.push(async()=>socket.close());const frames:any[]=[];
 socket.on('message',raw=>frames.push(JSON.parse(String(raw))));await new Promise(r=>socket.once('open',r));socket.send(JSON.stringify({v:1,type:'open',sessionId:app.task.id,nativeProtocol:1}));
 await expect.poll(()=>frames.some(f=>f.type==='history')).toBe(true);
 expect(frames.find(f=>f.type==='history').entries).toEqual(app.records.get(app.task.id));expect(app.calls).toHaveLength(1);
});

it('cancels a pending reconstruction on Host shutdown and reopens the original history without retry',async()=>{
 const app=await setup();app.setHold(new Promise<void>(()=>{}));
 expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
 await expect.poll(()=>app.calls.length).toBe(1);
 const host=await app.restart();expect(app.live.size).toBe(0);
 const response=await fetch(`http://127.0.0.1:${host.address().port}/api/workspace`,{headers:{authorization:'Bearer test'}});
 const task=(await response.json()).conversations.find((c:any)=>c.id===app.task.id);
 expect(task.engine).toBe('pi');expect(task.takeover.status).toBe('failed');
 const socket=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer test'}});cleanup.push(async()=>socket.close());const frames:any[]=[];
 socket.on('message',raw=>frames.push(JSON.parse(String(raw))));await new Promise(r=>socket.once('open',r));socket.send(JSON.stringify({v:1,type:'open',sessionId:app.task.id,nativeProtocol:1}));
 await expect.poll(()=>frames.some(f=>f.type==='history')).toBe(true);
 expect(frames.find(f=>f.type==='history').entries).toEqual(app.records.get(app.task.id));expect(app.calls).toHaveLength(1);
});
it('keeps lifecycle admission closed after durable commit until adoption has finished',async()=>{
 const app=await setup();let release!:()=>void,reached!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),exporting=new Promise<void>(resolve=>{reached=resolve;});
 const exportHistory=app.workspaces.exportHistory.bind(app.workspaces);
 app.workspaces.exportHistory=async(id,history)=>{if((await app.workspaces.lookup(id))?.takeover?.status==='completed'){reached();await held;}return exportHistory(id,history);};
 try{
  expect((await app.request({action:'takeover',id:app.task.id,engine:'codex',expectedEngine:'pi',acceptDrift:true})).status).toBe(202);
  await exporting;expect((await app.readTask()).takeover?.status).toBe('completed');
  const early=await app.request({action:'takeover',id:app.task.id,engine:'pi',expectedEngine:'codex',acceptDrift:true});
  expect(early.status).toBe(409);expect(await early.text()).toContain('Task lifecycle operation in progress');
 }finally{release();}
 await waitForTakeoverIdle(app.host,app.task.id);
 const next=await app.request({action:'takeover',id:app.task.id,engine:'pi',expectedEngine:'codex',acceptDrift:true});
 expect(next.status,await next.clone().text()).toBe(202);
 await expect.poll(async()=>(await app.readTask()).takeover?.status).toBe('completed');await waitForTakeoverIdle(app.host,app.task.id);
});
