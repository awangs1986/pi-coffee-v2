import {expect,it,onTestFinished} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {releasePipeline} from '../scripts/lib/release-pipeline.mjs';
import {freezeImpact} from '../scripts/lib/release-impact.mjs';
import {activateRelease,observeRelease} from '../scripts/lib/release-activate.mjs';

function peer(){
 const active={version:'2.1.3',commit:'a'.repeat(40),parts:{ui:{kind:'browser',digest:'1'.repeat(64)}}};
 const target={version:'2.1.4',commit:'b'.repeat(40),parts:{ui:{kind:'browser',digest:'2'.repeat(64)}}};
 const plan={scope:'isolated',active,target,operationId:randomUUID(),rollbackId:randomUUID(),key:'browser'};
 const {operationId,rollbackId,key}=plan;
 const receipt={status:'READY',commit:target.commit,version:target.version,recordSha256:'c'.repeat(64),
  combinationSha256:'d'.repeat(64)};
 const qualified={...receipt,impact:freezeImpact(active,target),progress:{completed:['build','http']}};
 const roles={host:{version:'2.1.2',commit:'3'.repeat(40),generation:14},
  web:{version:'2.1.2',commit:'4'.repeat(40),generation:6},browser:{version:active.version,commit:active.commit,generation:6}};
 const live={state:'active',healthy:true};
 const status={control:'managed',busy:false,readOnly:false,
  actualRoles:{host:{...live,...roles.host},web:{...live,...roles.web}}};
 const entry=(view:typeof active)=>({key,role:'web',receipt:{...receipt},checks:qualified.progress.completed.map(name=>({name,status:'passed'})),
  preview:{status:'eligible',generation:roles.browser.generation,paths:['assets'],combination:receipt.combinationSha256,
   version:view.version,commit:view.commit}});
 const observation={schemaVersion:1,observedAt:Date.now(),blocked:false,attempts:[],roles,
  candidates:[entry(target)],rollbacks:[entry(active)]};
 const calls:string[][]=[],operations=new Map<string,any>();
 const cli=async(argv:string[])=>{
  calls.push(argv);
  const [action,id]=argv;
  if(action==='status')return {ok:true,...status};
  if(action==='releases')return {ok:true,observation};
  if(action==='result')return operations.has(id)?{ok:true,operation:operations.get(id)}:{ok:false,error:'not_found'};
  const deploying=action==='deploy',to=deploying?target:active;
  const op=deploying?operationId:rollbackId;
  if(JSON.stringify(argv)!==JSON.stringify([deploying?'deploy':'rollback',key,String(roles.web.generation),
   receipt.combinationSha256,to.version,to.commit,op,'--confirm']))return {ok:false,error:'invalid_request'};
  const before=structuredClone(roles);
  roles.web.generation++;
  roles.browser={version:to.version,commit:to.commit,generation:roles.web.generation};
  observation.rollbacks[0].preview.generation=roles.web.generation;
  operations.set(op,{operationId:op,action,phase:'succeeded',step:'signed',scope:'browser',version:to.version,commit:to.commit,
   generation:roles.web.generation,combination:receipt.combinationSha256,recordSha256:receipt.recordSha256,
   member:{id:'browser',digest:to.parts.ui.digest,version:to.version},before,effective:true,actualRoles:structuredClone(roles),
   privateLink:'do-not-return',...(deploying?{}:{originalOperationId:operationId,rollback:'verified'})});
  if(deploying)throw Error('dropped response after dispatch');
  return {ok:true,operation:{phase:'accepted',operationId:op}};
 };
 const intents=async()=>{await Promise.resolve();calls.push(['intent']);};
 const mutations=()=>calls.filter(([action])=>!['result','status','releases'].includes(action));
 return {plan,qualified,observation,status,operations,cli,intents,mutations};
}

// Only the issuer and the Supervisor socket are simulated. Both paths share
// the same operation store and live roles, never a local CLI intent.
async function staged(){
 const f=peer(),{active,target,operationId,rollbackId,key}=f.plan;
 const jobs=await mkdtemp(join(tmpdir(),'release-shared-'));
 onTestFinished(()=>rm(jobs,{recursive:true,force:true}));
 const reviewFile=join(jobs,'review.md'),review='Approved '+target.commit;
 await writeFile(reviewFile,review,{mode:0o600});
 const candidate={commit:target.commit,version:target.version,tree:'e'.repeat(40)};
 const plan={...f.plan,target:candidate,jobs,reviewFile,reviewSha256:sha256(review)};
 const journal=()=>readFile(join(jobs,operationId,'job.json'),'utf8');
 const events:string[]=[];
 const ops={
  async closeout(_input:unknown,mode:string){
   events.push(mode);
   if(mode==='preflight')return {candidate,main:active.commit,timing:{events:[]}};
   return {...f.qualified,status:mode==='verify'?'VERIFIED':'READY'};
  },
  async prepare(){events.push('prepare');return {...candidate,status:'passed',events:[]};},
  async combine(){return {active,target,expectedCombination:f.qualified.combinationSha256};},
  async push(){events.push('push');},
  async head(){return target.commit;},
  async observe(input:any,proof:any,side:string){return observeRelease(input,proof,side,f.cli);},
  async activate(input:any,proof:any,side:string,save:()=>Promise<void>){
   return activateRelease(input,proof,side,async()=>{events.push('intent');await save();},f.cli);
  }
 };
 const cli=(action:string)=>releasePipeline(plan,action,action==='rollback'?active.commit:target.commit,ops);
 // A separate authorized client sends the Web action to the shared peer.
 async function web(action:'deploy'|'rollback'){
  const deploying=action==='deploy',to=deploying?target:active;
  const command=f.cli([action,key,String(f.observation.roles.web.generation),f.qualified.combinationSha256,
   to.version,to.commit,deploying?operationId:rollbackId,'--confirm']);
  if(deploying)await expect(command).rejects.toThrow('dropped response after dispatch');
  else await expect(command).resolves.toMatchObject({ok:true});
 }
 expect(await cli('stage')).toMatchObject({status:'staged',operationId});
 return {f,plan,cli,web,journal,events,ops};
}

it('reads Web publication and rollback by their original ids before any CLI switch preflight or dispatch',async()=>{
 const {f,plan,cli,web,journal,events}=await staged();
 const {operationId,rollbackId}=plan;
 const published={status:'succeeded',operationId,result:{operationId,commit:plan.target.commit,memberDigest:'2'.repeat(64)}};
 const initial=await journal();
 await web('deploy');
 const status=await cli('status');
 expect(status).toMatchObject(published);
 expect(JSON.stringify(status)).not.toContain('do-not-return');
 expect(await journal()).toEqual(initial);
 expect(await cli('run')).toMatchObject(published);
 const confirmed=await journal();
 expect(JSON.parse(confirmed)).toMatchObject(published);
 await web('rollback');
 const back={status:'rolled_back',operationId,rollback:{operationId:rollbackId,originalOperationId:operationId,commit:plan.active.commit}};
 expect(await cli('status')).toMatchObject(back);
 expect(await journal()).toEqual(confirmed);
 expect(await cli('rollback')).toMatchObject(back);
 expect(JSON.parse(await journal())).toMatchObject(back);
 expect(events).not.toContain('before-switch');
 expect(events).not.toContain('intent');
 expect(events.filter(event=>event==='push')).toHaveLength(1);
 expect(f.mutations().map(row=>row[0])).toEqual(['deploy','rollback']);
});

it('adopts a Web switch that wins the race after preflight but before activation records an intent',async()=>{
 const {f,cli,web,events,ops,plan}=await staged();
 const activate=ops.activate;
 ops.activate=async(...args)=>{
  await web('deploy');
  return activate(...args);
 };
 expect(await cli('run')).toMatchObject({status:'succeeded',result:{operationId:plan.operationId,commit:plan.target.commit}});
 expect(events.filter(event=>event==='before-switch')).toHaveLength(1);
 expect(events).not.toContain('intent');
 expect(f.mutations().map(row=>row[0])).toEqual(['deploy']);
});

it.each(['denied','foreign','combination','record','running'])('does not adopt or repeat a %s Web receipt',async fault=>{
 const {f,cli,web,plan,journal,events}=await staged();
 await web('deploy');
 const original=f.cli,op=f.operations.get(plan.operationId);
 const queries:string[]=[];
 f.cli=async args=>{
  if(args[0]==='result'){
   queries.push(args[1]);
   if(fault==='denied')return {ok:false,error:'forbidden'};
  }
  return original(args);
 };
 if(fault==='foreign')op.operationId=randomUUID();
 if(fault==='combination')op.combination='8'.repeat(64);
 if(fault==='record')op.recordSha256='7'.repeat(64);
 if(fault==='running')op.phase='running';
 const before=await journal();
 for(const action of ['status','run']){
  const state=await cli(action);
  expect(queries).toContain(plan.operationId);
  queries.length=0;
  expect(state.operationId).toBe(plan.operationId);
  expect(state.status).not.toBe('succeeded');
  expect(state.result?.status).not.toBe('succeeded');
  expect(JSON.stringify(state)).not.toContain('do-not-return');
  if(action==='status')expect(await journal()).toBe(before);
 }
 expect(events).not.toContain('intent');
 expect(f.mutations().map(row=>row[0])).toEqual(['deploy']);
});

it('distinguishes an absent staged operation from a lost acknowledgement of a dispatched operation',async()=>{
 const {f,cli,plan,events}=await staged();
 const original=f.cli;
 let queries=0;
 f.cli=async args=>{
  if(args[0]==='result'){queries++;return {ok:false,error:'not_found'};}
  return original(args);
 };
 expect(await cli('status')).toMatchObject({operationId:plan.operationId,status:'staged'});
 expect(queries).toBeGreaterThan(0);
 expect(f.mutations()).toEqual([]);
 for(const action of ['run','status','run'])expect(await cli(action)).toMatchObject({operationId:plan.operationId,status:'unknown'});
 expect(events.filter(event=>event==='intent')).toHaveLength(1);
 expect(f.mutations().map(row=>row[0])).toEqual(['deploy']);
});

it('commits an intent before one authorized Browser switch and reads the lost acknowledgement by the same id',async()=>{
 const f=peer();
 const result=await activateRelease(f.plan,f.qualified,'target',f.intents,f.cli);
 expect(result).toMatchObject({operationId:f.plan.operationId,status:'succeeded',memberDigest:'2'.repeat(64),
  generation:7,commit:f.plan.target.commit,version:'2.1.4'});
 expect(JSON.stringify(result)).not.toContain('do-not-return');
 expect(await observeRelease(f.plan,f.qualified,'target',f.cli)).toMatchObject({status:'succeeded',operationId:f.plan.operationId});
 await activateRelease(f.plan,f.qualified,'target',f.intents,f.cli);
 expect(f.mutations().map(c=>c[0])).toEqual(['intent','deploy']);
});

it('requires a matching original before a single active-side rollback with its own operation id',async()=>{
 const f=peer();
 expect((await activateRelease(f.plan,f.qualified,'active',f.intents,f.cli)).status).toBe('failed');
 expect(f.mutations()).toEqual([]);
 await activateRelease(f.plan,f.qualified,'target',f.intents,f.cli);
 const back=await activateRelease(f.plan,f.qualified,'active',f.intents,f.cli);
 expect(back).toMatchObject({status:'succeeded',operationId:f.plan.rollbackId,commit:f.plan.active.commit,
  originalOperationId:f.plan.operationId,memberDigest:'1'.repeat(64),generation:8});
 expect(f.mutations().map(row=>row[0])).toEqual(['intent','deploy','intent','rollback']);
 f.operations.get(f.plan.rollbackId).originalOperationId=randomUUID();
 expect((await observeRelease(f.plan,f.qualified,'active',f.cli)).status).toBe('unknown');
 expect(f.mutations()).toHaveLength(4);
});

it('refuses missing registration, invalid signatures, changed generation and denied scope before the intent',async()=>{
 for(const edit of [
  f=>f.observation.candidates.splice(0),
  f=>f.observation.candidates[0].receipt.recordSha256='e'.repeat(64),
  f=>f.observation.candidates[0].preview.generation++,
  f=>f.observation.candidates[0].checks[0].name='unknown',
  f=>f.observation.candidates[0].checks.pop(),
  f=>f.observation.candidates[0].preview.paths=['maintenance'],
  f=>f.observation.observedAt=1,
  f=>f.observation.roles.host.commit='unknown',
  f=>f.status.control='legacy',
  f=>f.status.actualRoles.host.healthy=false,
  f=>f.qualified.status='VERIFIED',
  f=>f.qualified.impact.status='maintenance',
  f=>f.plan.target.parts.ui.digest='7'.repeat(64),
 ] as Array<(f:ReturnType<typeof peer>)=>unknown>){
  const f=peer();edit(f);
  expect((await activateRelease(f.plan,f.qualified,'target',f.intents,f.cli)).status).toBe('failed');
  expect(f.mutations()).toEqual([]);
 }
 const missing=peer();
 missing.observation.candidates=[];
 expect(await activateRelease(missing.plan,missing.qualified,'target',missing.intents,missing.cli)).toMatchObject({
  status:'failed',reason:'not_registered'});
 const f=peer();
 await expect(activateRelease(f.plan,f.qualified,'target',async()=>{throw Error('write_failed');},f.cli)).rejects.toThrow('write_failed');
 expect(f.mutations()).toEqual([]);
});

it('does not sign an unknown result, stale role or unhealthy route and never repeats an effect while observing',async()=>{
 const f=peer();
 const missing=async(args:string[])=>args[0]==='result'?{ok:false,error:'not_found'}:f.cli(args);
 expect(await activateRelease(f.plan,f.qualified,'target',f.intents,missing)).toMatchObject({status:'unknown',operationId:f.plan.operationId});
 const op=f.operations.get(f.plan.operationId);
 op.member.digest='0'.repeat(64);
 expect((await observeRelease(f.plan,f.qualified,'target',f.cli)).status).toBe('unknown');
 op.member.digest=f.plan.target.parts.ui.digest;
 f.status.actualRoles.web.healthy=false;
 expect((await observeRelease(f.plan,f.qualified,'target',f.cli)).status).toBe('unknown');
 f.status.actualRoles.web.healthy=true;
 f.observation.roles.browser.generation++;
 expect((await observeRelease(f.plan,f.qualified,'target',f.cli)).status).toBe('unknown');
 expect(f.mutations().map(row=>row[0])).toEqual(['intent','deploy']);
});

it('preserves the original unresolved job if readback lacks the approved identity or the result deadline expired',async()=>{
 const f=peer();
 const expired=async(args:string[])=>{
  if(args[0]==='result'&&f.operations.size)return {ok:true,operation:{action:'deploy',phase:'running',
   operationId:f.plan.operationId,deadline:Date.now()-10}};
  return f.cli(args);
 };
 expect(await activateRelease(f.plan,f.qualified,'target',f.intents,expired)).toMatchObject({
  operationId:f.plan.operationId,status:'unknown',reason:'deadline'});
 expect(await observeRelease(f.plan,{...f.qualified,status:'BLOCKED'},'target',f.cli)).toMatchObject({
  operationId:f.plan.operationId,status:'unknown'});
 expect(f.mutations().map(c=>c[0])).toEqual(['intent','deploy']);
});

it('finds a completed Web rollback even when no CLI was open for either action',async()=>{
 const {f,cli,web,events,plan}=await staged();
 await web('deploy');
 await web('rollback');
 for(const action of ['status','rollback']){
  expect(await cli(action)).toMatchObject({status:'rolled_back',rollback:{
   operationId:plan.rollbackId,originalOperationId:plan.operationId,commit:plan.active.commit}});
 }
 expect(events).not.toContain('before-switch');
 expect(events).not.toContain('intent');
 expect(f.mutations().map(row=>row[0])).toEqual(['deploy','rollback']);
});

it('does not create a local dispatch intent when the first cross-entry lookup is unavailable',async()=>{
 const {f,cli,events,journal}=await staged();
 const original=f.cli;
 for(const direction of ['run','rollback']){
  const prior=await journal();
  f.cli=async args=>args[0]==='result'?{ok:false,error:'forbidden'}:original(args);
  expect((await cli(direction)).status).not.toMatch(/^(succeeded|rolled_back)$/);
  expect(await journal()).toBe(prior);
  f.cli=original;
  expect((await cli(direction)).status).toBe(direction==='run'?'succeeded':'rolled_back');
 }
 expect(events.filter(name=>name==='intent')).toHaveLength(2);
 expect(f.mutations().map(row=>row[0])).toEqual(['deploy','rollback']);
});
