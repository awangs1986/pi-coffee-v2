// Only this isolated workspace test is independent of the browser changes
// admitted by reviewed-v1. Activation and every candidate-specific probe run.
import {isDeepStrictEqual} from 'node:util';
import {join,isAbsolute} from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {sourceIdentity} from './source-identity.mjs';
import {dependencyArtifacts,sha256} from './artifacts.mjs';
import {releaseContent} from './release-content.mjs';
import {reviewedVerification,scoped} from './verification-risk.mjs';
import {verifyOriginals,verifyStepLogs} from './verification-progress.mjs';

const workspace='goalplus-workspace';
const hash=value=>sha256(JSON.stringify(value));
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
function required(value){
 if(!value)throw Object.assign(Error('Invalid original step evidence'),{releaseCode:'verification_original',verificationField:'step_original'});
}

// Vitest's generated results are outputs, never dependency inputs. Actual
// files, executable modes, npm links and nested workspace bytes stay bound.
function installed(dependencies){
 const inputs=files=>Object.fromEntries(Object.entries(files).filter(([name])=>
  !/(^|\/)\.vite\/vitest\/[a-f0-9]+\/results\.json$/.test(name)));
 const result=inputs(dependencies);
 for(const [name,entry] of Object.entries(result))if(entry.files)result[name]={...entry,files:inputs(entry.files)};
 return hash(result);
}

async function environment(repo){
 const {platform,arch,node,runtime,toolchain,locked}=await releaseContent(repo,{},{});
 const variables=['PI_OFFLINE','PI_COFFEE_REMOTE_P0','PI_COFFEE_MISHU','PI_COFFEE_XAI_OAUTH','CI','NODE_OPTIONS',
  'PI_COFFEE_TEST_TIMEOUT_MS','PI_COFFEE_TEST_WORKERS','LANG','LC_ALL','TZ'];
 return hash([platform,arch,node,runtime,toolchain,locked,variables.map(key=>process.env[key]??null)]);
}

function compare(plan,raw,dependencies,env,prior){
 const {bytes,full,policy}=prior,original=JSON.parse(bytes);
 required(scoped(policy.risk)&&original.risk===policy.risk&&original.status==='passed'&&
  original.planSha256===hash(policy)&&original.fullLogSha256===sha256(full)&&
  isDeepStrictEqual(original.steps,policy.steps.map(({name})=>({name,exitCode:0}))));
 verifyStepLogs(original,full);
 const old=original.stepLogs.find(step=>step.name===workspace);
 const run=reason=>({mode:'executed',environment:env,reason});
 if(plan.main!==original.commit||plan.mainTree!==original.tree||raw.commit===original.commit)return run('different_baseline');
 if(!old||old.mode!=='executed')return run('no_direct_execution');
 if(!digest(plan.reuseScope)||plan.reuseScope!==policy.reuseScope||plan.approvedRules!==policy.approvedRules||
  plan.format!==policy.format||!isDeepStrictEqual(plan.steps.find(s=>s.name===workspace),policy.steps.find(s=>s.name===workspace)))
  return run('scope_changed');
 if(!digest(env)||env!==old.environment||raw.runtime!==original.runtime||raw.node!==original.node)return run('environment_changed');
 if(installed(dependencies)!==installed(original.dependencies))return run('dependencies_changed');
 return {mode:'reused',reason:'identical_inputs',environment:env,source:{commit:original.commit,tree:original.tree,
  receiptSha256:sha256(bytes),reviewSha256:original.reviewSha256,planSha256:original.planSha256,
  fullLogSha256:original.fullLogSha256,stepSha256:old.sha256}};
}

export async function runnerOriginal(root){
 required(typeof root==='string'&&isAbsolute(root)&&await realpath(root)===root);
 const read=async name=>{
  const path=join(root,name),stat=await lstat(path);
  required(stat.isFile()&&stat.nlink===1&&await realpath(path)===path);
  return readFile(path);
 };
 const repo=join(root,'candidate'),bytes=await read('verified.json'),raw=JSON.parse(bytes);
 const full=await read('full.log'),review=await read('candidate/.coffee-verification/review.json'),evidence=await read('review.md');
 const reviewed=JSON.parse(review),identity=await sourceIdentity(repo);
 const {plan:policy}=await reviewedVerification(repo,evidence,undefined,{archived:true});
 required(reviewed.status==='passed'&&raw.reviewSha256===sha256(review)&&reviewed.evidenceSha256===sha256(evidence)&&
  ['commit','tree','sourceFingerprint'].every(k=>identity[k]===raw[k]&&identity[k]===reviewed[k]));
 await verifyOriginals(raw,full,name=>read('previous/'+name));
 return {bytes,full,policy};
}

export async function chooseStep(repo,plan,raw,step,root=process.env.COFFEE_REUSE_FROM){
 if(!scoped(plan.risk)||plan.risk!==raw.risk)return {};
 if(step.name!==workspace)return {mode:'executed',reason:'candidate_specific'};
 const env=await environment(repo);
 if(!root)return {mode:'executed',environment:env,reason:'no_previous_source'};
 const prior=await runnerOriginal(root);
 if(!scoped(prior.policy.risk))return {mode:'executed',environment:env,reason:'scope_changed'};
 return compare(plan,raw,await dependencyArtifacts(join(repo,'node_modules')),env,prior);
}

// Both the archive writer and the issuer must reopen the originals. The
// issuer additionally checks the previous release's independent READY.
export async function checkReuse(plan,raw,load){
 const reused=raw.stepLogs?.filter(s=>s.mode==='reused')??[];
 if(!reused.length)return;
 const [row]=reused;
 required(scoped(plan.risk)&&reused.length===1&&row.name===workspace&&plan.main===row.source?.commit);
 const expected=compare(plan,raw,raw.dependencies,row.environment,await load(plan.main));
 required(expected.mode==='reused'&&isDeepStrictEqual(expected.source,row.source)&&expected.reason===row.reason);
}
