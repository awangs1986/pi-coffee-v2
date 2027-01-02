import {applicationEvidence} from './verification-attempts.mjs';
import {verifyRemoteReceipt} from './remote-p0.mjs';
import {postChecks,reviewedVerification,scoped} from './verification-risk.mjs';
import {checkReuse} from './verification-reuse.mjs';
import {verifyOriginals,verifyStepLogs} from './verification-progress.mjs';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isDeepStrictEqual} from 'node:util';
import {artifacts,dependencyArtifacts,sha256} from './artifacts.mjs';
import {sourceIdentity} from './source-identity.mjs';
import {checkedReleaseVersion} from './release-version.mjs';

const exec=promisify(execFile);
export function requireMatch(ok,code){
 if(!ok)throw Object.assign(Error(code),{releaseCode:code});
}
const roles=['host','web','browser'];
const hasIdentity=(value,id)=>['commit','tree','sourceFingerprint'].every(k=>value[k]===id[k]);
export function validateReceipts({identity,raw,reviewBytes,evidence,summary,plan,full}){
 const review=JSON.parse(reviewBytes);
 requireMatch([raw,summary,review].every(v=>hasIdentity(v,identity)&&v.status==='passed'),'receipt_identity');
 requireMatch(review.evidenceSha256===sha256(evidence)&&evidence.includes(identity.commit)
  &&raw.reviewSha256===sha256(reviewBytes)&&summary.reviewSha256===raw.reviewSha256,'review_binding');
 const policy=JSON.parse(plan);
 const risk=policy.risk??'complete',expectedChecks=postChecks(risk);
 if(scoped(risk)){
  const reviews=evidence.toString().split(/\r?\n/).filter(line=>line.startsWith('COFFEE_REVIEW_PLAN '));
  requireMatch(reviews.length===1,'review_plan_mismatch');
  const approved=JSON.parse(reviews[0].slice('COFFEE_REVIEW_PLAN '.length));
  requireMatch(approved.planSha256===raw.planSha256&&approved.approvedRules===policy.approvedRules&&
   approved.frozen?.fingerprint===policy.fingerprint&&approved.frozen.candidate.commit===identity.commit&&
   approved.frozen.candidate.tree===identity.tree,'review_plan_mismatch');
  requireMatch(policy.format==='reviewed-v1'&&policy.deployment==='unchecked'&&
   isDeepStrictEqual(policy.after,expectedChecks)&&full&&sha256(full)===raw.fullLogSha256&&
   isDeepStrictEqual(summary.stepLogs,raw.stepLogs),'reviewed_plan');
  verifyStepLogs(raw,full);
 }
 requireMatch(raw.risk===risk&&raw.node===process.version&&raw.planSha256===sha256(plan)
  &&summary.node===raw.node&&summary.planSha256===raw.planSha256&&summary.risk===raw.risk,'plan_identity');
 const steps=policy.steps.map(({name})=>({name,exitCode:0}));
 requireMatch(steps.length>0&&isDeepStrictEqual(raw.steps,steps)&&isDeepStrictEqual(summary.steps,steps)
  &&summary.startedAt===raw.startedAt&&summary.finishedAt===raw.finishedAt
  &&Date.parse(raw.startedAt)<=Date.parse(raw.finishedAt),'incomplete_plan');
 requireMatch(isDeepStrictEqual(summary.roles,roles)&&isDeepStrictEqual([...summary.after].sort(),[...expectedChecks].sort())
  &&summary.http?.health===200&&summary.http.commit===identity.commit
  &&isDeepStrictEqual(summary.http.roster,['pi','codex'])&&summary.r14?.availability==='registered'
  &&summary.r14.policy==='runner-only','staged_checks');
}
export function validateRemote(remote,identity,ref){
 requireMatch(ref===identity.commit+'\trefs/heads/main','remote_identity');
 validateRemoteState(remote,identity);
}
export function validateRemoteState(remote,identity){
 requireMatch(remote.main===identity.commit&&remote.tree===identity.tree,'remote_identity');
 requireMatch(Array.isArray(remote.required)&&remote.required.every(k=>typeof k==='string'&&k)
  &&(remote.required.length===0||remote.ciState==='success'),'required_ci');
}
export async function fileDigest(path){
 requireMatch((await lstat(path)).isFile()&&await realpath(path)===resolve(path),'unsafe_file');
 const hash=createHash('sha256');
 for await(const data of createReadStream(path))hash.update(data);
 return hash.digest('hex');
}
export async function verifyInventory(root,name,names){
 const result={};
 for(const line of (await readFile(join(root,name),'utf8')).trimEnd().split('\n')){
  const match=/^([a-f0-9]{64})  ([a-zA-Z0-9_.\/-]+)$/.exec(line);
  requireMatch(match&&!match[2].split('/').some(x=>!x||x==='.'||x==='..')&&names.includes(match[2])
    &&!Object.hasOwn(result,match[2]),'invalid_inventory');
  result[match[2]]=match[1];
 }
 requireMatch(isDeepStrictEqual(Object.keys(result).sort(),[...names].sort()),'inventory_incomplete');
 for(const [file,hash] of Object.entries(result))requireMatch(await fileDigest(join(root,file))===hash,'changed_file');
 return result;
}
const git=async(repo,...args)=>(await exec('git',args,{cwd:repo,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'}})).stdout.trim();
const member=async(file,path)=>(await exec('tar',['-xOzf',file,'--',path],{encoding:'buffer',maxBuffer:128*1024*1024})).stdout;
export function stepKey(hashes){
 return sha256(['run.sh','post.sh','check.mjs','verified.json','identity.txt','assets/coffee-094.zip']
  .map(file=>hashes[file]+'  '+file+'\n').join(''));
}
export function validateCheck(key,log,marker){
 requireMatch(log.length&&marker.toString()===key+' '+sha256(log)+'\n','changed_probe_log');
}

// This entry never starts an install, a test runner or a service. Verification
// covers the originals and the bytes staged for use, not just summary text.
export async function inspectCandidate(repo,candidate,packages,options={}){
 return (await inspectPackage(repo,candidate,packages,options)).value;
}
async function inspectPackage(repo,candidate,packages,{archived=false,ruleSource=false,records,archive=process.env.COFFEE_RULES_ARCHIVE},prior=false){
 requireMatch(!await git(repo,'status','--porcelain'),'dirty_checkout');
 const identity=await sourceIdentity(repo),version=await checkedReleaseVersion(repo);
 const {commit,tree}=identity;
 requireMatch(candidate===await realpath(candidate)&&packages===await realpath(packages),'redirected_root');
 const at=name=>join(candidate,name);
 const json=async name=>JSON.parse(await readFile(at(name)));
 const hashes=await verifyInventory(candidate,'SHA256SUMS',['verified-summary.json','verified.tgz','proof.tgz','release.tar.gz']);
 const [rawBytes,reviewBytes,evidence]=await Promise.all(['verified.json','candidate/.coffee-verification/review.json','review.md'].map(name=>member(at('verified.tgz'),name)));
 const raw=JSON.parse(rawBytes),summary=await json('verified-summary.json');
 const selected=await reviewedVerification(repo,evidence,undefined,{archived});
 const plan=selected.raw,expectedChecks=postChecks(selected.risk);
 const limited=scoped(selected.risk);
 requireMatch(!ruleSource||!limited,'rule_not_complete');
 let rules;
 if(limited){
  const {requireRuleRelease}=await import('./release-combination.mjs');
  const approved=selected.plan.approvedRules;
  rules={approved,ready:await requireRuleRelease(approved,{records,archive})};
 }
 const proof=at('proof.tgz');
 const names=(await exec('tar',['-tzf',proof],{maxBuffer:8*1024*1024})).stdout.split('\n');
 const post=(await member(proof,'post.log')).toString();
 requireMatch(post.trimEnd().endsWith('\nDONE')&&expectedChecks.every(k=>names.includes('results/'+k+'.ok')&&names.includes('results/'+k+'.log')),'missing_probe');
 const count=name=>names.filter(p=>p===name).length;
 const inputs={'verified.json':sha256(rawBytes),'identity.txt':sha256(await member(proof,'identity.txt')),
  'assets/coffee-094.zip':await fileDigest(at('assets/coffee-094.zip'))};
 requireMatch(count('identity.txt')===1&&inputs['identity.txt']===sha256(await member(at('verified.tgz'),'identity.txt')),'different_build');
 for(const file of ['run.sh','post.sh','check.mjs']){
  inputs[file]=sha256(await member(proof,file));
  requireMatch(count(file)===1&&inputs[file]===await fileDigest(join(repo,'scripts/acceptance',file)),'unbound_runner');
 }
 const key=stepKey(inputs);
 for(const label of expectedChecks){
  const path='results/'+label;
  requireMatch(count(path+'.log')===1&&count(path+'.ok')===1,'duplicate_probe');
  validateCheck(key,await member(proof,path+'.log'),await member(proof,path+'.ok'));
 }
 const full=await member(proof,'full.log');
 validateReceipts({identity,raw,reviewBytes,evidence,summary,plan,full});
 requireMatch(count('full.log')===1&&
  (archived&&/^2\.(?:00|0\.[0-7])$/.test(version)&&!Object.hasOwn(raw,'fullLogSha256')||
   raw.fullLogSha256===sha256(full)),'verification_log');
 await verifyOriginals(raw,full,name=>{
  const path='previous/'+name;
  requireMatch(count(path)===1,'verification_original');
  return member(proof,path);
 });
 // No caller-supplied path or combination summary can stand in for the
 // previous whole release. Do not allow recursive lending of evidence.
 await checkReuse(selected.plan,raw,async previous=>{
  requireMatch(limited&&!prior&&previous!==commit,'nested_step_reuse');
  const base=join(archive,previous),source=join(base,'source'),root=join(base,'candidate');
  requireMatch(await realpath(source)===source,'redirected_step_source');
  const original=await inspectPackage(source,root,join(base,'packages'),{archived:true,records,archive},true);
  requireMatch(original.value.identity.commit===previous,'incorrect_step_source');
  const {archiveRecord}=await import('./release-combination.mjs');
  await archiveRecord({candidate:original.value,records,root});
  return original;
 });
 const applicationStep=JSON.parse(plan).steps.find(step=>step.name==='check-without-mishu');
 if(applicationStep?.argv.includes('--retry-unstarted-tests')||Object.hasOwn(summary,'application')){
  requireMatch(isDeepStrictEqual(applicationEvidence(full),summary.application),'application_evidence');
 }
 const remoteP0=limited?undefined:verifyRemoteReceipt(full,identity,summary,{version,archived});
 const lines=full.toString().split('\n').filter(x=>/^ *Tests +\d+ passed|^ *Test Files +\d+ passed|^BROWSER |^VERIFY |^ *Duration  /.test(x)).map(s=>s.trim());
 requireMatch(isDeepStrictEqual(summary.lines,lines)&&(limited?!summary.remoteP0&&!summary.application:lines.includes('BROWSER probe-task-backup.mjs')),'incomplete_browser_plan');
 const sourceMetadata={};
 for(const name of ['VERSION','package.json','package-lock.json'])sourceMetadata[name]=await fileDigest(join(repo,name));
 const manifests={};let assets;
 for(const role of roles){
  const dir=join(packages,commit+'-'+role),file=join(dir,'release.json');
  const hash=await fileDigest(file);
  requireMatch(hash===summary.manifests[role],'role_digest');
  const m=JSON.parse(await readFile(file));
  requireMatch(m.sourceCommit===commit&&m.sourceTree===tree&&m.role===role&&m.version===version
    &&m.formatVersion===1&&m.state==='staged','role_identity');
  requireMatch(isDeepStrictEqual({...await artifacts(join(dir,'public'))},m.assets)&&(!assets||isDeepStrictEqual(m.assets,assets)),'role_assets');
  assets=m.assets;
  if(role!=='browser'){
   requireMatch(isDeepStrictEqual(m.metadata,sourceMetadata)&&isDeepStrictEqual(m.runtime,raw.artifacts)
     &&isDeepStrictEqual(m.dependencies,raw.dependencies),'role_inventory');
   for(const [name,h] of Object.entries(sourceMetadata))requireMatch(await fileDigest(join(dir,name))===h,'role_metadata');
   requireMatch(JSON.stringify(await artifacts(join(dir,'dist')))===JSON.stringify(m.runtime)
     &&JSON.stringify(await dependencyArtifacts(join(dir,'node_modules')))===JSON.stringify(m.dependencies),'role_files');
  }
  manifests[commit+'-'+role+'/release.json']=hash;
 }
 const manifestFile=Object.entries(manifests).map(([file,h])=>h+'  '+file+'\n').join('');
 requireMatch(await fileDigest(at('manifests.sha256'))===sha256(manifestFile),'manifest_list');
 const recovery=await json('recovery/recovery-manifest.json');
 const recoveryFiles=await artifacts(at('recovery'));
 delete recoveryFiles['recovery-manifest.json'];
 requireMatch(recovery.version===version&&recovery.release?.sourceCommit===commit&&recovery.node===process.versions.node
    &&recovery.arch===process.arch&&recovery.platform===process.platform&&isDeepStrictEqual({...recoveryFiles},recovery.files)
    &&recovery.files.restic===recovery.restic.sha256,'recovery_kit');
 // An archived R14-only rollback has its original inventory. New releases bind both pairs.
 const r16Files={
  "r16/SHA256SUMS": "470434c10ceec9fde57b06d581021823f8fa4400a79d198023371616a3a93a02",
  "r16/computer-use-0.16.0-rc.1.zip": "46775e43229a529abdfc99f5bcfc7e5452e7059cbe6e038df4c81ea4bf1813b7",
  "r16/computer-use-provider-0.16.0-rc.1.tgz": "39eeb65872e957be7061733eb2357174cc701137f2930aac4ffa0ce9b8eaf711",
  "r16/files.json": "97867d622c52b4dbb42aa63780faa9f4ff16b3ca4b6e249046f93bdcecfaea1c",
  "r16/pins.json": "c2141b9827b89b5a56451b348c583c669a1a0a7926cd314db3b48c3d5d6782c9",
  "r16/release.json": "e56abdae8d530e797cc2eed22153aeeaa712673434e6ef5b0160c50398b04692"
};
 const paired=!archived||Object.hasOwn(summary,'r16');
 if(paired)requireMatch(summary.r16?.buildId==='b0760d5d33877562877e82f420a484fb35ebbb72e988150bbcd04f972841f538'&&
   summary.r16.provider===r16Files['r16/computer-use-provider-0.16.0-rc.1.tgz']&&
   summary.r16.device===r16Files['r16/computer-use-0.16.0-rc.1.zip'],'r16_pair_missing');
 const binding=await json('ops/binding.json');
 requireMatch(binding.commit===commit&&binding.tree===tree&&binding.version===version,'operations_identity');
 for(const [index,files] of [
  ['ops.sha256',['activate.py','role.py','release.py','launch.py','binding.json'].map(k=>'ops/'+k)],
  ['plan.sha256',['candidate.env','pi-coffee-backup.service.conf','pi-coffee-web.service.conf','pi-coffee-workbench-host.service.conf'].map(k=>'plan/'+k)],
  ['assets.sha256',['assets/coffee-094.zip',...(paired?Object.keys(r16Files):[])]]
 ]){
  const inventory=await verifyInventory(candidate,index,files);
  if(index==='assets.sha256'&&paired)requireMatch(Object.entries(r16Files).every(([k,v])=>inventory[k]===v),'r16_asset_mismatch');
  if(index==='assets.sha256')requireMatch(inventory['assets/coffee-094.zip']==='9d999d8c72c02d8a35262553ac15664e9fcb36b4bdfee5dabe914c41a86e1d16'&&summary.r14.version==='0.13.2','provider_mismatch');
 }
 const env=(await readFile(at('plan/candidate.env'),'utf8')).split('\n');
 requireMatch(env.includes('PI_COFFEE_MISHU=off')&&env.includes('PI_COFFEE_XAI_OAUTH=off')
  &&!env.some(x=>/^PI_COFFEE_(MISHU|XAI_OAUTH)=/.test(x)&&!x.endsWith('=off')),'disabled_plugins');
 for(const name of ['manifests.sha256','ops.sha256','plan.sha256','assets.sha256','SHA256SUMS','recovery/recovery-manifest.json','acceptance.md']){
  hashes[name]=await fileDigest(at(name));
 }
 requireMatch((await readFile(at('acceptance.md'),'utf8')).trim().length>0,'missing_acceptance');
 requireMatch(!await git(repo,'status','--porcelain')&&await git(repo,'rev-parse','HEAD')===commit,'source_changed');
 const verification=limited?raw.stepLogs.map(({name,mode,reason,source})=>({name,mode,reason,
  ...(source?{from:source.commit,original:source.stepSha256}:{})})):undefined;
 const value={identity,version,hashes,manifests,...(rules?{rules,verification}:{}),lock:sourceMetadata['package-lock.json'],node:raw.node,plan:raw.planSha256,
  ...(remoteP0?{remoteP0}:{}),review:raw.reviewSha256,finished:raw.finishedAt,steps:raw.steps.map(s=>s.name),probes:summary.after,lines:summary.lines};
 return {value,bytes:rawBytes,full,policy:selected.plan};
}
