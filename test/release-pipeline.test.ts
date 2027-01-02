import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {releasePipeline} from '../scripts/lib/release-pipeline.mjs';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'release-driver-')),reviewFile=join(root,'review.md');
 const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
 const target={commit:'b'.repeat(40),tree:'c'.repeat(40),version:'2.1.3'};
 const active={commit:'a'.repeat(40),version:'2.1.2'};
 const bytes='approved '+target.commit;
 await writeFile(reviewFile,bytes,{mode:0o600});
 const plan={jobs:root,scope:'isolated',operationId:randomUUID(),rollbackId:randomUUID(),
  active,target,reviewFile,reviewSha256:digest(bytes),key:'app',branch:'main',repo:root,forge:join(root,'origin')};
 const trace:string[]=[];
 let main=active.commit;
 const frozen={status:'PREFLIGHT',operationId:plan.operationId,scope:plan.scope,main,candidate:target,
  review:{commit:active.commit},running:{control:'managed',roles:{frontend:active}},timing:{events:[]}};
 const proof={status:'READY',commit:target.commit,version:target.version,combinationSha256:digest('combined'),
  recordSha256:digest('proof'),impact:{status:'eligible',paths:['assets']},progress:{completed:['build'],reused:[]}};
 const ops={
  async closeout(input:any,mode:string){
   trace.push(mode);
   if(mode==='preflight')return frozen;
   if(mode==='before-push'||mode==='before-switch'){
    expect(input.frozen.candidate).toEqual(target);
    expect(main).toBe(mode==='before-push'?active.commit:target.commit);
    return {...frozen,main};
   }
   return {...proof,status:mode==='verify'?'VERIFIED':'READY'};
  },
  async prepare(_plan:any,approved:any){
   trace.push('build-check-stage');
   expect(approved.candidate.commit).toBe(target.commit);
   return {...target,status:'passed',uploadedBytes:100,reusedBytes:200,events:[],candidate:root,packages:root};
  },
  async combine(input:any,prepared:any){
   trace.push('probe');
   expect(prepared.commit).toBe(target.commit);
   return {...input,active,target,expectedCombination:digest('combined')};
  },
  async push(){trace.push('push');main=target.commit;},
  async head(){return main;},
  async activate(_plan:any,_ready:any,side:string,intent:()=>Promise<void>){
   await intent();trace.push('dispatch-'+side);
   return {status:'succeeded',operationId:side==='target'?plan.operationId:plan.rollbackId,
    ...(side==='target'?target:active),memberDigest:digest(side)};
  },
  async observe(_plan:any,_proof:any,side:string){
   trace.push('read');
   return {status:trace.includes('dispatch-'+side)?'unknown':'absent',operationId:side==='target'?plan.operationId:plan.rollbackId};
  }
 };
 const run=(action='run',confirm:string|undefined=target.commit)=>releasePipeline(plan,action,confirm,ops);
 return {plan,run,trace,ops,root,active,target};
}

it('starts at an approved commit and drives one job through staging, qualification, promotion, readback and a separate approved rollback',async()=>{
 const {plan,run,trace,root,active}=await fixture();
 await expect(run('run','bad')).rejects.toThrow('confirmation_required');
 expect(trace).toEqual([]);
 expect(await run()).toMatchObject({status:'succeeded',operationId:plan.operationId,uploadedBytes:100});
 expect(trace).toEqual(['preflight','build-check-stage','probe','verify','before-push','push','seal','status','before-switch','dispatch-target']);
 expect(await run('status')).toMatchObject({status:'succeeded',operationId:plan.operationId});
 expect(await run('rollback',active.commit)).toMatchObject({status:'rolled_back',rollback:{operationId:plan.rollbackId}});
 expect(await run('rollback',active.commit)).toMatchObject({status:'rolled_back'});
 expect(trace.filter(s=>s.startsWith('dispatch'))).toEqual(['dispatch-target','dispatch-active']);
 expect(trace.filter(s=>s==='build-check-stage')).toHaveLength(1);
 expect(await readFile(join(root,plan.operationId,'deployment.md'),'utf8')).toContain(plan.rollbackId);
});

it('keeps the original intent after response loss and never submits a second switch',async()=>{
 const {run,ops,trace,plan}=await fixture();
 const activate=ops.activate;
 ops.activate=async(...args)=>{await activate(...args);throw Error('lost');};
 const lost=await run();
 expect(lost).toMatchObject({operationId:plan.operationId,status:'unknown'});
 expect(await run('status')).toMatchObject({observation:{operationId:plan.operationId,status:'unknown'}});
 expect((await run()).status).toBe('unknown');
 expect(trace.slice(-2)).toEqual(['read','read']);
 expect(trace.filter(s=>s.startsWith('dispatch'))).toEqual(['dispatch-target']);
 expect(trace.filter(s=>s==='push')).toHaveLength(1);
});

it('does not reuse a rejected qualification after process restart or accept mismatched proof',async()=>{
 const {run,ops,trace}=await fixture();
 const original=ops.closeout;
 ops.closeout=async(input,mode)=>mode==='verify'?{...await original(input,mode),status:'BLOCKED'}:original(input,mode);
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'qualification_failed'});
 await run();
 expect(trace).not.toContain('push');
 expect(trace).not.toContain('dispatch-target');
});

it('refuses before preparation on review drift or unrelated histories, and preserves the first failed stage',async()=>{
 const {plan,run,ops,trace}=await fixture();
 ops.closeout=async()=>{throw Object.assign(Error('unrelated'),{releaseCode:'unrelated_main'});};
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'unrelated_main',stage:'preflight'});
 await writeFile(plan.reviewFile,'different');
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'review_binding',
  failures:[{stage:'preflight',reason:'unrelated_main'},{stage:'review',reason:'review_binding'}]});
 expect(trace).toEqual([]);
});

it('rejects a second job descriptor that reuses an operation ID and cannot promote without the verified SHA',async()=>{
 const {plan,ops,run,trace}=await fixture();
 ops.head=async()=>plan.active.commit;
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'promotion_unconfirmed'});
 await run();
 expect(trace.filter(x=>x==='push')).toHaveLength(1);
 expect(trace).not.toContain('seal');
 plan.key='unapproved';
 await expect(run()).rejects.toThrow('job_changed');
});

it('keeps the first readback time separate from rollback and refuses to count the same job twice',async()=>{
 const {compareReleases}=await import('../scripts/lib/release-pipeline.mjs');
 const {run,active,plan}=await fixture();
 const before=await run();
 const after=await run('rollback',active.commit);
 expect(after.deploymentWallMs).toEqual(expect.any(Number));
 expect(after.deploymentWallMs).toEqual(before.deploymentWallMs);
 expect(()=>compareReleases([after,after,after])).toThrow('distinct_jobs_required');
 function sample(value:string,ms:number){
  const operationId=randomUUID(),commit=value.repeat(40);
  return {...after,operationId,source:{...after.source,commit},deploymentWallMs:ms,
   qualified:value.repeat(64),result:{...after.result,operationId,commit,memberDigest:value.repeat(64)}};
 }
 const old=sample('3',30000),first=sample('4',15000);
 const second={...after,deploymentWallMs:12000};
 expect(()=>compareReleases([{...old,result:second.result},first,second])).toThrow('readback_mismatch');
 expect(()=>compareReleases([old,{...first,qualified:second.qualified},second])).toThrow('readback_mismatch');
 expect(compareReleases([old,first,second])).toMatchObject({savedMs:3000,jobs:[{},{},{operationId:plan.operationId}]});
});

it('can retry a refused site admission without a second build or push',async()=>{
 const {run,ops,trace,plan}=await fixture();
 const activate=ops.activate;
 ops.activate=async()=>({status:'failed',reason:'not_registered',operationId:plan.operationId} as any);
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'not_registered'});
 ops.activate=activate;
 const result=await run();
 expect(result.status).toBe('succeeded');
 expect(result.reason).toBeUndefined();
 expect(trace.filter(v=>v==='push')).toHaveLength(1);
 expect(trace.filter(v=>v==='build-check-stage')).toHaveLength(1);
 expect(trace.filter(v=>v==='dispatch-target')).toHaveLength(1);
});

it('resumes a missing verification prerequisite from the completed probe and never re-dispatches acceptance',async()=>{
 const {run,ops,trace}=await fixture();
 const original=ops.closeout;
 ops.closeout=async(input,mode)=>{
  if(mode==='verify')throw Object.assign(Error('offline'),{releaseCode:'missing_record'});
  return original(input,mode);
 };
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'missing_record'});
 ops.closeout=original;
 expect(await run()).toMatchObject({status:'succeeded'});
 for(const stage of ['build-check-stage','probe','push','dispatch-target'])expect(trace.filter(x=>x===stage)).toHaveLength(1);
});

it('ends deployment time on the original successful readback without counting idle time as verification',async()=>{
 const {run,ops,plan,trace,target}=await fixture();
 const activate=ops.activate,prepare=ops.prepare;
 let now=1000;
 const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
 try{
  ops.prepare=async(...args)=>{
   const data=await prepare(...args);
   now+=200;
   return {...data,events:[{stage:'verification',from:1050,to:1060,status:'completed'}]} as any;
  };
  ops.activate=async(...args)=>{await activate(...args);throw Error('lost');};
  expect((await run()).status).toBe('unknown');
  now+=60000;
  ops.observe=async()=>({operationId:plan.operationId,status:'succeeded',...target,memberDigest:'a'.repeat(64)});
  const previous=await run('status');
  expect(previous.status).toBe('succeeded');
  expect(previous.timing.wallMs).toBe(200);
  const result=await run();
  expect(result.deploymentWallMs).toBe(60200);
  expect(result.timing.phases.verification.elapsedMs).toBe(10);
  expect(trace.filter(t=>t==='dispatch-target')).toHaveLength(1);
 }finally{clock.mockRestore();}
});

it('does not print extra private target fields',async()=>{
 const {plan,run,trace}=await fixture();
 Object.assign(plan.target,{privateNote:'do not print'});
 await expect(run()).rejects.toThrow('invalid_job');
 expect(trace).toEqual([]);
});

it.each([{commit:'d'.repeat(40)},{version:'2.1.5'},{combinationSha256:'broken'},{combinationSha256:'e'.repeat(64)}])('rejects mismatched proof before promotion even after reopening %o',async change=>{
 const {ops,run,trace,root,plan}=await fixture();
 const original=ops.closeout;
 ops.closeout=async(input,mode)=>mode==='verify'?{...await original(input,mode),...change}:original(input,mode);
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'qualification_failed'});
 const file=join(root,'operator.json');
 await writeFile(file,JSON.stringify(plan),{mode:0o600});
 const report=await promisify(execFile)(process.execPath,['scripts/release-pipeline.mjs','status',file]).catch(e=>e);
 expect(report.code).toBe(1);
 expect(JSON.parse(report.stdout)).toMatchObject({status:'BLOCKED',reason:'qualification_failed',operationId:plan.operationId});
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'qualification_failed'});
 expect(trace).not.toContain('seal');
 expect(trace).not.toContain('push');
 expect(trace).not.toContain('dispatch-target');
});

it('hands off only the verified registration to CI and resumes the same job without a second push',async()=>{
 const {run,trace,root,plan}=await fixture();
 const staged=await run('stage');
 expect(staged).toMatchObject({status:'staged',operationId:plan.operationId});
 const raw=await readFile(join(root,plan.operationId,'registration.json'));
 expect(staged.registrationSha256).toBe(createHash('sha256').update(raw).digest('hex'));
 expect(trace).not.toContain('dispatch-target');
 expect((await run()).status).toBe('succeeded');
 expect((await run('stage')).status).toBe('succeeded');
 for(const step of ['push','build-check-stage','dispatch-target'])expect(trace.filter(v=>v===step)).toHaveLength(1);
});

it('does not acknowledge rollback when the only completed action is an earlier lost publication',async()=>{
 const {pipelineSucceeded}=await import('../scripts/lib/release-pipeline.mjs');
 const {run,ops,plan,trace,active,root}=await fixture();
 const original=ops.activate;
 let sent:any;
 ops.activate=async(...args)=>{sent=await original(...args);throw Error('lost');};
 expect((await run()).status).toBe('unknown');
 const observe=ops.observe;
 ops.observe=async()=>sent;
 const reconciled=await run('rollback',active.commit);
 expect(reconciled.status).toBe('succeeded');
 expect(trace).not.toContain('dispatch-active');
 expect(pipelineSucceeded('rollback',plan,reconciled)).toBe(false);
 expect(pipelineSucceeded('run',plan,reconciled)).toBe(true);
 const file=join(root,'operator.json');
 await writeFile(file,JSON.stringify(plan),{mode:0o600});
 const cli=(action:string,sha:string)=>promisify(execFile)(process.execPath,
  ['scripts/release-pipeline.mjs',action,file,'--confirm',sha]).catch(e=>e);
 expect((await cli('stage',plan.target.commit)).code).toBe(1);
 ops.observe=observe;
 ops.activate=original;
 const back=await run('rollback',active.commit);
 expect(pipelineSucceeded('rollback',plan,back)).toBe(true);
 expect(pipelineSucceeded('rollback',plan,{...back,rollback:{...back.rollback,operationId:randomUUID()}})).toBe(false);
 expect(pipelineSucceeded('rollback',plan,{...back,rollback:{...back.rollback,commit:plan.target.commit}})).toBe(false);
 expect((await cli('run',plan.target.commit)).code).toBe(1);
 expect(JSON.parse((await cli('rollback',active.commit)).stdout).status).toBe('rolled_back');
 expect(trace.filter(x=>x==='dispatch-active')).toHaveLength(1);
});

it.runIf(process.platform==='linux').each(['preflight','dispatched'])('reclaims a killed CLI lease at %s and resumes only the original job',async point=>{
 const {spawn}=await import('node:child_process');
 const {once}=await import('node:events');
 const {plan,root,run,ops,trace,target}=await fixture();
 const file=join(root,'operator.json'),job=join(root,plan.operationId,'job.json');
 await writeFile(file,JSON.stringify(plan),{mode:0o600});
 if(point==='dispatched')expect((await run('stage')).status).toBe('staged');
 trace.length=0;
 // An IPC handshake, not a sleep or a PID file, proves the child owns the
 // lease at the intended boundary. No child operation contacts a real site.
 const worker=`
  import {readPlan,releasePipeline} from './scripts/lib/release-pipeline.mjs';
  const [file,job,point]=process.argv.slice(1);
  const plan=await readPlan(file);
  const hold=at=>new Promise(()=>{
   process.once('disconnect',()=>process.exit(1));
   process.send({at,operationId:plan.operationId});
  });
  const result=await releasePipeline(plan,'run',plan.target.commit,{
   async closeout(input,mode){
    if(mode==='preflight'&&point==='preflight')return hold('preflight');
    if(mode==='status')return (await readPlan(job)).ready;
    if(mode==='before-switch')return input.frozen;
    throw Error('unexpected phase');
   },
   async observe(){return {status:'absent',operationId:plan.operationId};},
   async activate(input,ready,side,intent){
    if(side!=='target'||point!=='dispatched')throw Error('unexpected activation');
    await intent();
    return hold('dispatched');
   }
  });
  throw Error('CLI exited before checkpoint: '+result.status+' '+result.reason);
 `;
 const child=spawn(process.execPath,['--input-type=module','-e',worker,file,job,point],
  {stdio:['ignore','ignore','inherit','ipc'],timeout:12000});
 const exited=once(child,'exit');
 try{
  const message=await Promise.race([once(child,'message').then(([data])=>data),
   exited.then(()=>{throw Error('lost CLI before checkpoint');})]);
  expect(message).toEqual({at:point,operationId:plan.operationId});
  const state=JSON.parse(await readFile(job,'utf8'));
  expect(state.operationId).toBe(plan.operationId);
  if(point==='dispatched')expect(state.intent).toBe('target');
  else expect(state.prepared).toBeUndefined();
  await expect(run()).rejects.toThrow('job_locked');
  expect(trace).toEqual([]);
 }finally{
  if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
  await exited;
 }
 expect(child.signalCode).toBe('SIGKILL');
 if(point==='preflight'){
  expect(await run()).toMatchObject({status:'succeeded',operationId:plan.operationId});
  expect(trace.filter(s=>s==='build-check-stage')).toHaveLength(1);
  expect(trace.filter(s=>s.startsWith('dispatch-'))).toEqual(['dispatch-target']);
 }else{
  const observed:string[]=[];
  ops.observe=async(...args:any[])=>{
   observed.push(args[0].operationId+'/'+args[2]);
   return observed.length===1?{status:'unknown',operationId:plan.operationId}:
    {status:'succeeded',operationId:plan.operationId,...target,memberDigest:'a'.repeat(64)};
  };
  expect(await run()).toMatchObject({status:'unknown',operationId:plan.operationId});
  expect(JSON.parse(await readFile(job,'utf8')).intent).toBe('target');
  expect(await run()).toMatchObject({status:'succeeded',operationId:plan.operationId});
  expect(observed).toEqual([plan.operationId+'/target',plan.operationId+'/target']);
  expect(trace.filter(s=>['build-check-stage','probe','push'].includes(s)||s.startsWith('dispatch-'))).toEqual([]);
 }
},20000);

it('does not strand local preparation and never repeats a possibly dispatched acceptance',async()=>{
 const {run,plan,ops,trace,root}=await fixture();
 const original=ops.prepare;
 const read=async()=>JSON.parse(await readFile(join(root,plan.operationId,'job.json'),'utf8'));
 let attempts=0,launched=0;
 ops.prepare=async(_plan:any,_frozen:any,checkpoint:any)=>{
  if(++attempts===1)throw Object.assign(Error('missing input'),{releaseCode:'missing_input'});
  await checkpoint.beforeDispatch({operationId:plan.operationId,commit:plan.target.commit,tree:plan.target.tree});
  launched++;
  throw Object.assign(Error('lost runner'),{releaseCode:'runner_unconfirmed'});
 };
 expect(await run()).toMatchObject({status:'BLOCKED',reason:'missing_input'});
 expect((await read()).preparing).toBeUndefined();
 expect(await run()).toMatchObject({reason:'runner_unconfirmed'});
 expect((await read()).preparing).toMatchObject({operationId:plan.operationId});
 let archived=false;
 Object.assign(ops,{recover:async(p:any,frozen:any,mark:any)=>{
  expect(mark.operationId).toBe(plan.operationId);
  if(!archived)throw Object.assign(Error(),{releaseCode:'inspect_original_runner'});
  return original(p,frozen);
 }});
 expect(await run()).toMatchObject({reason:'inspect_original_runner'});
 expect(trace).not.toContain('push');
 archived=true;
 expect(await run()).toMatchObject({status:'succeeded',operationId:plan.operationId});
 expect(attempts).toBe(2);
 expect(launched).toBe(1);
 expect(trace.filter(x=>x==='dispatch-target')).toHaveLength(1);
});

it('allows an unstarted compatibility check to continue but never dispatches an uncertain probe twice',async()=>{
 const {run,ops,trace}=await fixture();
 let calls=0;
 ops.combine=async(_input:any,_prepared:any,_frozen:any,checkpoint:any)=>{
  calls++;
  if(calls===1)throw Object.assign(Error(),{releaseCode:'missing_local_input'});
  await checkpoint.beforeDispatch();
  throw Object.assign(Error(),{releaseCode:'runner_unconfirmed'});
 };
 expect(await run()).toMatchObject({reason:'missing_local_input'});
 expect(await run()).toMatchObject({reason:'runner_unconfirmed'});
 expect(await run()).toMatchObject({reason:'inspect_original_probe'});
 expect(calls).toBe(2);
 expect(trace.filter(x=>x==='build-check-stage')).toHaveLength(1);
 expect(trace).not.toContain('push');
});
