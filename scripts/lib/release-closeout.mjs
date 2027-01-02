import {sha256} from './artifacts.mjs';
import {assessVerification} from './verification-risk.mjs';
import {preflight} from './release-preflight.mjs';
import {requireMatch} from './release-candidate.mjs';
import {freezeImpact} from './release-impact.mjs';
import {qualifyCombination} from './release-combination.mjs';

// Development-side entry point. A descriptor supplies data, never callbacks,
// commands or a shortcut around the independent candidate/old-package verifier.
export async function closeout(plan,mode,qualify=qualifyCombination){
 if(mode==='backup-handover'){
  const {checkBackupHandover}=await import('./backup-handover.mjs');
  return checkBackupHandover(plan);
 }
 if(['preflight','before-push','before-switch'].includes(mode))return preflight(plan,mode);
 if(mode==='verification-plan'){
  const frozen=await preflight(plan);
  const {risk,reason,plan:selection,raw,reviewLine}=await assessVerification(plan.repo,frozen);
  return {frozen,risk,reason,steps:selection.steps.map(s=>s.name),planSha256:sha256(raw),reviewLine,deployment:'unchecked'};
 }
 if(mode==='resume')return resumeCloseout(plan,qualify);
 requireMatch(['verify','seal','status'].includes(mode),'usage');
 const {active,target,verified,repo,records,forge,archive,candidate,packages,combination}=plan;
 requireMatch([repo,records,archive,candidate,packages,combination].every(v=>typeof v==='string'&&v.startsWith('/')),'paths');
 const impact=freezeImpact(active,target);
 requireMatch(impact.status!=='blocked','scope_blocked');
 const observe=async action=>{
  const receipt=await qualify({active,target,repo,records,forge,archive,candidate,packages,combination,mode:action});
  requireMatch(receipt.commit===target.commit&&receipt.version===target.version&&
   ['READY','VERIFIED'].includes(receipt.status)&&/^[0-9a-f]{64}$/.test(receipt.combinationSha256),'scope_changed');
  // The complete matrix contains local details; expose only the sealed references.
  const passed=(receipt.checks??[]).filter(check=>check.status==='passed');
  const progress={completed:passed.map(s=>s.name),reused:passed.filter(s=>s.mode==='reused').map(s=>s.name),
   next:receipt.status==='VERIFIED'?'promotion_and_seal':'site_checks'};
  return {status:receipt.status,commit:receipt.commit,version:receipt.version,progress,
   recordSha256:receipt.recordSha256,combinationSha256:receipt.combinationSha256,
   impact,deployment:'unchecked'};
 };
 if(mode==='seal'){
  requireMatch(verified?.status==='VERIFIED'&&verified.impact?.fingerprint===impact.fingerprint&&
   verified.commit===target.commit&&verified.version===target.version,'require_verified_identity');
  const prior=await observe('status');
  requireMatch(prior.combinationSha256===verified.combinationSha256,'scope_changed');
  if(prior.status==='READY')return prior;
  requireMatch(prior.recordSha256===verified.recordSha256,'record_changed');
 }
 return observe(mode);
}

// Prior narrows the expected identity. Only the live status grants reuse.
function scopeOf(code){
 if(/review/.test(code))return 'review';
 if(/remote|forge|required_ci/.test(code))return 'remote';
 if(/dependency|lock|runtime|node/.test(code))return 'runtime';
 if(/probe|combination|part/.test(code))return 'combination';
 if(/plan|verification/.test(code))return 'plan';
 if(/source|checkout|commit|identity|version/.test(code))return 'source';
 if(/role_|file|archive|asset|manifest|inventory|kit/.test(code))return 'artifacts';
 return 'evidence';
}
async function resumeCloseout(plan,qualify){
 const blocked=(invalidated,reason)=>({status:'BLOCKED',deployment:'unchecked',reused:false,invalidated,reason});
 const {prior}=plan;
 if(!['READY','VERIFIED'].includes(prior?.status))return blocked(['evidence'],'missing_prior');
 try{
  const live=await closeout(plan,'status',qualify);
  const invalidated=[];
  if(prior.commit!==live.commit||prior.version!==live.version)invalidated.push('source');
  if(prior.impact?.fingerprint!==live.impact.fingerprint)invalidated.push('plan');
  if(prior.combinationSha256!==live.combinationSha256)invalidated.push('combination');
  if(prior.recordSha256!==live.recordSha256||prior.status!==live.status)invalidated.push('evidence');
  return invalidated.length?blocked(invalidated,'identity_changed'):{...live,reused:true,invalidated};
 }catch(error){
  const code=/^[a-z_]{1,80}$/.test(error.releaseCode??'')?error.releaseCode:'unconfirmed_evidence';
  return blocked([scopeOf(code)],code);
 }
}
