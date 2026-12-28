import {it,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,access,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {remoteReceipt,remoteSuites} from '../scripts/lib/remote-p0.mjs';
import {processObservation} from '../scripts/lib/process-observation.mjs';

async function acceptanceFixture(){
 const root=await mkdtemp(join(tmpdir(),'coffee-verify-resume-')),repo=join(root,'repo');
 await mkdir(repo);
 const git=(...args:string[])=>spawnSync('git',args,{cwd:repo});
 git('init','-q');
 await writeFile(join(repo,'.gitignore'),'dist/\nnode_modules/\n');
 await writeFile(join(repo,'source'),'approved');
 git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture');
 const dist=join(repo,'dist'),modules=join(repo,'node_modules');
 await mkdir(dist);await mkdir(modules);
 await writeFile(join(dist,'app'),'built');await writeFile(join(modules,'dependency'),'installed');
 const path=(name:string)=>join(root,name);
 const plan=path('plan.json'),review=path('review.json'),log=path('full.log'),receipt=path('verified.json');
 await writeFile(path('review.md'),'independent approval');
 const reviewRun=spawnSync(process.execPath,[resolve('scripts/review-receipt.mjs'),'--repo',repo,'--verdict','passed',
  '--evidence',path('review.md'),'--output',review]);
 expect(reviewRun.status).toBe(0);
 const report='COFFEE_REMOTE_P0 '+JSON.stringify(remoteSuites.map((suite:string)=>[suite,1,'d'.repeat(64)]));
 const steps=['check-without-mishu','goalplus-workspace','goalplus-activation'].map((name,i)=>({
  name,argv:['$NODE','-e',`const fs=require("fs"); fs.appendFileSync(${JSON.stringify(path('calls'))}, "${i}");
   console.log(${JSON.stringify(i===0?report:'output '+i)});
   if(${i}===2&&!fs.existsSync(${JSON.stringify(path('fixed'))})){console.error("failed attempt");process.exit(7)}`]}));
 await writeFile(plan,JSON.stringify({steps}));
 const run=(archive?:string,remote='1')=>spawnSync(process.execPath,[resolve('scripts/verify.mjs'),'--repo',repo,'--plan',plan,
  '--receipt',receipt,'--require-review',review,'--acceptance-log',log,...(archive?['--resume',path(archive)]:[])],
  {encoding:'utf8',env:{...process.env,PI_COFFEE_REMOTE_P0:remote}});
 const calls=()=>readFile(path('calls'),'utf8');
 return {root,repo,review,receipt,plan,log,run,path,calls,dist,modules};
}

it.skipIf(process.platform!=='linux')('resumes only the failed acceptance step and carries the exact successful log into the remote receipt',async()=>{
 const f=await acceptanceFixture();
 try{
  expect(f.run().status).toBe(7);
  const failed=await readFile(f.receipt),original=await readFile(f.log,'utf8');
  expect(f.run('attempt-1').status).toBe(7);
  await writeFile(f.path('attempt-1/full.log'),original+'changed');
  expect(f.run('attempt-2').status).toBe(1);
  expect(await f.calls()).toBe('0122');
  await writeFile(f.path('attempt-1/full.log'),original);
  await writeFile(f.path('fixed'),'yes');
  expect(f.run('attempt-2').status).toBe(0);
  expect(await f.calls()).toBe('01222');
  expect(await readFile(f.path('attempt-1/verified.json'))).toEqual(failed);
  expect(await readFile(f.path('attempt-1/full.log'),'utf8')).toEqual(original);
  expect(await readFile(f.path('attempt-1/review.json'))).toEqual(await readFile(f.review));
  const full=await readFile(f.log,'utf8'),result=JSON.parse(await readFile(f.receipt,'utf8'));
  expect(full).toBe(original.slice(0,original.indexOf('VERIFY goalplus-activation'))+'VERIFY goalplus-activation\noutput 2\n');
  expect(result.steps).toEqual([{name:'check-without-mishu',exitCode:0},{name:'goalplus-workspace',exitCode:0},
   {name:'goalplus-activation',exitCode:0}]);
  expect(result).toMatchObject({status:'passed',fullLogSha256:sha256(full),resumedFrom:{reusedSteps:2}});
  const digest='1'.repeat(64);
  expect(remoteReceipt(full,{...result,manifests:{host:digest,web:digest,browser:digest}}).source).toBe(sha256(full));
  expect(f.run('attempt-3').status).not.toBe(0);
  expect(await f.calls()).toBe('01222');
 }finally{await rm(f.root,{recursive:true,force:true});}
},20000);

it.skipIf(process.platform!=='linux')('rejects changed verification inputs and original evidence before replacing either file or running a step',async()=>{
 const f=await acceptanceFixture();
 try{
  expect(f.run().status).toBe(7);
  const receipt=await readFile(f.receipt),log=await readFile(f.log);
  for(const file of [join(f.repo,'source'),f.review,f.plan,join(f.dist,'app'),join(f.modules,'dependency'),f.log]){
   const original=await readFile(file);
   const changed=Buffer.concat([original,Buffer.from(' ')]);
   await writeFile(file,changed);
   expect(f.run('rejected').status).toBe(1);
   expect(await readFile(file)).toEqual(changed);
   expect(await readFile(f.receipt)).toEqual(receipt);
   expect(await readFile(f.log)).toEqual(file===f.log?changed:log);
   await writeFile(file,original);
  }
  expect(f.run('rejected','0').status).toBe(1);
  await expect(access(f.path('rejected'))).rejects.toThrow();
  expect(await f.calls()).toBe('012');
 }finally{await rm(f.root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=='linux')('never resumes live, abandoned, incomplete or unobservable verification attempts',async()=>{
 const f=await acceptanceFixture();
 try{
  expect(f.run().status).toBe(7);
  const failed=JSON.parse(await readFile(f.receipt,'utf8')),log=await readFile(f.log);
  const owner=await processObservation();
  delete failed.resumeSeal;
  for(const patch of [{status:'running',owner},{status:'running'},{status:'unknown'},{owner},
   {activeStep:'goalplus-activation'},{finishedAt:null},{status:'interrupted',reason:'verification_process_exited'},
   {runtime:'a'.repeat(64)},{steps:[...failed.steps].reverse()},{checkpoint:{...failed.checkpoint,bytes:1}}]){
   // Even an internally consistent digest cannot make a live or invalid
   // result eligible. Exercise the state and boundary checks independently.
   const altered={...failed,...patch};
   const bytes=JSON.stringify({...altered,resumeSeal:sha256(JSON.stringify(altered))},null,2)+'\n';
   await writeFile(f.receipt,bytes);
   expect(f.run('rejected').status).toBe(1);
   expect(await readFile(f.receipt,'utf8')).toBe(bytes);
   expect(await readFile(f.log)).toEqual(log);
  }
  await expect(access(f.path('rejected'))).rejects.toThrow();
  expect(await f.calls()).toBe('012');
 }finally{await rm(f.root,{recursive:true,force:true});}
},30000);

it('stops verification at the failing public command and records an unsuccessful receipt',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-verification-'));
 try {
  const repo=join(root,'repo');await mkdir(repo);spawnSync('git',['init','-q'],{cwd:repo});
  await writeFile(join(repo,'source.txt'),'fixture\n');spawnSync('git',['add','.'],{cwd:repo});
  spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture'],{cwd:repo});
  const first=join(root,'first'),later=join(root,'later'),receipt=join(root,'receipt.json'),plan=join(root,'plan.json');
  await writeFile(plan,JSON.stringify({steps:[{name:'targeted',argv:[process.execPath,'-e',`require('fs').writeFileSync(${JSON.stringify(first)},'ran');process.exit(7)`]},{name:'full-check',argv:[process.execPath,'-e',`require('fs').writeFileSync(${JSON.stringify(later)},'must not run')`]}]}));
  const result=spawnSync(process.execPath,[resolve('scripts/verify.mjs'),'--repo',repo,'--plan',plan,'--receipt',receipt],{encoding:'utf8'});
  expect(await readFile(first,'utf8')).toBe('ran');expect(result.status).toBe(7);
  await expect(access(later)).rejects.toThrow();
  expect(JSON.parse(await readFile(receipt,'utf8'))).toMatchObject({status:'failed',steps:[{name:'targeted',exitCode:7}]});
 } finally {await rm(root,{recursive:true,force:true});}
});

it('reuses successful verification only for the unchanged commit, source and plan',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-verification-cache-'));
 try{
  const repo=join(root,'repo');await mkdir(repo);spawnSync('git',['init','-q'],{cwd:repo});
  await writeFile(join(repo,'source.txt'),'before');spawnSync('git',['add','.'],{cwd:repo});spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture'],{cwd:repo});
  const count=join(root,'count'),plan=join(root,'plan.json'),receipt=join(root,'receipt.json');
  await writeFile(plan,JSON.stringify({steps:[{name:'check',argv:[process.execPath,'-e',`const fs=require('fs'),p=${JSON.stringify(count)};fs.writeFileSync(p,String(Number(fs.existsSync(p)?fs.readFileSync(p):0)+1))`]}]}));
  const run=(...extra:string[])=>spawnSync(process.execPath,[resolve('scripts/verify.mjs'),'--repo',repo,'--plan',plan,'--receipt',receipt,...extra],{encoding:'utf8'});
  expect(run().status).toBe(0);expect(run('--reuse').status).toBe(0);expect(await readFile(count,'utf8')).toBe('1');
  await writeFile(join(repo,'source.txt'),'after');expect(run('--reuse').status).toBe(0);expect(await readFile(count,'utf8')).toBe('2');
  spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-qm','new release identity'],{cwd:repo});
  expect(run('--reuse').status).toBe(0);expect(await readFile(count,'utf8')).toBe('3');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('requires a matching review receipt before executing release verification',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-review-gate-'));
 try{
  const repo=join(root,'repo');await mkdir(repo);spawnSync('git',['init','-q'],{cwd:repo});await writeFile(join(repo,'source.txt'),'fixture');spawnSync('git',['add','.'],{cwd:repo});spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture'],{cwd:repo});
  const marker=join(root,'must-not-run'),plan=join(root,'plan.json');await writeFile(plan,JSON.stringify({steps:[{name:'check',argv:[process.execPath,'-e',`require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`]}]}));
  const result=spawnSync(process.execPath,[resolve('scripts/verify.mjs'),'--repo',repo,'--plan',plan,'--receipt',join(root,'receipt.json'),'--require-review',join(root,'missing-review.json')],{encoding:'utf8'});
  expect(result.status).toBe(1);await expect(access(marker)).rejects.toThrow();
 }finally{await rm(root,{recursive:true,force:true});}
});

it('reuses a reviewed final check through the unqualified pre-push command without losing its review binding',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-review-reuse-'));
 try{
  const repo=join(root,'repo');await mkdir(repo);spawnSync('git',['init','-q'],{cwd:repo});await writeFile(join(repo,'source.txt'),'fixture');spawnSync('git',['add','.'],{cwd:repo});spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture'],{cwd:repo});
  const plan=join(root,'plan.json'),receipt=join(root,'receipt.json'),review=join(root,'review.json'),evidence=join(root,'notes');await writeFile(evidence,'Reviewed fixture');await writeFile(plan,JSON.stringify({steps:[{name:'check',argv:[process.execPath,'-e','process.exit(0)']}]}));
  expect(spawnSync(process.execPath,[resolve('scripts/review-receipt.mjs'),'--repo',repo,'--verdict','passed','--evidence',evidence,'--output',review]).status).toBe(0);
  const flags=[resolve('scripts/verify.mjs'),'--repo',repo,'--plan',plan,'--receipt',receipt];expect(spawnSync(process.execPath,[...flags,'--require-review',review]).status).toBe(0);
  const before=await readFile(receipt,'utf8');expect(spawnSync(process.execPath,[...flags,'--reuse']).status).toBe(0);expect(await readFile(receipt,'utf8')).toBe(before);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('replaces an old pass with current progress and records interruption at the public command',async()=>{
 const {spawn}=await import('node:child_process'),{once}=await import('node:events');
 const root=await mkdtemp(join(tmpdir(),'coffee-verification-interrupt-'));let child:ReturnType<typeof spawn>|undefined;
 try{
  const repo=join(root,'repo');await mkdir(repo);spawnSync('git',['init','-q'],{cwd:repo});await writeFile(join(repo,'source.txt'),'fixture');spawnSync('git',['add','.'],{cwd:repo});spawnSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture'],{cwd:repo});
  const receipt=join(root,'receipt.json'),plan=join(root,'plan.json'),marker=join(root,'started');
  await writeFile(receipt,JSON.stringify({status:'passed',commit:'old-release'}));
  await writeFile(plan,JSON.stringify({steps:[{name:'blocked-check',argv:[process.execPath,'-e',`require('fs').writeFileSync(${JSON.stringify(marker)},'ready');setInterval(()=>{},1000)`]}]}));
  child=spawn(process.execPath,[resolve('scripts/verify.mjs'),'--repo',repo,'--plan',plan,'--receipt',receipt],{stdio:'ignore',detached:process.platform!=='win32'});
  await expect.poll(()=>access(marker).then(()=>true,()=>false)).toBe(true);
  expect(JSON.parse(await readFile(receipt,'utf8'))).toMatchObject({status:'running',activeStep:'blocked-check'});
  const ended=once(child,'close');child.kill('SIGTERM');await ended;
  expect(JSON.parse(await readFile(receipt,'utf8'))).toMatchObject({status:'interrupted',signal:'SIGTERM'});
  expect(JSON.parse(await readFile(receipt+'.previous.json','utf8'))).toMatchObject({status:'passed',commit:'old-release'});
 }finally{if(child?.pid){try{process.kill(process.platform==='win32'?child.pid:-child.pid,'SIGKILL');}catch{}}await rm(root,{recursive:true,force:true});}
});

it('reports a vanished verification process as interrupted rather than running or passed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-verification-status-'));try{
  const receipt=join(root,'receipt.json');await writeFile(receipt,JSON.stringify({status:'running',commit:'new-source',activeStep:'check',owner:{pid:2147483647,birth:'missing',boot:'missing'}}));
  const result=spawnSync(process.execPath,[resolve('scripts/verify.mjs'),'--status','--receipt',receipt],{encoding:'utf8'});
  expect(result.status).toBe(0);expect(JSON.parse(result.stdout)).toMatchObject({status:'interrupted',commit:'new-source',reason:'verification_process_exited'});
 }finally{await rm(root,{recursive:true,force:true});}
});
