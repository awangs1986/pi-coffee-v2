import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {assessVerification,reviewedVerification} from '../scripts/lib/verification-risk.mjs';
import {preflight} from '../scripts/lib/release-preflight.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';

const css='public/workbench.css',notice='public/context-status.js';
async function site(workspace=false,originalPath?:string){
 const root=await mkdtemp(join(tmpdir(),'verification-profile-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),forge=join(root,'origin.git'),observation=join(root,'audit.json');
 const git=(...args:string[])=>execFileSync('git',['-c','user.name=Synthetic','-c','user.email=test@example.org',...args],{cwd:root,encoding:'utf8'}).trim();
 const local=(...args:string[])=>git('-C',repo,...args);
 await mkdir(repo);
 local('init','-q','-b','main');
 git('init','--bare','-q',forge);
 local('remote','add','origin',forge);
 const file=async(name:string,data:string)=>{
  await mkdir(dirname(join(repo,name)),{recursive:true});
  await writeFile(join(repo,name),data);
 };
 const commit=()=>{local('add','.');local('commit','-qm','fixture');return local('rev-parse','HEAD');};
 const version=async(version:string)=>{
  await file('VERSION',version);
  await file('package.json',JSON.stringify({version,...(workspace?{scripts:{build:'node build.cjs'},workspaces:['plugin/agents/pi/extensions/goalplus']}:{})}));
  await file('package-lock.json',JSON.stringify({version,packages:{'':{version}}}));
 };
 await version('2.1.3');
 await file('scripts/verification-plan.json',await readFile('scripts/verification-plan.json','utf8'));
 if(originalPath)await file(originalPath,await readFile(originalPath,'utf8'));
 await file(css,':root{--coffee:#123456;}');
 await file(notice,"export const message='已完成';");
 for(const name of ['src/host/server.ts','src/host/session.ts','src/shared/protocol.ts','scripts/verify.mjs','src/host/workspaces.ts','mystery'])await file(name,'original');
 if(workspace){
  await file('.gitignore','dist/\nnode_modules/\n.coffee-verification/\n');
  await file('build.cjs',`const fs=require('fs');fs.mkdirSync('dist',{recursive:true});for(const file of ['eslint/bin/eslint.js','vitest/vitest.mjs']){const dest='node_modules/'+file;fs.mkdirSync(require('path').dirname(dest),{recursive:true});fs.writeFileSync(dest,'console.log("fixture")')}`);
  await file('scripts/probe-v2-design.mjs','console.log("layout fixture")');
  await file('scripts/probe-v2-goalplus.mjs','console.log("activation fixture")');
  await file('plugin/agents/pi/extensions/goalplus/package.json',JSON.stringify({name:'pi-goalplus',version:'1.0.0',scripts:{test:'node count.cjs'}}));
  await file('plugin/agents/pi/extensions/goalplus/count.cjs',"require('fs').appendFileSync("+JSON.stringify(join(root,'count'))+",'checked')");
 }
 const rules=commit();
 local('push','-q','origin','main');
 const role={active:true,version:'2.1.3',commit:rules};
 const files={configuration:join(root,'config'),external:join(root,'external')};
 for(const path of Object.values(files))await writeFile(path,'fixed');
 await writeFile(observation,JSON.stringify({evidence:'identity-observation-only',observedAt:new Date().toISOString(),
  control:'managed',configurationSha256:sha256('fixed'),externalSha256:sha256('fixed'),host:role,web:role,frontend:role}));
 await version('2.1.4');
 const freeze=(version='2.1.4')=>preflight({repo,forge,branch:'main',operationId:'10b4a24f-c135-438e-b5ba-05f196911d54',scope:'isolated',reviewBase:rules,
  files,observation,target:{version,commit:commit(),tree:local('rev-parse','HEAD^{tree}')}});
 return {repo,rules,file,freeze,files,version,local,git};
}

// Minimums from scripts/acceptance/README.md, independent of the planner
// and of the postChecks list used to validate the archived receipts.
function expectBrowserMinimum(plan:{steps:unknown[];after:string[]}){
 expect(plan.steps).toEqual(expect.arrayContaining([
  {name:'build',argv:['npm','run','build']},
  {name:'lint',argv:['$NODE','node_modules/eslint/bin/eslint.js','public','scripts','eslint.config.mjs']},
  {name:'display-compatibility',argv:['$NODE','node_modules/vitest/vitest.mjs','run','test/web-shell.test.ts','test/shell-logic.test.ts']},
  {name:'layout',argv:['$NODE','scripts/probe-v2-design.mjs']},
  {name:'goalplus-workspace',argv:['npm','test','-w','pi-goalplus']},
  {name:'goalplus-activation',argv:['$NODE','scripts/probe-v2-goalplus.mjs']},
 ]));
 expect(plan.after).toEqual(expect.arrayContaining([
  'stage-host','stage-web','stage-browser','http','http-r14','standalone-kit','menu','browser-control'
 ]));
}

it('derives reviewed checks from both actual differences without authorizing activation',async()=>{
 const {repo,rules,file,freeze,files}=await site();
 await file(css,':root{--coffee:#789abc;}');
 const frozen=await freeze();
 const online=await assessVerification(repo,frozen,rules);
 expect(online.risk).toBe('online');
 expectBrowserMinimum(online.plan);
 expect(online.plan.deployment).toBe('unchecked');
 const evidence=Buffer.from('Independent review\n'+online.reviewLine+'\n');
 expect((await reviewedVerification(repo,evidence,rules)).raw).toEqual(online.raw);
 expect((await reviewedVerification(repo,Buffer.from('legacy review'),rules)).risk).toBe('complete');
 await expect(reviewedVerification(repo,evidence,'')).rejects.toThrow();
 await expect(reviewedVerification(repo,Buffer.from(online.reviewLine.replace(sha256(online.raw),'f'.repeat(64))),rules)).rejects.toThrow();
 await expect(reviewedVerification(repo,Buffer.concat([evidence,evidence]),rules)).rejects.toThrow();
 await file(notice,"export const message='已经完成';");
 const changed=await freeze();
 const patch=await assessVerification(repo,changed,rules);
 expect(patch.risk).toBe('local');
 expectBrowserMinimum(patch.plan);
 expect(patch.plan.steps).toContainEqual({name:'feedback',argv:['$NODE','node_modules/vitest/vitest.mjs','run',
  'test/context-status.test.ts','test/codex-adapter.test.ts']});
 await expect(reviewedVerification(repo,evidence,rules)).rejects.toThrow();
 await writeFile(files.external,'changed');
 await file(notice,"export const message='已经完成。';");
 expect((await assessVerification(repo,await freeze(),rules)).risk).toBe('complete');
},20000);

it.each([
 ['scripts/lib/release-candidate.mjs','remote.main===identity.commit','remote.protected===true&&remote.main===identity.commit'],
 ['src/host/queue-store.ts','version:1,rows','version:2,rows'],
])('requires complete verification when a palette patch also changes %s',async(path,from,to)=>{
 const {repo,rules,file,freeze}=await site(false,path);
 await file(css,':root{--coffee:#789abc;}');
 const original=await readFile(join(repo,path),'utf8');
 expect(original).toContain(from);
 await file(path,original.replace(from,to));
 const frozen=await freeze();
 expect(frozen.review.changed).toContain(path);
 const decision=await assessVerification(repo,frozen,rules);
 expect(decision.risk).toBe('complete');
 expect(decision.plan.steps.map(step=>step.name)).toEqual(['check-without-mishu','goalplus-workspace','goalplus-activation']);
 expect(decision.reviewLine).toBeUndefined();
});

it('keeps code, writer, permission, dependency and unknown changes on the complete plan',async()=>{
 const {repo,rules,file,freeze}=await site();
 await file(css,':root{--coffee:#789abc;}');
 for(const path of ['src/host/server.ts','src/host/session.ts','src/shared/protocol.ts','scripts/verify.mjs',
  'src/host/workspaces.ts','mystery',notice,'package-lock.json']){
  await file(path,path==='package-lock.json'?'{"packages":{"":{"version":"2.1.4"}},"version":"2.1.4","changed":true}':'changed');
  const frozen=await freeze();
  expect((await assessVerification(repo,frozen,rules)).risk).toBe('complete');
  execFileSync('git',['-C',repo,'restore','--source='+rules,'--',path],{stdio:'ignore'});
 }
},20000);

it('runs only the approved profile and preserves a real build failure under its own identity',async()=>{
 const {repo,rules,file,freeze}=await site();
 await file(css,':root{--coffee:#789abc;}');
 const frozen=await freeze();
 const approved=await assessVerification(repo,frozen,rules);
 const root=dirname(repo),review=join(root,'review.json'),evidence=join(root,'review.md');
 const receipt=join(root,'verified.json'),log=join(root,'full.log');
 await writeFile(evidence,'Reviewed '+frozen.candidate.commit+'\n'+approved.reviewLine+'\n');
 execFileSync(process.execPath,['scripts/review-receipt.mjs','--repo',repo,'--verdict','passed','--evidence',evidence,'--output',review]);
 const command=['scripts/verify.mjs','--repo',repo,'--require-review',review,'--release-review',evidence,'--acceptance-log',log,'--receipt',receipt];
 // The synthetic project intentionally has no build script.
 expect(()=>execFileSync(process.execPath,command,{stdio:'ignore',env:{...process.env,COFFEE_APPROVED_RULES:rules}})).toThrow();
 expect(JSON.parse(await readFile(receipt,'utf8'))).toMatchObject({risk:'online',status:'failed',steps:[{name:'build',exitCode:1}],
  commit:frozen.candidate.commit,tree:frozen.candidate.tree,planSha256:sha256(approved.raw)});
 expect(await readFile(log,'utf8')).toMatch(/^VERIFY build\n/);
},20000);

it('rejects omitted steps, edited step logs and a mismatched approved profile at the independent issuer',async()=>{
 const {validateReceipts}=await import('../scripts/lib/release-candidate.mjs');
 const {postChecks}=await import('../scripts/lib/verification-risk.mjs');
 const {repo,rules,file,freeze}=await site();
 await file(css,':root{--coffee:#789abc;}');
 const frozen=await freeze();
 const {plan,raw:bytes,reviewLine}=await assessVerification(repo,frozen,rules);
 const identity={commit:frozen.candidate.commit,tree:frozen.candidate.tree,sourceFingerprint:'c'.repeat(64)};
 const evidence=Buffer.from('reviewed '+identity.commit+'\n'+reviewLine+'\n');
 const reviewBytes=Buffer.from(JSON.stringify({...identity,status:'passed',evidenceSha256:sha256(evidence)}));
 let full=Buffer.alloc(0);
 const stepLogs=plan.steps.map(({name})=>{
  const start=full.length;
  const decision={mode:'executed',reason:'candidate_specific'};
  const part=Buffer.from('VERIFY '+name+'\nDECISION '+sha256(JSON.stringify(decision))+'\nfixture output\n');
  full=Buffer.concat([full,part]);
  return {name,...decision,start,end:full.length,sha256:sha256(part)};
 });
 const raw={...identity,status:'passed',startedAt:'2026-12-31T01:00:00Z',finishedAt:'2026-12-31T01:05:00Z',
  reviewSha256:sha256(reviewBytes),node:process.version,risk:'online',planSha256:sha256(bytes),fullLogSha256:sha256(full),
  steps:plan.steps.map(({name})=>({name,exitCode:0})),stepLogs};
 const summary={...structuredClone(raw),roles:['host','web','browser'],after:postChecks('online'),
  http:{health:200,commit:identity.commit,roster:['pi','codex']},r14:{availability:'registered',policy:'runner-only'}};
 const original={identity,raw,reviewBytes,evidence,summary,plan:bytes,full};
 expect(()=>validateReceipts(original)).not.toThrow();
 expect(()=>validateReceipts({...original,full:Buffer.from(full.toString().replace('output','edited'))})).toThrow();
 expect(()=>validateReceipts({...original,raw:{...raw,steps:raw.steps.slice(1)}})).toThrow();
 expect(()=>validateReceipts({...original,raw:{...raw,stepLogs:raw.stepLogs.slice(1)}})).toThrow();
 expect(()=>validateReceipts({...original,summary:{...summary,risk:'complete'}})).toThrow();
 expect(()=>validateReceipts({...original,summary:{...summary,after:summary.after.slice(1)}})).toThrow();
 expect(()=>validateReceipts({...original,plan:Buffer.from(JSON.stringify({...plan,steps:plan.steps.slice(1)}))})).toThrow();
},20000);

it('rechecks historical plans against their original full rule release after an approval change',async()=>{
 const {inspectCandidate}=await import('../scripts/lib/release-candidate.mjs');
 const {repo,rules,file,freeze}=await site();
 await file(css,':root{--coffee:#789abc;}');
 const frozen=await freeze(),approved=await assessVerification(repo,frozen,rules);
 const evidence=Buffer.from('Reviewed '+frozen.candidate.commit+'\n'+approved.reviewLine+'\n');
 const root=dirname(repo),candidate=join(root,'candidate'),packages=join(root,'packages');
 const review='candidate/.coffee-verification/review.json';
 await mkdir(join(candidate,dirname(review)),{recursive:true});
 await mkdir(packages);
 // Stop at the independent trust anchor. An archived plan alone cannot authorize a release.
 for(const name of ['verified.json',review,'verified-summary.json','proof.tgz','release.tar.gz'])
  await writeFile(join(candidate,name),'{}');
 await writeFile(join(candidate,'review.md'),evidence);
 execFileSync('tar',['-czf','verified.tgz','verified.json',review,'review.md'],{cwd:candidate});
 const inventory=['verified-summary.json','verified.tgz','proof.tgz','release.tar.gz'];
 await writeFile(join(candidate,'SHA256SUMS'),execFileSync('sha256sum',inventory,{cwd:candidate}));
 const previous=process.env.COFFEE_APPROVED_RULES;
 try{
  for(const current of ['b'.repeat(40),undefined]){
   if(current)process.env.COFFEE_APPROVED_RULES=current;
   else delete process.env.COFFEE_APPROVED_RULES;
   expect((await reviewedVerification(repo,evidence,undefined,{archived:true})).raw).toEqual(approved.raw);
   const changed=Buffer.from(approved.reviewLine.replace(sha256(approved.raw),'0'.repeat(64)));
   await expect(reviewedVerification(repo,changed,undefined,{archived:true})).rejects.toMatchObject({releaseCode:'review_plan_mismatch'});
   await expect(inspectCandidate(repo,candidate,packages,{archive:''})).rejects.toMatchObject({releaseCode:'review_plan_mismatch'});
   await expect(inspectCandidate(repo,candidate,packages,{archived:true,archive:''})).rejects.toMatchObject({releaseCode:'missing_rule_archive'});
   await expect(inspectCandidate(repo,candidate,packages,{archived:true,ruleSource:true})).rejects.toMatchObject({releaseCode:'rule_not_complete'});
  }
 }finally{if(previous===undefined)delete process.env.COFFEE_APPROVED_RULES;else process.env.COFFEE_APPROVED_RULES=previous;}
},20000);

it('never treats an operator environment setting or a loose READY summary as proof of full activation',async()=>{
 const {requireRuleRelease}=await import('../scripts/lib/release-combination.mjs');
 const {repo,rules}=await site();
 const records=join(dirname(repo),'records');
 await expect(requireRuleRelease(rules,{records,archive:''})).rejects.toThrow('missing_rule_archive');
 const archive=join(dirname(repo),'archive');
 await mkdir(join(archive,rules,'source'),{recursive:true});
 await writeFile(join(archive,rules,'release.md'),'READY '+rules);
 await expect(requireRuleRelease(rules,{records,archive})).rejects.toThrow();
});

it('lets Supervisor and the release center see all approved check names while rejecting unknown checks',async()=>{
 const {safeReleaseCheck}=await import('../src/web/release-center.js');
 const {postChecks}=await import('../scripts/lib/verification-risk.mjs');
 const {repo,rules,file,freeze}=await site();
 const names=new Set<string>(postChecks('complete'));
 for(const [path,value] of [[css,':root{--coffee:#789abc;}'],[notice,"export const message='已经完成';"]]){
  await file(path,value);
  const {plan}=await assessVerification(repo,await freeze(),rules);
  for(const name of [...plan.steps.map(s=>s.name),...plan.after])names.add(name);
 }
 for(const name of names)expect(safeReleaseCheck({name,status:'passed',secret:'redacted'})).toEqual({name,status:'passed'});
 expect(safeReleaseCheck({name:'unaudited',status:'approved'})).toEqual({name:'unknown',status:'unknown'});
});

it('executes the first isolated workspace once and independently verifies its original before a second SHA can reuse it',async()=>{
 const {repo,rules,file,freeze,local,git,version}=await site(true);
 const root=dirname(repo);
 const verify=async(frozen:any,attempt:string,prior?:string,extra={},approvedRules=rules)=>{
  const b=join(root,attempt),checkout=join(b,'candidate');
  git('clone','--quiet',repo,checkout);
  const approval=await assessVerification(checkout,frozen,approvedRules);
  const review=join(checkout,'.coffee-verification','review.json'),evidence=join(b,'review.md');
  const receipt=join(b,'verified.json'),log=join(b,'full.log');
  await writeFile(evidence,'Reviewed '+frozen.candidate.commit+'\n'+approval.reviewLine+'\n');
  execFileSync(process.execPath,['scripts/review-receipt.mjs','--repo',checkout,'--verdict','passed','--evidence',evidence,'--output',review]);
  const args=['scripts/verify.mjs','--repo',checkout,'--require-review',review,'--release-review',evidence,'--acceptance-log',log,'--receipt',receipt];
  execFileSync(process.execPath,args,{env:{...process.env,npm_config_install_strategy:'hoisted',
   COFFEE_APPROVED_RULES:approvedRules,COFFEE_REUSE_FROM:prior??'',...extra}});
  return {b,log,review,evidence,checkout,receipt,policy:approval.plan,raw:JSON.parse(await readFile(receipt,'utf8'))};
 };
 await file(css,':root{--coffee:#789abc;}');
 const first=await verify(await freeze(),'first');
 local('push','-q','origin','main');
 await file(notice,"export const message='已经完成';");
 await version('2.1.5');
 const next=await freeze('2.1.5');
 const second=await verify(next,'second',first.b);
 expect(await readFile(join(root,'count'),'utf8')).toBe('checked');
 expect(second.raw).toMatchObject({status:'passed',commit:next.candidate.commit,risk:'local'});
 expect(second.raw.planSha256).not.toBe(first.raw.planSha256);
 const reused=second.raw.stepLogs.filter(step=>step.mode==='reused');
 expect(reused).toMatchObject([{name:'goalplus-workspace',source:{commit:first.raw.commit,tree:first.raw.tree,fullLogSha256:first.raw.fullLogSha256}}]);
 expect(second.raw.stepLogs.find(step=>step.name==='feedback')).toMatchObject({mode:'executed'});
 const {checkReuse}=await import('../scripts/lib/verification-reuse.mjs');
 const source={bytes:await readFile(first.receipt),full:await readFile(first.log),policy:first.policy};
 await checkReuse(second.policy,second.raw,async()=>source);
 for(const edit of [
  {main:rules},{reuseScope:'0'.repeat(64)},{approvedRules:'0'.repeat(40)},{format:'unapproved'}
 ])await expect(checkReuse({...second.policy,...edit},second.raw,async()=>source)).rejects.toThrow();
 for(const edit of [
  {runtime:'changed'},{node:'v0.1'},{dependencies:{...second.raw.dependencies,injected:{sha256:'unverified'}}}
 ])await expect(checkReuse(second.policy,{...second.raw,...edit},async()=>source)).rejects.toThrow();
 await expect(checkReuse(second.policy,second.raw,async()=>({...source,full:Buffer.from('edited')}))).rejects.toThrow();
 const different=await verify(next,'different',first.b,{PI_COFFEE_TEST_WORKERS:'3',TZ:'Pacific/Honolulu'});
 expect(different.raw.stepLogs.find(s=>s.name==='goalplus-workspace')).toMatchObject({mode:'executed',reason:'environment_changed'});
 expect(await readFile(join(root,'count'),'utf8')).toBe('checkedchecked');
 const {verifyStepLogs}=await import('../scripts/lib/verification-progress.mjs');
 for(const change of [{reason:'untrusted'}, {mode:'invented'}, {environment:'0'.repeat(64)}]){
  const altered=structuredClone(second.raw);
  Object.assign(altered.stepLogs.find(s=>s.mode==='reused'),change);
  const log=await readFile(second.log);
  expect(()=>verifyStepLogs(altered,log)).toThrow();
 }
 const changedRules=await verify(next,'changed-rules',first.b,{},next.main);
 expect(changedRules.raw.stepLogs.find(s=>s.name==='goalplus-workspace')).toMatchObject({mode:'executed',reason:'scope_changed'});
 expect(await readFile(join(root,'count'),'utf8')).toBe('checkedcheckedchecked');
 // Keep source, lock, installed bytes, approval and test settings unchanged.
 // A real npm toolchain configuration change alone must invalidate reuse.
 const changedToolchain=await verify(next,'changed-toolchain',first.b,{npm_config_install_strategy:'nested'});
 expect(changedToolchain.raw.planSha256).toBe(second.raw.planSha256);
 expect(changedToolchain.raw.dependencies).toEqual(second.raw.dependencies);
 expect(changedToolchain.raw.stepLogs.find(s=>s.name==='goalplus-workspace')).toMatchObject({mode:'executed',reason:'environment_changed'});
 expect(await readFile(join(root,'count'),'utf8')).toBe('checkedcheckedcheckedchecked');
 await writeFile(first.log,'edited');
 const {requireVerification}=await import('../scripts/lib/verification-receipt.mjs');
 const {sourceIdentity}=await import('../scripts/lib/source-identity.mjs');
 const env=process.env.COFFEE_APPROVED_RULES;
 try{
  process.env.COFFEE_APPROVED_RULES=rules;
  await expect(requireVerification(second.checkout,await sourceIdentity(second.checkout),second.raw,{
   reviewBytes:await readFile(second.review),evidence:await readFile(second.evidence),full:await readFile(second.log),reuseFrom:first.b
  })).rejects.toThrow('Invalid original step evidence');
 }finally{if(env===undefined)delete process.env.COFFEE_APPROVED_RULES;else process.env.COFFEE_APPROVED_RULES=env;}
 await expect(verify(next,'changed-log',first.b)).rejects.toThrow();
 expect(await readFile(join(root,'count'),'utf8')).toBe('checkedcheckedcheckedchecked');
},45000);
