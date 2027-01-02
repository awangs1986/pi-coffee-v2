// Installed operator / CI entry. The descriptor is data, never a shell program.
// The original issuer, site policy and resident Supervisor retain their vetoes.
import {execFile} from 'node:child_process';
import {acquireFileLease} from '../../dist/src/host/linux-file-lease.js';
import {releaseVersion} from './release-version.mjs';
import {readForge} from './release-forge.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {isAbsolute,join} from 'node:path';
import {readFile,mkdir,lstat,realpath,open,rename} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {sha256} from './artifacts.mjs';
import {closeout} from './release-closeout.mjs';
import {reviewedVerification,scoped} from './verification-risk.mjs';
import {guardAcceptance,releaseTime} from './release-preflight.mjs';
import {fileDigest,requireMatch} from './release-candidate.mjs';

const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const commit=s=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s);
const exec=promisify(execFile);
const operations={
 closeout,
 profile:async(plan,frozen)=>{
  const review=await readFile(plan.reviewFile);
  const selected=await reviewedVerification(plan.repo,review);
  requireMatch(scoped(selected.risk)&&selected.plan.fingerprint===frozen.fingerprint&&
   selected.plan.main===frozen.main,'use_complete_release_path');
  requireMatch(plan.scope==='site'&&frozen.running.control==='managed','unmanaged_site');
  return selected.risk;
 },
 prepare:async(...args)=>(await import('./release-prepare.mjs')).prepareRelease(...args),
 recover:async(...args)=>(await import('./release-prepare.mjs')).recoverPreparation(...args),
 combine:async(...args)=>(await import('./release-probe.mjs')).prepareCombination(...args),
 activate:async(...args)=>(await import('./release-activate.mjs')).activateRelease(...args),
 observe:async(...args)=>(await import('./release-activate.mjs')).observeRelease(...args),
 head:async plan=>{
  const row=await git(plan,'ls-remote','origin','refs/heads/main');
  requireMatch(/^[a-f0-9]{40}\trefs\/heads\/main$/.test(row),'main_unknown');
  return row.slice(0,40);
 },
 waitCI:async plan=>{
  const until=Date.now()+300000;
  for(;;){
   try{return await readForge(plan.repo,plan.target,plan.forge);}
   catch(e){
    if(e.releaseCode!=='required_ci'||Date.now()>=until)throw e;
    await sleep(5000);
   }
  }
 },
 push:async plan=>{
  const url=await git(plan,'remote','get-url','--push','--all','origin');
  requireMatch(url===plan.forge||url===plan.forge+'.git','push_target_changed');
  // Never force or merge: the remote only accepts the exact fast-forward.
  await git(plan,'push','--porcelain','origin',plan.target.commit+':refs/heads/main');
 }
};
async function git(plan,...args){
 return (await exec('git',args,{cwd:plan.repo,timeout:120000,
  env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1'}})).stdout.trim();
}

async function owned(path,directory=false){
 const st=await lstat(path);
 requireMatch((directory?st.isDirectory():st.isFile()&&st.nlink===1&&st.size<8*1024*1024)&&
  st.uid===process.getuid()&&!(st.mode&0o077)&&await realpath(path)===path,'private_path_required');
}
export async function readPlan(path){
 await owned(path);
 return JSON.parse(await readFile(path,'utf8'));
}

async function publish(dir,name,text){
 const temp=join(dir,'.tmp-'+randomUUID());
 const file=await open(temp,'wx',0o600);
 try{await file.writeFile(text);await file.sync();}finally{await file.close();}
 await rename(temp,join(dir,name));
 const parent=await open(dir,'r');
 try{await parent.sync();}finally{await parent.close();}
}

function identity({commit,tree,version}){return {commit,tree,version};}
function view(run){
 const {operationId,scope,stage,status,source,reason,uploadedBytes,reusedBytes,result,rollback,ready,events}=run;
 return {operationId,scope,stage,status,source:identity(source),reason,risk:run.risk,clockStart:run.events.some(row=>row.stage==='freeze')?'freeze':'operator_check',deploymentWallMs:run.deploymentWallMs,uploadedBytes,reusedBytes,result,rollback,
  registrationSha256:run.registrationSha256,qualified:ready?.combinationSha256,progress:ready?.progress,timing:releaseTime(events),
  failures:run.failures};
}
function report(run){
 const summary=view(run);
 return ['# PI Coffee · 发布作业 '+run.operationId,'',
  '范围 '+run.scope+' · '+run.source.version+' · '+run.source.commit,
  '状态 '+run.status+' · 阶段 '+run.stage,'',
  '组合 '+(summary.qualified??'未签收'),
  '切换 '+(run.result?.status??'NOT DEPLOYED')+' · 实际部件 '+(run.result?.memberDigest??'未确认'),
  '回退 '+(run.rollback?.operationId??'未发起')+' · '+(run.rollback?.status??'未执行'),
  '上传字节 '+(run.uploadedBytes??'未知')+' · 复用字节 '+(run.reusedBytes??'未知'),
  (summary.clockStart==='freeze'?'冻结':'操作端检查开始')+'至首次读回 '+(run.deploymentWallMs??'未完成')+' ms',
  '含回退的观测区间 '+summary.timing.wallMs+' ms','','| 阶段 | 结果 | 耗时 ms |','|---|---|---|',
  ...Object.entries(summary.timing.phases).map(([name,row])=>'| '+name+' | '+row.status+' | '+(row.elapsedMs??'—')+' |'),
  '','复用步骤 '+(summary.progress?.reused?.join('、')||'未记录'),
  ...run.failures.map(f=>'失败 '+f.stage+' · '+f.reason),
  '','出现重复的预检阻断时，由发布维护者将该输入加入对应预检的反例。资格及原始收据以独立签发记录为准。',''].join('\n');
}

// Completed stages and pre-dispatch intents live in a single durable job
// record. Never infer failure from a missing reply or replay a side effect.
export async function releasePipeline(plan,action,confirmation,ops=operations){
 const {jobs,operationId,rollbackId,target,scope}=plan;
 requireMatch(['run','stage','status','rollback'].includes(action)&&['isolated','site'].includes(scope)&&
  uuid(operationId)&&uuid(rollbackId)&&operationId!==rollbackId&&commit(target?.commit)&&commit(target.tree)&&
  Object.keys(target).length===3&&releaseVersion(target.version)!=='unknown'&&commit(plan.active?.commit)&&isAbsolute(jobs),'invalid_job');
 const reverse=action==='rollback',side=reverse?'active':'target';
 requireMatch(action==='status'||confirmation===(reverse?plan.active:target).commit,'confirmation_required');
 await owned(jobs,true);
 const dir=join(jobs,operationId),record=join(dir,'job.json'),lock=join(dir,'.running');
 const binding=sha256(JSON.stringify(plan));
 if(action==='run'||action==='stage')await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 await owned(dir,true);
 const read=async()=>{
  const state=await readPlan(record);
  requireMatch(state.binding===binding&&state.operationId===operationId,'job_changed');
  return state;
 };
 const caller=run=>({...plan,active:run.descriptor.active,target:run.descriptor.target});
 // A Web action can complete against this staged combination without a
 // local CLI intent. Only an explicit not_found before dispatch permits work.
 const lookup=async run=>{
  if(!run.ready||run.rollback&&!run.intent||run.result?.status==='failed')return;
  const direction=run.intent??(run.result?.status==='succeeded'?'active':'target');
  const id=direction==='active'?rollbackId:operationId;
  const row=await ops.observe(caller(run),run.ready,direction);
  // A verified deployment can already have been superseded by its signed
  // Web rollback. Only the linked rollback at the current generation counts.
  if(direction==='target'&&row?.operationId===id&&row.status==='unknown'&&row.reason==='role_mismatch'){
   const back=await ops.observe(caller(run),run.ready,'active');
   if(back?.status==='succeeded'&&back.operationId===rollbackId&&back.originalOperationId===operationId)
    return {direction:'active',result:back};
  }
  if(row?.operationId===id&&row.status==='absent'&&!run.intent)return;
  const result=row?.operationId===id&&['unknown','failed','succeeded'].includes(row.status)?
   row:{operationId:id,status:'unknown',reason:'receipt_unavailable'};
  return {direction,result};
 };
 const applyResult=(run,result,direction)=>{
  const rollback=direction==='active',expected=rollback?plan.active:target;
  requireMatch(result?.operationId===(rollback?rollbackId:operationId)&&
   ['succeeded','failed','unknown'].includes(result.status),'unconfirmed_response');
  if(result.status==='succeeded')requireMatch(result.commit===expected.commit&&result.version===expected.version&&
    /^[a-f0-9]{64}$/.test(result.memberDigest),'readback_mismatch');
  run[rollback?'rollback':'result']=result;
  run.status=rollback&&result.status==='succeeded'?'rolled_back':result.status;
  if(result.status==='unknown')run.intent=direction;
  else {delete run.intent;delete run.reason;}
 };
 if(action==='status'){
  const run=await read();
  const observed=await lookup(run);
  if(!observed)return view(run);
  applyResult(run,observed.result,observed.direction);
  return {...view(run),observation:observed.result};
 }
 // Never unlink the authority inode. The kernel releases this descriptor
 // on normal exit, SIGKILL and reboot. job.json outlives the lock owner.
 const owner=acquireFileLease(lock,'exclusive');
 requireMatch(owner,'job_locked');
 try{
  let run=await read().catch(e=>{if(e.code!=='ENOENT'||reverse)throw e;});
  run??={binding,operationId,scope,source:identity(target),stage:'freeze',status:'pending',events:[],failures:[]};
  const save=async()=>{
   owner.assertHeld();
   await publish(dir,'job.json',JSON.stringify(run)+'\n');
   await publish(dir,'deployment.md',report(run));
  };
  const phase=async(stage,work)=>{
   const from=Date.now();
   run.stage=stage;
   await save();
   let status='failed';
   try{
    const result=await work();
    status='completed';
    return result;
   }finally{run.events.push({stage,from,to:Date.now(),status});}
  };
  const acceptResult=async(result,direction)=>{
   const rollback=direction==='active';
   applyResult(run,result,direction);
   if(!rollback&&result.status==='succeeded')run.deploymentWallMs=releaseTime(run.events).wallMs;
   if(result.status==='failed'){
    run.reason=/^[a-z_]{1,64}$/.test(result.reason)?result.reason:'activation_failed';
    run.failures.push({stage:run.stage,reason:run.reason,at:Date.now()});
   }
   await save();
   return view(run);
  };
  try{
   if(run.ready&&(run.intent||action!=='stage')){
    const from=Date.now();
    const observed=await lookup(run);
    if(observed){
     const {direction,result}=observed;
     // A lookup failure before any evidence of admission is not an intent.
     if(!run.intent&&result.status==='unknown'&&result.reason==='receipt_unavailable')
      return {...view(run),status:'BLOCKED',reason:result.reason};
     run.stage=direction==='active'?'rollback':'health';
     run.events.push({stage:run.stage,from,to:Date.now(),status:'completed'});
     return await acceptResult(result,direction);
    }
   }
   if(run.rollback||!reverse&&run.result)return view(run);
   if(reverse)requireMatch(run.result?.status==='succeeded'&&run.ready,'no_verified_publication');
   if(!run.prepared){
    // A legacy boolean intent has no proof that the runner did not start.
    requireMatch(!run.preparing||run.preparing.operationId===operationId,'inspect_original_runner');
    if(!run.events.length&&plan.frozenAt!==undefined){
     requireMatch(Number.isSafeInteger(plan.frozenAt)&&plan.frozenAt>=0&&Number.isSafeInteger(plan.reviewedAt)&&
      plan.frozenAt<=plan.reviewedAt&&plan.reviewedAt<=Date.now(),'invalid_approval_time');
     run.events.push({stage:'freeze',from:plan.frozenAt,to:plan.frozenAt,status:'completed'},
      {stage:'review',from:plan.frozenAt,to:plan.reviewedAt,status:'completed'});
    }
    await phase('review',async()=>{
     requireMatch(await fileDigest(plan.reviewFile)===plan.reviewSha256&&
      (await readFile(plan.reviewFile,'utf8')).includes(target.commit),'review_binding');
    });
    run.stage='preflight';
    const approval=await guardAcceptance(plan,async frozen=>{
     if(run.preparing)requireMatch(run.frozen?.fingerprint===frozen.fingerprint&&
      run.frozen?.main===frozen.main,'baseline_changed');
     run.frozen=frozen;
     if(ops.profile)run.risk=await ops.profile(plan,frozen);
     run.stage='prepare';
     await save();
     if(run.preparing)return ops.recover(plan,frozen,run.preparing);
     return ops.prepare(plan,frozen,{
      local:run.localPreparation,
      unstarted:async()=>{delete run.preparing;run.localPreparation=true;await save();},
      begin:async()=>{run.localPreparation=true;await save();},
      beforeDispatch:async mark=>{
       run.preparing=mark;
       delete run.localPreparation;
       await save();
      }
     });
    },ops.closeout);
    run.events.push(...approval.timing.events);
    if(approval.status!=='ACCEPTED')run.stage=approval.failedStage;
    requireMatch(approval.status==='ACCEPTED',approval.reason);
    const {result}=approval;
    run.uploadedBytes=result.uploadedBytes;
    run.reusedBytes=result.reusedBytes;
    run.prepared=result;
    delete run.preparing;
    delete run.localPreparation;
    await save();
   }
   if(!run.descriptor){
    requireMatch(!run.probing||run.probing.operationId===operationId,'inspect_original_probe');
    const {expectedCombination,...descriptor}=await phase('verification',()=>ops.combine(plan,run.prepared,run.frozen,{
     local:run.localProbe,dispatched:run.probing,
     begin:async()=>{run.localProbe=true;await save();},
     beforeDispatch:async program=>{run.probing=program?{operationId,program}:true;await save();},
     unstarted:async()=>{delete run.probing;await save();}
    }));
    run.expectedCombination=expectedCombination;
    run.descriptor=descriptor;
    delete run.probing;
    delete run.localProbe;
    await save();
   }
   if(!run.verified){
    run.verified=await phase('qualification',async()=>{
     const verified=await ops.closeout(run.descriptor,'verify');
     requireMatch(verified?.status==='VERIFIED'&&verified.commit===target.commit&&
      verified.version===target.version&&verified.combinationSha256===run.expectedCombination&&[verified.combinationSha256,verified.recordSha256].every(value=>
       typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)),'qualification_failed');
     return verified;
    });
    await save();
   }
   const descriptor={...run.descriptor,verified:run.verified};
   if(!run.ready){
    if(!run.promoting){
     await phase('preflight',()=>ops.closeout({...plan,frozen:run.frozen},'before-push'));
     run.promoting=true;
     await save();
     if(run.frozen.main!==target.commit)await phase('push',()=>ops.push(plan));
    }
    requireMatch(await ops.head(plan)===target.commit,'promotion_unconfirmed');
    if(ops.waitCI)await phase('ci',()=>ops.waitCI(plan));
    run.ready=await phase('seal',async()=>{
     const ready=await ops.closeout(descriptor,'seal');
     requireMatch(ready.status==='READY'&&ready.commit===target.commit&&
      ready.combinationSha256===run.verified.combinationSha256,'seal_changed');
     return ready;
    });
    await save();
   }
   const current=await phase('seal',()=>ops.closeout(descriptor,'status'));
   requireMatch(current.status==='READY'&&current.commit===target.commit&&
    current.combinationSha256===run.ready.combinationSha256&&current.recordSha256===run.ready.recordSha256,'seal_changed');
   if(!reverse){
    // Private CI output only. The site's existing installer owns policy.
    const registration=JSON.stringify({scope,operationId,commit:target.commit,key:plan.key,
     recordSha256:current.recordSha256,plan:run.descriptor,
     releasePlans:['target','active'].map(direction=>({role:'web',key:plan.key,side:direction,
      combinationSha256:current.combinationSha256}))})+'\n';
    await publish(dir,'registration.json',registration);
    run.registrationSha256=sha256(registration);
    if(action==='stage'){
     run.stage='registration';
     run.status='staged';
     delete run.reason;
     await save();
     return view(run);
    }
   }
   if(!reverse)await phase('preflight',()=>ops.closeout({...plan,frozen:run.frozen},'before-switch'));
   const result=await phase(reverse?'rollback':'health',async()=>{
    const reply=await ops.activate(caller(run),current,side,async()=>{
     requireMatch(!run.intent,'existing_intent');
     run.intent=side;
     run.status='unknown';
     await save();
    });
    requireMatch(run.intent===side||reply?.observed===true,reply?.reason??'site_not_admitted');
    return reply;
   });
   return await acceptResult(result,side);
  }catch(error){
   const reason=/^[a-z0-9_]{1,72}$/.test(error.releaseCode??'')?error.releaseCode:'unconfirmed_'+run.stage;
   run.reason=reason;run.status=run.intent?'unknown':'BLOCKED';
   run.failures.push({stage:run.stage,reason,at:Date.now()});
   await save();
   return view(run);
  }
 }finally{owner.release();}
}

export function compareReleases(rows){
 requireMatch(rows.length===3&&new Set(rows.map(r=>r.operationId)).size===3&&
  new Set(rows.map(r=>r.source.commit)).size===3,'distinct_jobs_required');
 requireMatch(rows.every(r=>r.scope===rows[0].scope&&r.clockStart===rows[0].clockStart&&r.result?.status==='succeeded'&&
  Number.isSafeInteger(r.deploymentWallMs)&&r.deploymentWallMs>=0),'missing_readback');
 requireMatch(new Set(rows.map(r=>r.qualified)).size===3&&rows.every(r=>
  uuid(r.operationId)&&commit(r.source.commit)&&r.operationId===r.result.operationId&&
  r.source.commit===r.result.commit&&r.source.version===r.result.version&&
  /^[a-f0-9]{64}$/.test(r.qualified)&&/^[a-f0-9]{64}$/.test(r.result.memberDigest)),'readback_mismatch');
 const jobs=rows.map(row=>({operationId:row.operationId,commit:row.source.commit,risk:row.risk,
  deploymentWallMs:row.deploymentWallMs,uploadedBytes:row.uploadedBytes,reusedBytes:row.reusedBytes,
  reusedSteps:row.progress?.reused??[],phases:row.timing.phases,
  overTargetMs:Math.max(0,row.deploymentWallMs-900000)}));
 return {scope:rows[0].scope,jobs,savedMs:jobs[1].deploymentWallMs-jobs[2].deploymentWallMs,
  goalMs:900000,formalSLA:false};
}

// Recovery can settle an earlier intent without performing the action the
// caller just requested. CI must never treat that as a new action's success.
export function pipelineSucceeded(action,plan,state){
 if(state.operationId!==plan.operationId)return false;
 if(action==='stage')return state.status==='staged'&&/^[a-f0-9]{64}$/.test(state.registrationSha256);
 if(action==='status')return ['succeeded','rolled_back'].includes(state.status);
 const reverse=action==='rollback';
 const result=reverse?state.rollback:state.result;
 const expected=reverse?plan.active:plan.target;
 return (reverse||action==='run')&&state.status===(reverse?'rolled_back':'succeeded')&&
  result?.status==='succeeded'&&result.operationId===(reverse?plan.rollbackId:plan.operationId)&&
  result.commit===expected.commit&&result.version===expected.version;
}
