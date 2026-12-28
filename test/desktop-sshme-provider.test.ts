import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,vi} from 'vitest';
import {authorize,resolveAuthorizedWindowsTurn,retireTurn,type DesktopAuthority} from '../src/host/desktop-authority.js';
import type {DesktopBinding} from '../src/host/desktop-provider.js';
import {createV2DesktopProvider} from '../src/host/desktop-r10.js';

function assistance(engine:DesktopBinding['engine']='codex'){
 const stop=new AbortController();
 const binding:DesktopBinding={
  scope:'account',task:'personal',generation:'1',engine,turn:randomUUID(),runtimeId:randomUUID(),
  target:{purpose:'sshme',alias:'personal',revision:'a'.repeat(64)},
  signal:stop.signal,current:async()=>!stop.signal.aborted,
 };
 // Stop at the credential boundary. No network, credential or device is used.
 const withConnection=vi.fn(async():Promise<never>=>{throw Error('fixture_connection_boundary');});
 const grant:DesktopAuthority={
  purpose:'sshme',runnerRoot:'/unused',grantId:randomUUID(),mode:'control',
  withConnection,current:async()=>true,stopped:vi.fn()
 };
 return {binding,grant,stop,withConnection};
}

it('requires a live SSHME-specific grant and never borrows a testing connection',async()=>{
 const {binding,grant,withConnection}=assistance();
 await expect(resolveAuthorizedWindowsTurn(binding)).resolves.toBeUndefined();
 for(const invalid of [
  {...grant,purpose:'testing' as const},{...grant,withConnection:undefined},
  {...grant,grantId:''},{...grant,current:async()=>false}
 ]){
  authorize(binding,invalid);
  await expect(resolveAuthorizedWindowsTurn(binding)).resolves.toBeUndefined();
 }
 authorize(binding,grant);
 await expect(resolveAuthorizedWindowsTurn({...binding})).resolves.toBeUndefined();
 await expect(resolveAuthorizedWindowsTurn(binding)).resolves.toBe(grant);
 retireTurn(binding);
 await expect(resolveAuthorizedWindowsTurn(binding)).resolves.toBeUndefined();
 expect(withConnection).not.toHaveBeenCalled();
});

it('loses SSHME authority when withdrawn during an asynchronous check',async()=>{
 const {binding,grant}=assistance();
 authorize(binding,{...grant,current:async()=>{retireTurn(binding);return true;}});
 await expect(resolveAuthorizedWindowsTurn(binding)).resolves.toBeUndefined();
 expect(grant.stopped).toHaveBeenCalledTimes(1);
});

it.each(['codex','pi'] as const)('routes %s SSHME to its own provider grant without opening the testing display',async engine=>{
 const root=await mkdtemp(join(tmpdir(),'sshme-provider-'));
 const initializeTurn=vi.fn(async():Promise<never>=>{throw Error('unexpected_testing_display');});
 const provider=await createV2DesktopProvider({root,tasks:['account/personal'],initializeTurn});
 const {binding,grant,withConnection}=assistance(engine);
 const invoke=(name:'desktop.status'|'desktop.inspect')=>({
  name,arguments:name==='desktop.status'?{}:{window:'Fixture'},signal:binding.signal,operationId:randomUUID()
 });
 try{
  const denied={...binding,task:'other'};
  authorize(denied,grant);
  await expect(provider.open(denied)).rejects.toThrow();
  await expect(provider.open(binding)).rejects.toThrow();
  authorize(binding,grant);
  const session=await provider.open(binding);
  expect(await session.invoke(invoke('desktop.status'))).toMatchObject({
   status:'ok',result:{state:'unverified',access:'control'}
  });
  expect(withConnection).not.toHaveBeenCalled();
  expect(await session.invoke(invoke('desktop.inspect'))).toMatchObject({
   status:'refused',reason:'fixture_connection_boundary'
  });
  expect(withConnection).toHaveBeenCalledTimes(1);
  await session.close();
  expect(initializeTurn).not.toHaveBeenCalled();
  expect(grant.stopped).toHaveBeenCalledTimes(1);
  await expect(provider.open(binding)).rejects.toThrow();
  expect(await provider.lastStop?.(binding)).toMatchObject({confirmed:true,display:'not_requested'});
  expect(await provider.lastStop?.({...binding,target:{...binding.target,purpose:'testing'}})).toBeUndefined();
 }finally{
  await provider.shutdown?.();
  await rm(root,{recursive:true,force:true,maxRetries:3});
 }
});
