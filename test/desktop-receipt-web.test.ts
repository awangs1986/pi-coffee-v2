import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {connectionIdentity} from '../src/host/sshme-continuity.js';
import {RunnerManager} from '../src/host/runners.js';
import {Workspaces,type Conversation} from '../src/host/workspaces.js';
import {relayGeneration} from '../src/host/conversation-relay.js';
import type {ManagedProvider} from '../src/host/desktop-authority.js';
import type {ReceiptScope} from '../src/host/desktop-journal.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();vi.restoreAllMocks();});
const device={name:'PRIVATE',host:'work.invalid',port:22,username:'fixture',platform:'windows',workdir:''};
const operationId='f55b24b2-d734-4517-9128-013e111c00bb';
async function fixture(platform:'windows'|'linux'='windows'){
 const root=await mkdtemp(join(tmpdir(),'coffee-desktop-receipt-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
 const manager=new RunnerManager(join(root,'runner')),sshme=new RunnerManager(join(root,'personal'),'sshme');
 const row=(await manager.handleWeb({action:'save',runner:{...device,platform}},new Set([platform])) as any).runner;
 const task:Conversation={id:'same',workspaceKind:'project',projectId:'p',engine:'pi',createdAt:'2026-12-01',archived:false,cwd:root,branch:'main'};
 const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw Error('No native session');}};
 const open=vi.fn(async()=>{throw Error('No desktop input');});
 const expected={scope:'alice',task:'same',generation:relayGeneration(task),target:{purpose:'testing',revision:(await manager.boundTarget())!.revision}};
 let beforeReply=async()=>{};
 const lastStop=vi.fn(async(binding:ReceiptScope)=>{
  await beforeReply();
  if(JSON.stringify(binding)!==JSON.stringify(expected))return;
  return {confirmed:true,outcome:'effect_unknown',display:'unconfirmed',revision:4,at:1000,
   eventId:'PRIVATE',lastOperation:{id:'PRIVATE',status:'effect_unknown'},
   document:{operationId:'f55b24b2-d734-4517-9128-013e111c00bc',file:'disk_verified',progress:'reopened',path:'PRIVATE'},operation:{
    operationId,id:'PRIVATE',status:'effect_unknown',dispatch:'unknown',canReplay:false,
    phase:'dispatch',reason:'receipt_unconfirmed',effect:'unknown',
    fileEvidence:{state:'observed',sha256:'PRIVATE'},progress:'PRIVATE'}} as const;
 });
 const provider:ManagedProvider={id:'desktop-runner',version:'0.10.0',open,capabilities:[],lastStop,targetPlatforms:new Set([platform])};
 const host=new HostServer({port:0,token:'test',factory,requireUser:true,desktopProvider:provider,
  scopeForUser:user=>{
   const workspaces=new Workspaces(join(root,user));
   vi.spyOn(workspaces,'lookup').mockImplementation(async id=>id===task.id?{...task}:undefined);
   return {factory,runners:manager,workspaces,sshme:user==='alice'?sshme:undefined};
  }});
 await host.start();cleanup.push(()=>host.close());
 const web=async(user:string)=>{
  const server=new WebServer({port:0,hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',hostToken:'test',defaultUser:user,allowUnauthenticated:true});
  await server.start();cleanup.push(()=>server.close());
  return 'http://127.0.0.1:'+server.address().port+'/api/conversations/same/desktop-receipt';
 };
 const url=await web('alice');
 return {url,task,open,manager,row,web,lastStop,host,sshme,expected,provider,beforeReply:(fn:()=>Promise<void>)=>{beforeReply=fn;}};
}

it('reads only the current scoped Work journal, even after a fresh browser connection, without opening a desktop',async()=>{
 const f=await fixture();
 const res=await fetch(f.url,{headers:{'x-pi-coffee-user':'bob'}});
 expect(res.status).toBe(200);
 expect(res.headers.get('cache-control')).toBe('no-store');
 const read=await res.json();
 expect(read).toMatchObject({conversationId:'same',userScope:'alice',receipt:{confirmed:true,outcome:'effect_unknown',
  revision:4,display:'unconfirmed',operation:{operationId,dispatch:'unknown',canReplay:false},
  document:{operationId:'f55b24b2-d734-4517-9128-013e111c00bc',file:'disk_verified',progress:'reopened'}}});
 expect(JSON.stringify(read)).not.toContain('PRIVATE');
 expect(JSON.stringify(read)).not.toContain(f.expected.target.revision);
 expect(f.lastStop).toHaveBeenCalledWith(f.expected);
 expect(await (await fetch(await f.web('alice'))).json()).toEqual(read);
 expect((await fetch(f.url,{method:'POST'})).status).toBe(405);
 expect((await fetch(f.url+'?scope=bob')).status).toBe(400);
 expect((await (await fetch(await f.web('bob'))).json()).receipt).toBeNull();
 f.task.createdAt='2026-12-02';
 expect((await (await fetch(f.url)).json()).receipt).toBeNull();
 f.task.workspaceKind='chat';
 expect((await fetch(f.url)).status).toBe(404);
 f.task.workspaceKind='project';f.task.createdAt='2026-12-01';f.provider.accepts=()=>false;
 expect((await fetch(f.url)).status).toBe(404);
 expect(f.open).not.toHaveBeenCalled();
});

it('discards a delayed receipt if authorization or the task generation changes while reading',async()=>{
 const f=await fixture();
 f.beforeReply(async()=>{f.task.createdAt='2026-12-03';});
 expect((await fetch(f.url)).status).toBe(404);
 f.task.createdAt='2026-12-01';
 f.beforeReply(async()=>{await f.manager.handleWeb({action:'delete',id:f.row.id});});
 expect((await fetch(f.url)).status).toBe(404);
 expect((await fetch(f.url)).status).toBe(404);
 expect(f.lastStop).toHaveBeenCalledTimes(2);
 expect(f.open).not.toHaveBeenCalled();
});

it.each(['saved','sshme'] as const)('shows the last %s stop via the current Work only and drops it on revocation',async purpose=>{
 const f=await fixture();
 const {task,host,sshme,provider}=f;
 const tools=host['coffee'];
 let observed:ReceiptScope|undefined;
 provider.savedWindows=true;
 Object.assign(provider,{
  capabilities:[{name:'desktop.inspect',effect:'observe',description:'Read',
   inputSchema:{type:'object',properties:{window:{type:'string'}},required:['window'],additionalProperties:false}}],
  async open(binding:ReceiptScope){
   observed=binding;
   return {async close(){},async invoke(){return {status:'ok',result:{status:'observed',access:'view',view:'fresh'}};}};
  },
  async lastStop(binding:ReceiptScope){
   if(binding.target.purpose!==purpose||binding.target.revision!==observed?.target.revision)return;
   return {confirmed:true,display:'not_requested',outcome:'delivered',revision:1,at:1,operation:{
    operationId,status:'delivered',dispatch:'sent',canReplay:false,id:'PRIVATE'}};
  }
 });
 const endpoint=(await host.coffeeForTask('alice',task.id))!;
 endpoint.updateClient({ready:true,images:false});
 const personal=sshme.forConversation(task.id),id=connectionIdentity(task);
 let target:string|undefined,revoke:()=>Promise<unknown>,requestId='web-sample',text='read';
 if(purpose==='saved'){
  const store=personal.connections;
  await store.add(id,{name:'Build',host:'saved.invalid',port:22,username:'sample',platform:'windows',keyOnly:true},()=>true);
  const [row]=(await store.snapshot(id)).rows;target=row.target;
  revoke=()=>store.forget(id,row.target);
 }else{
  personal.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
  const saved=await personal.handle({action:'save',runner:device,continuous:true}) as any;
  const first=await personal.handle({action:'sshme',id:saved.runner.id,request:text,multiResource:true,resumable:true,
   desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  requestId=first.requestId;text=first.prompt;
  revoke=()=>personal.handle({action:'end_sshme',continuation:first.continuation});
 }
 tools.rememberInput('alice',task.id,requestId,sshme)?.();
 await tools.begin('alice',task.id,text,requestId);
 const send=async(tool:string,args:object)=>(await fetch(endpoint.url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token},
  body:JSON.stringify({tool,args})})).json() as Promise<any>;
 const query={query:'desktop.inspect',...(target?{target}:{origin:'sshme'})};
 const [match]=(await send('search',query)).matches;
 expect(match).toBeTruthy();
 expect((await send('call',{handle:match.handle,arguments:{window:'sample'}})).status).toBe('observed');
 expect(observed!.target.purpose).toBe(purpose);
 await tools.settle('alice',task.id);
 const result=await (await fetch(f.url)).json();
 expect(result).toMatchObject({receipt:{purpose,outcome:'delivered',operation:{operationId,dispatch:'sent',canReplay:false}}});
 expect(JSON.stringify(result)).not.toMatch(/PRIVATE|saved.invalid|work.invalid/);
 expect((await (await fetch(await f.web('bob'))).json()).receipt).toBeNull();
 await revoke();
 expect((await fetch(f.url)).status).toBe(404);
});

it('returns the authorized Linux operation, phase and bounded error over Web without opening a device',async()=>{
 const f=await fixture('linux');
 const response=await fetch(f.url);
 expect(response.status).toBe(200);
 const result=await response.json();
 expect(result.receipt.operation).toMatchObject({operationId,status:'effect_unknown',dispatch:'unknown',
  phase:'dispatch',reason:'receipt_unconfirmed',effect:'unknown',canReplay:false});
 expect(JSON.stringify(result)).not.toContain('PRIVATE');
 f.provider.targetPlatforms=new Set(['windows']);
 expect((await fetch(f.url)).status).toBe(404);
 expect(f.open).not.toHaveBeenCalled();
});
