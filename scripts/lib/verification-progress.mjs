import {lstat,mkdir,open,readFile,rename,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {artifacts,dependencyArtifacts,sha256} from './artifacts.mjs';
import {observedVerification} from './process-observation.mjs';
import {sourceIdentity} from './source-identity.mjs';
import {scoped} from './verification-risk.mjs';
import {remoteRuns} from './remote-p0.mjs';

const hash=value=>sha256(JSON.stringify(value));
function check(ok,field){
 if(!ok)throw Object.assign(Error('Cannot resume verification'),{verificationField:field});
}
async function regular(file){
 const info=await lstat(file);
 check(info.isFile()&&info.nlink===1,'original_file');
 return readFile(file);
}
async function inventory(repo){
 const dir=join(repo,'dist');
 check((await lstat(dir)).isDirectory(),'artifacts');
 return {artifacts:hash(await artifacts(dir)),dependencies:hash(await dependencyArtifacts(join(repo,'node_modules')))};
}
async function runtimeDigest(remote){
 const binary=createHash('sha256');
 for await(const chunk of createReadStream(process.execPath))binary.update(chunk);
 return hash([process.platform,process.arch,process.version,binary.digest('hex'),remote]);
}

// These boundaries come from the supervising process, never a grep of
// untrusted child output. Every successful step owns a contiguous byte range.
export function verifyStepLogs(receipt,log){
 check(Array.isArray(receipt.stepLogs)&&receipt.stepLogs.length===receipt.steps.length,'step_logs');
 let offset=0;
 for(const [index,step] of receipt.steps.entries()){
  const row=receipt.stepLogs[index];
  check(row.name===step.name&&step.exitCode===0&&row.start===offset&&
   Number.isSafeInteger(row.end)&&row.end>offset&&row.end<=log.length,'step_boundary');
  const bytes=log.subarray(offset,row.end);
  check(sha256(bytes)===row.sha256&&bytes.toString().startsWith('VERIFY '+step.name+'\n'),'step_log');
  let payload=bytes.toString().slice(('VERIFY '+step.name+'\n').length);
  if(scoped(receipt.risk)||row.mode){
   const choice=Object.fromEntries(Object.entries(row).filter(([key])=>!['name','start','end','sha256'].includes(key)));
   const marker='DECISION '+hash(choice)+'\n';
   check(payload.startsWith(marker),'decision_digest');
   payload=payload.slice(marker.length);
   if(row.mode==='executed')check(!row.source&&['candidate_specific','different_baseline','no_previous_source','no_direct_execution',
    'environment_changed','dependencies_changed','scope_changed'].includes(row.reason),'invalid_execution');
   else check(row.mode==='reused'&&row.reason==='identical_inputs','invalid_reuse');
  }

  if(row.mode==='reused')check(row.name==='goalplus-workspace'&&payload==='REUSE '+row.source?.receiptSha256+'\n','reused_step');
  else check(!payload.startsWith('REUSE '),'missing_reuse_reference');
  offset=row.end;
 }
 check(offset===log.length,'trailing_step_bytes');
}

// Re-open every cited original when resuming, archiving and qualifying.
// No path outside the protected previous/ directory can enter the chain.
const directory=name=>typeof name==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(name);
export async function verifyOriginals(current,full,read){
 const seen=new Set();
 while(current.resumedFrom){
  const link=current.resumedFrom;
  check(directory(link.directory)&&!seen.has(link.directory),'archive');
  seen.add(link.directory);
  const [raw,log,review]=await Promise.all(['verified.json','full.log','review.json'].map(name=>read(link.directory+'/'+name)));
  check(sha256(raw)===link.receiptSha256&&sha256(log)===link.logSha256&&sha256(review)===current.reviewSha256,'originals');
  const prior=JSON.parse(raw),count=prior.checkpoint?.count??0;
  const {resumeSeal,...record}=prior;
  check(resumeSeal===hash(record)&&['failed','interrupted'].includes(prior.status)&&!prior.activeStep&&!prior.reason&&
   prior.fullLogSha256===link.logSha256&&['commit','tree','sourceFingerprint','risk','reviewSha256','planSha256','node','runtime']
    .every(key=>prior[key]===current[key]),'original_identity');
  check(link.runId===prior.runId&&link.reusedSteps===count&&
   isDeepStrictEqual(current.steps.slice(0,count),prior.steps.slice(0,count))&&
   (!count||[full,log].every(bytes=>sha256(bytes.subarray(0,prior.checkpoint.bytes))===prior.checkpoint.logSha256)),'original_prefix');
  current=prior;
  full=log;
 }
}

// Only formal, reviewed Linux acceptance opts into this log. The runner
// holds its candidate lock throughout. Never infer a boundary from text
// printed by a child or treat an abandoned running receipt as a failure.
export async function acceptanceProgress({file,archive,repo,reviewFile,receipt,plan,result}){
 check(process.platform==='linux'&&reviewFile&&(result.risk==='complete'||scoped(result.risk)&&result.risk===plan.risk),'profile');
 const review=await regular(resolve(reviewFile));
 const approval=JSON.parse(review);
 check(sha256(review)===result.reviewSha256&&approval.commit===result.commit&&approval.tree===result.tree,'review');
 const remote=process.env.PI_COFFEE_REMOTE_P0==='1';
 const runtime=await runtimeDigest(remote);
 const requireRemote=remote&&result.risk==='complete';
 const identity={commit:result.commit,tree:result.tree,sourceFingerprint:result.sourceFingerprint};
 const inputs={...identity,version:result.version,risk:result.risk,planSha256:result.planSha256,
  node:result.node,reviewSha256:result.reviewSha256,runtime};
 const unchanged=async()=>{
  check(isDeepStrictEqual(await sourceIdentity(repo),identity),'source');
  check(sha256(await regular(resolve(reviewFile)))===result.reviewSha256,'review');
 };
 let prefix=Buffer.alloc(0),checkpoint;
 result.stepLogs=[];
 if(archive){
  const raw=await regular(receipt),prior=JSON.parse(raw);
  const {resumeSeal,...record}=prior;
  check(['failed','interrupted'].includes(prior.status)&&!prior.activeStep&&!prior.reason&&
   Date.parse(prior.startedAt)<=Date.parse(prior.finishedAt)&&Number.isSafeInteger(prior.owner?.pid)&&
   prior.owner.pid>0&&prior.owner.birth&&prior.owner.boot&&
   (await observedVerification({...prior,status:'running'})).status==='interrupted','prior_state');
  check(resumeSeal===hash(record)&&raw.toString()===JSON.stringify(prior,null,2)+'\n','receipt');
  for(const [key,value] of Object.entries(inputs))check(prior[key]===value,key);
  const log=await regular(file);
  check(sha256(log)===prior.fullLogSha256,'full_log');
  check(directory(basename(archive)),'archive');
  await verifyOriginals(prior,log,name=>regular(join(dirname(archive),name)));
  checkpoint=prior.checkpoint;
  const count=checkpoint?.count??0;
  check(Number.isSafeInteger(count)&&count>=0&&count<plan.steps.length&&Array.isArray(prior.steps),'prefix');
  const completed=plan.steps.slice(0,count).map(({name})=>({name,exitCode:0}));
  const last=prior.steps[count];
  check(isDeepStrictEqual(prior.steps.slice(0,count),completed)&&
   (prior.steps.length===count+1&&last?.name===plan.steps[count].name&&
    Number.isSafeInteger(last.exitCode)&&last.exitCode>0||
    prior.steps.length===count&&prior.status==='interrupted'&&['SIGTERM','SIGINT'].includes(prior.signal)),'prefix');
  if(count){
   check(Number.isSafeInteger(checkpoint.bytes)&&checkpoint.bytes>0&&checkpoint.bytes<=log.length,'log_boundary');
   prefix=log.subarray(0,checkpoint.bytes);
   check(sha256(prefix)===checkpoint.logSha256,'prefix_log');
   if(requireRemote)remoteRuns(prefix);
   result.stepLogs=prior.stepLogs;
   verifyStepLogs({steps:completed,stepLogs:result.stepLogs},prefix);
   const current=await inventory(repo);
   for(const key of ['artifacts','dependencies'])check(current[key]===checkpoint[key],key);
  }
  await unchanged();
  await mkdir(archive,{mode:0o700});
  for(const [name,bytes] of [['verified.json',raw],['review.json',review],['full.log',log]])
   await writeFile(join(archive,name),bytes,{mode:0o600,flag:'wx'});
  result.steps=completed;
  result.resumedFrom={directory:basename(archive),runId:prior.runId,receiptSha256:sha256(raw),logSha256:prior.fullLogSha256,reusedSteps:count};
 }
 result.runtime=runtime;
 const next=archive?file+'.'+randomUUID():file;
 const output=await open(next,'ax',0o600);
 try{
  if(archive){
   await output.writeFile(prefix);
   await output.sync();
   await rename(next,file);
  }
 }catch(e){await output.close();throw e;}
 return {
  output,
  async passed(choice={}){
   const log=await regular(file);
   const start=result.stepLogs.at(-1)?.end??0;
   result.stepLogs.push({name:result.steps.at(-1).name,...choice,start,end:log.length,sha256:sha256(log.subarray(start))});
   if(result.steps.length===plan.steps.length)return;
   await unchanged();
   if(checkpoint)check(sha256(log.subarray(0,checkpoint.bytes))===checkpoint.logSha256,'prefix_log');
   if(requireRemote)remoteRuns(log);
   checkpoint={count:result.steps.length,bytes:log.length,logSha256:sha256(log),...await inventory(repo)};
  },
  async finish(){
   await output.sync();
   const log=await regular(file);
   if(checkpoint)check(sha256(log.subarray(0,checkpoint.bytes))===checkpoint.logSha256,'prefix_log');
   result.fullLogSha256=sha256(log);
   if(result.status==='passed'){
    verifyStepLogs(result,log);
    await unchanged();
    if(checkpoint){
     check(hash(result.artifacts)===checkpoint.artifacts,'artifacts');
     check(hash(result.dependencies)===checkpoint.dependencies,'dependencies');
    }
    if(requireRemote)remoteRuns(log);
   }else{
    if(checkpoint)result.checkpoint=checkpoint;
    result.resumeSeal=hash(result);
   }
  }
 };
}
