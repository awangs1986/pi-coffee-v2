#!/usr/bin/env node
// Read-only identity reconciliation. This report never grants publication or activation.
import {releaseVersion} from './lib/release-version.mjs';
import {fileDigest} from './lib/release-candidate.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,readlink} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {processObservation,observedVerification} from './lib/process-observation.mjs';
const exec=promisify(execFile),args=process.argv.slice(2),take=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
const commit=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value)?value:'unknown';
const read=async path=>JSON.parse(await readFile(path,'utf8'));
try{
 const repo=resolve(take('--repo')||'.'),config=await read(resolve(take('--config')));
 const git=async(...argv)=>(await exec('git',argv,{cwd:repo,timeout:15000,maxBuffer:1024*1024})).stdout.trim();
 const source={commit:commit(await git('rev-parse','HEAD')),version:(await readFile(join(repo,'VERSION'),'utf8')).trim(),clean:!(await git('status','--porcelain'))};
 const remotes={};for(const name of ['origin','gitea']){try{remotes[name]=commit((await git('ls-remote',name,'refs/heads/main')).split(/\s/)[0]);}catch{remotes[name]='unknown';}}
 const observe=async unit=>{
  if(typeof unit!=='string'||!/^[a-zA-Z0-9_.@-]+\.service$/.test(unit))throw Error('Explicit unit required');
  try{
   const {stdout}=await exec('systemctl',[...(config.userUnit?['--user']:[]),'show',unit,'-p','ActiveState','-p','MainPID','-p','WorkingDirectory'],{timeout:10000});
   const properties=Object.fromEntries(stdout.trim().split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
   const pid=Number(properties.MainPID),before=await processObservation(pid);
   if(properties.ActiveState!=='active'||!before)throw Error('No active process');
   // Loaded unit configuration can describe a future restart. Observe the actual process.
   const directory=await readlink(`/proc/${pid}/cwd`),value=await read(join(directory,'release.json'));
   if(JSON.stringify(await processObservation(pid))!==JSON.stringify(before))throw Error('Process changed during observation');
   return {commit:commit(value.sourceCommit),version:value.version,active:true,directory};
  }catch{return {commit:'unknown',active:false};}
 };
 const webObserved=await observe(config.webUnit??config.unit),hostObserved=await observe(config.hostUnit);
 let frontend={commit:'unknown'};try{const value=await read(join(webObserved.directory,'dist/public/release-manifest.json'));frontend={commit:commit(value.sourceCommit),version:value.version};}catch{}
 const unit=config.schedulerUnit?await observe(config.schedulerUnit):undefined;
 let scheduler=unit&&{active:unit.active,commit:unit.commit,version:unit.version};
 const checksum=async path=>path?fileDigest(path).catch(()=>'unknown'):'unknown';
 const configurationSha256=await checksum(config.configuration),externalSha256=await checksum(config.external);
 let control='unknown',members={};
 if(config.control==='managed'){
  // The process directory describes the resident, not its live routes.
  frontend={commit:'unknown'};
  try{
   const {supervisorCli}=await import('./lib/supervisor-client.mjs');
   const result=await supervisorCli(['status']);
   const live=await supervisorCli(['releases']);
   const roles=live.observation?.roles;
   const known=role=>commit(role?.commit)!=='unknown'&&releaseVersion(role.version)!=='unknown'&&
    Number.isSafeInteger(role.generation)&&role.generation>=0;
   const readRole=role=>{
    if(!known(role))throw Error('missing_live_member');
    return {commit:role.commit,version:role.version,generation:role.generation,active:true};
   };
   const healthy=(name,seen)=>seen.active&&result.actualRoles?.[name]?.healthy===true&&
    result.actualRoles[name].commit===seen.commit;
   if(result.ok&&result.control==='managed'&&!result.readOnly&&!result.busy&&live.ok&&
      live.observation?.blocked===false&&healthy('host',hostObserved)&&healthy('web',webObserved)){
    const observed={hostBusiness:readRole(roles.host),webBusiness:readRole(roles.web)};
    const browser=readRole(roles.browser);
    if(browser.generation!==observed.webBusiness.generation)throw Error('mixed_web_generation');
    // Releases projects an empty scheduler slot even on sites without one.
    // A registered scheduler is part of the freeze even if siteConfig omits it.
    const registered=result.actualRoles.scheduler,liveScheduler=roles.scheduler;
    const empty=!liveScheduler||liveScheduler.commit==='unknown'&&liveScheduler.version==='unknown'&&liveScheduler.generation===null;
    if(unit||registered||!empty){
     scheduler={active:false,commit:'unknown'};
     if(registered?.state==='active'&&known(liveScheduler)&&registered.commit===liveScheduler.commit&&
        registered.version===liveScheduler.version&&registered.generation===liveScheduler.generation&&
        (!unit||unit.active&&unit.commit===registered.commit&&unit.version===registered.version))
      scheduler=readRole(liveScheduler);
    }
    members=observed;
    frontend=browser;
    control='managed';
   }
  }catch{/* Never infer legacy ownership from an unavailable socket. */}
 }
 let verification={status:'unknown',commit:'unknown',matchesSource:false};try{const value=await observedVerification(await read(resolve(take('--verification')||join(repo,'.coffee-verification/receipt.json'))));verification={status:value.status,commit:commit(value.commit),matchesSource:value.commit===source.commit,...(value.reason?{reason:value.reason}:{})};}catch{}
 const {directory:_web,...web}=webObserved,{directory:_host,...host}=hostObserved;
 const aligned=(!scheduler||scheduler.active&&scheduler.commit===source.commit&&scheduler.version===source.version)&&
  Object.values(members).every(row=>row.commit===source.commit&&row.version===source.version)&&source.clean&&web.active&&host.active&&[remotes.origin,remotes.gitea,web.commit,host.commit,frontend.commit].every(id=>id===source.commit)&&[web.version,host.version,frontend.version].every(version=>version===source.version)&&verification.status==='passed'&&verification.matchesSource;
 console.log(JSON.stringify({observedAt:new Date().toISOString(),evidence:'identity-observation-only',aligned,source,remotes,web,host,frontend,...members,verification,control,configurationSha256,externalSha256,
  scheduler}));
}catch{console.error('Release audit unavailable; inspect repository and explicit unit configuration.');process.exitCode=1;}
