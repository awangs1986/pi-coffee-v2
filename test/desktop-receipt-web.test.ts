import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {RunnerManager} from '../src/host/runners.js';
import {Workspaces,type Conversation} from '../src/host/workspaces.js';
import {relayGeneration} from '../src/host/conversation-relay.js';
import type {ManagedProvider} from '../src/host/desktop-authority.js';
import type {ReceiptScope} from '../src/host/desktop-journal.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();vi.restoreAllMocks();});
const device={name:'PRIVATE',host:'work.invalid',port:22,username:'fixture',platform:'windows',workdir:''};
const operationId='f55b24b2-d734-4517-9128-013e111c00bb';
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'coffee-desktop-receipt-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
 const manager=new RunnerManager(join(root,'runner'));
 const row=(await manager.handleWeb({action:'save',runner:device,desktopAllowed:true}) as any).runner;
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
    fileEvidence:{state:'observed',sha256:'PRIVATE'},progress:'PRIVATE'}} as const;
 });
 const provider:ManagedProvider={id:'desktop-runner',version:'0.10.0',open,capabilities:[],lastStop};
 const host=new HostServer({port:0,token:'test',factory,requireUser:true,desktopProvider:provider,
  scopeForUser:user=>{
   const workspaces=new Workspaces(join(root,user));
   vi.spyOn(workspaces,'lookup').mockImplementation(async id=>id===task.id?{...task}:undefined);
   return {factory,runners:manager,workspaces};
  }});
 await host.start();cleanup.push(()=>host.close());
 const web=async(user:string)=>{
  const server=new WebServer({port:0,hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',hostToken:'test',defaultUser:user,allowUnauthenticated:true});
  await server.start();cleanup.push(()=>server.close());
  return 'http://127.0.0.1:'+server.address().port+'/api/conversations/same/desktop-receipt';
 };
 const url=await web('alice');
 return {url,task,open,manager,row,web,lastStop,expected,provider,beforeReply:(fn:()=>Promise<void>)=>{beforeReply=fn;}};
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
 f.beforeReply(async()=>{await f.manager.handleWeb({action:'desktop',id:f.row.id,desktopAllowed:false,desktopVersion:f.row.desktopVersion});});
 expect((await fetch(f.url)).status).toBe(404);
 expect((await fetch(f.url)).status).toBe(404);
 expect(f.lastStop).toHaveBeenCalledTimes(2);
 expect(f.open).not.toHaveBeenCalled();
});
