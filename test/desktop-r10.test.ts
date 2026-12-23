import {expect,it} from 'vitest';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {authorize} from '../src/host/desktop-authority.js';
import {createV2DesktopProvider} from '../src/host/desktop-r10.js';
import {desktopDirectory,type DesktopBinding} from '../src/host/desktop-provider.js';
import {RunnerManager} from '../src/host/runners.js';

it('loads the installable R14 package only for selected tasks and keeps withdrawal separate from SSH',async()=>{
 const root=await mkdtemp(join(tmpdir(),'r10-v2-'));
 const manager=new RunnerManager(join(root,'runners'));
 const options={root:join(root,'desktop'),tasks:['first/job']};
 const provider=await createV2DesktopProvider(options);
 try{
  const notices:any[]=[];
  const unsubscribe=provider.subscribe!((b,notice)=>notices.push([b.task,notice]));
  expect(desktopDirectory(provider)).toMatchObject({version:'0.13.1',availability:'registered'});
  expect(provider.accepts?.('first','job')).toBe(true);
  expect(provider.accepts?.('second','job')).toBe(false);
  expect(provider.accepts?.('first','second')).toBe(false);
  await manager.handleWeb({action:'save',runner:{name:'mine',host:'win.invalid',username:'anon',platform:'windows',port:22,workdir:''},desktopAllowed:true});
  const t=(await manager.boundTarget())!,grant=(await manager.desktopPermission())!;
  const active=new AbortController();
  const binding:DesktopBinding={scope:'first',task:'job',generation:'1',engine:'codex',turn:randomUUID(),runtimeId:randomUUID(),
   signal:active.signal,target:{purpose:'testing',alias:t.alias,revision:t.revision},current:async()=>!active.signal.aborted};
  await expect(provider.open(binding)).rejects.toThrow();
  let stopped=0;
  authorize(binding,{mode:'view',withConnection:async()=>{throw Error('unexpected connection');},runnerRoot:manager.root,grantId:grant.id,current:grant.current,stopped:()=>{stopped++;}});
  const session=await provider.open(binding);
  await expect(provider.open({...binding})).rejects.toThrow();
  expect(await session.invoke({name:'desktop.inspect',arguments:{window:'Fixture',requestControl:true},signal:active.signal,operationId:randomUUID()})).toMatchObject({status:'refused',reason:'view_only'});
  active.abort();
  await session.close();
  expect(stopped).toBe(1);
  expect(notices).toEqual([['job',{confirmed:true,outcome:'none',display:'not_requested',revision:expect.any(Number)}]]);
  unsubscribe();
  expect(await provider.lastStop?.(binding)).toMatchObject({confirmed:true});
  expect(await provider.lastStop?.({...binding,scope:'second'})).toBeUndefined();
  expect(await provider.lastStop?.({...binding,target:{...binding.target,revision:t.revision+'2'}})).toBeUndefined();
  expect(await grant.current()).toBe(true);
 }finally{await provider.shutdown?.();await rm(root,{recursive:true,force:true,maxRetries:3});}
});
it('serves a live package grant only once, separate from ordinary browser transfers',async()=>{
 const {TransferServer}=await import('../src/host/transfer.js');
 const dir=await mkdtemp(join(tmpdir(),'r9-package-'));
 const service=new TransferServer({host:'127.0.0.1',port:0,workdir:dir});
 await service.start();
 try{
  let current=true;
  const offer=()=>service.offerDesktopPackage(Buffer.from('fixture'),()=>current)!;
  const ticket=offer();
  const get=(t:typeof ticket)=>fetch(t.url,{headers:{authorization:'Bearer '+t.ticket}});
  expect((await fetch(ticket.url)).status).toBe(404);
  const replies=await Promise.all([get(ticket),get(ticket)]);
  expect(replies.map(x=>x.status).sort()).toEqual([200,404]);
  const result=replies.find(x=>x.ok)!;
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.text()).toBe('fixture');
  const expired=offer();current=false;expect((await get(expired)).status).toBe(404);
  expect(offer()).toBeUndefined();
  current=true;const pending=offer();service.revokeAll();
  expect((await get(pending)).status).toBe(404);
 }finally{await service.close();await rm(dir,{recursive:true,force:true});}
});
it('records a failed display acquisition with unconfirmed release, even when R14 never receives a lease',async()=>{
 const root=await mkdtemp(join(tmpdir(),'r12-display-'));
 const manager=new RunnerManager(join(root,'runners'));
 let attempts=0;
 const provider=await createV2DesktopProvider({root:join(root,'desktop'),initializeTurn:async()=>({
  prepareDisplay:async()=>{attempts++;return {ready:false,reason:'display_return_unconfirmed'};}
 })});
 try{
  await manager.handleWeb({action:'save',runner:{name:'mine',host:'win.invalid',username:'anon',platform:'windows',port:22,workdir:''},desktopAllowed:true});
  const t=(await manager.boundTarget())!,grant=(await manager.desktopPermission())!;
  const active=new AbortController();
  const binding:DesktopBinding={scope:'one',task:'job',generation:'1',engine:'pi',turn:randomUUID(),runtimeId:randomUUID(),
   signal:active.signal,target:{purpose:'testing',alias:t.alias,revision:t.revision},current:async()=>!active.signal.aborted};
  authorize(binding,{mode:'view',withConnection:async()=>{throw Error('unexpected connection');},runnerRoot:manager.root,grantId:grant.id,current:grant.current,stopped:()=>{}});
  const session=await provider.open(binding);
  expect(attempts).toBe(0);
  for(const reason of ['display_return_unconfirmed','binding_changed'])expect(await session.invoke({name:'desktop.inspect',arguments:{window:'Fixture'},signal:active.signal,operationId:randomUUID()}))
    .toMatchObject({status:'refused',reason});
  expect(attempts).toBe(1);
  await session.close();
  expect(await provider.lastStop?.(binding)).toMatchObject({confirmed:true,display:'unconfirmed',displayReason:'display_return_unconfirmed'});
 }finally{await provider.shutdown?.();await rm(root,{recursive:true,force:true,maxRetries:3});}
});
