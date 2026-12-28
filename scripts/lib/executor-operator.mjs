import {join} from 'node:path';
import {freemem} from 'node:os';
import {statfs} from 'node:fs/promises';
import {normalizeUsername} from '../../dist/src/shared/identity.js';
import {durableJson,exists,privateDir,readJson} from '../../dist/src/host/restore-files.js';
import {sha256} from './artifacts.mjs';

const requireTrue=value=>{if(!value)throw Error('Invalid executor operation');};
const name=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value);
const exact=(input,...keys)=>requireTrue(Object.keys(input).length===keys.length&&keys.every(key=>Object.hasOwn(input,key)));
const identity=target=>sha256(JSON.stringify([target.user??null,target.taskId,target.engine,target.expectedNativeId,target.expectedOwnerEpoch]));

// No caller-supplied executable, credential or writer proof crosses this
// boundary. A crash between writing intent and observing completion is
// deliberately not retried. The Host owns the authoritative transfer record.
export function executorOperator({root,host,control,assertHeld,resolve}){
 const dir=join(root,'executor-operations'),jobs=new Map();
 const observe=async(key,path,row,cancel=false)=>{
  if(row.result)return row.result;
  const job=jobs.get(key);
  if(!job)return {status:'unknown'};
  if(cancel)job.cancel();
  const {status,engine,candidateVersion,version,reason}=job.observe();
  const observed=await job.activity?.(status);
  const result={status,engine,candidateVersion,...(version?{version}:{}),...(reason?{reason}:{}),...observed};
  if(status!=='draining'){
   assertHeld();
   await durableJson(path,{...row,result});
   jobs.delete(key);
  }
  return result;
 };
 const scope=({taskId,user})=>{
  requireTrue((user===null||typeof user==='string'&&normalizeUsername(user)===user)&&
    typeof taskId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(taskId));
 };
 const current=async({taskId,user})=>{
  scope({taskId,user});
  const target=await host.executorIdentity(user??undefined,taskId);
  requireTrue(target?.taskId===taskId&&(target.user??null)===user&&target.expectedNativeId&&target.expectedOwnerEpoch);
  return target;
 };
 return async (input,guard)=>{
  assertHeld();
  const {action,operationId,plan,profile,expectedGeneration,owner,user,taskId}=input;
  if(action==='executor-identity'){
   exact(input,'action','user','taskId');
   const target=await current(input);
   return {engine:target.engine,owner:identity(target)};
  }
  if(action==='executor-preflight'){
   exact(input,'action','user','taskId','owner');
   const target=await current(input);
   requireTrue(identity(target)===owner&&['pi','codex'].includes(target.engine));
   const result=await host.handoffTask(target);
   assertHeld();
   requireTrue(identity(await current(input))===owner);
   const reason=typeof result.reason==='string'&&/^[a-z_]{1,64}$/.test(result.reason)?result.reason:undefined;
   return {engine:target.engine,status:result.status==='ready'?'ready':'blocked',...(reason?{reason}:{})};
  }
  const restore=action==='restore-executor',profiles=action==='executor-profiles';
  if(!restore&&!profiles)requireTrue(name(operationId));
  return control.lock(async lock=>{
   const held=()=>{lock.assertHeld();assertHeld();};
   held();
   const artifact=async()=>{
    requireTrue(name(plan)&&name(profile)&&Number.isSafeInteger(expectedGeneration)&&expectedGeneration>=1);
    const state=await control.status();
    requireTrue(state.status==='active'&&!state.pending&&state.generation===expectedGeneration);
    const record=await resolve(plan,profile);
    requireTrue(record.combination===state.combination&&(record.commit===state.commit||restore&&record.counterpart===state.commit));
    held();
    return record;
   };
   const pair=async()=>{
    requireTrue(name(input.fallback)&&input.fallback!==profile);
    const {release,combination,commit,counterpart,side}=await artifact();
    const former=await resolve(plan,input.fallback);
    held();
    requireTrue(side==='target'&&former.side==='active'&&former.combination===combination&&combination===input.expectedCombination&&
     former.commit===counterpart&&former.counterpart===commit&&commit!==counterpart&&former.release.engine===release.engine&&
     release.engine===input.engine&&former.release.version!==release.version);
    const digest=sha256(JSON.stringify([commit,counterpart,combination,release,former.release]));
    return {release,combination,commit,counterpart,digest,fallback:former.release};
   };
   if(profiles){
    exact(input,'action','engine','plan','profile','fallback','expectedGeneration','expectedCombination');
    const {release,commit,counterpart,digest}=await pair();
    return {engine:release.engine,version:release.version,commit,counterpart,digest};
   }
   if(restore){
    exact(input,'action','user','taskId','plan','profile','expectedGeneration');
    scope(input);
    const {release}=await artifact();
    requireTrue(await host.restoreExecutorRelease(user??undefined,taskId,release)===true);
    return {status:'restored',engine:release.engine,version:release.version};
   }
   await privateDir(dir,true);
   const key=sha256(operationId),path=join(dir,key+'.json');
   const prior=await exists(path)?await readJson(path):undefined;
   if(action==='executor-result'||action==='cancel-drain'){
    exact(input,'action','operationId');
    return prior?observe(key,path,prior,action==='cancel-drain'):{status:'not_found'};
   }
   const rolling=action==='roll-executor',withFallback=Object.hasOwn(input,'fallback');
   exact(input,'action','user','taskId','operationId','plan','profile','expectedGeneration','owner',...(withFallback?['fallback']:[]),
    ...(rolling?['expectedCombination','deadline','engine','expectedProfiles']:[]));
   if(withFallback)requireTrue(name(input.fallback)&&input.fallback!==profile);
   requireTrue((action==='drain-executor'||rolling)&&name(plan)&&name(profile)&&Number.isSafeInteger(expectedGeneration)&&
    expectedGeneration>=1&&typeof owner==='string'&&/^[a-f0-9]{64}$/.test(owner));
   const hash=sha256(JSON.stringify([operationId,plan,profile,owner,expectedGeneration,user,taskId,...(withFallback?[input.fallback]:[]),
    ...(rolling?[action,input.expectedCombination,input.expectedProfiles,input.deadline,input.engine]:[])]));
   if(prior){
    requireTrue(prior.hash===hash);
    return observe(key,path,prior);
   }
   const target=await current(input);
   requireTrue(identity(target)===owner);
   const selected=rolling?await pair():await artifact();
   const {release,combination,commit,counterpart}=selected;
   requireTrue(target.engine===release.engine);
   let fallback=selected.fallback;
   if(rolling)requireTrue(selected.digest===input.expectedProfiles);
   else if(withFallback){
    const former=await resolve(plan,input.fallback);
    requireTrue(former.combination===combination&&former.commit===counterpart&&former.commit!==commit&&
     former.release.engine===release.engine);
    fallback=former.release;
   }
   held();
   let install;
   const authorize=async()=>{
    assertHeld();
    if(!guard||!await guard()||Date.now()>=input.deadline)return false;
    const now=await control.status();
    return now.status==='active'&&!now.pending&&now.generation===expectedGeneration&&
     now.combination===combination&&now.commit===commit;
   };
   if(rolling){
    requireTrue(fallback&&input.engine===release.engine&&input.expectedCombination===combination&&
     Number.isSafeInteger(input.deadline)&&await authorize());
    const activity=await host.executorActivity(target.user,release);
    const space=await statfs(root);
    requireTrue(activity.previous<256&&(activity.generations<2||activity.admitting)&&
     freemem()>=64*1024*1024&&space.bavail*space.bsize>=64*1024*1024);
    install=await host.prepareExecutorAdmission(target.user,release,{target,fallback});
    requireTrue(await authorize()&&identity(await current(input))===owner);
    held();
   }
   const row={hash,combination,commit,cli:release.cli.sha256,...(fallback?{previous:fallback.cli.sha256}:{})};
   await durableJson(path,row);
   held();
   if(rolling)requireTrue(await authorize());
   const job=await host.drainRelease(target,release,rolling?{fallback,authorize,deadline:input.deadline}:fallback?{fallback}:undefined);
   if(rolling){
    try{
     held();
     install();
    }catch(error){job.cancel();throw error;}
    job.activity=async status=>{
     const activity=await host.executorActivity(target.user,release,target.taskId);
     if(status==='retired'){
      const after=await current(input);
      requireTrue(after.engine===target.engine&&after.expectedNativeId===target.expectedNativeId&&identity(after)!==owner&&
       activity.admitting&&activity.current>0&&activity.selectedTask===true);
     }
     const space=await statfs(root);
     return {...activity,profiles:selected.digest,freeMemory:freemem(),freeDisk:space.bavail*space.bsize};
    };
   }
   jobs.set(key,job);
   return observe(key,path,row);
  });
 };
}
