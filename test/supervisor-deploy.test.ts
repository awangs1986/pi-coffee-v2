import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {expect,it} from 'vitest';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {supervisorIntent} from '../src/web/supervisor.js';
import {supervisorCli} from '../scripts/lib/supervisor-client.mjs';
import {listenRole,roleClient} from '../scripts/lib/supervisor-role.mjs';
import {rollingFixture} from './rolling-fixture.js';
import {openWebOwner} from '../scripts/lib/split-web.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';

const linux=it.skipIf(process.platform!=='linux');
const uid=process.getuid?.()??0;

async function fixture(verify=true){
 const f=await rollingFixture();
 for(const side of ['active','target'] as const){
  for(const key of ['logic','runner.inspect','handler']){
   delete f.scope[side].parts[key];
   delete f.scope.selection[side][key];
  }
 }
 const planSha256=sha256(JSON.stringify(f.scope));
 const receipt={...f.receipt,version:f.target.version,recordSha256:'d'.repeat(64),
   combinationSha256:planSha256,checks:[{name:'http',status:'passed'}]};
 const owner=await openWebOwner({root:join(f.root,'owner'),initial:'first',minimumBytes:1},async()=>({receipt,options:f.options}));
 const socketPath=join(f.root,'sv.sock'),webSocket=join(f.root,'web.sock');
 const server=await listenRole({owner,role:'web',socketPath:webSocket,supervisorUid:uid,supervisorSocket:socketPath});
 const configPath=join(f.root,'site.json');
 const command={action:'deploy',key:'app',commit:f.target.commit,version:f.target.version,generation:0,plugin:null,
   confirmed:true,operationId:randomUUID(),planSha256};
 const config={stateDir:f.root,socketPath,webUid:uid,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:8000,
  operators:[{uid:uid+2,actor:'id:42',permissions:['status','releases','deploy','rollback'],webPermissions:['deploy','rollback']},
   {uid:uid+3,actor:'id:43',permissions:['status','releases']}],
  roles:{host:{unit:'pi-coffee-host.service',port:8788,commit:f.active.commit},
    web:{unit:'pi-coffee-web.service',port:3000,commit:f.active.commit,uid,socketPath:webSocket}},
  releasePlans:['active','target'].map(side=>({key:'app',role:'web',side,combinationSha256:planSha256}))};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const status=()=>roleClient(config,'web',Date.now()+5000).command({action:'status'});
 const identity=await status();
 const probes:string[]=[];
 const live={state:'active',healthy:true,version:f.active.version,commit:f.active.commit};
 const service={
  inspect:async()=>({host:{...live,instanceId:'host',pid:10},web:{...live,instanceId:identity.instanceId,pid:process.pid}}),
  verifyBrowser:async(_config:unknown,_deadline:number,prior:any,current:any)=>{
   probes.push(current.id);
   return verify&&(prior.commit===f.active.commit&&current.commit===f.target.commit||
    prior.commit===f.target.commit&&current.commit===f.active.commit);
  },
 };
 let supervisor=await openSupervisor({configPath,service});
 const send=(input:object,actor='id:42')=>supervisorIntent({socketPath,serviceUid:uid},actor,input);
 const result=(actor?:string)=>send({action:'result',operationId:command.operationId},actor);
 return {command,status,probes,result,send,identity,f,owner,configPath,service,
  async stop(){await supervisor.close();supervisor=undefined;},
  async reconnect(){
  await supervisor?.close();verify=true;
  supervisor=await openSupervisor({configPath,service});
 },async close(){
  await supervisor?.close();await new Promise<void>(done=>server.close(done));await owner.services.close();await f.close();
 }};
}

linux('one delegated Web publication changes only the browser, retains the old build and survives a lost reply',async()=>{
 const job=await fixture();
 try{
  const {send,identity,status,command,owner,result,probes}=job;
  expect(await send(command,'id:43')).toMatchObject({ok:false});
  expect(await send(command)).toMatchObject({ok:true,operation:{phase:'accepted'}});
  await expect.poll(async()=>(await result()).operation.phase,{timeout:5000}).toBe('succeeded');
  expect(await result('id:43')).toMatchObject({ok:false});
  expect(await send(command)).toMatchObject({ok:true,operation:{phase:'succeeded',generation:1,commit:command.commit}});
  const after=await status();
  expect(after.instanceId).toBe(identity.instanceId);
  expect(after.browserIdentity.commit).toBe(command.commit);
  expect(owner.services.browser.get(identity.browserIdentity.id).read('app.js').body.toString()).toContain('build=1');
  expect(probes).toEqual([after.browserIdentity.id]);
 }finally{await job.close();}
},15000);

linux('a generation mismatch blocks the switch and an unreachable new entry never signs off',async()=>{
 const job=await fixture(false);
 try{
  const {send,command,result,status}=job;
  const id=randomUUID();
  await send({...command,generation:5,operationId:id});
  await expect.poll(async()=>(await send({action:'result',operationId:id})).operation.phase).toBe('failed');
  expect((await status()).current.generation).toBe(0);
  await send(command);
  await expect.poll(async()=>(await result()).operation.phase,{timeout:5000}).toBe('unknown');
  expect((await status()).current.generation).toBe(1);
  expect(await send({...command,operationId:randomUUID()})).toMatchObject({ok:false,error:'busy'});
 }finally{await job.close();}
},15000);

linux('CLI admission pins an approved combination and refuses an unavailable owner without changing services',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sv-deploy-'));
 const configPath=join(root,'site.json'),socketPath=join(root,'control.sock');
 const commit='a'.repeat(40),plan='b'.repeat(64),id=randomUUID();
 const config={socketPath,stateDir:root,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:500,
  operators:[{uid,actor:'id:42',permissions:['status','releases','deploy','rollback']}],
  roles:{host:{unit:'pi-coffee-host.service',port:8788,commit},web:{unit:'pi-coffee-web.service',port:3000,commit}},
  releasePlans:[{key:'app',role:'web',side:'target',combinationSha256:plan}]};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const supervisor=await openSupervisor({configPath,service:{inspect:async()=>({})}});
 const submit=['deploy','app','0',plan,'2.0.9','c'.repeat(40),id];
 try{
  expect(await supervisorCli(submit,socketPath,uid)).toMatchObject({ok:false});
  expect(await supervisorCli([...submit,'--confirm'],socketPath,uid)).toMatchObject({ok:true,operation:{phase:'accepted',operationId:id}});
  await expect.poll(async()=>(await supervisorCli(['result',id],socketPath,uid)).operation.phase).toBe('failed');
  const rollbackId=randomUUID();
  const reverse=['rollback','app','1',plan,'2.0.8',commit,rollbackId];
  expect(await supervisorCli(reverse,socketPath,uid)).toMatchObject({ok:false});
  expect(await supervisorCli([...reverse,'--confirm'],socketPath,uid)).toMatchObject({ok:true,
   operation:{action:'rollback',operationId:rollbackId}});
  await expect.poll(async()=>(await supervisorCli(['result',rollbackId],socketPath,uid)).operation.reason)
    .toBe('not_registered');
 }finally{await supervisor.close();await rm(root,{recursive:true,force:true});}
});

linux('an authorized reverse operation preserves its publication receipt and reports the actual old build once',async()=>{
 const job=await fixture();
 try{
  const {command,send,result,status,f,identity}=job;
  await send(command);
  await expect.poll(async()=>(await result()).operation.phase,{timeout:5000}).toBe('succeeded');
  const reverse={...command,action:'rollback',commit:f.active.commit,version:f.active.version,generation:1,
   operationId:randomUUID()};
  expect(await send(reverse,'id:43')).toMatchObject({ok:false});
  expect(await send({...reverse,confirmed:false})).toMatchObject({ok:false});
  expect(await send({...reverse,originalOperationId:randomUUID()})).toMatchObject({ok:false});
  expect(await send({...reverse,operationId:command.operationId})).toMatchObject({ok:false});
  expect((await status()).current.generation).toBe(1);
  expect(await send(reverse)).toMatchObject({ok:true,operation:{phase:'accepted'}});
  const read=()=>send({action:'result',operationId:reverse.operationId});
  await expect.poll(async()=>(await read()).operation.phase,{timeout:5000}).toBe('succeeded');
  expect(await send(reverse)).toMatchObject({operation:{originalOperationId:command.operationId,
   phase:'succeeded',generation:2,version:f.active.version,commit:f.active.commit,actualRoles:{
    browser:{commit:f.active.commit,version:f.active.version}}}});
  expect((await status()).browserIdentity).toEqual(identity.browserIdentity);
  expect((await result()).operation).toMatchObject({generation:1,version:f.target.version,commit:f.target.commit});
  expect(job.probes).toHaveLength(2);
 }finally{await job.close();}
},20000);

linux('a reverse plan carrying data format changes cannot replace the live browser or open a writer',async()=>{
 const job=await fixture();
 try{
  const {command,send,result,status,f}=job;
  await send(command);
  await expect.poll(async()=>(await result()).operation.phase,{timeout:5000}).toBe('succeeded');
  const reverse={...command,action:'rollback',commit:f.active.commit,version:f.active.version,generation:1,
   operationId:randomUUID()};
  Object.assign(f.scope.active,{data:{write:1,read:[1,1]}});
  await send(reverse);
  await expect.poll(async()=>(await send({action:'result',operationId:reverse.operationId})).operation.phase)
   .toBe('failed');
  expect((await status()).browserIdentity.commit).toBe(f.target.commit);
  expect((await status()).current.generation).toBe(1);
 }finally{await job.close();}
},15000);

linux('a new supervisor reads the original effective operation after missing signoff without another activation',async()=>{
 const job=await fixture(false);
 try{
  const {command,send,result,status}=job;
  await send(command);
  await expect.poll(async()=>(await result()).operation.phase,{timeout:5000}).toBe('unknown');
  expect((await status()).current.generation).toBe(1);
  await job.reconnect();
  expect((await result('id:43')).ok).toBe(false);
  await expect.poll(async()=>(await result()).operation.phase,{timeout:5000}).toBe('succeeded');
  expect((await send(command)).operation).toMatchObject({operationId:command.operationId,
    generation:1,phase:'succeeded',reconciled:true,commit:command.commit});
  expect((await status()).current.generation).toBe(1);
  expect(await send({...command,key:'different'})).toMatchObject({ok:false,error:'conflict'});
 }finally{await job.close();}
},15000);

linux('a disposable controller killed after switching cannot activate again on reconnect',async()=>{
 const job=await fixture();
 await job.stop();
 const script=`
 import {openSupervisor} from './scripts/lib/supervisor.mjs';
 const actual=JSON.parse(process.argv[2]);
 await openSupervisor({configPath:process.argv[1],service:{
  inspect:async()=>actual,
  verifyBrowser:async()=>{process.send('switched');return new Promise(()=>{});},
 }});
 process.send('ready');`;
 const child=spawn(process.execPath,['--input-type=module','-e',script,job.configPath,
   JSON.stringify(await job.service.inspect())],{stdio:['ignore','ignore','inherit','ipc']});
 try{
  expect((await once(child,'message',{signal:AbortSignal.timeout(8000)}))[0]).toBe('ready');
  const switched=once(child,'message',{signal:AbortSignal.timeout(8000)});
  await job.send(job.command);
  expect((await switched)[0]).toBe('switched');
  const exited=once(child,'exit');
  child.kill('SIGKILL');await exited;
  await job.reconnect();
  expect((await job.result()).operation).toMatchObject({phase:'succeeded',reconciled:true,generation:1});
  expect((await job.send(job.command)).operation.phase).toBe('succeeded');
  expect((await job.status()).current.generation).toBe(1);
 }finally{
  if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
  await job.close();
 }
},20000);

linux('a patch policy changed since preview invalidates the prior exact publication and leaves the old generation intact',async()=>{
 const job=await fixture();
 try{
  const {configPath,status,command,send,result}=job;
  const candidate=async()=>(await send({action:'releases'})).observation?.candidates?.[0]?.preview;
  await expect.poll(candidate,{timeout:5000}).toMatchObject({status:'eligible',commit:command.commit});
  const config=JSON.parse(await readFile(configPath,'utf8'));
  config.requiredPatch={web:{excluded:[command.commit],approved:[]}};
  await writeFile(configPath,JSON.stringify(config),{mode:0o600});
  expect(await candidate()).toMatchObject({status:'blocked',reasons:['patch_required']});
  expect((await send(command)).ok).toBe(true);
  await expect.poll(async()=>(await result()).operation.reason).toBe('patch_required');
  expect((await status()).current.generation).toBe(0);
 }finally{await job.close();}
});
