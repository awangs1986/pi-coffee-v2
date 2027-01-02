import {it,expect} from 'vitest';
import {drainWork,queueEvidence} from '../scripts/lib/maintenance-drain.mjs';

function setup(){
 const held={status:'failed',held:true,delivery:'unsent',id:'held',revision:1};
 const state={busy:1,writes:false,devices:false,queues:queueEvidence([[held]])};
 const events:string[]=[];
 const driver={inspect:async()=>state,force:async()=>false,
  publish:async(stage:string)=>events.push(stage),
  interrupt:async()=>{events.push('interrupt');state.busy=0;},
  wait:async()=>{throw Error('unexpected wait');},deadline:Date.now()+10000};
 return {driver,events,state,held};
}
it('interrupts managed work under the write gate and binds already held rows',async()=>{
 const f=setup();
 const result=await drainWork(f.driver,'force');
 expect(f.events).toEqual(['interrupting','interrupt']);
 expect(result).toEqual(f.state.queues.digest);
 expect(f.held.revision).toBe(1);
});
it('changes a still waiting operation to force without launching another job',async()=>{
 const f=setup();
 f.driver.force=async()=>true;
 await drainWork(f.driver,'ordinary');
 expect(f.events).toEqual(['interrupting','interrupt']);
});
it.each([{status:'failed',held:true,delivery:'unknown'},{status:'sending'},{status:'pending'},{status:'failed'}])('preserves uncertain and pending deliveries: %j',async row=>{
 const f=setup();
 f.state.queues=queueEvidence([[row]]);
 await expect(drainWork(f.driver,'force')).rejects.toThrow();
 expect(f.events).toEqual([]);
});
it('does not lose device checks behind a held message',async()=>{
 const f=setup();f.state.devices=true;
 await expect(drainWork(f.driver,'force')).rejects.toThrow('pending_device');
 expect(f.events).toEqual([]);
});

it('distinguishes an ordinary queue drain from unresolved writes and never skips a queued row',async()=>{
 const f=setup();f.state.busy=0;
 f.state.queues=queueEvidence([[{id:'todo',status:'pending'}]]);
 f.state.writes=true;
 const driver={...f.driver,wait:async()=>{
  f.state.writes=false;
  f.state.queues=queueEvidence([[]]);
 }};
 await drainWork(driver,'ordinary');
 expect(f.events).toEqual(['preflight','draining']);
 expect(queueEvidence([[{id:'x',status:'failed',delivery:'unsent'}]])).toMatchObject({pending:1,unknown:0});
});
it('stops before interrupt when a new write appears after admission closes',async()=>{
 const f=setup();
 const driver={...f.driver,publish:async()=>{f.state.writes=true;}};
 await expect(drainWork(driver,'force')).rejects.toThrow('pending_writes');
 expect(f.events).not.toContain('interrupt');
});

it('SV-15 counts held and uncertain queues across cold scopes without opening an interactive task',async()=>{
 const {mkdtemp,mkdir,rm,writeFile}=await import('node:fs/promises');
 const {join}=await import('node:path');
 const {QueueStore}=await import('../src/host/queue-store.js');
 const {observeMaintenance}=await import('../src/host/maintenance-evidence.js');
 const {tmpdir}=await import('node:os');
 const workdir=await mkdtemp(join(tmpdir(),'coffee-cold-'));
 try{
  const path=join(workdir,'gitea-8','projects','.coffee');
  await mkdir(path,{mode:0o700,recursive:true});
  await writeFile(join(path,'state.json'),JSON.stringify({version:2,projects:[],conversations:[
   {id:'cold',runState:'idle'},{id:'other',runState:'idle'}]}),{mode:0o600});
  const queues=new QueueStore(join(path,'input-queues'));
  const held={id:'held',status:'failed' as const,held:true as const,delivery:'unsent' as const,revision:2,imageCount:0,text:'secret'};
  await queues.write('cold',[held]);
  const observe=()=>observeMaintenance({workdir,projectRoot:join(workdir,'projects'),
    runnerRoot:join(workdir,'runners'),desktopRoots:[]},new Map());
  const initial=await observe();
  expect(initial).toMatchObject({tasks:2,devices:false,writes:false,queues:{held:1,unknown:0,pending:0}});
  expect(JSON.stringify(initial)).not.toMatch(/gitea|secret|cold/);
  await queues.write('other',[{...held,id:'second',held:undefined,delivery:'unknown'}]);
  expect((await observe()).queues.unknown).toBe(1);
  await queues.write('other',[{...held,id:'second',held:undefined,status:'pending'}]);
  expect((await observe()).queues.pending).toBe(1);
 }finally{await rm(workdir,{recursive:true,force:true});}
});
