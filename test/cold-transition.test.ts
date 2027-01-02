import {it,expect,vi} from 'vitest';
import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MaintenanceGate} from '../src/shared/maintenance.js';
import {queueEvidence} from '../scripts/lib/maintenance-drain.mjs';
import {coldResult,coldTransition} from '../scripts/lib/cold-transition.mjs';

it('leaves the original Host running when the stop progress record cannot be published',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-report-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40);
 let running=true,monitoring=true;
 try{
  const result=await coldTransition({root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline:Date.now()+30000},
   adapter:{
    authorize:async()=>true,current:async()=>before,canRecover:async()=>true,
    qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
    inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
    pause:async()=>{
     const path=join(root,'timing-go.json');
     await rename(path,path+'.saved');
     await mkdir(path);
     monitoring=false;
     return true;
    },
    resume:async()=>{monitoring=true;return true;},
    stop:async()=>{running=false;return true;}
   }});
  expect(running).toBe(true);
  expect(monitoring).toBe(true);
  expect(result).toMatchObject({outcome:'cancelled',actual:before,timings:{hostExit:{status:'failed',elapsedMs:null}}});
  expect(gate.blocked()).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('only checks quiescence when the original stop reply was lost',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-lost-reply-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40);
 let stops=0;
 try{
  const request={root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline:Date.now()+30000},adapter:{
   authorize:async()=>true,current:async()=>before,canRecover:async()=>true,
   qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
   inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
   pause:async()=>true,stop:async()=>{stops++;throw Error('reply lost');},quiescent:async()=>false
  }};
  const result=await coldTransition(request);
  expect(result).toMatchObject({outcome:'unknown',reasonCode:'owner'});
  expect(gate.blocked()).toBe(true);
  expect(await coldTransition(request)).toEqual(result);
  expect(stops).toBe(1);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('recovers a timed-out activation under a fresh bounded deadline without reopening the failed target',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-timeout-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40),deadline=Date.now()+30000;
 let now=deadline-30000,actual=before;
 const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
 const resumed:string[]=[];
 try{
  const request={root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline},adapter:{
   authorize:async()=>true,qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
   inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
   current:async()=>actual,canRecover:async()=>true,
   pause:async()=>true,resume:async()=>{resumed.push(actual);return true;},
   stop:async()=>true,quiescent:async()=>true,
   select:async(id:string)=>{actual=id;return true;},
   start:async(id:string)=>{if(id===target)now=deadline;return true;},
   listen:async()=>true,business:async()=>true,
   check:async()=>({host:actual,web:true,assets:true,monitoring:true,schedulers:1,workspace:true})
  }};
  const result=await coldTransition(request);
  expect(result).toMatchObject({outcome:'rolled_back',actual:before,reasonCode:'deadline'});
  expect(gate.blocked()).toBe(false);
  expect(gate.history().find(row=>row.phase==='rollback')?.deadline).toBe(deadline+60000);
  expect(await coldTransition(request)).toEqual(result);
  expect(resumed).toEqual([before]);
 }finally{clock.mockRestore();await rm(root,{recursive:true,force:true});}
});

it.each(['denied','revoked','expired'])('keeps the fence if rollback authority is %s',async failure=>{
 const root=await mkdtemp(join(tmpdir(),'cold-boundary-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40),deadline=Date.now()+30000;
 let now=deadline-30000,actual=before,targetStopped=false;
 const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
 try{
  const request={root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline},adapter:{
   authorize:async(op:{phase?:string})=>op.phase!=='rollback'||failure!=='denied'&&!(failure==='revoked'&&targetStopped),
   qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
   inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
   current:async()=>actual,canRecover:async()=>{if(failure==='expired')now+=60000;return true;},
   pause:async()=>true,resume:async()=>true,quiescent:async()=>true,
   stop:async(id:string)=>{if(id===target)targetStopped=true;return true;},
   select:async(id:string)=>{actual=id;return true;},
   start:async()=>true,listen:async()=>true,business:async()=>actual===before,
   check:async()=>({host:actual,web:true,assets:true,monitoring:true,schedulers:1,workspace:true})
  }};
  const result=await coldTransition(request);
  expect(result).toMatchObject({outcome:'unknown',reasonCode:failure==='expired'?'deadline':'authorization'});
  expect(actual).toBe(target);
  expect(targetStopped).toBe(failure==='revoked');
  expect(gate.blocked()).toBe(true);
  expect(await coldTransition(request)).toEqual(result);
 }finally{clock.mockRestore();await rm(root,{recursive:true,force:true});}
});

it.each([true,false])('checks physical rollback evidence after failed activation (safe=%s)',async safe=>{
 const root=await mkdtemp(join(tmpdir(),'cold-transition-'));
 const file=join(root,'status.json'), gate=new MaintenanceGate(file);
 gate.publish({operationId:'first',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40),switches:string[]=[];
 let actual=before;
 const op={operationId:'switch1',mode:'force',before,target,deadline:Date.now()+30000};
 const adapter={
  authorize:async()=>true,qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
  inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
  current:async()=>actual,canRecover:async()=>safe,
  pause:async()=>true,resume:async()=>true,stop:async()=>true,quiescent:async()=>true,
  select:async(id:string)=>{actual=id;switches.push(id);return true;},
  start:async()=>true,listen:async()=>true,business:async()=>actual===before,
  check:async()=>({host:actual,web:true,assets:true,monitoring:true,schedulers:1,workspace:true})
 };
 try{
  const request={root,file,op,adapter};
  const result=await coldTransition(request);
  expect(result.outcome).toBe(safe?'rolled_back':'unknown');
  expect(gate.blocked()).toBe(!safe);
  expect(switches).toEqual(safe?[target,before]:[target]);
  expect(await coldTransition(request)).toEqual(result);
  expect(switches).toHaveLength(safe?2:1);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('rechecks the force grant immediately before interrupt and rejects a revoked decision',async()=>{
 const root=await mkdtemp(join(tmpdir(),'force-authority-')),file=join(root,'gate');
 const initial=new MaintenanceGate(file);
 initial.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 let checks=0,interrupts=0;
 const before='1'.repeat(40),target='2'.repeat(40);
 try{
  const result=await coldTransition({root,file,op:{operationId:'go',mode:'force',before,target,deadline:Date.now()+30000},
   adapter:{authorize:async()=>++checks===1,current:async()=>before,
    qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
    inspect:async()=>({busy:1,writes:false,devices:false,queues:queueEvidence([])}),
    interrupt:async()=>{interrupts++;return true;}}});
  expect(result).toMatchObject({outcome:'cancelled',reasonCode:'authorization'});
  expect(interrupts).toBe(0);
  expect(initial.blocked()).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});

it.each(['before-resume','during-signoff'])('does not reopen admission if rollback approval is revoked %s',async point=>{
 const root=await mkdtemp(join(tmpdir(),'cold-rollback-signoff-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40);
 let actual=before,authorized=true,resumes=0;
 try{
  const request={root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline:Date.now()+30000},adapter:{
   authorize:async()=>authorized,
   qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
   inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
   current:async()=>actual,canRecover:async()=>true,
   pause:async()=>true,resume:async()=>{resumes++;return true;},
   stop:async()=>true,quiescent:async()=>true,
   select:async(id:string)=>{actual=id;return true;},
   start:async()=>true,listen:async()=>true,
   business:async()=>{
    if(actual===target)return false;
    if(point==='before-resume')authorized=false;
    return true;
   },
   check:async()=>{
    if(point==='during-signoff')authorized=false;
    return {host:actual,web:true,assets:true,monitoring:true,schedulers:1,workspace:true};
   }
  }};
  const result=await coldTransition(request);
  expect(result).toMatchObject({outcome:'unknown',reasonCode:'authorization'});
  expect(gate.blocked()).toBe(true);
  expect(await coldTransition(request)).toEqual(result);
  expect(resumes).toBe(point==='before-resume'?0:1);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('recovers the terminal admission decision when the secondary receipt was lost, without replay',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-admission-')),file=join(root,'gate');
 const before='1'.repeat(40),target='2'.repeat(40);
 const op={operationId:'go',mode:'ordinary',before,target,deadline:Date.now()+30000};
 const gate=new MaintenanceGate(file);
 const path=join(root,'maintenance-go.json');
 const serviceCalls:string[]=[];
 let current=before;
 try{
  gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
  expect(await coldResult({root,file,op})).toMatchObject({outcome:'not_found'});
  const request={root,file,op,adapter:{
   authorize:async()=>true,current:async()=>current,
   qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
   inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
   pause:async()=>true,resume:async()=>true,
   stop:async()=>{serviceCalls.push('stop');return true;},quiescent:async()=>true,
   select:async(id:string)=>{current=id;return true;},
   start:async()=>{serviceCalls.push('start');return true;},
   listen:async()=>true,business:async()=>true,
   check:async()=>({host:current,web:true,assets:true,monitoring:true,schedulers:1,workspace:true}),
  }};
  expect(await coldTransition(request)).toMatchObject({outcome:'success',actual:target});
  const {binding}=JSON.parse(await readFile(path,'utf8'));
  await writeFile(path,JSON.stringify({binding,operationId:'go'}));
  const terminal=gate.read()!;
  expect(await coldResult(request)).toMatchObject({outcome:'success',actual:target,source:'admission'});
  expect(await coldTransition(request)).toMatchObject({outcome:'success',timings:null});
  await expect(coldResult({...request,op:{...op,mode:'force'}})).rejects.toThrow('conflict');
  gate.publish({...terminal,operationId:'other',generation:terminal.generation+1});
  expect(await coldTransition(request)).toEqual({operationId:'go',outcome:'unknown'});
  await rm(file);
  expect(await coldResult(request)).toEqual({operationId:'go',outcome:'unknown'});
  await writeFile(file,'{',{mode:0o600});
  expect(await coldTransition(request)).toEqual({operationId:'go',outcome:'unknown'});
  expect(serviceCalls).toEqual(['stop','start']);
 }finally{await rm(root,{recursive:true,force:true});}
});

it.each(['before-resume','during-signoff'])('requires a current grant on normal activation %s',async point=>{
 const root=await mkdtemp(join(tmpdir(),'cold-activation-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 const before='1'.repeat(40),target='2'.repeat(40);
 let current=before,granted=true,resumes=0;
 try{
  gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
  const result=await coldTransition({root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline:Date.now()+30000},
   adapter:{
    authorize:async()=>granted,current:async()=>current,canRecover:async()=>true,
    qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true}),
    inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
    pause:async()=>true,resume:async()=>{resumes++;return true;},
    stop:async()=>true,quiescent:async()=>true,
    select:async(id:string)=>{current=id;return true;},start:async()=>true,listen:async()=>true,
    business:async()=>{if(point==='before-resume')granted=false;return true;},
    check:async()=>{granted=false;return {host:current,web:true,assets:true,monitoring:true,schedulers:1,workspace:true};},
   }});
  expect(result).toMatchObject({outcome:'unknown',reasonCode:'authorization'});
  expect(gate.blocked()).toBe(true);
  expect(resumes).toBe(point==='before-resume'?0:1);
  expect(current).toBe(target);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('rejects a change in the independent recovery proof before stopping the original host',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cold-restore-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='1'.repeat(40),target='2'.repeat(40),stop=vi.fn(),select=vi.fn();
 const evidence={before,target,operationId:'go',planSha256:'f'.repeat(64),expiresAt:Date.now()+60000,checkpoint:'a'.repeat(64),exercise:'b'.repeat(64),passed:true,protected:true,format:1};
 const data={from:{write:1,read:[1,2]},to:{write:2,read:[1,2]},rollback:{write:1,read:[1,2]}};
 let changed=false;
 try{
  const result=await coldTransition({root,file,op:{operationId:'go',mode:'ordinary',before,target,deadline:Date.now()+30000},
   adapter:{
    authorize:async()=>true,current:async()=>before,stop,select,
    qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true,data}),
    recoveryEvidence:async()=>({...evidence,protected:!changed}),
    inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
    pause:async()=>{changed=true;return true;},resume:async()=>true
   }});
  expect(result).toMatchObject({outcome:'cancelled',reasonCode:'backup'});
  expect(stop).not.toHaveBeenCalled();expect(select).not.toHaveBeenCalled();
 }finally{await rm(root,{recursive:true,force:true});}
});

it('keeps incompatible rollback readers out of the automatic maintenance path',async()=>{
 const {migrationPreview,recoveryGuard}=await import('../scripts/lib/migration-protection.mjs');
 const old={read:[1,1],write:1},next={read:[1,2],write:2};
 const data={from:old,to:next,rollback:old};
 expect(migrationPreview(data)).toMatchObject({state:'separate_migration',recoveryRequired:true});
 await expect(recoveryGuard(data,{},async()=>({passed:true}))).rejects.toThrow('backup');
});

it('binds format-change recovery proof to the original format, operation and lifetime',async()=>{
 const {recoveryGuard}=await import('../scripts/lib/migration-protection.mjs');
 const old={read:[1,2],write:1},next={read:[1,2],write:2};
 const data={from:old,to:next,rollback:old},op={operationId:'change',before:'a'.repeat(40),target:'b'.repeat(40)};
 const original={...op,format:1,protected:true,passed:true,checkpoint:'1'.repeat(64),exercise:'2'.repeat(64),
  planSha256:'f'.repeat(64),expiresAt:Date.now()+60000};
 for(const fault of [{format:2},{operationId:'another'},{expiresAt:Date.now()-1},{expiresAt:'Infinity'}]){
  await expect(recoveryGuard(data,op,async()=>({...original,...fault}))).rejects.toThrow('backup');
 }
 let current=original;
 const verify=await recoveryGuard(data,op,async()=>current);
 current={...original,expiresAt:original.expiresAt+60000};
 await expect(verify()).rejects.toThrow('backup');
});

it.each(['selection','readback'])('rechecks migration protection after %s before starting or signing off',async phase=>{
 const root=await mkdtemp(join(tmpdir(),'cold-recovery-')),file=join(root,'gate');
 const gate=new MaintenanceGate(file);
 gate.publish({operationId:'init',generation:1,scope:'host',phase:'ready',observedAt:1,deadline:1});
 const before='a'.repeat(40),target='b'.repeat(40),operationId='change',deadline=Date.now()+30000;
 const old={read:[1,2],write:1},next={read:[1,2],write:2};
 const data={from:old,to:next,rollback:old};
 const proof={operationId,before,target,format:1,protected:true,passed:true,checkpoint:'1'.repeat(64),
  exercise:'2'.repeat(64),planSha256:'f'.repeat(64),expiresAt:deadline};
 let current=before;
 const accept=vi.fn(),start=vi.fn(async()=>true);
 try{
  const result=await coldTransition({root,file,op:{operationId,before,target,mode:'ordinary',deadline},adapter:{
   authorize:async()=>true,current:async()=>current,canRecover:async()=>true,start,accept,
   qualify:async()=>({status:'READY',commit:target,previous:before,compatible:true,data}),
   recoveryEvidence:async()=>proof,
   inspect:async()=>({busy:0,writes:false,devices:false,queues:queueEvidence([])}),
   pause:async()=>true,resume:async()=>true,stop:async()=>true,quiescent:async()=>true,
   select:async(id:string)=>{current=id;if(phase==='selection')proof.protected=false;return true;},
   listen:async()=>true,business:async()=>true,
   check:async()=>{proof.protected=false;return {host:current,web:true,assets:true,monitoring:true,schedulers:1,workspace:true};},
  }});
  expect(result).toMatchObject({outcome:'unknown',reasonCode:'backup'});
  expect(gate.blocked()).toBe(true);
  expect(start).toHaveBeenCalledTimes(phase==='selection'?0:1);
  expect(accept).not.toHaveBeenCalled();
 }finally{await rm(root,{recursive:true,force:true});}
});
