import {expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {supervisorCli,supervisorRequest} from '../scripts/lib/supervisor-client.mjs';
import {listenRole,roleClient} from '../scripts/lib/supervisor-role.mjs';
import {rollingOwner} from '../scripts/lib/rolling-owner.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {rollingFixture} from './rolling-fixture.js';
import {HostServer} from '../src/host/server.js';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';

// A single test process cannot be both the site operator and the Host UID.
// Substitute just the CLI peer's OS identity, keeping the real socket, PID,
// role channel, live site policy, Host ownership check and persistent store.
const peers=vi.hoisted(()=>({operator:0}));
vi.mock('../scripts/lib/supervisor-transport.mjs',async importOriginal=>{
 const {listen}=await importOriginal<any>();
 return {listen:(path:string,handle:Function,timeout:number)=>listen(path,
  (uid:number,input:any,peer:object)=>handle(path.endsWith('/ctl.sock')&&input.action!=='revocation-guard'?
   peers.operator:uid,input,peer),timeout)};
});

const linux=it.skipIf(process.platform!=='linux');
async function fixture(){
 const release=await rollingFixture({sameBusiness:true}),{root,scope,options}=release,uid=process.getuid!();
 for(const side of ['active','target'] as const)for(const part of ['client','handler']){
  delete scope[side].parts[part];delete scope.selection[side][part];
 }
 const receipt={...release.receipt,combinationSha256:sha256(JSON.stringify(scope))};
 const resident=await rollingOwner({root:join(root,'host'),initial:'first',plans:root,minimumBytes:1,role:'host'},
  async()=>({receipt,options}));
 const socketPath=join(root,'ctl.sock'),configPath=join(root,'site.json'),hostSocket=join(root,'host.sock');
 const key='approved',actor='id:7',user='alice',taskId='job-private',commit=release.active.commit;
 peers.operator=uid+2;
 const permissions=['status','revocation-status','revoke-tools'];
 const config={socketPath,stateDir:root,agentUids:[uid+1],deadlineMs:8000,
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},
  operators:[{uid:uid+2,actor,permissions},{uid:uid+3,actor:'id:8',permissions:[...permissions]}],
  roles:{host:{unit:'pi-coffee-host.service',uid,socketPath:hostSocket,commit,port:8788},
   web:{unit:'pi-coffee-web.service',commit,port:3000}},
  revocationPlans:[{key,actors:[actor],user,taskId}]};
 const save=()=>writeFile(configPath,JSON.stringify(config),{mode:0o600});
 await save();
 const runners=new RunnerManager(join(root,'testing'));
 const host=new HostServer({port:0,requireUser:true,factory:{} as any,scopeForUser:async account=>({
  // Share the Runner store to exercise scope isolation, but give each workspace its own preparation lock.
  factory:{} as any,runners,workspaces:{root:join(root,'work-'+account),lookup:async(id:string)=>
   ['alice','bob'].includes(account)&&id===taskId?{id}:undefined} as any
 })});
 const data={assertHeld(){},observe:()=>({ownerEpoch:'one',mount:'same',format:1,writer:'held',
  checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
 await resident.services.ready({data,host});
 const commands:string[]=[],hooks={before:async()=>{},lose:false,unsettled:false};
 const owner={async command(command:any,guard:Function){
  if(command.action==='revoke-tools')await hooks.before();
  const result=await resident.command(command,guard);
  if(command.action!=='status')commands.push(command.action);
  if(hooks.lose&&command.action==='revoke-tools')throw Error('response lost');
  if(hooks.unsettled&&command.action==='revocation-status'&&result.status==='revoked')
   return {status:'pending',inFlight:1,unresolved:0,internal:'private session'};
  return result;
 }};
 const server=await listenRole({owner,role:'host',socketPath:hostSocket,supervisorUid:uid,supervisorSocket:socketPath});
 const role=()=>roleClient(config,'host',Date.now()+5000);
 const {instanceId}=await role().command({action:'status'});
 const service={inspect:async()=>({host:{state:'active',healthy:true,commit,instanceId,pid:process.pid}})};
 let supervisor=await openSupervisor({configPath,service});
 const cli=(...args:string[])=>supervisorCli(args,socketPath,uid);
 const send=(input:object)=>supervisorRequest(socketPath,input,uid);
 return {cli,send,key,uid,role,config,save,hooks,commands,taskId,runners,
  async reconnect(){await supervisor.close();supervisor=await openSupervisor({configPath,service});},
  async close(){
   await supervisor.close();await new Promise<void>(resolve=>server.close(()=>resolve()));
   await host.close();await resident.services.close();await release.close();
  }};
}

linux('after a lost Host reply the same CLI operation proves persistent revocation without dispatching it twice',async()=>{
 const f=await fixture(),id=randomUUID(),fresh=new CoffeeTools();
 try{
  const before=await f.cli('revocation-status',f.key);
  expect(before).toMatchObject({ok:true,planSha256:expect.stringMatching(/^[a-f0-9]{64}$/),
   revocation:{status:'not_revoked',inFlight:0,unresolved:0}});
  const args=['revoke-tools',f.key,before.planSha256,id,'--confirm'];
  f.hooks.lose=true;
  expect(await f.cli(...args)).toMatchObject({ok:true,operation:{phase:'accepted',operationId:id}});
  await expect.poll(async()=>(await f.cli('status')).operation?.phase).toBe('unknown');
  await f.reconnect();
  const result=()=>f.cli('result',id);
  await expect.poll(result).toMatchObject({ok:true,operation:{phase:'succeeded',operationId:id,
   revocation:{status:'revoked',inFlight:0,unresolved:0}}});
  expect((await f.cli(...args)).operation.phase).toBe('succeeded');
  const after=await f.cli('revocation-status',f.key);
  expect(after.revocation.status).toBe('revoked');
  expect(JSON.stringify([before,after,await result()])).not.toMatch(/alice|job-private/);
  expect(f.commands.filter(name=>name==='revoke-tools')).toHaveLength(1);
  expect(await fresh.toolActivity('alice',f.taskId,f.runners.root)).toMatchObject({revoked:true});
  expect(await fresh.toolActivity('bob',f.taskId,f.runners.root)).toMatchObject({revoked:false});
  peers.operator=f.uid+3;
  expect(await result()).toMatchObject({ok:false});
  peers.operator=f.uid+2;
  f.config.revocationPlans[0].user='bob';await f.save();
  expect(await result()).toMatchObject({ok:false});
  expect((await f.cli('status')).operation).toBeNull();
  expect((await f.cli('diagnose',id)).ok).toBe(false);
  expect(await f.cli('revocation-status',f.key)).toMatchObject({ok:true,revocation:{status:'not_revoked'}});
 }finally{await fresh.close();await f.close();}
},15000);

linux('site grants never authorize another operator, a caller-selected scope or a replay on the private Host socket',async()=>{
 const f=await fixture();
 try{
  const {planSha256}=await f.cli('revocation-status',f.key);
  const command={action:'revoke-tools',key:f.key,planSha256,confirmed:true,operationId:randomUUID()};
  expect((await f.cli('revoke-tools',f.key,planSha256,command.operationId)).ok).toBe(false);
  for(const patch of [{user:'bob'},{taskId:'other'},{actor:'id:8'},{command:'anything'},{confirmed:false},{key:'other'}])
   expect((await f.send({...command,...patch})).ok).toBe(false);
  for(const action of ['revoke-tools','revocation-status']){
   const forged={action,user:'bob',taskId:f.taskId,plan:f.key,challenge:randomUUID(),
    ...(action==='revoke-tools'?{operationId:command.operationId}:{})};
   await expect(f.role().command(forged)).rejects.toThrow();
  }
  peers.operator=f.uid+3;
  expect((await f.cli('revocation-status',f.key)).ok).toBe(false);
  expect((await f.send(command)).ok).toBe(false);
  peers.operator=f.uid+4;
  Object.assign(f.config,{webUid:peers.operator});
  Object.assign(f.config.roles.web,{uid:peers.operator});
  await f.save();
  for(const request of [command,{action:'revocation-status',key:f.key}])
   expect(await f.send({action:'web',actor:'id:7',request})).toMatchObject({ok:false,error:'forbidden'});
  peers.operator=f.uid+2;
  f.config.revocationPlans[0].user='bob';await f.save();
  expect((await f.send(command)).ok).toBe(false);
  f.config.operators[0].permissions=['status','revocation-status'];await f.save();
  const next=await f.cli('revocation-status',f.key);
  expect(next).toMatchObject({ok:true,revocation:{status:'not_revoked'}});
  expect((await f.send({...command,planSha256:next.planSha256})).ok).toBe(false);
  expect(f.commands).toEqual(['revocation-status','revocation-status']);
 }finally{await f.close();}
},15000);

linux('a positive write acknowledgement cannot settle pending effects and observation never retries the command',async()=>{
 const f=await fixture(),id=randomUUID();
 try{
  const {planSha256}=await f.cli('revocation-status',f.key);
  f.hooks.unsettled=true;
  expect(await f.cli('revoke-tools',f.key,planSha256,id,'--confirm')).toMatchObject({ok:true,operation:{phase:'accepted'}});
  await expect.poll(async()=>(await f.cli('status')).operation?.phase).toBe('unknown');
  const pending=await f.cli('result',id);
  expect(pending.operation.revocation).toEqual({status:'pending',inFlight:1,unresolved:0});
  expect(pending.operation.phase).toBe('unknown');
  f.hooks.unsettled=false;
  expect((await f.cli('result',id)).operation).toMatchObject({phase:'succeeded',revocation:{status:'revoked'}});
  expect(f.commands.filter(name=>name==='revoke-tools')).toHaveLength(1);
 }finally{await f.close();}
},15000);

linux('withdrawal after dispatch prevents mutation and leaves no uncertain write to replay',async()=>{
 const f=await fixture(),id=randomUUID();
 try{
  const {planSha256}=await f.cli('revocation-status',f.key);
  f.hooks.before=async()=>{
   f.config.operators[0].permissions=['status','revocation-status'];await f.save();
  };
  expect(await f.cli('revoke-tools',f.key,planSha256,id,'--confirm')).toMatchObject({ok:true,operation:{phase:'accepted'}});
  await expect.poll(async()=>(await f.cli('result',id)).operation?.phase).toBe('failed');
  expect(f.config.operators[0].permissions).not.toContain('revoke-tools');
  expect((await f.cli('revocation-status',f.key)).revocation.status).toBe('not_revoked');
  expect(f.commands).toEqual(['revocation-status','revocation-status']);
 }finally{await f.close();}
},15000);
