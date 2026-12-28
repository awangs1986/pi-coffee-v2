import {it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {HostSession} from '../src/host/session.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';

it('delivers literal HI and prevents a queued instruction from moving to the newly selected machine',async()=>{
 const root=await mkdtemp(join(tmpdir(),'r10-delivery-'));
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 let target='saved-device-1';
 const admitted:string[]=[];
 const session=new HostSession({id:randomUUID(),factory,queueTarget:async()=>target,
  beforeDelivery:async(_,text)=>{admitted.push(text);}});
 const send=async(text:string)=>{
  const id=randomUUID();await session.preparePrompt(id);await session.prompt(id,text);
  await expect.poll(async()=>(await session.readNativeState()).isStreaming).toBe(text.startsWith('hold:'));
 };
 try{
  await session.start();
  for(const next of ['saved-device-1','saved-device-1','saved-device-2']){
   target=next;
   await send('HI');
   await expect.poll(()=>session.isBusy).toBe(false);
  }
  await send('hold: active');
  await session.enqueue('follow_up','queued',undefined,randomUUID());
  const item=session.queueFrame.items[0];
  expect(item).not.toHaveProperty('target');
  target='saved-device-3';
  await expect(session.changeQueue({action:'promote',id:item.id,revision:item.revision})).rejects.toThrow('target_changed');
  expect(session.queueFrame.items[0].status).toBe('failed');
  const entries=(await session.getHistory()).entries.filter(r=>r.kind==='user');
  expect(entries.map(r=>r.text)).toEqual(['HI','HI','HI','hold: active']);
  expect(admitted).toEqual(['HI','HI','HI','hold: active']);
  await session.abort();
 }finally{await session.stop();await rm(root,{force:true,recursive:true,maxRetries:3});}
});

it('stops the active turn without clearing or dispatching waiting user inputs',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-hold-'));
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 const session=new HostSession({id:randomUUID(),factory});
 try{
  await session.start();
  const id=randomUUID();await session.preparePrompt(id);await session.prompt(id,'hold: active');
  await expect.poll(async()=>(await session.readNativeState()).isStreaming).toBe(true);
  for(const text of ['later','later again'])await session.enqueue('follow_up',text,undefined,randomUUID());
  const {decodeClientFrame}=await import('../src/shared/protocol.js');
  const stop=decodeClientFrame(JSON.stringify({v:1,type:'abort',preserveQueue:true}));
  if(stop.type!=='abort')throw Error('invalid abort');
  expect(stop.preserveQueue).toBe(true);
  await session.abort(undefined,stop.preserveQueue);
  await expect.poll(async()=>(await session.readNativeState()).isStreaming).toBe(false);
  expect(session.queueFrame.items.map(row=>row.text)).toEqual(['later','later again']);
  expect(session.queueFrame.items.every(row=>row.status==='failed'&&row.held)).toBe(true);
  const first=session.queueFrame.items[0];
  await session.changeQueue({id:first.id,revision:first.revision,action:'cancel'});
  await new Promise(resolve=>setImmediate(resolve));
  expect(session.queueFrame.items.map(row=>row.text)).toEqual(['later again']);
  expect((await session.getHistory()).entries.filter(row=>row.kind==='user').map(row=>row.text)).toEqual(['hold: active']);
 }finally{await session.stop();await rm(root,{force:true,recursive:true,maxRetries:3});}
});

it.each(['unavailable','expired'])('never dispatches an %s SSHME prompt as ordinary input and records a definite cancellation',async mode=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-no-grant-'));
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 const states:string[]=[];
 const session=new HostSession({id:randomUUID(),factory,onCommand:async(_,__,state)=>states.push(state),
  beforeDelivery:async()=>{if(mode==='expired')throw Error('SSH assistance request expired');}});
 try{
  await session.start();
  const id='web-sshme-'+randomUUID();
  await session.preparePrompt(id);
  await expect(session.prompt(id,'do not deliver')).rejects.toThrow(/SSHME/);
  await expect.poll(()=>states.at(-1)).toBe('cancelled');
  expect((await session.getHistory()).entries.some(e=>e.kind==='user')).toBe(false);
 }finally{await session.stop();await rm(root,{recursive:true,force:true});}
});

it('cancels a revoked Work input after profile setup and refuses a continuation without a page association',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-late-revoke-'));
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 const states:string[]=[],verified:string[]=[];
 const session=new HostSession({id:randomUUID(),factory,onCommand:async(_,__,state)=>states.push(state),
  beforeDelivery:async(_,__,id)=>id?.startsWith('web-sshme-work-')?true:undefined,
  confirmDelivery:async(_,id)=>{verified.push(id);throw Error('target_changed');}});
 try{
  await session.start();
  for(const id of ['web-sshme-work-first','web-sshme-continue-forged']){
   await session.preparePrompt(id);
   await expect(session.prompt(id,'do not deliver')).rejects.toThrow(/SSHME/);
   expect(states.at(-1)).toBe('cancelled');
  }
  expect(verified).toEqual(['web-sshme-work-first']);
  expect((await session.getHistory()).entries.some(e=>e.kind==='user')).toBe(false);
 }finally{await session.stop();await rm(root,{recursive:true,force:true});}
});

it('admits a new Web turn after restoring stopped or target-rejected input but never overtakes unconfirmed native work',async()=>{
 const {QueueStore}=await import('../src/host/queue-store.js');
 const root=await mkdtemp(join(tmpdir(),'coffee-recovered-queue-'));
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 const queueStore=new QueueStore(join(root,'queue'));
 try{
  for(const delivery of ['unsent','unknown'] as const){
   const id=randomUUID();
   await queueStore.write(id,[{status:'failed',held:true,id:'held',text:'held',revision:2,imageCount:0},
    {status:'failed',delivery,id:'blocked',text:'old',revision:3,imageCount:0}]);
   const session=new HostSession({id,factory,queueStore});
   try{
    await session.start();
    expect(session.isBusy).toBe(true);
    await expect(session.preparePrompt('automation')).rejects.toThrow();
    const fresh=session.preparePrompt('fresh',false,undefined,0,undefined,'web');
    if(delivery==='unknown'){await expect(fresh).rejects.toThrow(/核对/);continue;}
    await fresh;
    await session.prompt('fresh','only this');
    await expect.poll(()=>session.hasActiveRun).toBe(false);
    expect((await session.getHistory()).entries.filter(row=>row.kind==='user').map(row=>row.text)).toEqual(['only this']);
    expect(session.queueFrame.items.map(row=>row.id)).toEqual(['held','blocked']);
   }finally{await session.stop();}
  }
 }finally{await rm(root,{recursive:true,force:true,maxRetries:3});}
});
