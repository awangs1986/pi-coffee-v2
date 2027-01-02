#!/usr/bin/env node
import {resolve} from 'node:path';
import {compareReleases,releasePipeline,readPlan,pipelineSucceeded} from './lib/release-pipeline.mjs';
process.umask(0o077);
try{
 const [action,...args]=process.argv.slice(2);
 const load=file=>readPlan(resolve(file));
 let result;
 if(action==='compare'&&args.length===3){
  const jobs=await Promise.all(args.map(async file=>releasePipeline(await load(file),'status')));
  result=compareReleases(jobs);
 }else{
  if(!(action==='status'&&args.length===1||
    ['run','stage','rollback'].includes(action)&&args.length===3&&args[1]==='--confirm'))
   throw Object.assign(Error(),{releaseCode:'usage'});
  const plan=await load(args[0]);
  result=await releasePipeline(plan,action,args[2]);
  if(!pipelineSucceeded(action,plan,result))process.exitCode=1;
 }
 console.log(JSON.stringify(result));
}catch(error){
 console.error(JSON.stringify({status:'BLOCKED',reason:error.releaseCode??'invalid_or_missing_evidence'}));
 process.exitCode=1;
}
