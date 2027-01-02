import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {sha256} from './artifacts.mjs';
import {checkedReleaseVersion} from './release-version.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
/** Closed low-risk allowlist. Unknown changes always retain complete verification. */
export async function lowRiskPlan(repo,base){
 const fail=()=>{throw Error('This change requires complete verification');};
 if(typeof base!=='string'||!/^[a-f0-9]{40}$/.test(base))fail();
 const git=async(...args)=>(await exec('git',args,{cwd:repo,maxBuffer:8*1024*1024})).stdout;
 if((await git('status','--porcelain')).trim())fail();
 await git('merge-base','--is-ancestor',base,'HEAD');
 const names=(await git('diff','--name-only','-z',base,'HEAD')).split('\0').filter(Boolean);let styles=false;
 for(const name of names){
  if(/^(docs\/.*\.md|README(?:\.[A-Za-z-]+)?\.md|BACKLOG\.md|CONTEXT\.md)$/.test(name))continue;
  if(/^public\/[^/]+\.css$/.test(name)){styles=true;continue;}
  if(name==='VERSION')continue;
  if(['package.json','package-lock.json'].includes(name)){
   const clean=text=>{const value=JSON.parse(text);delete value.version;if(value.packages?.[''])delete value.packages[''].version;return JSON.stringify(value);};
   try{if(clean(await git('show',base+':'+name))===clean(await git('show','HEAD:'+name)))continue;}catch{}
  }
  fail();
 }
 return {steps:[
  {name:'lint',argv:['$NODE','node_modules/eslint/bin/eslint.js','public','scripts','eslint.config.mjs']},
  {name:'build',argv:['npm','run','build']},
  {name:'documentation',argv:['$NODE','node_modules/vitest/vitest.mjs','run','test/documentation-modes.test.ts']},
  ...(styles?[{name:'browser',argv:['$NODE','scripts/check-browser.mjs']}]:[])
 ]};
}

// The development-only "low" mode above never qualifies a release. These
// closed profiles are independently re-derived from the reviewed freeze.
const marker='COFFEE_REVIEW_PLAN ';
const css='public/workbench.css',feedback='public/context-status.js';
const id=s=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s);
const digest=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const complete=async(repo,reason)=>{
 const raw=await readFile(join(repo,'scripts/verification-plan.json'));
 return {risk:'complete',reason,raw,plan:JSON.parse(raw)};
};
export const scoped=risk=>risk==='online'||risk==='local';

function normalized(path,body){
 if(path===css)return body.replace(/(--coffee(?:-soft)?:)#[0-9a-f]{6}(?=;)/gi,'$1#color');
 if(path===feedback)return body.replace(/'[\p{Script=Han}，。！？、：； ]+'/gu,"'message'");
 if(path==='VERSION')return body.trim().match(/^\d+\.\d+\.\d+$/)?'version':body;
 const value=JSON.parse(body);
 delete value.version;
 if(value.packages?.[''])delete value.packages[''].version;
 return JSON.stringify(value);
}

export async function assessVerification(repo,frozen,approvedRules=process.env.COFFEE_APPROVED_RULES){
 const fallback=reason=>complete(repo,reason);
 if(!id(approvedRules))return fallback('policy_not_enabled');
 const git=async(...args)=>(await exec('git',args,{cwd:repo,maxBuffer:8*1024*1024,
  env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0'}})).stdout;
 try{
  const {operationId,scope,forge,branch,candidate,review,running,main,mainTree,fingerprint}=frozen;
  const fixed={operationId,scope,forge,branch,candidate,review,running};
  if(frozen.status!=='PREFLIGHT'||branch!=='main'||sha256(JSON.stringify(fixed))!==fingerprint||
    !['host','web','frontend'].every(name=>id(running.roles[name]?.commit))||
    !id(main)||!id(review.commit)||main===candidate.commit||approvedRules===candidate.commit||
    (await git('status','--porcelain')).trim()||(await git('rev-parse','HEAD')).trim()!==candidate.commit||
    (await git('rev-parse','HEAD^{tree}')).trim()!==candidate.tree||await checkedReleaseVersion(repo)!==candidate.version)
   return fallback('unverified_freeze');
  if(!['configurationSha256','externalSha256'].every(key=>digest(running[key])&&running[key]===candidate[key]))
   return fallback('environment_changed');
  await git('merge-base','--is-ancestor',approvedRules,main);

  const changes=new Set(),seen=new Map();
  for(const base of [review,...Object.values(running.roles),{commit:main,tree:mainTree},{commit:approvedRules}]){
   if(!id(base.commit))return fallback('invalid_base');
   if(!seen.has(base.commit)){
    await git('merge-base','--is-ancestor',base.commit,'HEAD');
    const tree=(await git('rev-parse',base.commit+'^{tree}')).trim();
    const diff=(await git('diff','--raw','-z','--no-renames','--no-ext-diff',base.commit,'HEAD','--')).split('\0');
    const changed=[];
    for(let i=0;i<diff.length-1;i+=2){
     const name=diff[i+1];
     if(!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(diff[i])||
       ![css,feedback,'VERSION','package.json','package-lock.json'].includes(name))return fallback('unbounded_change');
     const before=await git('show',base.commit+':'+name),after=await git('show','HEAD:'+name);
     if(normalized(name,before)!==normalized(name,after))return fallback('behavior_changed');
     changed.push(name);
    }
    seen.set(base.commit,{tree,changed});
   }
   const state=seen.get(base.commit);
   if(base.tree!==undefined&&base.tree!==state.tree||base.changed!==undefined&&!isDeepStrictEqual(base.changed,state.changed))
    return fallback('observed_diff_changed');
   if(base.commit!==approvedRules||base.changed!==undefined||base.tree!==undefined)
    for(const name of state.changed)changes.add(name);
  }
  if(!changes.has(css)&&!changes.has(feedback))return fallback('unknown_scope');
  const risk=changes.has(feedback)?'local':'online';
  const vitest=['$NODE','node_modules/vitest/vitest.mjs','run'];
  const reuseScope=sha256(JSON.stringify([scope,forge,branch,running.control,Object.keys(running.roles).sort(),
   candidate.configurationSha256,candidate.externalSha256]));
  const plan={format:'reviewed-v1',risk,reuseScope,approvedRules,fingerprint,main,mainTree,changed:[...changes].sort(),
   deployment:'unchecked',after:postChecks(risk),steps:[
    {name:'build',argv:['npm','run','build']},
    {name:'lint',argv:['$NODE','node_modules/eslint/bin/eslint.js','public','scripts','eslint.config.mjs']},
    {name:'display-compatibility',argv:[...vitest,'test/web-shell.test.ts','test/shell-logic.test.ts']},
    {name:'layout',argv:['$NODE','scripts/probe-v2-design.mjs']},
    ...(risk==='local'?[{name:'feedback',argv:[...vitest,'test/context-status.test.ts','test/codex-adapter.test.ts']}]:[]),
    {name:'goalplus-workspace',argv:['npm','test','-w','pi-goalplus']},
    {name:'goalplus-activation',argv:['$NODE','scripts/probe-v2-goalplus.mjs']}
   ]};
  const raw=Buffer.from(JSON.stringify(plan));
  return {risk,raw,plan,reason:risk==='local'?'presentation_text':'palette',
   reviewLine:marker+JSON.stringify({approvedRules,frozen,planSha256:sha256(raw)})};
 }catch{return fallback('unknown_scope');}
}

// The review can select a recomputed plan, never supply steps or commands.
// A mismatched review is a hard stop, not an invitation to choose again.
export async function reviewedVerification(repo,evidence,approvedRules=process.env.COFFEE_APPROVED_RULES,{archived=false}={}){
 const rows=evidence.toString().split(/\r?\n/).filter(line=>line.startsWith(marker));
 if(!rows.length)return complete(repo,'complete_review');
 const {frozen,approvedRules:original}=JSON.parse(rows[0].slice(marker.length));
 // Historical input only reconstructs an old plan. The issuer must still
 // verify its full rule release and the old package's own sealed record.
 const assessed=await assessVerification(repo,frozen,archived?(original??''):approvedRules);
 if(rows.length!==1||!scoped(assessed.risk)||rows[0]!==assessed.reviewLine)
  throw Object.assign(Error('Reviewed plan does not match the frozen release'),{releaseCode:'review_plan_mismatch'});
 return assessed;
}

// No risk profile carries replacement permission. Each plan still stages all
// role identities, checks the actual served app and validates its recovery kit.
export function postChecks(risk){
 const common=['stage-host','stage-web','stage-browser','http','http-r14','standalone-kit'];
 if(scoped(risk))return [...common,'menu','browser-control'];
 if(risk!=='complete')throw Error('Invalid release profile');
 return [...common,'actual-client','pi-ack-0','codex-ack-0','pi-ack-1','codex-ack-1',
  'installed-goal','startup','roles','native-boundaries','cutover','codex-exit','mixed-new','mixed-neighbor',
  'menu','network','recovery','browser-control','browser-preparation','browser-before-ack','browser-after-ack','browser-background'];
}
