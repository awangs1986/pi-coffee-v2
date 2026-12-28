import {expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {listenRole} from '../scripts/lib/supervisor-role.mjs';
import {supervisorRequest} from '../scripts/lib/supervisor-client.mjs';
import {executorOperator} from '../scripts/lib/executor-operator.mjs';

const linux=it.skipIf(process.platform!=='linux');
linux.each(['pi','codex'])('the %s rollout crosses the authenticated supervisor and Host only once despite a lost switch reply',async engine=>{
 const root=await mkdtemp(join(tmpdir(),'sv-e-')),uid=process.getuid!();
 const configPath=join(root,'site.json'),socketPath=join(root,'sv.sock'),hostSocket=join(root,'host.sock');
 const actor='id:7',key='readyPi',combination='a'.repeat(64),commit='b'.repeat(40),old='c'.repeat(40);
 const current={status:'active',combination,generation:1,commit};
 const actions=['executor-preview','upgrade-executor'];
 const approved=[{commit,combination,side:'target'},{commit:old,combination,side:'active'}];
 const config={socketPath,stateDir:root,webUid:uid,agentUids:[uid+1],deadlineMs:12000,
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},
  requiredPatch:{host:{excluded:[],approved}},
  operators:[{uid:uid+2,actor,permissions:['status',...actions],webPermissions:actions},
   {uid:uid+3,actor:'id:8',permissions:['status',...actions],webPermissions:actions},
   {uid:uid+4,actor:'id:9',permissions:['status','executor-preview'],webPermissions:['executor-preview']}],
  roles:{host:{unit:'pi-coffee-host.service',port:8788,uid,socketPath:hostSocket,commit},
   web:{unit:'pi-coffee-web.service',port:3000,uid,commit}},
  executorPlans:[{key,actors:[actor,'id:9'],engine,user:'alice',taskId:'private-task',profile:'fresh',fallback:'old',
   combinationSha256:combination,version:'2.0.8'}]};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 let switched=false,admitting=false,starts=0;
 const host={
  executorIdentity:async(user:string,taskId:string)=>({engine,user,taskId,expectedNativeId:'private-native',expectedOwnerEpoch:switched?'after':'before'}),
  executorActivity:async(_user:string,_release:any,id?:string)=>({admitting,selectedTask:switched&&id==='private-task',
   current:admitting?1:0,previous:switched?0:1,busy:switched?0:1,generations:1}),
  handoffTask:async()=>({status:'blocked',reason:'queue'}),
  prepareExecutorAdmission:async()=>()=>{admitting=true;},
  drainRelease:async()=>{
   starts++;
   return {observe:()=>({engine,candidateVersion:'2.0.8',status:switched?'retired':'draining',
     version:switched?'2.0.8':undefined,reason:switched?undefined:'queue'}),cancel(){}};
  }
 };
 const run=executorOperator({root,host,assertHeld(){},control:{status:async()=>current,lock:async(fn:Function)=>fn({assertHeld(){}})},
  resolve:async(_plan:string,profile:string)=>({commit:profile==='fresh'?commit:old,counterpart:profile==='fresh'?old:commit,
   side:profile==='fresh'?'target':'active',combination,
   release:{engine,version:profile==='fresh'?'2.0.8':'2.0.7',cli:{sha256:'d'.repeat(64)}}})});
 const owner={async command(input:any,guard:any){
  if(input.action==='status')return {current,writer:'f'.repeat(64)};
  if(input.action==='roll-executor'){
   const {operationId,expectedGeneration,expectedCombination,plan}=input;
   const wrong=await supervisorRequest(socketPath,{action:'release-guard',operationId,role:'host',instanceId:identity.instanceId,
    expectedGeneration,expectedCombination,plan,executorCommand:'0'.repeat(64)},uid);
   if(wrong.ok)throw Error('role guard allowed a different command');
  }
  const result=await run(input,guard);
  if(input.action==='roll-executor')throw Error('lost response');
  return result;
 }};
 const role=await listenRole({owner,role:'host',socketPath:hostSocket,supervisorUid:uid,supervisorSocket:socketPath});
 const service={inspect:async()=>({host:{pid:process.pid,instanceId:process.env.INVOCATION_ID||undefined,healthy:true,state:'active',commit}})};
 const {roleClient}=await import('../scripts/lib/supervisor-role.mjs');
 const identity=await roleClient(config,'host',Date.now()+5000).command({action:'status'});
 service.inspect=async()=>({host:{pid:process.pid,instanceId:identity.instanceId,healthy:true,state:'active',commit}});
 const daemon=await openSupervisor({configPath,service});
 const send=(request:object,as=actor)=>supervisorRequest(socketPath,{action:'web',actor:as,request},uid);
 try{
  for(const host of [{approved,excluded:[commit]},{approved,excluded:[old]},{approved:approved.slice(0,1),excluded:[]}]){
   await writeFile(configPath,JSON.stringify({...config,requiredPatch:{host}}));
   expect((await send({action:'executor-preview',key})).ok).toBe(false);
  }
  await writeFile(configPath,JSON.stringify(config));
  expect((await send({action:'executor-preview',key},'id:8')).ok).toBe(false);
  const preview=await send({action:'executor-preview',key});
  expect(preview).toMatchObject({ok:true,executor:{engine,ready:false,reason:'queue'}});
  expect(JSON.stringify(preview)).not.toMatch(/private-task|private-native|alice/);
  const operationId=randomUUID(),cmd={action:'upgrade-executor',key,preview:preview.executor.preview,operationId,confirmed:true};
  expect((await send({...cmd,taskId:'other'})).ok).toBe(false);
  expect((await send(cmd,'id:9')).ok).toBe(false);
  expect(starts).toBe(0);
  expect((await send(cmd)).operation.phase).toBe('accepted');
  expect((await send({action:'result',operationId},'id:8')).ok).toBe(false);
  const status=async()=> (await send({action:'result',operationId})).operation;
  await expect.poll(status,{timeout:5000}).toMatchObject({phase:'running',executor:{admitting:true,previous:1}});
  switched=true;
  await expect.poll(status,{timeout:5000}).toMatchObject({phase:'succeeded',executor:{previous:0,current:1}});
  expect((await send(cmd)).operation.phase).toBe('succeeded');
  expect(starts).toBe(1);
 }finally{await daemon.close();await new Promise<void>(done=>role.close(()=>done()));await rm(root,{recursive:true,force:true});}
},18000);

linux('a Web resident refuses Host executor commands before inspecting any account',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sv-no-executor-')),uid=process.getuid!(),socketPath=join(root,'web.sock');
 const seen:string[]=[];
 const owner={services:{browser:{current:()=>({read:()=>({body:'asset'})})}},
  async command(input:any){seen.push(input.action);return {};}};
 const role=await listenRole({owner,role:'web',socketPath,supervisorUid:uid});
 try{
  const {roleClient}=await import('../scripts/lib/supervisor-role.mjs');
  const client=roleClient({roles:{web:{socketPath,uid}}},'web',Date.now()+5000);
  await expect(client.command({action:'executor-identity',user:'alice',taskId:'task'})).rejects.toThrow();
  await expect(client.command({action:'executor-result',operationId:randomUUID()})).rejects.toThrow();
  expect(seen).toEqual(['status']);
 }finally{await new Promise<void>(done=>role.close(()=>done()));await rm(root,{recursive:true,force:true});}
});
