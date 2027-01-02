import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {deliver} from './release-delivery.mjs';
// Trusted operator code. Candidate programs are only run on the named remote
// CI worker. The release machine copies data and reopens original receipts.
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {join,resolve,dirname} from 'node:path';
import {lstat,mkdir,readFile,realpath,rename,writeFile,copyFile,readdir} from 'node:fs/promises';
import {sha256} from './artifacts.mjs';
import {fileDigest,requireMatch as check} from './release-candidate.mjs';
import {reviewedVerification,scoped} from './verification-risk.mjs';

const exec=promisify(execFile);
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const job=s=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const safe=s=>typeof s==='string'&&/^\/[A-Za-z0-9._/-]+$/.test(s)&&s===resolve(s);
const paths=['root','toolsRoot','nodeRoot','npmCache','contentRoot'];
const exists=path=>lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
const write=(file,body)=>writeFile(file,body,{flag:'wx',mode:0o600});
async function secureDirectory(path){
 const stat=await lstat(path);
 check(path===await realpath(path)&&stat.isDirectory()&&stat.uid===process.getuid()&&(stat.mode&0o777)===0o700,'unsafe_runner_root');
}
async function location({runner,operationId}){
 check(job(operationId)&&runner&&Object.keys(runner).every(k=>[...paths,'host','machineIdSha256','reuseOperationId'].includes(k))&&
  paths.every(key=>safe(runner[key]))&&typeof runner.host==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(runner.host)&&
  digest(runner.machineIdSha256)&&runner.machineIdSha256!==sha256(await readFile('/etc/machine-id'))&&
  (runner.reuseOperationId===undefined||job(runner.reuseOperationId)&&operationId!==runner.reuseOperationId),'invalid_runner');
 await secureDirectory(runner.root);
 return join(runner.root,operationId);
}

async function validate(plan,frozen){
 const {operationId,target,files,reviewFile,reviewSha256,repo,archive,inputs}=plan;
 const dir=await location(plan);
 check(frozen?.status==='PREFLIGHT'&&frozen.operationId===operationId&&sha(target.commit)&&sha(target.tree)&&
  ['commit','tree','version'].every(k=>frozen.candidate[k]===target[k])&&
  await fileDigest(files.configuration)===frozen.candidate.configurationSha256&&
  await fileDigest(files.external)===frozen.candidate.externalSha256,'candidate_changed');
 await secureDirectory(archive);
 await secureDirectory(inputs);
 check(await realpath(repo)===repo&&![repo,archive,inputs].some(path=>path===plan.runner.root||
  path.startsWith(plan.runner.root+'/')||plan.runner.root.startsWith(path+'/')),'runner_overlap');
 check(await fileDigest(reviewFile)===reviewSha256,'review_binding');
 const evidence=await readFile(reviewFile);
 check(sha256(evidence)===reviewSha256&&
  new RegExp('(?:^|[^a-f0-9])'+target.commit+'(?:$|[^a-f0-9])').test(evidence.toString()),'review_binding');
 const selected=await reviewedVerification(repo,evidence);
 if(scoped(selected.risk))check(selected.plan.fingerprint===frozen.fingerprint&&selected.plan.main===frozen.main,'review_plan_mismatch');
 return {dir,selected,evidence};
}

const scripts=['run.sh','post.sh','check.mjs'];
const files={
 assets:['assets/coffee-094.zip','r16/SHA256SUMS','r16/computer-use-0.16.0-rc.1.zip',
  'r16/computer-use-provider-0.16.0-rc.1.tgz','r16/files.json','r16/pins.json','r16/release.json'],
 ops:['activate.py','role.py','release.py','launch.py','binding.json'].map(name=>'ops/'+name),
 plan:['candidate.env','pi-coffee-backup.service.conf','pi-coffee-web.service.conf','pi-coffee-workbench-host.service.conf'].map(name=>'plan/'+name),
};
async function copy(source,target){
 const pin=await fileDigest(source);
 await mkdir(dirname(target),{recursive:true,mode:0o700});
 await copyFile(source,target,constants.COPYFILE_EXCL);
 check(await fileDigest(target)===pin,'input_changed');
 return pin;
}
async function inventory(root,names){
 let text='';
 for(const name of names)text+=await fileDigest(join(root,name))+'  '+name+'\n';
 return text;
}
async function templates({inputs,target},candidate){
 for(const [group,names] of Object.entries(files)){
  for(const name of names){
   const path=join(inputs,name),to=join(candidate,name);
   if(name==='ops/binding.json'&&!await exists(path)){
    const {commit,tree,version}=target;
    await write(to,JSON.stringify({commit,tree,version})+'\n');
   }else await copy(path,to);
  }
  await write(join(candidate,group+'.sha256'),await inventory(candidate,names));
 }
 const binding=JSON.parse(await readFile(join(candidate,'ops/binding.json')));
 check(['commit','tree','version'].every(k=>binding[k]===target[k]),'operations_identity');
 const env=(await readFile(join(candidate,'plan/candidate.env'),'utf8')).split('\n');
 for(const key of ['PI_COFFEE_MISHU','PI_COFFEE_XAI_OAUTH'])
  check(env.includes(key+'=off')&&!env.some(line=>line.startsWith(key+'=')&&line!==key+'=off'),'disabled_plugins');
 await copy(join(inputs,'acceptance.md'),join(candidate,'acceptance.md'));
 check((await readFile(join(candidate,'acceptance.md'),'utf8')).trim(),'missing_acceptance');
}

// No hooks, user filters or project build commands on the receiving machine.
async function git(repo,...args){
 // Match the acceptance checkout's executable bits without changing the
 // caller's umask. Only this fixed child sets the mask. All Git inputs are argv.
 const result=await exec('/bin/sh',['-c','umask 077 && exec /usr/bin/git "$@"','git',
  '-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],
  {cwd:repo,encoding:'buffer',maxBuffer:8*1024*1024,timeout:120000,env:{PATH:'/usr/bin:/bin',
   GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1',GIT_ALLOW_PROTOCOL:'file'}});
 return result.stdout;
}
async function checkedOrigin({repo,forge,scope},frozen){
 check(forge===frozen.forge&&scope===frozen.scope&&typeof forge==='string'&&
  (scope==='isolated'&&safe(forge)||scope==='site'&&/^https?:\/\/[a-zA-Z0-9.:-]+\/[\w.-]+\/PI-COFFEEV2$/i.test(forge)),'forge_mismatch');
 const origin=(await git(repo,'remote','get-url','--all','origin')).toString().trim();
 check(origin===forge||origin===forge+'.git','forge_mismatch');
 return origin;
}
async function checkedSource(repo,target){
 const pin=async rev=>(await git(repo,'rev-parse','--verify',rev)).toString().trim();
 check(await pin('HEAD')===target.commit&&await pin('HEAD^{tree}')===target.tree&&
  !(await git(repo,'status','--porcelain')).length&&
  (await readFile(join(repo,'VERSION'),'utf8')).trim()===target.version,'candidate_changed');
}

// Only an installed SSH identity can connect. The caller cannot supply a
// password, user, ssh option, custom command, callback or credential path.
async function remote(runner,dir,body,checkpoint){
 const args=['-T','-o','StrictHostKeyChecking=yes','-o','BatchMode=yes','-o','ClearAllForwardings=yes',
  '-o','ForwardAgent=no','-o','PermitLocalCommand=no','-o','ConnectTimeout=15','-o','ConnectionAttempts=1',
  '--',runner.host,'/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -s'];
 const script=[
  'set -euo pipefail','umask 077','test "$EUID" -ne 0',
  'test "$(sha256sum /etc/machine-id | cut -c1-64)" = '+runner.machineIdSha256,
  'cd -P -- '+dir,'test "$PWD" = '+dir,'test -O . && test "$(stat -c %a .)" = 700',body,
 ].join('\n')+'\n';
 return new Promise((ok,fail)=>{
  const child=spawn('/usr/bin/ssh',args,{cwd:'/',stdio:['pipe','pipe','ignore']});
  let stdout='';
  const lost=()=>fail(Object.assign(Error('Runner outcome unconfirmed'),{releaseCode:'runner_unconfirmed'}));
  let started=false;
  child.once('spawn',()=>{started=true;});
  child.once('error',error=>{
   if(started||child.pid!==undefined||error.syscall!=='spawn /usr/bin/ssh')return lost();
   fail(Object.assign(Error('SSH process not started'),{releaseCode:'runner_not_started'}));
  });
  child.stdin.on('error',lost);
  child.stdout.setEncoding('utf8').on('data',chunk=>{if(stdout.length<=65536)stdout+=chunk;});
  child.once('close',(code,signal)=>code===0&&signal===null&&stdout.length<=65536?ok(stdout):lost());
  child.stdin.end(script);
 }).catch(async error=>{
  if(error.releaseCode==='runner_not_started')await checkpoint?.unstarted?.();
  throw error;
 });
}

export async function runCompatibility(plan,probeSha256,checkpoint){
 const dir=join(await location(plan),'compatibility');
 await secureDirectory(dir);
 check(digest(probeSha256)&&await fileDigest(join(dir,'probe.mjs'))===probeSha256,'probe_changed');
 await checkpoint?.beforeDispatch?.(probeSha256);
 return remote(plan.runner,dir,'test "$(sha256sum probe.mjs | cut -c1-64)" = '+probeSha256+
  '\nexec '+plan.runner.nodeRoot+'/bin/node probe.mjs',checkpoint);
}

async function acceptance(plan,dir,selected,hashes,checkpoint,mark){
 const {runner,target,reviewSha256}=plan;
 const env=['export COFFEE_TOOLS_ROOT='+runner.toolsRoot,'export COFFEE_NODE_ROOT='+runner.nodeRoot,
  'export COFFEE_NPM_CACHE='+runner.npmCache,'export COFFEE_CONTENT_ROOT='+runner.contentRoot,
  'export npm_config_timing=true npm_config_logs_max=256 npm_config_logs_dir="$PWD/npm-times"'];
 if(scoped(selected.risk)){
  check(sha(selected.plan.approvedRules),'review_plan_mismatch');
  env.push('export COFFEE_APPROVED_RULES='+selected.plan.approvedRules);
  if(runner.reuseOperationId)env.push('export COFFEE_REUSE_FROM='+join(runner.root,runner.reuseOperationId));
 }
 await checkpoint.beforeDispatch?.(mark);
 const reply=await remote(runner,dir,[
  ...env,...scripts.map(file=>'test "$(sha256sum '+file+' | cut -c1-64)" = '+hashes[file]),
  'if bash run.sh '+target.commit+' '+target.tree+' '+hashes.bundle+' '+reviewSha256+' all </dev/null >runner.log 2>&1; then',
  'sha256sum --strict --quiet -c archived.ok','sha256sum output/SHA256SUMS | cut -c1-64',
  'else echo "COFFEE_RUNNER_EXIT $?"; fi',
 ].join('\n'),checkpoint);
 check(!/^COFFEE_RUNNER_EXIT [1-9][0-9]*$/.test(reply.trim()),'runner_failed');
 check(digest(reply.trim()),'runner_unconfirmed');
 return reply.trim();
}

export async function prepareRelease(plan,frozen,checkpoint={}){
 const started=Date.now(),{dir,evidence,selected}=await validate(plan,frozen);
 const {repo,archive,target,operationId}=plan,{commit,tree}=target;
 const result=join(archive,commit),pending=join(archive,'.preparing-'+operationId);
 const candidate=join(pending,'candidate'),source=join(pending,'source'),bundle=join(pending,'candidate.bundle');
 check(!await exists(result),'archive_exists');
 // Only this operation's durable pre-dispatch checkpoint permits a fresh
 // local attempt. Preserve the interrupted files, including partial copies.
 if(checkpoint.local){
  const suffix='.interrupted-'+randomUUID();
  for(const path of [dir,pending]){
   if(!await exists(path))continue;
   await secureDirectory(path);
   if(path===dir)check(!(await readdir(dir)).some(name=>
    ['runner.log','runner.lock','attempts.log','output','archived.ok'].includes(name)),'inspect_original_runner');
   await rename(path,path+suffix);
  }
 }
 check(!await exists(dir)&&!await exists(pending),'runner_job_exists');
 await checkedSource(repo,target);
 const origin=await checkedOrigin(plan,frozen);
 await checkpoint.begin?.();
 await mkdir(pending,{mode:0o700});
 await mkdir(candidate,{mode:0o700});
 await templates(plan,candidate);
 const {configurationSha256,externalSha256}=frozen.candidate;
 const matches=async(names,hash)=>(await Promise.all(names.map(name=>fileDigest(join(candidate,name))))).includes(hash);
 // A site's stable configuration can be separate from generated unit files.
 const externalConfig=join(plan.inputs,'configuration');
 check((await matches(['plan/candidate.env','plan.sha256'],configurationSha256)||
   await exists(externalConfig)&&await fileDigest(externalConfig)===configurationSha256)&&
   await matches(['r16/SHA256SUMS','assets.sha256'],externalSha256),'template_mismatch');
 await git(repo,'bundle','create',bundle,'HEAD');
 await git(pending,'clone','--quiet','--no-checkout','--template=',bundle,source);
 await git(source,'checkout','--quiet','--detach',commit);
 // The sealed archive rechecks main and required CI on the actual forge.
 // Copy only the checked URL, never the operator's Git configuration.
 await git(source,'remote','set-url','origin',origin);
 await checkedSource(source,target);
 await mkdir(dir,{mode:0o700});
 await secureDirectory(dir);
 const hashes={bundle:await copy(bundle,join(dir,'candidate.bundle'))};
 for(const name of scripts){
  const bytes=await git(source,'cat-file','blob',commit+':scripts/acceptance/'+name);
  hashes[name]=sha256(bytes);
  await write(join(dir,name),bytes);
 }
 await write(join(dir,'review.md'),evidence);
 for(const name of files.assets)await copy(join(candidate,name),join(dir,name));
 const prepared=Date.now();
 const mark={operationId,commit,tree,started,prepared,hashes};
 const pin=await acceptance(plan,dir,selected,hashes,checkpoint,mark);
 return receive(plan,dir,selected,mark,pin);
}

// Read only the original job's shared archive. A transport error, missing
// receipt or PID is never evidence that starting SSH a second time is safe.
export async function recoverPreparation(plan,frozen,mark){
 const {dir,selected}=await validate(plan,frozen);
 check(mark?.operationId===plan.operationId&&mark.commit===plan.target.commit&&
  mark.tree===plan.target.tree&&digest(mark.hashes?.bundle),'inspect_original_runner');
 const seal=join(dir,'archived.ok');
 check(await exists(seal),'inspect_original_runner');
 await secureDirectory(dir);
 const inputs=['identity.txt','verify.status','post.ok','output/SHA256SUMS'];
 const original=await inventory(dir,inputs);
 check(await fileDigest(seal)===sha256(original)&&
  await fileDigest(join(dir,'candidate.bundle'))===mark.hashes.bundle&&
  await fileDigest(join(dir,'review.md'))===plan.reviewSha256,'runner_archive_changed');
 for(const name of scripts)check(await fileDigest(join(dir,name))===mark.hashes[name],'runner_archive_changed');
 const pin=original.trimEnd().split('\n').at(-1).slice(0,64);
 return receive(plan,dir,selected,mark,pin);
}

async function receive(plan,dir,selected,mark,pin){
 const {operationId,commit,tree,started,prepared}=mark;
 const result=join(plan.archive,commit),pending=join(plan.archive,'.preparing-'+operationId);
 const inbox=join(plan.archive,'.delivery'),delivered=join(inbox,commit);
 const settled=await exists(result);
 const root=settled?result:pending;
 await secureDirectory(root);
 const candidate=join(root,'candidate'),packages=join(root,'packages');
 await checkedSource(join(root,'source'),plan.target);
 const json=async path=>{await fileDigest(path);return JSON.parse(await readFile(path,'utf8'));};
 const upload=Date.now();
 const record=join(root,'delivery.json');
 const receipt=await exists(record)?await json(record):
  await exists(delivered)?await json(join(delivered,'delivery.json')):await deliver(dir,inbox,pin);
 const received=Date.now();
 check(receipt.commit===commit&&receipt.inventory===pin,'delivery_identity');
 if(!settled){
  // Delivery may have completed just before the previous CLI exited.
  // Move each verified original once, never replace a conflicting file.
  const finish=async (name,to)=>{
   const from=join(delivered,name);
   if(await exists(to))check(!await exists(from),'delivery_conflict');
   else await rename(from,to);
  };
  for(const name of ['verified-summary.json','verified.tgz','proof.tgz','release.tar.gz','SHA256SUMS'])
   await finish('output/'+name,join(candidate,name));
  await finish('stage/packages',packages);
  await finish('stage/recovery',join(candidate,'recovery'));
  await finish('delivery.json',record);
 }
 check(await fileDigest(join(candidate,'SHA256SUMS'))===pin,'delivery_identity');
 const summary=await deliveryIdentity(candidate,packages,plan,selected);
 const saved=join(root,'preparation.json');
 let events;
 if(await exists(saved)){
  const previous=await json(saved);
  check(previous.operationId===operationId&&previous.commit===commit&&previous.tree===tree&&
   previous.inventory===pin,'delivery_identity');
  events=previous.events;
 }else{
  check(!settled,'archive_exists');
  events=[
   {stage:'prepare',from:started,to:prepared,status:'completed'},
   ...await observations(dir,candidate,summary),
   {stage:'upload',from:upload,to:received,status:'completed'},
  ];
  await write(saved,JSON.stringify({operationId,commit,tree,inventory:pin,events})+'\n');
 }
 if(!settled){
  check(!await exists(result),'archive_exists');
  await rename(pending,result);
 }
 return {status:'passed',commit,tree,source:join(result,'source'),candidate:join(result,'candidate'),
  packages:join(result,'packages'),uploadedBytes:receipt.uploadedBytes,reusedBytes:receipt.reusedBytes,events};
}

async function member(root,file,name){
 const result=await exec('/usr/bin/tar',['-xOzf',join(root,file),'--',name],{encoding:'buffer',
  maxBuffer:128*1024**2,env:{PATH:'/usr/bin:/bin'}});
 return result.stdout;
}

// Reopen the trusted runner's original review, not just its status line.
// Later closeout still independently validates every required test and probe.
async function deliveryIdentity(candidate,packages,{target,reviewSha256},selected){
 const {commit,tree,version}=target;
 const summary=JSON.parse(await readFile(join(candidate,'verified-summary.json')));
 const original=name=>member(candidate,'verified.tgz',name);
 const verified=JSON.parse(await original('verified.json'));
 const reviewBytes=await original('candidate/.coffee-verification/review.json');
 const review=JSON.parse(reviewBytes);
 check(sha256(await original('review.md'))===reviewSha256&&review.evidenceSha256===reviewSha256&&
  verified.reviewSha256===sha256(reviewBytes)&&summary.reviewSha256===verified.reviewSha256,'review_binding');
 check([review,verified,summary].every(row=>row.commit===commit&&row.tree===tree&&row.status==='passed')&&
  [verified,summary].every(row=>row.risk===selected.risk&&row.planSha256===sha256(selected.raw)),'runner_identity');
 const names=['host','web','browser'].map(role=>commit+'-'+role+'/release.json');
 for(const path of names){
  const file=join(packages,path);
  const hash=await fileDigest(file),manifest=JSON.parse(await readFile(file));
  check(manifest.sourceCommit===commit&&manifest.sourceTree===tree&&manifest.version===version&&
   commit+'-'+manifest.role+'/release.json'===path&&summary.manifests[manifest.role]===hash,'role_digest');
 }
 const path=join(candidate,'manifests.sha256'),expected=await inventory(packages,names);
 if(await exists(path))check(await fileDigest(path)===sha256(expected),'role_digest');
 else await write(path,expected);
 return summary;
}

// npm records actual start times with millisecond precision on the runner.
// Read only the top-level build. Nested workspace timings overlap this event.
async function observations(dir,candidate,summary){
 const events=[];
 const event=(stage,from,to,status='completed')=>{
  if(Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&from>=0&&to>=from)events.push({stage,from,to,status});
 };
 const install=(await member(candidate,'proof.tgz','install.log')).toString().trim().split('\n').at(-1);
 const info=JSON.parse(install);
 const at=async path=>Math.trunc((await lstat(join(dir,path))).mtimeMs);
 const installed=await at('install.log');
 check(info.component==='install'&&Number.isSafeInteger(info.elapsedMs)&&info.elapsedMs>=0,'install_evidence');
 event('dependencies',installed-info.elapsedMs,installed,info.reused?'reused':'completed');
 const logs=join(dir,'npm-times');
 let build;
 if(await exists(logs)){
  check(await realpath(logs)===logs,'unsafe_runner_log');
  for(const name of await readdir(logs)){
   const stamp=/^(\d{4}-\d\d-\d\dT\d\d)_(\d\d)_(\d\d)_(\d{3})Z-timing\.json$/.exec(name);
   if(!stamp)continue;
   const path=join(logs,name),stat=await lstat(path);
   check(stat.isFile()&&stat.size<=4*1024*1024,'unsafe_runner_log');
   const data=JSON.parse(await readFile(path));
   if(JSON.stringify(data.metadata?.command)!=='["run","build"]')continue;
   const from=Date.parse(stamp[1]+':'+stamp[2]+':'+stamp[3]+'.'+stamp[4]+'Z'),ms=data.timers?.npm;
   if(Number.isSafeInteger(ms)&&ms>=0&&(!build||ms>build.ms))build={from,ms};
  }
 }
 if(build)event('build',build.from,build.from+build.ms);
 event('verification',Date.parse(summary.startedAt),Date.parse(summary.finishedAt));
 // Attempts without a start time retain their duration in application.attempts.
 // Do not invent a timestamp or put a rerun at the beginning of verification.
 for(const row of summary.application?.attempts??[]){
  if(row.attempt>1)event('retry',row.from,row.to);
 }
 const index=JSON.parse(await member(candidate,'proof.tgz','stage-index.json'));
 const packed=await at('stage-index.json');
 event('package',packed-index.packMs,packed);
 return events;
}
