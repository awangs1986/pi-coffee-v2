import {expect,it,onTestFinished,vi} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chmod,mkdtemp,mkdir,writeFile,readFile,rm,lstat,symlink,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {sourceIdentity} from '../scripts/lib/source-identity.mjs';
import {releaseTime} from '../scripts/lib/release-preflight.mjs';
import {prepareRelease,runCompatibility} from '../scripts/lib/release-prepare.mjs';

const endpoint=vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',async importOriginal=>{
 const actual=await importOriginal<typeof import('node:child_process')>();
 const {PassThrough}=await import('node:stream');
 const {EventEmitter}=await import('node:events');
 return {...actual,spawn:(program:string,args:string[],options:object)=>{
  if(program!=='/usr/bin/ssh')return actual.spawn(program,args,options);
  // No network or shell. Only emulate the transport of an isolated runner.
  const proc=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
  if(args.includes('missing-client')){
   queueMicrotask(()=>proc.emit('error',Object.assign(Error('missing'),{code:'ENOENT',syscall:'spawn /usr/bin/ssh'})));
   return proc;
  }
  let body='';
  proc.stdin.on('data',bytes=>{body+=bytes;});
  proc.stdin.once('end',async()=>{
   try{proc.stdout.end(await endpoint(args,body));proc.emit('close',0,null);}
   catch{proc.stdout.end();proc.emit('close',255,null);}
  });
  return proc;
 }};
});
const exec=promisify(execFile);
const git=async(cwd:string,...args:string[])=>(await exec('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=test@example.test',...args],{cwd})).stdout.trim();
async function fixture(){
 endpoint.mockReset();
 const root=await mkdtemp(join(tmpdir(),'prepare-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const repo=join(root,'repo'),inputs=join(root,'inputs'),archive=join(root,'archive'),operationId=randomUUID();
 const runner={host:'synthetic-ci',root:join(root,'mount'),machineIdSha256:sha256('synthetic-machine'),
  nodeRoot:'/tools/node',toolsRoot:'/tools',npmCache:'/cache/npm',contentRoot:'/cache/content'};
 for(const dir of [repo,inputs,archive,runner.root])await mkdir(dir,{mode:0o700});
 await git(repo,'init','-q','-b','main');
 const forge='https://gitea.example.test/fixtureadmin/PI-COFFEEV2';
 await git(repo,'remote','add','origin',forge+'.git');
 async function put(base:string,names:string[],body='fixture'){
  for(const name of names){
   const file=join(base,name);
   await mkdir(join(file,'..'),{recursive:true});
   await writeFile(file,body,{mode:0o600});
  }
 }
 await put(repo,['VERSION'],'2.1.2\n');
 await git(repo,'add','.');await git(repo,'commit','-qm','base');
 const base=await git(repo,'rev-parse','HEAD');
 await put(repo,['scripts/acceptance/run.sh','scripts/acceptance/post.sh','scripts/acceptance/check.mjs'],'exit 99\n');
 await chmod(join(repo,'scripts/acceptance/run.sh'),0o755);
 await put(repo,['scripts/verification-plan.json'],'{"steps":[{"name":"local-fixture"}]}');
 await put(repo,['VERSION'],'2.1.3\n');
 await git(repo,'add','.');await git(repo,'commit','-qm','candidate');
 const target={commit:await git(repo,'rev-parse','HEAD'),tree:await git(repo,'rev-parse','HEAD^{tree}'),version:'2.1.3'};
 const reviewFile=join(root,'review.md');
 const review='Synthetic review of '+target.commit;
 await writeFile(reviewFile,review,{mode:0o600});
 await put(inputs,['ops/activate.py','ops/role.py','ops/release.py','ops/launch.py','acceptance.md',
  'plan/pi-coffee-backup.service.conf','plan/pi-coffee-web.service.conf','plan/pi-coffee-workbench-host.service.conf',
  'assets/coffee-094.zip','r16/SHA256SUMS','r16/computer-use-0.16.0-rc.1.zip','r16/computer-use-provider-0.16.0-rc.1.tgz',
  'r16/files.json','r16/pins.json','r16/release.json']);
 const settings='PI_COFFEE_MISHU=off\nPI_COFFEE_XAI_OAUTH=off\n';
 await put(inputs,['plan/candidate.env'],settings);
 const files={configuration:join(inputs,'plan/candidate.env'),external:join(inputs,'r16/SHA256SUMS')};
 const plan={repo,forge,scope:'site',operationId,target,files,archive,runner,inputs,reviewFile,reviewSha256:sha256(review)};
 const frozen={status:'PREFLIGHT',scope:'site',forge,operationId,main:base,candidate:{...target,configurationSha256:sha256(settings),externalSha256:sha256('fixture')}};
 return {plan,frozen,run:join(runner.root,operationId)};
}

it('does not contact a runner for an unapproved review, local machine or injectable alias',async()=>{
 const {plan,frozen}=await fixture();
 await expect(prepareRelease({...plan,reviewSha256:sha256('stale')},frozen)).rejects.toMatchObject({releaseCode:'review_binding'});
 for(const change of [{host:'-oProxyCommand=refuse'},{host:'user@target'},{command:'false'},
  {nodeRoot:'/tools/../other'},{machineIdSha256:sha256(await readFile('/etc/machine-id'))}]){
  await expect(prepareRelease({...plan,runner:{...plan.runner,...change}},frozen)).rejects.toMatchObject({releaseCode:'invalid_runner'});
 }
 expect(endpoint).not.toHaveBeenCalled();
});

it('ships a full history bundle and only the fixed remote action, retaining an uncertain launch under the original job',async()=>{
 const {plan,frozen,run}=await fixture();
 endpoint.mockRejectedValueOnce(Error('lost SSH response'));
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'runner_unconfirmed'});
 expect(endpoint).toHaveBeenCalledTimes(1);
 const [args,script]=endpoint.mock.calls[0];
 expect(args).toContain('StrictHostKeyChecking=yes');
 expect(args).toContain('synthetic-ci');
 expect(script.indexOf('/etc/machine-id')).toBeGreaterThan(0);
 expect(script.indexOf('/etc/machine-id')).toBeLessThan(script.indexOf('bash run.sh'));
 expect(script).toContain('bash run.sh '+plan.target.commit+' '+plan.target.tree);
 expect(script).toContain(plan.reviewSha256+' all');
 expect(script).not.toContain('exit 99');
 expect(await readFile(join(run,'run.sh'),'utf8')).toBe('exit 99\n');
 expect(await readFile(join(run,'review.md'))).toEqual(await readFile(plan.reviewFile));
 await expect(lstat(join(run,'ops'))).rejects.toMatchObject({code:'ENOENT'});
 const clone=join(run,'observed');
 await git(run,'clone','-q','--no-checkout','candidate.bundle',clone);
 expect(await git(clone,'rev-parse',plan.target.commit+'^')).toBe(frozen.main);
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'runner_job_exists'});
 expect(endpoint).toHaveBeenCalledTimes(1);
 await expect(lstat(join(plan.archive,plan.target.commit))).rejects.toMatchObject({code:'ENOENT'});
});

// Synthetic CI evidence exercises the delivery and identity boundary. It is
// deliberately insufficient for the independent full READY verifier.
async function respond(plan:any,run:string,foreign=false){
 const {pack}=await import('../scripts/lib/release-delivery.mjs');
 const {commit,tree,version}=plan.target;
 const output=join(run,'output'),stage=join(run,'stage');
 const manifests:Record<string,string>={};
 for(const role of ['host','web','browser']){
  const directory=join(stage,'packages',commit+'-'+role);
  await mkdir(directory,{recursive:true});
  const bytes=JSON.stringify({sourceCommit:commit,sourceTree:tree,version,role});
  await writeFile(join(directory,'release.json'),bytes);
  manifests[role]=sha256(bytes);
 }
 await mkdir(join(stage,'recovery'));
 await writeFile(join(stage,'recovery','recovery-manifest.json'),'{}');
 await mkdir(output);
 await pack(run,output);
 const review=JSON.stringify({commit,tree,status:'passed',evidenceSha256:plan.reviewSha256});
 const verified={commit,tree,status:'passed',risk:'complete',planSha256:sha256(await readFile(join(plan.repo,'scripts/verification-plan.json'))),
  reviewSha256:sha256(review),startedAt:'2026-12-31T12:00:00.000Z',finishedAt:'2026-12-31T12:00:05.000Z'};
 const directory=join(run,'candidate/.coffee-verification');
 await mkdir(directory,{recursive:true});
 await writeFile(join(directory,'review.json'),review);
 await writeFile(join(run,'verified.json'),JSON.stringify(verified));
 await writeFile(join(output,'verified-summary.json'),JSON.stringify({...verified,manifests}));
 if(foreign)await writeFile(join(run,'review.md'),'unauthorized alternative');
 await writeFile(join(run,'install.log'),JSON.stringify({component:'install',elapsedMs:180,reused:true})+'\n');
 await mkdir(join(run,'npm-times'));
 await writeFile(join(run,'npm-times/2026-12-31T12_00_01_125Z-timing.json'),JSON.stringify({metadata:{command:['run','build']},timers:{npm:350}}));
 await exec('tar',['-czf',join(output,'verified.tgz'),'verified.json','review.md','candidate/.coffee-verification/review.json'],{cwd:run});
 await exec('tar',['-czf',join(output,'proof.tgz'),'stage-index.json','install.log'],{cwd:run});
 const sums=(await exec('sha256sum',['verified-summary.json','verified.tgz','proof.tgz','release.tar.gz'],{cwd:output})).stdout;
 await writeFile(join(output,'SHA256SUMS'),sums);
 return sha256(sums)+'\n';
}

it('materializes pinned originals, per-role manifests and a clean archived source without importing the candidate',async()=>{
 const {plan,frozen,run}=await fixture();
 endpoint.mockImplementationOnce(()=>respond(plan,run));
 const result=await prepareRelease(plan,frozen);
 const {commit,tree}=plan.target;
 const root=join(plan.archive,commit);
 expect(result).toMatchObject({status:'passed',commit,tree,source:join(root,'source'),packages:join(root,'packages'),candidate:join(root,'candidate')});
 expect(result.uploadedBytes).toBeGreaterThan(0);
 expect(releaseTime(result.events).phases.build.elapsedMs).toBe(350);
 expect(result.events).toEqual(expect.arrayContaining([
  expect.objectContaining({stage:'dependencies',status:'reused'}),
  expect.objectContaining({stage:'build',from:Date.parse('2026-12-31T12:00:01.125Z'),to:Date.parse('2026-12-31T12:00:01.475Z')}),
  expect.objectContaining({stage:'upload',status:'completed'} )]));
 expect(await git(result.source,'rev-parse','HEAD')).toBe(commit);
 expect(await git(result.source,'status','--porcelain')).toBe('');
 // Reproduce the acceptance clone independently of the operator's executable modes.
 const witness=join(run,'witness');
 await exec('/bin/sh',['-c','umask 077 && git clone -q --no-checkout candidate.bundle witness && git -C witness checkout -q --detach "$1"','sh',commit],{cwd:run});
 const accepted=await sourceIdentity(witness);
 expect((await sourceIdentity(plan.repo)).sourceFingerprint).not.toBe(accepted.sourceFingerprint);
 expect.soft(await sourceIdentity(result.source)).toEqual(accepted);
 expect.soft(await git(result.source,'remote','get-url','origin')).toBe(plan.forge+'.git');
 expect(JSON.parse(await readFile(join(result.candidate,'ops/binding.json'),'utf8'))).toEqual(plan.target);
 for(const file of ['SHA256SUMS','ops.sha256','plan.sha256','assets.sha256','manifests.sha256'])
  await exec('sha256sum',['--strict','-c',join(result.candidate,file)],{cwd:file==='manifests.sha256'?result.packages:result.candidate});
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'archive_exists'});
 expect(endpoint).toHaveBeenCalledTimes(1);
});

it('rejects a changed forge before dispatching the candidate',async()=>{
 const {plan,frozen}=await fixture();
 await git(plan.repo,'remote','set-url','origin','https://other.example.test/fixtureadmin/PI-COFFEEV2');
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'forge_mismatch'});
 expect(endpoint).not.toHaveBeenCalled();
});

it('blocks a CI artifact containing another review before publishing its archive',async()=>{
 const {plan,frozen,run}=await fixture();
 endpoint.mockImplementationOnce(()=>respond(plan,run,true));
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'review_binding'});
 await expect(lstat(join(plan.archive,plan.target.commit))).rejects.toMatchObject({code:'ENOENT'});
});

it('pins the companion compatibility probe and refuses a redirected operator file',async()=>{
 const {plan,run}=await fixture();
 const dir=join(run,'compatibility');
 await mkdir(dir,{recursive:true,mode:0o700});
 await writeFile(join(dir,'probe.mjs'),'synthetic');
 await expect(runCompatibility(plan,sha256('wrong'))).rejects.toMatchObject({releaseCode:'probe_changed'});
 expect(endpoint).not.toHaveBeenCalled();
 endpoint.mockResolvedValueOnce('fixture observation');
 expect(await runCompatibility(plan,sha256('synthetic'))).toBe('fixture observation');
 expect(endpoint.mock.calls[0][1]).toContain('exec /tools/node/bin/node probe.mjs');
 const another=await fixture();
 const path=join(another.plan.inputs,'acceptance.md');
 await rm(path);await symlink(another.plan.reviewFile,path);
 await expect(prepareRelease(another.plan,another.frozen)).rejects.toMatchObject({releaseCode:'unsafe_file'});
 expect(endpoint).not.toHaveBeenCalled();
});

it('does not launch with a different site template than preflight observed',async()=>{
 const {plan,frozen}=await fixture();
 const unrelated=join(plan.inputs,'extra');
 await writeFile(unrelated,'wrong site');
 plan.files.configuration=unrelated;
 frozen.candidate.configurationSha256=sha256('wrong site');
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'template_mismatch'});
 expect(endpoint).not.toHaveBeenCalled();
});

it('distinguishes explicit remote failure from a lost connection without retrying',async()=>{
 const {plan,frozen}=await fixture();
 endpoint.mockResolvedValueOnce('COFFEE_RUNNER_EXIT 1\n');
 await expect(prepareRelease(plan,frozen)).rejects.toMatchObject({releaseCode:'runner_failed'});
 expect(endpoint).toHaveBeenCalledTimes(1);
});

it('resumes a local staging failure and reads a late original archive without a second SSH invocation',async()=>{
 const {plan,frozen,run}=await fixture();
 const checkpoint:any={
  async begin(){checkpoint.local=true;},
  async beforeDispatch(mark:unknown){checkpoint.dispatched=mark;}
 };
 const note=join(plan.inputs,'acceptance.md');
 await rename(note,note+'.held');
 await expect(prepareRelease(plan,frozen,checkpoint)).rejects.toThrow();
 expect(endpoint).not.toHaveBeenCalled();
 expect(checkpoint.dispatched).toBeUndefined();
 await rename(note+'.held',note);
 endpoint.mockRejectedValueOnce(Error('lost response'));
 await expect(prepareRelease(plan,frozen,checkpoint)).rejects.toMatchObject({releaseCode:'runner_unconfirmed'});
 expect(endpoint).toHaveBeenCalledTimes(1);
 const {recoverPreparation}=await import('../scripts/lib/release-prepare.mjs');
 const read=()=>recoverPreparation(plan,frozen,checkpoint.dispatched);
 await expect(read()).rejects.toMatchObject({releaseCode:'inspect_original_runner'});
 await respond(plan,run);
 for(const name of ['identity.txt','verify.status','post.ok'])await writeFile(join(run,name),name);
 const indexes=['identity.txt','verify.status','post.ok','output/SHA256SUMS'];
 const sums=(await exec('sha256sum',indexes,{cwd:run})).stdout;
 await writeFile(join(run,'archived.ok'),sums.replace(/^./,'x'));
 await expect(read()).rejects.toMatchObject({releaseCode:'runner_archive_changed'});
 await writeFile(join(run,'archived.ok'),sums);
 expect(await read()).toMatchObject({commit:plan.target.commit,tree:plan.target.tree,status:'passed'});
 expect(await read()).toMatchObject({commit:plan.target.commit,status:'passed'});
 expect(endpoint).toHaveBeenCalledTimes(1);
});

it('distinguishes failure to create the SSH process from transport loss',async()=>{
 const {plan,frozen}=await fixture();
 plan.runner.host='missing-client';
 const markers:string[]=[];
 await expect(prepareRelease(plan,frozen,{
  beforeDispatch:async()=>markers.push('intent'),unstarted:async()=>markers.push('not_sent')
 })).rejects.toMatchObject({releaseCode:'runner_not_started'});
 expect(markers).toEqual(['intent','not_sent']);
 expect(endpoint).not.toHaveBeenCalled();
});
