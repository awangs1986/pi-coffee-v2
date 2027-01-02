#!/usr/bin/env node
// Trusted local verification plans. Commands execute as argv, never through a shell.
import {readFile,mkdir,writeFile,rename} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {lowRiskPlan,reviewedVerification} from './lib/verification-risk.mjs';
import {processObservation,observedVerification} from './lib/process-observation.mjs';
import {optionalArtifacts,dependencyArtifacts,sha256} from './lib/artifacts.mjs';
import {sourceIdentity} from './lib/source-identity.mjs';
import {chooseStep,checkReuse,runnerOriginal} from './lib/verification-reuse.mjs';
import {acceptanceProgress} from './lib/verification-progress.mjs';
const args=process.argv.slice(2),take=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
async function save(file,value){await mkdir(dirname(file),{recursive:true,mode:0o700});const tmp=file+'.'+randomUUID();await writeFile(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});await rename(tmp,file);}
let activeChild,interruption,forceTimer,result,receipt,progress,started=false;
const signalChild=signal=>{if(activeChild?.pid)try{process.kill(process.platform==='win32'?activeChild.pid:-activeChild.pid,signal);}catch{}};
const interrupt=signal=>{if(interruption)return;interruption=signal;signalChild(signal);forceTimer=setTimeout(()=>signalChild('SIGKILL'),5000);forceTimer.unref();};
process.on('SIGINT',interrupt);process.on('SIGTERM',interrupt);
try {
 if(args.includes('--status')){const value=await observedVerification(JSON.parse(await readFile(resolve(take('--receipt')||'.coffee-verification/receipt.json'),'utf8')));console.log(JSON.stringify({status:value.status,commit:value.commit,activeStep:value.activeStep,startedAt:value.startedAt,updatedAt:value.updatedAt,finishedAt:value.finishedAt,reason:value.reason}));process.exit(0);}
 const repo=resolve(take('--repo')||'.'),receiptPath=resolve(take('--receipt')||'.coffee-verification/receipt.json');receipt=receiptPath;
 const releaseReview=take('--release-review');
 if(args.includes('--release-review')&&(!releaseReview||!take('--require-review')||!take('--acceptance-log')||
   args.includes('--risk')||args.includes('--plan')))throw Error('Invalid release review');
 const evidence=releaseReview&&await readFile(resolve(releaseReview));
 const selected=evidence&&await reviewedVerification(repo,evidence);
 const risk=selected?.risk||take('--risk')||'complete',baseCommit=take('--base');if(!selected&&!['complete','low'].includes(risk)||risk==='low'&&take('--plan'))throw Error('Invalid verification risk profile');
 const raw=selected?.raw??(risk==='low'?JSON.stringify(await lowRiskPlan(repo,baseCommit)):await readFile(resolve(take('--plan')||'scripts/verification-plan.json'),'utf8')),plan=JSON.parse(raw);
 if(!Array.isArray(plan.steps)||!plan.steps.length||plan.steps.length>16)throw Error('Invalid verification plan');
 for(const step of plan.steps)if(!/^[a-z][a-z0-9-]{0,63}$/.test(step.name)||!Array.isArray(step.argv)||!step.argv.length||step.argv.some(v=>typeof v!=='string'||v.includes('\0')))throw Error('Invalid verification command');
 const identity=await sourceIdentity(repo);result={version:1,...identity,risk,...(risk==='low'?{baseCommit}:{}),planSha256:createHash('sha256').update(raw).digest('hex'),node:process.version,status:'running',steps:[]};
 const reviewFile=take('--require-review');
 if(reviewFile){const reviewBytes=await readFile(resolve(reviewFile)),review=JSON.parse(reviewBytes);if(evidence&&review.evidenceSha256!==sha256(evidence)||review.status!=='passed'||review.sourceFingerprint!==identity.sourceFingerprint)throw Error('Review does not match current source');result.reviewSha256=sha256(reviewBytes);}
 const log=take('--acceptance-log'),archive=take('--resume');
 if(args.includes('--resume')&&(!archive||!log)||args.includes('--acceptance-log')&&(!log||args.includes('--reuse')))
  throw Error('Invalid verification log');
 let cached;try{cached=JSON.parse(await readFile(receipt,'utf8'));}catch(e){if(log&&e.code!=='ENOENT')throw e;}
 if(args.includes('--reuse')&&cached?.status==='passed'&&cached.commit===identity.commit&&cached.sourceFingerprint===identity.sourceFingerprint&&cached.planSha256===result.planSha256&&cached.node===process.version&&(!reviewFile||cached.reviewSha256===result.reviewSha256)&&JSON.stringify(cached.artifacts)===JSON.stringify(await optionalArtifacts(resolve(repo,'dist')))&&JSON.stringify(cached.dependencies)===JSON.stringify(await dependencyArtifacts(resolve(repo,'node_modules')))&&cached.steps?.length===plan.steps.length&&cached.steps.every((step,i)=>step.name===plan.steps[i].name&&step.exitCode===0)){console.log('VERIFY reused '+identity.tree);process.exit(0);}
 if(cached?.status==='running'&&(await observedVerification(cached)).status!=='interrupted')throw Error('Verification already running or unobservable');
 if(log){
  if(!!archive!==!!cached)throw Error('Explicit retry required');
  progress=await acceptanceProgress({file:resolve(log),archive:archive&&resolve(archive),repo,reviewFile,receipt,plan,result});
 }else if(cached)await save(receipt+'.previous.json',cached);
 Object.assign(result,{runId:randomUUID(),owner:await processObservation(),startedAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
 await save(receipt,result);started=true;
 for(const step of plan.steps.slice(result.steps.length)){
  if(interruption)break;
  result.activeStep=step.name;result.updatedAt=new Date().toISOString();await save(receipt,result);
  const choice=progress?await chooseStep(repo,plan,result,step):{};
  if(progress)await progress.output.writeFile('VERIFY '+step.name+'\n');
  else console.log('VERIFY '+step.name);
  const argv=step.argv.map(value=>value==='$NODE'?process.execPath:value);
  const stdio=progress?['inherit',progress.output.fd,progress.output.fd]:'inherit';
  if(choice.mode)await progress.output.writeFile('DECISION '+sha256(JSON.stringify(choice))+'\n');
  if(choice.mode==='reused')await progress.output.writeFile('REUSE '+choice.source.receiptSha256+'\n');
  const exitCode=choice.mode==='reused'?0:await new Promise(resolve=>{const child=spawn(argv[0],argv.slice(1),{cwd:repo,stdio,shell:false,detached:process.platform!=='win32'});activeChild=child;if(interruption)signalChild(interruption);child.once('error',()=>resolve(1));child.once('close',code=>{signalChild('SIGKILL');activeChild=undefined;resolve(code??1);});});
  result.steps.push({name:step.name,exitCode});result.updatedAt=new Date().toISOString();
  if(!exitCode)await progress?.passed(choice);
  if(interruption)break;
  await save(receipt,result);
  if(exitCode){result.status='failed';process.exitCode=exitCode;break;}
 }
 if(interruption){result.status='interrupted';result.signal=interruption;process.exitCode=interruption==='SIGINT'?130:143;}
 if(result.status==='running'){if((await sourceIdentity(repo)).sourceFingerprint!==identity.sourceFingerprint)throw Error('Source changed during verification');result.status='passed';result.artifacts=await optionalArtifacts(resolve(repo,'dist'));result.dependencies=await dependencyArtifacts(resolve(repo,'node_modules'));}
 if(interruption){result.status='interrupted';result.signal=interruption;process.exitCode=interruption==='SIGINT'?130:143;}
 result.finishedAt=new Date().toISOString();result.updatedAt=result.finishedAt;delete result.activeStep;
 if(progress&&result.status==='passed')await checkReuse(plan,result,()=>runnerOriginal(process.env.COFFEE_REUSE_FROM));
 await progress?.finish();
 await save(receipt,result);
} catch (e){if(started){result.status=interruption?'interrupted':'failed';result.reason='verification_incomplete';result.finishedAt=new Date().toISOString();await save(receipt,result);}console.error('Verification failed: '+(e.verificationField??e.releaseCode??'invalid plan, source or receipt')+'.');process.exitCode=1;}
finally{clearTimeout(forceTimer);signalChild('SIGKILL');await progress?.output.close();process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt);}
