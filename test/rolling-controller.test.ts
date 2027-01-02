import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it,vi} from 'vitest';
import {WriterAdmissionFence} from '../src/host/backup.js';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {RollingController} from '../scripts/lib/rolling-controller.mjs';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'coffee-group-'));
 const view=(n:number)=>({commit:String(n).repeat(40),version:'2.0.'+n,
  parts:Object.fromEntries(['web-handler','business','runner.inspect'].map((id,i)=>[id,{kind:i===2?'plugin':id,digest:sha256(id+n)}]))});
 const active=view(1),target=view(2);
 const scope={active,target},receipt={status:'READY',scope,combinationSha256:sha256(JSON.stringify(scope))};
 const current=structuredClone(active.parts);
 const launches:string[]=[],discarded:string[]=[];
 const state={reject:'',ownerEpoch:'incumbent',free:100,probe:true};
 const source={assertHeld(){},observe:()=>({ownerEpoch:state.ownerEpoch,writer:'held',mount:'data',format:1,checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
 const policy={root,controllers:{},data:source,minimumBytes:10,remaining:async()=>state.free,
  probe:async()=>state.probe,
  members:{
   readMember:(_,key)=>current[key].digest,
   prepareMember:async(_,receipt,options,key,side)=>{
    if(state.reject===key)throw Error('unavailable');
    const digest=receipt.scope[side].parts[key].digest;
    return {assertReady(){},activate(){launches.push(key);current[key]={...current[key],digest};},async discard(){discarded.push(key);}};
   },
  },
 };
 const control=new RollingController(policy);
 const operation=(id:string,generation=0,side='target')=>control.apply({receipt,options:{},operationId:id,expectedGeneration:generation,side});
 return {root,current,active,target,scope,state,launches,discarded,control,operation,policy,receipt,cleanup:()=>rm(root,{recursive:true,force:true})};
}
it.runIf(process.platform==='linux')('previews the verified live delta without changing the generation or serving candidate traffic',async()=>{
 const f=await fixture();
 try{
  const plan={receipt:f.receipt,options:{},expectedGeneration:0};
  expect(await f.control.preview(plan)).toMatchObject({status:'eligible',generation:0,changed:['business','runner.inspect','web-handler']});
  expect(f.launches).toEqual([]);
  expect(f.discarded.sort()).toEqual(['business','runner.inspect','web-handler']);
  expect(await f.control.status()).toEqual({generation:0,status:'baseline'});
  f.state.reject='business';
  expect(await f.control.preview(plan)).toMatchObject({status:'blocked'});
  f.state.reject='';f.current.business.digest='f'.repeat(64);
  expect(await f.control.preview(plan)).toMatchObject({status:'blocked',reasons:['baseline_mismatch']});
  expect(f.launches).toEqual([]);
 }finally{await f.cleanup();}
});

it.runIf(process.platform==='linux')('publishes no partial group and refuses an unknown active release or space shortage',async()=>{
 const f=await fixture();
 try{
  f.state.reject='web-handler';
  await expect(f.operation('op1')).rejects.toThrow('unavailable');
  expect(f.discarded.sort()).toEqual(['business','runner.inspect']);
  expect(f.launches).toEqual([]);
  f.state.reject='';f.state.free=1;
  await expect(f.operation('op2')).rejects.toThrow('space');
  f.state.free=100;
  f.current.business.digest=sha256('other');
  await expect(f.operation('op3')).rejects.toThrow('baseline');
  expect(f.launches).toEqual([]);
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux')('rolls back routing, never the data written after switching',async()=>{
 const f=await fixture();
 try{
  expect(await f.operation('up')).toMatchObject({generation:1,status:'active'});
  expect(f.current).toEqual(f.target.parts);
  await writeFile(join(f.root,'conversation'),'created after switch');
  await expect(f.operation('stale')).rejects.toThrow('generation');
  expect(await f.operation('down',1,'active')).toMatchObject({generation:2,status:'active'});
  expect(f.current).toEqual(f.active.parts);
  expect(await readFile(join(f.root,'conversation'),'utf8')).toBe('created after switch');
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux')('pins current backup evidence through preview, activation and authorized program rollback',async()=>{
 const f=await fixture();
 try{
  let expired=false;
  const evidence={kind:'scheduled',job:'e12088b9-8196-4ca5-a9f3-840812cbf23b',digest:'f'.repeat(64)};
  const data={...f.policy.data,scheduledProtection:async()=>({
   evidence,assertHeld(){if(expired)throw Error('Scheduled backup protection expired');},
  })};
  const ctrl=new RollingController({...f.policy,data});
  const input={receipt:f.receipt,options:{},expectedGeneration:0,operationId:'one'};
  expect(await ctrl.preview(input)).toMatchObject({status:'eligible',protection:evidence});
  await ctrl.apply(input);
  expect(await ctrl.result('one')).toMatchObject({status:'active',protection:evidence});
  const down={...input,expectedGeneration:1,side:'active',operationId:'two'};
  const task=join(f.root,'task.json'),fresh=JSON.stringify({id:'new-task',nativeId:'native',queued:['second']});
  await writeFile(task,fresh);
  expired=true;
  expect(await ctrl.preview(down)).toMatchObject({status:'blocked',reasons:['backup_protection']});
  await expect(ctrl.applyRollback(down,async()=>true)).rejects.toThrow('protection');
  expect(f.current).toEqual(f.target.parts);
  expired=false;
  expect(await ctrl.applyRollback(down,async()=>true)).toMatchObject({status:'active',protection:evidence});
  expect(f.current).toEqual(f.active.parts);
  expect(await readFile(task,'utf8')).toBe(fresh);
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux')('rejects a qualified rollback with an incompatible reader before taking a writer publication lease',async()=>{
 const f=await fixture();
 try{
  // Start with the newer members and data already in use. The only
  // difference between the two sealed fixture scopes is the old reader.
  Object.assign(f.current,structuredClone(f.target.parts));
  const fence=new WriterAdmissionFence({writerClasses:['native'],uncoveredWriters:[],probe:async()=>({known:true,active:false})});
  const opened=vi.spyOn(fence,'publicationLease');
  const data={...f.policy.data,observe:()=>({...f.policy.data.observe(),format:2}),schedule:f.root,fences:[fence]};
  const control=new RollingController({...f.policy,data});
  const reverse=(max:number)=>{
   const scope={
    active:{...f.active,data:{write:1,read:[1,max],repositoryGuard:true}},
    target:{...f.target,data:{write:2,read:[1,2],repositoryGuard:true}},
   };
   const receipt={...f.receipt,scope,combinationSha256:sha256(JSON.stringify(scope))};
   return {receipt,options:{},expectedGeneration:0,side:'active',operationId:'reverse-'+max};
  };
  const incompatible=reverse(1);
  expect(await control.preview(incompatible)).toMatchObject({status:'blocked',reasons:['incompatible_data_format']});
  await expect(control.applyRollback(incompatible,async()=>true)).rejects.toThrow('Incompatible data format or rollback');
  expect(opened).not.toHaveBeenCalled();
  expect(f.launches).toEqual([]);
  expect(f.current).toEqual(f.target.parts);
  expect(await control.status()).toMatchObject({status:'baseline',generation:0});
  expect(await control.preview(reverse(2))).toMatchObject({status:'eligible'});
  expect(opened).toHaveBeenCalledTimes(1);
 }finally{await f.cleanup();}
});

it.runIf(process.platform==='linux')('cannot hide a changed business writer behind a default data contract',async()=>{
 const f=await fixture();
 try{
  Object.assign(f.active.parts.business,{dataReadRange:[1,2],dataWriteFormat:1});
  Object.assign(f.target.parts.business,{dataReadRange:[1,2],dataWriteFormat:2});
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  expect(await f.control.preview({receipt:f.receipt,options:{},expectedGeneration:0}))
   .toMatchObject({status:'blocked',reasons:['incompatible_data_format']});
  await expect(f.operation('silent-format')).rejects.toThrow('format');
  expect(f.launches).toHaveLength(0);
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux')('does not start a second deployment, trust VERIFIED or ignore a failed service check',async()=>{
 const f=await fixture();
 try{
  await expect(f.control.apply({receipt:{...f.receipt,status:'VERIFIED'},options:{},operationId:'early',expectedGeneration:0})).rejects.toThrow('READY');
  const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const first=new RollingController({...f.policy,remaining:async()=>{started.resolve();await resume.promise;return 100;}});
  const operation=first.apply({receipt:f.receipt,options:{},operationId:'op1',expectedGeneration:0});
  await started.promise;
  try{await expect(f.operation('op2')).rejects.toThrow('locked');}finally{resume.resolve();}
  await operation;
  f.state.probe=false;
  expect(await f.operation('down',1,'active')).toMatchObject({status:'review',generation:2});
  expect(f.current).toEqual(f.active.parts);
 }finally{await f.cleanup();}
});
it('requires a real read from every activated control plane',async()=>{
 const {observeGroup}=await import('../scripts/lib/rolling-owner.mjs');
 const trace:string[]=[];
 const controllers={
  web:{decide:async()=>{trace.push('web');return {forward:true};}},
  host:{acquire:()=>({async admit(){trace.push('host');},release:()=>trace.push('release')})},
  tools:{reader:()=>({async inspect(){trace.push('reader');return 'checked';},release:()=>trace.push('unpin')})},
 };
 expect(await observeGroup(controllers)).toBe(true);
 expect(trace).toEqual(['web','host','release','reader','unpin']);
 controllers.tools.reader=()=>({async inspect(){throw Error('unavailable');},release:()=>trace.push('unpin')});
 await expect(observeGroup(controllers)).rejects.toThrow('unavailable');
 expect(trace.at(-1)).toBe('unpin');
});
it.runIf(process.platform==='linux')('switches the packaged Browser, Web, Host and tool in one turn, then recovers all four from archives',async()=>{
 const {rollingFixture}=await import('./rolling-fixture.js');
 const {primeGroup,observeGroup}=await import('../scripts/lib/rolling-owner.mjs');
 const members=await import('../scripts/lib/release-members.mjs');
 const f=await rollingFixture();
 const {controllers,receipt,options}=f;
 try{
  await primeGroup(controllers,receipt,options,'active');
  const data={assertHeld(){},observe:()=>({ownerEpoch:'one',mount:'same',format:1,writer:'held',checkpoint:'idle',recovery:'idle',rollbackProtected:false})};
  const control=new RollingController({controllers,root:join(f.root,'state'),minimumBytes:1,members,data,probe:()=>observeGroup(controllers)});
  const check=async(view:any)=>{
   for(const [key,part] of Object.entries(view.parts) as any)expect(members.readMember(controllers,key,part)).toBe(part.digest);
   expect(await observeGroup(controllers)).toBe(true);
  };
  await check(f.active);
  expect(await control.apply({receipt,options,operationId:'up',expectedGeneration:0})).toMatchObject({status:'active',generation:1});
  await check(f.target);
  expect(await control.apply({receipt,options,operationId:'back',expectedGeneration:1,side:'active'})).toMatchObject({status:'active',generation:2});
  await check(f.active);
 }finally{await f.close();}
});
it.runIf(process.platform==='linux')('returns the original result after a lost acknowledgement without activating twice',async()=>{
 const f=await fixture();
 try{
  const result=await f.operation('once');
  expect(await new RollingController(f.policy).apply({receipt:f.receipt,options:{},expectedGeneration:0,operationId:'once'})).toEqual(result);
  expect(f.launches).toHaveLength(3);
  await expect(f.operation('once',1,'active')).rejects.toThrow('conflict');
  await f.operation('back',1,'active');
  expect(await f.control.result('once')).toEqual(result);
  expect(f.launches).toHaveLength(6);
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux').each(['intent','published','mixed','rollback'])('reconciles %s against the actual owner, never replays a switch',async fault=>{
 const f=await fixture();
 try{
  if(fault==='rollback')await f.operation('up');
  const original=f.policy.members.prepareMember;
  const members={...f.policy.members,prepareMember:async(...args)=>{
   const item=await original(...args);
   return {...item,activate(){
    if(fault==='intent')throw Error('interrupted');
    item.activate();
    if(fault==='mixed'||args[3]==='web-handler')throw Error('interrupted');
   }};
  }};
  const ctrl=new RollingController({...f.policy,members});
  const input={operationId:'broken',expectedGeneration:fault==='rollback'?1:0,side:fault==='rollback'?'active':'target',receipt:f.receipt,options:{}};
  await expect(ctrl.apply(input)).rejects.toThrow('interrupted');
  const calls=f.launches.length;
  const next=new RollingController(f.policy);
  expect((await next.status()).pending.operationId).toBe('broken');
  await expect(f.operation('other',input.expectedGeneration)).rejects.toThrow('pending');
  if(fault==='mixed'){
   await expect(next.reconcile(input)).rejects.toThrow('mixed');
   expect((await next.status()).pending.operationId).toBe('broken');
  }else{
   const receipt=await next.reconcile(input);
   expect(receipt.status).toBe(fault==='intent'?'aborted':'active');
   expect(receipt.generation).toBe(fault==='intent'?0:fault==='rollback'?2:1);
   expect(await next.result('broken')).toEqual(receipt);
  }
  expect(f.launches.length).toBe(calls);
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux')('excludes a second service even before application listeners open',async()=>{
 const f=await fixture();
 const {claimReleaseOwner}=await import('../scripts/lib/rolling-owner.mjs');
 try{
  const owner=await claimReleaseOwner(f.root);
  try{await expect(claimReleaseOwner(f.root)).rejects.toThrow('owned');}
  finally{owner.release();}
  (await claimReleaseOwner(f.root)).release();
 }finally{await f.cleanup();}
});
it.runIf(process.platform==='linux')('does not load a shared or linked operator plan',async()=>{
 const f=await fixture();
 const {chmod,symlink}=await import('node:fs/promises');
 const {readPrivatePlan}=await import('../scripts/lib/rolling-owner.mjs');
 try{
  const file=join(f.root,'plan.json'),alias=join(f.root,'alias.json');
  await writeFile(file,'{"plan":"one"}',{mode:0o600});
  expect(await readPrivatePlan(file)).toEqual({plan:'one'});
  await symlink(file,alias);
  await expect(readPrivatePlan(alias)).rejects.toThrow();
  await chmod(file,0o640);
  await expect(readPrivatePlan(file)).rejects.toThrow();
 }finally{await f.cleanup();}
});

// The data lease lasts until process exit, even after the clean receipt.
// Use successive real owners of the same isolated root, never a forged epoch.
async function holdData(root:string){
 const child=spawn(process.execPath,['--input-type=module','--eval',`
  import {acquireHostData} from './dist/src/host/host-data-owner.js';
  const root=process.argv[1],owner=await acquireHostData([root],root);
  owner.assertHeld();
  process.stdout.write(owner.epoch);
  for await(const _ of process.stdin){}
  await owner.closed();
 `,root],{stdio:['pipe','pipe','inherit']});
 const exited=once(child,'exit');
 const epoch=await Promise.race([
  once(child.stdout,'data').then(([bytes])=>String(bytes)),
  exited.then(()=>{throw Error('No Host data owner');}),
 ]);
 return {epoch,assertHeld(){
  if(child.exitCode!==null||child.signalCode!==null)throw Error('Data owner exited');
 },async close(){child.stdin.end();expect((await exited)[0]).toBe(0);}};
}

it.runIf(process.platform==='linux').each(['before','during'])(
 'keeps a published release pending if the data owner changes %s the reconciliation probe',async when=>{
  const f=await fixture(),root=join(f.root,'registry');
  let holder=await holdData(root);
  const original=holder.epoch;
  const replace=async()=>{
   await holder.close();
   holder=await holdData(root);
  };
  const data={
   assertHeld:()=>holder.assertHeld(),
   observe:()=>({...f.policy.data.observe(),ownerEpoch:holder.epoch}),
  };
  const input={receipt:f.receipt,options:{},operationId:'interrupted',expectedGeneration:0};
  try{
   const members={...f.policy.members,prepareMember:async(...args)=>{
    const item=await f.policy.members.prepareMember(...args);
    return {...item,activate(){
     item.activate();
     if(f.launches.length===Object.keys(f.target.parts).length)throw Error('lost publication acknowledgement');
    }};
   }};
   await expect(new RollingController({...f.policy,data,members}).apply(input)).rejects.toThrow('lost publication');
   expect(f.current).toEqual(f.target.parts);
   const launches=[...f.launches],probes:string[]=[];
   if(when==='before')await replace();
   const next=new RollingController({...f.policy,data,probe:async()=>{
    probes.push(holder.epoch);
    if(when==='during')await replace();
    return true;
   }});
   await expect(next.reconcile(input)).rejects.toThrow('Owner or mixed deployment');
   expect(holder.epoch).not.toBe(original);
   expect(probes).toEqual(when==='before'?[]:[original]);
   expect(await next.result(input.operationId)).toEqual({operationId:'interrupted',status:'pending'});
   expect(await next.status()).toMatchObject({generation:0,pending:{operationId:'interrupted'}});
   await expect(next.apply({...input,operationId:'another'})).rejects.toThrow('pending');
   expect(f.launches).toEqual(launches);
  }finally{await holder.close();await f.cleanup();}
 },30000);
