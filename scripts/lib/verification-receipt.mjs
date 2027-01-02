import {isDeepStrictEqual} from 'node:util';
import {checkReuse,runnerOriginal} from './verification-reuse.mjs';
import {verifyStepLogs} from './verification-progress.mjs';
import {lowRiskPlan,reviewedVerification,scoped} from './verification-risk.mjs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {optionalArtifacts,sha256} from './artifacts.mjs';
// A single consumer contract for publication and staging; fixtures relax only the plan.
export async function requireVerification(repo,identity,receipt,{fixture=false,reviewBytes,evidence,full,reuseFrom=process.env.COFFEE_REUSE_FROM}={}){
 if(receipt.status!=='passed'||receipt.commit!==identity.commit||receipt.sourceFingerprint!==identity.sourceFingerprint||receipt.node!==process.version||!receipt.steps?.length||receipt.steps.some(step=>step.exitCode!==0)||JSON.stringify(receipt.artifacts)!==JSON.stringify(await optionalArtifacts(join(repo,'dist'))))throw Error('Current successful verification required');
 if(!fixture&&scoped(receipt.risk))reviewBytes??=await readFile(join(repo,'.coffee-verification/review.json'));
 if(reviewBytes){
  const review=JSON.parse(reviewBytes);
  if(review.status!=='passed'||review.sourceFingerprint!==identity.sourceFingerprint||receipt.reviewSha256!==sha256(reviewBytes)
   ||evidence&&review.evidenceSha256!==sha256(evidence))throw Error('Final verification must follow this review');
 }
 if(fixture)return;
 const selection=receipt.risk==='low'&&!evidence
  ?{risk:'low',raw:Buffer.from(JSON.stringify(await lowRiskPlan(repo,receipt.baseCommit)))}
  :await reviewedVerification(repo,evidence??'');
 const plan=JSON.parse(selection.raw);
 if(receipt.risk!==selection.risk||receipt.planSha256!==sha256(selection.raw)||
  !isDeepStrictEqual(receipt.steps,plan.steps.map(({name})=>({name,exitCode:0}))))throw Error('Approved verification plan required');
 if(scoped(receipt.risk)){
  if(!full||sha256(full)!==receipt.fullLogSha256)throw Error('Original verification log required');
  verifyStepLogs(receipt,full);
  await checkReuse(plan,receipt,()=>runnerOriginal(reuseFrom));
 }
 return plan;
}
