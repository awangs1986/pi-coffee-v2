// The installed CLI pins the socket and peer. No address, credentials, shell
// commands or permission policy are accepted in the release descriptor.
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';
import {releaseVersion} from './release-version.mjs';
import {freezeImpact} from './release-impact.mjs';

const installed=async argv=>(await import('./supervisor-client.mjs')).supervisorCli(argv);
const id=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const generation=n=>Number.isSafeInteger(n)&&n>=0&&n<Number.MAX_SAFE_INTEGER;
const known=row=>typeof row?.commit==='string'&&/^[a-f0-9]{40}$/.test(row.commit)&&releaseVersion(row.version)!=='unknown';
const same=(a,b)=>a?.commit===b?.commit&&a?.version===b?.version;
const aligned=(a,b)=>same(a,b)&&generation(a?.generation)&&a.generation===b?.generation;
const failed=(operationId,reason)=>({operationId,status:'failed',reason});
const unknown=(operationId,reason)=>({operationId,status:'unknown',reason});
const retryable=new Set(['accepted','running']);

function binding(plan,qualified,side,cli){
 const {active,target,key,operationId,rollbackId}=plan;
 if(plan.scope!=='site'&&!(plan.scope==='isolated'&&cli!==installed))return;
 if(!known(target)||!known(active)||!['target','active'].includes(side)||!id(operationId)||!id(rollbackId)||operationId===rollbackId||typeof key!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(key)||
  qualified?.status!=='READY'||!same(qualified,target)||!digest(qualified.combinationSha256)||!digest(qualified.recordSha256))return;
 const impact=freezeImpact(active,target);
 if(!isDeepStrictEqual(impact,qualified.impact)||impact.status!=='eligible'||impact.level!=='L0'||
  impact.changed.length!==1||!isDeepStrictEqual(impact.paths,['assets'])||!impact.rollback.compatible)return;
 const member=impact.changed[0];
 for(const view of [active,target]){
  const parts=Object.values(view.parts);
  if(view.data!==undefined||view.parts[member]?.kind!=='browser'||parts.length>2||
   parts.filter(p=>p.kind==='browser').length!==1||parts.some(p=>!['browser','web-handler'].includes(p.kind)||
    p.dataReadRange!==undefined||p.dataWriteFormat!==undefined))return;
 }
 const direction=side==='target'?{operationId,action:'deploy',before:active,after:target}
  :{operationId:rollbackId,originalOperationId:operationId,action:'rollback',before:target,after:active};
 return {key,member,qualified,...direction};
}

async function live(cli){
 const state=await cli(['status']);
 if(!state?.ok||state.control!=='managed'||state.busy!==false||state.readOnly!==false)return {error:'supervisor_unavailable'};
 for(const key of ['host','web']){
  const role=state.actualRoles?.[key];
  if(role?.state!=='active'||role.healthy!==true)return {error:'role_unhealthy'};
 }
 const answer=await cli(['releases']);
 const view=answer?.observation,roles=view?.roles;
 const now=Date.now();
 if(!answer?.ok||view?.schemaVersion!==1||view.blocked!==false||!Number.isSafeInteger(view.observedAt)||
  view.observedAt>now||now-view.observedAt>=300000||!Array.isArray(view.attempts)||view.attempts.some(r=>r.status==='pending')||
  !known(roles?.host)||!known(roles?.web)||!known(roles?.browser)||!generation(roles.host.generation)||!generation(roles.web?.generation)||roles.web.generation!==roles.browser?.generation)
  return {error:'observation_unavailable'};
 if(state.actualRoles.scheduler&&(state.actualRoles.scheduler.state!=='active'||!aligned(roles.scheduler,state.actualRoles.scheduler)))
  return {error:'scheduler_unavailable'};
 return view;
}

async function preview(job,cli){
 const {key,before,after,qualified}=job;
 const view=await live(cli);
 if(view.error)return view;
 const roles=view.roles;
 if(!same(roles.browser,before))return {error:'baseline_mismatch'};
 const rows=(job.action==='deploy'?view.candidates:view.rollbacks)?.filter(row=>row.key===key&&!row.plugin)??[];
 if(rows.length!==1||rows[0].role!=='web')return {error:'not_registered'};
 const {receipt,preview,checks}=rows[0];
 if(preview?.status!=='eligible'){
  const reason=preview?.reasons?.[0];
  return {error:['preview_pending','invalid_ready','insufficient_space','patch_required','role_unavailable',
   'generation_unavailable','baseline_mismatch'].includes(reason)?reason:'preview_blocked'};
 }
 if(!same(receipt,qualified)||receipt.status!=='READY'||receipt.recordSha256!==qualified.recordSha256||
  receipt.combinationSha256!==qualified.combinationSha256||preview.combination!==qualified.combinationSha256||
  !same(preview,after)||preview.generation!==roles.web.generation||!isDeepStrictEqual(preview.paths,['assets']))
  return {error:'preview_mismatch'};
 const {safeReleaseCheck}=await import('../../dist/src/web/release-center.js');
 if(!Array.isArray(checks)||!checks.length||checks.length>64||checks.map(safeReleaseCheck).some(c=>c.status!=='passed'||c.name==='unknown')||
  new Set(checks.map(c=>c.name)).size!==checks.length||
  qualified.progress&&!isDeepStrictEqual(checks.map(c=>c.name).sort(),[...qualified.progress.completed].sort()))
  return {error:'checks_mismatch'};
 return {generation:roles.web.generation};
}

async function readback(job,cli,reply,expectedGeneration){
 const {operationId,action,before,after,member,qualified}=job;
 const op=reply?.operation;
 if(!reply?.ok||op?.operationId!==operationId||op.action!==action||op.scope!=='browser')
  return unknown(operationId,'receipt_unavailable');
 if(op.phase==='failed')return failed(operationId,['not_registered','generation_changed','preview_changed','authorization_changed',
  'deadline','role_changed','not_applied','rollback_source','patch_required'].includes(op.reason)?op.reason:'supervisor_failed');
 if(op.phase!=='succeeded')return unknown(operationId,'unconfirmed');
 const actual=op.actualRoles,prior=op.before;
 if(action==='rollback'&&(op.originalOperationId!==job.originalOperationId||op.rollback!=='verified'))
  return unknown(operationId,'rollback_source');
 if(op.step!=='signed'||op.effective!==true||op.combination!==qualified.combinationSha256||
  op.recordSha256!==qualified.recordSha256||op.member?.id!=='browser'||op.member.digest!==after.parts[member].digest||
  op.member.version!==after.version||!same(op,after)||!same(prior?.browser,before)||!same(actual?.browser,after)||
  !generation(prior.browser.generation)||op.generation!==prior.browser.generation+1||op.generation!==actual.browser.generation||
  expectedGeneration!==undefined&&op.generation!==expectedGeneration+1||!aligned(prior.host,actual.host)||!same(prior.web,actual.web)||
  prior.web?.generation!==prior.browser.generation||actual.web?.generation!==op.generation||
  (prior.scheduler||actual.scheduler)&&!aligned(prior.scheduler,actual.scheduler))
  return unknown(operationId,'receipt_mismatch');
 const view=await live(cli);
 if(view.error)return unknown(operationId,view.error);
 const roles={};
 for(const key of ['browser','host','web',...(actual.scheduler?['scheduler']:[])]){
  const row=view.roles[key];
  if(!aligned(actual[key],row)||!known(row))
   return unknown(operationId,'role_mismatch');
  roles[key]={commit:row.commit,version:row.version,generation:row.generation};
 }
 return {operationId,status:'succeeded',commit:op.commit,version:op.version,memberDigest:op.member.digest,
  generation:op.generation,actualRoles:roles,health:{host:true,web:true},
  ...(job.originalOperationId?{originalOperationId:job.originalOperationId}:{})};
}

export async function observeRelease(plan,qualified,side,cli=installed){
 const job=binding(plan,qualified,side,cli);
 if(!job)return unknown(side==='active'?plan.rollbackId:plan.operationId,'unqualified_scope');
 try{
  const reply=await cli(['result',job.operationId]);
  if(reply?.ok===false&&reply.error==='not_found')return {operationId:job.operationId,status:'absent'};
  return await readback(job,cli,reply);
 }
 catch{return unknown(job.operationId,'receipt_unavailable');}
}

export async function activateRelease(plan,qualified,side,onIntent,cli=installed){
 const job=binding(plan,qualified,side,cli);
 if(!job)return failed(side==='active'?plan.rollbackId:plan.operationId,'unqualified_scope');
 const {operationId,action,key,after}=job;
 let generation;
 try{
  const existing=await cli(['result',operationId]);
  if(existing?.ok)return {...await readback(job,cli,existing),observed:true};
  if(existing?.ok!==false||existing.error!=='not_found')return unknown(operationId,'receipt_unavailable');
  // The daemon (not this reader) refreshes registered previews every minute.
  const until=performance.now()+75000;
  let checked=await preview(job,cli);
  while(checked.error==='preview_pending'&&performance.now()<until){
   await wait(2000);
   checked=await preview(job,cli);
  }
  if(checked.error)return failed(operationId,checked.error);
  generation=checked.generation;
  if(action==='rollback'){
   const original=await observeRelease(plan,qualified,'target',cli);
   if(original.status!=='succeeded'||original.generation!==generation)return failed(operationId,'rollback_source');
  }
 }catch{return failed(operationId,'preflight_unavailable');}
 const command=[action,key,String(generation),qualified.combinationSha256,after.version,after.commit,operationId,'--confirm'];
 await onIntent();
 try{
  const sent=await cli(command);
  if(!sent?.ok&&['forbidden','handover_required','busy','invalid_request'].includes(sent?.error))return failed(operationId,sent.error);
 }catch{/* Query the original ID even when the transport dropped its acknowledgement. */}
 const until=performance.now()+75000;
 try{
  do{
   const reply=await cli(['result',operationId]);
   if(!retryable.has(reply?.operation?.phase))return await readback(job,cli,reply,generation);
   if(reply.operation.operationId!==operationId||reply.operation.action!==action||reply.operation.deadline<=Date.now())break;
   await wait(500);
  }while(performance.now()<until);
 }catch{return unknown(operationId,'receipt_unavailable');}
 return unknown(operationId,'deadline');
}
