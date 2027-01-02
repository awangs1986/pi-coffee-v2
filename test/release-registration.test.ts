import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {expect,it,onTestFinished,vi} from 'vitest';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {installRegistration} from '../scripts/lib/release-registration.mjs';

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'site-register-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const plans=join(root,'plans'),supervisor=join(root,'site.json'),file=join(root,'registration.json'),policy=join(root,'ci.json');
 await mkdir(plans,{mode:0o700});
 const prior=JSON.stringify({handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},
  operators:[{uid:70001,permissions:['status']}],agentUids:[70002],releasePlans:[]});
 const put=(name:string,bytes:string)=>writeFile(name,bytes,{mode:0o600});
 await put(supervisor,prior);
 const commit='a'.repeat(40),activeCommit='b'.repeat(40),key='web1',operationId=randomUUID();
 const archive=join(root,'archive'),records=join(root,'records'),combination=join(root,'proof'),forge='https://internal.example/team/PI-COFFEEV2';
 const paths={archive,records,combination,forge};
 const auth={key,operationId,commit,activeCommit,...paths,plans,supervisor,siteSha256:sha256(prior),
  expiresAt:Date.now()+60000,rollback:false};
 const view=(commit:string,version:string)=>({commit,version,parts:{ui:{kind:'browser',digest:sha256(commit)}}});
 const plan={...paths,repo:join(archive,commit,'source'),candidate:join(archive,commit,'candidate'),packages:join(archive,commit,'packages'),
  active:view(activeCommit,'2.1.3'),target:view(commit,'2.1.4')};
 const request={scope:'site',operationId,key,commit,recordSha256:sha256('ready'),plan,
  releasePlans:['target','active'].map(side=>({key,role:'web',side,combinationSha256:sha256('pair')}))};
 const setup=async()=>{await put(policy,JSON.stringify(auth));await put(file,JSON.stringify(request));};
 const run=(part:string,pin=sha256(JSON.stringify(request)))=>installRegistration(part,policy,file,pin);
 const read=async()=>JSON.parse(await readFile(supervisor,'utf8'));
 return {plans,supervisor,prior,request,auth,put,setup,run,read};
}

it('installs only the approved direction under an existing CI identity, preserving policy and originals',async()=>{
 const f=await fixture();
 await f.setup();
 for(let i=0;i<2;i++){
  await f.run('web');
  await f.run('supervisor');
 }
 const installed=JSON.parse(await readFile(join(f.plans,'web1.json'),'utf8'));
 expect(installed).toEqual(f.request.plan);
 const releasePlans=[{...f.request.releasePlans[0],expiresAt:f.auth.expiresAt}];
 expect(await f.read()).toEqual({...JSON.parse(f.prior),releasePlans});
 expect(await readFile(f.supervisor+'.before-'+f.auth.operationId,'utf8')).toBe(f.prior);
});

it('requires separate permission for rollback and refuses changed policy or plans without overwriting',async()=>{
 const f=await fixture();
 f.auth.rollback=true;
 await f.setup();
 await f.run('supervisor');
 expect((await f.read()).releasePlans.map((r:any)=>r.side)).toEqual(['target','active']);
 const file=join(f.plans,'web1.json');
 await f.put(file,'{}');
 await expect(f.run('web')).rejects.toThrow();
 expect(await readFile(file,'utf8')).toBe('{}');
 await f.put(f.supervisor,f.prior+' ');
 await expect(f.run('supervisor')).rejects.toThrow();
 expect(await readFile(f.supervisor,'utf8')).toBe(f.prior+' ');
});

it.each(['pin','scope','key','expiry','commit','path','role','mixed','extra','nested'])('rejects %s drift before writing either site file',async fault=>{
 const f=await fixture(),r=f.request;
 if(fault==='scope')r.scope='isolated';
 if(fault==='key')f.auth.key='other';
 if(fault==='expiry')f.auth.expiresAt=1;
 if(fault==='commit')f.auth.commit='e'.repeat(40);
 if(fault==='path')r.plan.repo='/arbitrary';
 if(fault==='role')r.releasePlans[0].role='host';
 if(fault==='mixed')r.releasePlans[1].combinationSha256=sha256('mixed');
 if(fault==='nested')Object.assign(r.plan.target.parts.ui,{privateNote:'unapproved'});
 if(fault==='extra')Object.assign(r.plan,{command:'forbidden'});
 await f.setup();
 for(const part of ['web','supervisor'])await expect(f.run(part,fault==='pin'?'f'.repeat(64):undefined)).rejects.toThrow();
 expect(await readdir(f.plans)).toEqual([]);
 expect(await readFile(f.supervisor,'utf8')).toBe(f.prior);
});

it('rechecks the installation window at Web publication',async()=>{
 const f=await fixture();
 await f.setup();
 const time=vi.spyOn(Date,'now').mockReturnValueOnce(f.auth.expiresAt-1).mockReturnValue(f.auth.expiresAt);
 try{await expect(f.run('web')).rejects.toThrow();}
 finally{time.mockRestore();}
 expect(await readdir(f.plans)).toEqual([]);
});

it('takes the staged job through both private CI installers and the original job without an extra dispatch',async()=>{
 const {releasePipeline}=await import('../scripts/lib/release-pipeline.mjs');
 const {execFile}=await import('node:child_process');
 const {promisify}=await import('node:util');
 const f=await fixture(),{request:r,auth}=f;
 const {plan:descriptor,recordSha256,operationId,commit,key}=r;
 const {active,forge}=descriptor;
 const root=join(f.plans,'..'),jobs=join(root,'jobs'),reviewFile=join(root,'review.md');
 await mkdir(jobs,{mode:0o700});
 const review='approved '+commit;
 await f.put(reviewFile,review);
 const target={commit,tree:'c'.repeat(40),version:descriptor.target.version};
 const plan={jobs,active,scope:'site',target,forge,operationId,rollbackId:randomUUID(),key,reviewFile,reviewSha256:sha256(review)};
 const expectedCombination=r.releasePlans[0].combinationSha256;
 const events:string[]=[];
 const ops={
  async closeout(_input:unknown,mode:string){
   if(mode==='preflight')return {candidate:target,main:active.commit,timing:{events:[]}};
   return {status:mode==='verify'?'VERIFIED':'READY',...target,recordSha256,combinationSha256:expectedCombination};
  },
  async prepare(){events.push('prepare');return {...target,status:'passed',events:[]};},
  async combine(){return {...descriptor,expectedCombination};},
  async push(){events.push('push');},
  async head(){return commit;},
  async observe(_input:unknown,_proof:unknown,side:string){
   return {status:'absent',operationId:side==='target'?operationId:plan.rollbackId};
  },
  async activate(_input:unknown,_proof:unknown,_side:string,intent:()=>Promise<void>){
   expect((await f.read()).releasePlans).toEqual([{...r.releasePlans[0],expiresAt:auth.expiresAt}]);
   expect(JSON.parse(await readFile(join(f.plans,key+'.json'),'utf8'))).toEqual(descriptor);
   await intent();
   events.push('activate');
   return {operationId,status:'succeeded',commit,version:target.version,memberDigest:descriptor.target.parts.ui.digest};
  }
 };
 const stage=await releasePipeline(plan,'stage',commit,ops);
 expect(stage.status).toBe('staged');
 const file=join(jobs,operationId,'registration.json'),policy=join(root,'approved.json');
 await f.put(policy,JSON.stringify(auth));
 for(const part of ['web','supervisor']){
  const cli=await promisify(execFile)(process.execPath,['scripts/release-register.mjs',part,policy,file,'--confirm',stage.registrationSha256]);
  expect(JSON.parse(cli.stdout)).toEqual({status:'registered',key,operationId,part});
 }
 for(let i=0;i<2;i++)expect(await releasePipeline(plan,'run',commit,ops)).toMatchObject({operationId,status:'succeeded'});
 expect(events).toEqual(['prepare','push','activate']);
});
