import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {readFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {sha256} from './artifacts.mjs';
import {requireMatch,fileDigest} from './release-candidate.mjs';
import {releaseVersion,assertDeploymentVersion} from './release-version.mjs';

const exec=promisify(execFile);
const commitId=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const stages=['freeze','review','preflight','prepare','dependencies','build','verification','retry',
 'package','upload','qualification','push','ci','seal','wait','cancel','exit','downtime','health','rollback'];

// Durations are overlapping observations. The interval between the first and
// last sample is the wall clock, never the sum of nested build and test times.
export function releaseTime(events){
 const phases=Object.fromEntries(stages.map(name=>[name,{status:'not_run',elapsedMs:null}]));
 let start=Infinity,end=-Infinity;
 for(const {stage,from,to,status} of [...events].sort((a,b)=>a.from-b.from)){
  requireMatch(stages.includes(stage)&&['completed','failed','reused','blocked'].includes(status)&&
   Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&from>=0&&from<=to,'invalid_release_time');
  const prior=phases[stage];
  const elapsedMs=(prior.elapsedMs??0)+Math.max(0,to-Math.max(from,prior.to??0));
  start=Math.min(start,from);
  end=Math.max(end,to);
  phases[stage]={status:prior.to>to?prior.status:status,from:prior.from??from,to:Math.max(prior.to??0,to),elapsedMs};
 }
 return {phases,events,wallMs:events.length?end-start:null};
}

// Read only the selected repository. No fetch, checkout, push or implicit merge.
export async function preflight(plan,mode='preflight'){
 const from=Date.now();
 const {repo,branch,forge,operationId,scope,reviewBase,target,files,observation}=plan;
 const git=async(...args)=>(await exec('git',args,{cwd:repo,timeout:18000,maxBuffer:8*1024*1024,
  env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}})).stdout;
 const ref=async name=>(await git('rev-parse','--verify',name)).trim();
 requireMatch(['isolated','site'].includes(scope)&&typeof operationId==='string'&&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operationId),'invalid_job');
 requireMatch(branch==='main'&&typeof forge==='string'&&isAbsolute(repo)&&
  (scope==='isolated'&&isAbsolute(forge)||/^https?:\/\/[a-zA-Z0-9.:-]+\/[\w.-]+\/PI-COFFEEV2$/i.test(forge)),
  'target_unclear');
 const origin=(await git('remote','get-url','origin')).trim();
 requireMatch(origin===forge||origin===forge+'.git','forge_mismatch');
 const rows=(await git('ls-remote','origin','refs/heads/main')).trim().split('\t');
 const main=rows[0];
 requireMatch(rows.length===2&&commitId(main)&&rows[1]==='refs/heads/main','main_unknown');
 requireMatch(commitId(reviewBase)&&commitId(target?.commit)&&commitId(target.tree),'invalid_identity');
 requireMatch(!(await git('ls-files','-u')),'unresolved_conflicts');
 requireMatch(!(await git('status','--porcelain')),'dirty_checkout');
 const commit=await ref('HEAD'),tree=await ref('HEAD^{tree}');
 requireMatch(commit===target.commit&&tree===target.tree,'candidate_changed');
 // A synthetic merge yet to be made would invalidate every downstream receipt.
 const ancestor=async (base,label)=>{
  try{await git('merge-base','--is-ancestor',base,commit);}
  catch(error){
   requireMatch(error.code===1,'missing_'+label+'_history');
   try{await git('merge-base',base,commit);}catch{requireMatch(false,'unrelated_'+label);}
   requireMatch(false,label+'_requires_new_commit');
  }
 };
 await ancestor(main,'main');
 await ancestor(reviewBase,'review');
 const version=(await readFile(join(repo,'VERSION'),'utf8')).trim();
 requireMatch(releaseVersion(version)!=='unknown'&&version===target.version,'candidate_version');
 const diff=async base=>(await git('diff','--no-ext-diff','--no-renames','--name-only','-z',base,commit,'--')).split('\0').filter(Boolean);
 const candidate={commit,tree,version,configurationSha256:await fileDigest(files.configuration),
  externalSha256:await fileDigest(files.external)};
 const review={commit:reviewBase,tree:await ref(reviewBase+'^{tree}'),changed:await diff(reviewBase)};
 // Archived observations are only for the isolated exercise. A live site
 // must be observed again on the operator's machine at each decision.
 const audit=JSON.parse(scope==='isolated'?await readFile(observation,'utf8'):
  (await exec(process.execPath,[fileURLToPath(new URL('../release-audit.mjs',import.meta.url)),
   '--repo',repo,'--config',plan.siteConfig],{timeout:90000})).stdout);
 requireMatch(audit.evidence==='identity-observation-only'&&Number.isFinite(Date.parse(audit.observedAt)),'missing_observation');
 const {configurationSha256,externalSha256,control}=audit;
 const roles={};
 for(const name of ['host','web','frontend',...(audit.hostBusiness||audit.webBusiness?['hostBusiness','webBusiness']:[]),...(audit.scheduler?['scheduler']:[])]){
  const row=audit[name];
  requireMatch(commitId(row?.commit)&&releaseVersion(row.version)!=='unknown'&&
   (name==='frontend'||row.active===true),'unknown_'+name);
  const base=row.commit;
  roles[name]={commit:base,tree:await ref(base+'^{tree}'),version:row.version,...(Number.isSafeInteger(row.generation)?{generation:row.generation}:{}),changed:await diff(base)};
  try{assertDeploymentVersion({sourceCommit:base,version:row.version},{sourceCommit:commit,version});}
  catch{requireMatch(false,'version_not_advanced_'+name);}
 }
 requireMatch(digest(configurationSha256)&&digest(externalSha256),'unknown_configuration_or_external');
 requireMatch(['managed','legacy'].includes(control),'unknown_controller');
 const running={roles,control,configurationSha256,externalSha256};
 const fixed={operationId,scope,forge,branch,candidate,review,running};
 const fingerprint=sha256(JSON.stringify(fixed));
 if(mode!=='preflight'){
  const {frozen}=plan;
  requireMatch(frozen?.status==='PREFLIGHT'&&frozen.fingerprint===fingerprint,'baseline_changed');
  if(mode==='before-push')requireMatch(frozen.main===main,'main_changed');
  else requireMatch(mode==='before-switch'&&main===commit,'main_not_promoted');
 }
 return {...fixed,main,mainTree:await ref(main+'^{tree}'),fingerprint,status:'PREFLIGHT',deployment:'unchecked',
  observedAt:audit.observedAt,timing:releaseTime([{stage:'preflight',from,to:Date.now(),status:'completed'}])};
}

// The release driver supplies the fixed acceptance entry point. No command
// or permission is taken from the input descriptor or an earlier receipt.
export async function guardAcceptance(plan,accept,read=preflight){
 const events=[];
 let stage='preflight',from=Date.now(),frozen;
 try{
  frozen=await read(plan,'preflight');
  events.push(...frozen.timing.events);
  stage='verification';
  from=Date.now();
  const result=await accept(frozen);
  requireMatch(result?.commit===frozen.candidate.commit&&result.tree===frozen.candidate.tree&&
   result.status==='passed','acceptance_failed');
  // Detailed runner intervals supersede the coarse callback span.
  if(result.events?.length)events.push(...result.events);
  else events.push({stage,from,to:Date.now(),status:'completed'});
  return {status:'ACCEPTED',operationId:plan.operationId,frozen,result,timing:releaseTime(events)};
 }catch(error){
  events.push({stage,from,to:Date.now(),status:stage==='preflight'?'blocked':'failed'});
  return {status:'BLOCKED',operationId:plan.operationId,frozen,failedStage:stage,
   reason:error.releaseCode??stage+'_failed',timing:releaseTime(events)};
 }
}
