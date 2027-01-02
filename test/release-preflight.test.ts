import {expect,it,onTestFinished} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {closeout} from '../scripts/lib/release-closeout.mjs';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'preflight-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const repo=join(root,'source'),forge=join(root,'forge.git');
 const git=async(...args:string[])=>(await promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=dev@example.test',...args],{cwd:root})).stdout.trim();
 const local=(...args:string[])=>git('-C',repo,...args);
 await git('init','-q','-b','main',repo);
 await git('init','-q','--bare',forge);
 await local('remote','add','origin',forge);
 async function commit(file:string,value='value'){
  await writeFile(join(repo,file),value);
  await local('add','.');
  await local('commit','-qm','change');
  return local('rev-parse','HEAD');
 }
 const running=await commit('VERSION','2.1.1');
 const reviewBase=await commit('unreleased');
 await local('push','-q','origin','main');
 const head=await commit('VERSION','2.1.2'),tree=await local('rev-parse','HEAD^{tree}');
 const target={commit:head,tree,version:'2.1.2'};
 const role={commit:running,version:'2.1.1',active:true};
 const files={configuration:join(root,'config'),external:join(root,'external')};
 for(const f of Object.values(files))await writeFile(f,'fixture');
 const observation=join(root,'audit.json');
 const audit={evidence:'identity-observation-only',observedAt:new Date().toISOString(),control:'managed',
  host:role,web:role,frontend:role,configurationSha256:'b'.repeat(64),externalSha256:'a'.repeat(64)};
 await writeFile(observation,JSON.stringify(audit));
 const plan={repo,forge,branch:'main',scope:'isolated',operationId:'21b89134-f7d8-482d-871e-63ee472e2406',reviewBase,target,observation,files};
 return {plan,local,commit,audit,running};
}

it('freezes both differences before push without treating review as the running system',async()=>{
 const {plan,running}=await fixture();
 const result=await closeout(plan,'preflight');
 expect(result).toMatchObject({status:'PREFLIGHT',deployment:'unchecked',operationId:plan.operationId,
  main:plan.reviewBase,review:{changed:['VERSION']},candidate:plan.target,
  running:{control:'managed',roles:{host:{commit:running,changed:['VERSION','unreleased']}}},
  timing:{phases:{preflight:{status:'completed'},build:{status:'not_run'}}}});
 expect(result.running.configurationSha256).not.toEqual(result.candidate.configurationSha256);
 expect(JSON.stringify(result)).not.toContain('fixture');
});

it('freezes the registered scheduler and blocks missing or changed evidence before promotion',async()=>{
 const {plan,audit,running}=await fixture();
 const writeScheduler=(scheduler:object)=>writeFile(plan.observation,JSON.stringify({...audit,scheduler}));
 await writeScheduler({...audit.host,generation:9});
 const frozen=await closeout(plan,'preflight');
 expect(frozen.running.roles.scheduler).toMatchObject({commit:running,generation:9,changed:['VERSION','unreleased']});
 await writeScheduler({...audit.host,generation:10});
 await expect(closeout({...plan,frozen},'before-push')).rejects.toThrow('baseline_changed');
 await writeScheduler({active:false,commit:'unknown'});
 await expect(closeout(plan,'preflight')).rejects.toThrow('unknown_scheduler');
});

it('prevents acceptance on divergent history, rechecks before push and requires actual promotion before switch',async()=>{
 const {plan,local,commit,audit}=await fixture();
 const frozen=await closeout(plan,'preflight');
 const recheck=(mode:string)=>closeout({...plan,frozen},mode);
 await expect(recheck('before-push')).resolves.toMatchObject({main:plan.reviewBase});
 await expect(recheck('before-switch')).rejects.toThrow('main_not_promoted');
 await local('push','-q','origin','main');
 await expect(recheck('before-switch')).resolves.toMatchObject({main:plan.target.commit});
 await writeFile(plan.observation,JSON.stringify({...audit,control:'legacy'}));
 await expect(recheck('before-switch')).rejects.toThrow('baseline_changed');
 await local('switch','--orphan','unrelated');
 await commit('VERSION','2.1.3');
 await local('push','-q','origin','unrelated');
 const other=join(plan.repo,'..','other.git');
 await local('init','-q','--bare',other);
 await local('push','-q',other,'HEAD:main');
 await local('remote','set-url','origin',other);
 await local('switch','main');
 await expect(closeout({...plan,forge:other},'preflight')).rejects.toThrow('unrelated_main');
});

it('starts no acceptance when main diverges from the frozen candidate until the new merge is pinned',async()=>{
 const {guardAcceptance}=await import('../scripts/lib/release-preflight.mjs');
 const {plan,local,commit}=await fixture();
 const frozen=await closeout(plan,'preflight');
 await local('switch','-c','concurrent',plan.reviewBase);
 const advanced=await commit('other-change');
 await local('push','-q','origin','HEAD:refs/heads/main');
 await local('switch','main');
 expect(await local('merge-base',advanced,plan.target.commit)).toBe(frozen.main);
 const starts:string[]=[];
 const accept=async({candidate}:{candidate:typeof plan.target})=>{
  starts.push(candidate.commit);
  return {status:'passed',commit:candidate.commit,tree:candidate.tree};
 };
 await expect(guardAcceptance(plan,accept)).resolves.toMatchObject({
  status:'BLOCKED',failedStage:'preflight',reason:'main_requires_new_commit',
  timing:{phases:{verification:{status:'not_run'}}}});
 await expect(closeout({...plan,frozen},'before-push')).rejects.toThrow('main_requires_new_commit');
 expect(starts).toEqual([]);
 await local('merge','--no-edit','concurrent');
 const target={...plan.target,commit:await local('rev-parse','HEAD'),tree:await local('rev-parse','HEAD^{tree}')};
 await expect(guardAcceptance(plan,accept)).resolves.toMatchObject({status:'BLOCKED',reason:'candidate_changed'});
 expect(starts).toEqual([]);
 const merged=await guardAcceptance({...plan,target},accept);
 expect(merged).toMatchObject({status:'ACCEPTED',frozen:{main:advanced,candidate:target}});
 expect(starts).toEqual([target.commit]);
});

it('rejects a main advance after acceptance even when the new tip is already in the candidate',async()=>{
 const {guardAcceptance}=await import('../scripts/lib/release-preflight.mjs');
 const {plan,local,commit}=await fixture();
 const intermediate=plan.target.commit;
 const target={...plan.target,commit:await commit('final-change'),tree:await local('rev-parse','HEAD^{tree}')};
 let starts=0;
 const accepted=await guardAcceptance({...plan,target},async()=>{
  starts++;
  return {status:'passed',...target};
 });
 expect(accepted).toMatchObject({status:'ACCEPTED',frozen:{main:plan.reviewBase}});
 await local('push','-q','origin',intermediate+':refs/heads/main');
 expect(await local('merge-base',intermediate,target.commit)).toBe(intermediate);
 await expect(closeout({...plan,target,frozen:accepted.frozen},'before-push')).rejects.toThrow('main_changed');
 expect(starts).toBe(1);
});

it('blocks a stale or missing role and an ambiguous or changed target before the long step',async()=>{
 const {plan,audit}=await fixture();
 await expect(closeout({...plan,branch:''},'preflight')).rejects.toThrow('target_unclear');
 await expect(closeout({...plan,target:{...plan.target,tree:'c'.repeat(40)}},'preflight')).rejects.toThrow('candidate_changed');
 await writeFile(plan.observation,JSON.stringify({...audit,web:null}));
 await expect(closeout(plan,'preflight')).rejects.toThrow('unknown_web');
 await writeFile(plan.observation,JSON.stringify({...audit,observedAt:'invalid'}));
 await expect(closeout(plan,'preflight')).rejects.toThrow('missing_observation');
});

it('starts zero long jobs for a conflicted candidate, and retains original timing if a valid job fails',async()=>{
 const {guardAcceptance,releaseTime}=await import('../scripts/lib/release-preflight.mjs');
 const {plan,local,commit}=await fixture();
 let starts=0;
 const enter=async()=>{starts++;throw Error('failed');};
 const first=await guardAcceptance(plan,enter);
 expect(starts).toBe(1);
 expect(first).toMatchObject({operationId:plan.operationId,status:'BLOCKED',failedStage:'verification',
  timing:{phases:{verification:{status:'failed'},seal:{status:'not_run'}}}});
 await local('switch','-c','second',plan.reviewBase);
 await commit('VERSION','2.2.0');
 await local('switch','main');
 await expect(local('merge','second')).rejects.toThrow();
 await expect(guardAcceptance(plan,enter)).resolves.toMatchObject({status:'BLOCKED',reason:'unresolved_conflicts'});
 expect(starts).toBe(1);
 expect(releaseTime([{stage:'verification',from:2,to:82,status:'completed'},{stage:'retry',from:5,to:15,status:'completed'}]).wallMs).toBe(80);
});

it('unions repeated and nested samples while retaining the initial failure and idle wall time',async()=>{
 const {releaseTime}=await import('../scripts/lib/release-preflight.mjs');
 const events=[
  {stage:'review',from:20,to:25,status:'failed'},
  {stage:'review',from:10,to:24,status:'completed'},
  {stage:'review',from:13,to:15,status:'completed'},
  {stage:'review',from:30,to:33,status:'completed'},
  {stage:'seal',from:24,to:25,status:'completed'},
 ];
 const result=releaseTime(events);
 expect(result).toMatchObject({events,wallMs:23,phases:{review:{from:10,to:33,elapsedMs:18,status:'completed'}}});
 expect(result.events[0].status).toBe('failed');
});
