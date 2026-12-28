import {expect,it} from 'vitest';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {rollingFixture} from './rolling-fixture.js';
import {rollingOwner} from '../scripts/lib/rolling-owner.mjs';
import {listenRole,roleClient} from '../scripts/lib/supervisor-role.mjs';
import {openSupervisor} from '../scripts/lib/supervisor.mjs';
import {supervisorIntent} from '../src/web/supervisor.js';
import {sha256} from '../scripts/lib/artifacts.mjs';

const uid=process.getuid?.()??0;
const linux=it.skipIf(process.platform!=='linux');
const plugin='runner.inspect';

async function fixture(mixed=false,business=false){
 const f=await rollingFixture();
 for(const side of ['active','target'] as const)for(const key of ['client','handler']){
  delete f.scope[side].parts[key];delete f.scope.selection[side][key];
 }
 if(business){
  f.target.parts[plugin]={...f.active.parts[plugin]};
  f.scope.selection.target[plugin]={...f.scope.selection.active[plugin]};
 }else if(!mixed){
  f.target.parts.logic={...f.active.parts.logic};
  f.scope.selection.target.logic={...f.scope.selection.active.logic};
 }
 const planSha256=sha256(JSON.stringify(f.scope));
 const receipt={...f.receipt,version:f.target.version,combinationSha256:planSha256,recordSha256:'b'.repeat(64),
  checks:[{name:'http',status:'passed'}]};
 const owner=await rollingOwner({root:join(f.root,'host'),initial:'first',plans:f.root,minimumBytes:1,role:'host'},
  async()=>({receipt,options:f.options}));
 const policy={inspect:true,desktop:false,generation:1,instance:'fixed'};
 const data={assertHeld(){},observe:()=>({ownerEpoch:'one',mount:'same',format:1,writer:'held',
  checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
 await owner.services.ready({data,host:{retiringExecutors:()=>[],managedPluginPolicy:()=>({...policy})}});
 if(mixed){
  await owner.command({action:'activate',plan:'single',operationId:randomUUID(),expectedGeneration:0});
  policy.generation=2;policy.inspect=false;
 }
 const configPath=join(f.root,'site.json'),socketPath=join(f.root,'sv.sock'),hostSocket=join(f.root,'host.sock');
 const server=await listenRole({owner,role:'host',socketPath:hostSocket,supervisorUid:uid,supervisorSocket:socketPath});
 const config={socketPath,stateDir:f.root,webUid:uid,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},deadlineMs:12000,
  operators:[{uid:uid+2,actor:'id:7',permissions:['status','releases','upgrade-plugin','rollback-plugin','upgrade-host','rollback-host'],webPermissions:['upgrade-plugin','rollback-plugin','upgrade-host','rollback-host']},
   {uid:uid+3,actor:'id:8',permissions:['status','releases']}],
  roles:{host:{unit:'pi-coffee-host.service',port:8788,uid,socketPath:hostSocket,commit:f.active.commit},
   web:{unit:'pi-coffee-web.service',port:3000,uid,commit:f.active.commit}},
  releasePlans:['active','target'].map(side=>({key:'single',side,role:'host',combinationSha256:planSha256,plugin:business?undefined:plugin}))};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const status=()=>roleClient(config,'host',Date.now()+5000).command({action:'status'});
 const initial=await status();
 const live={state:'active',commit:f.active.commit,version:f.active.version,healthy:true};
 let disconnected=false;
 const service={verifyBusiness:async(_config:unknown,_deadline:number,member:any)=>{
  const live=owner.services.host.acquire();
  try{return live.digest===member.digest;}finally{live.release();}
 },inspect:async()=>{
  if(disconnected&&(await status()).current.generation!==initial.current.generation)return {};
  return {host:{...live,pid:process.pid,instanceId:initial.instanceId},web:{...live,pid:21,instanceId:'site'}};
 }};
 const daemon=await openSupervisor({configPath,service});
 const send=(input:object,actor='id:7')=>supervisorIntent({socketPath,serviceUid:uid},actor,input);
 const command={action:'upgrade-plugin',key:'single',plugin,generation:0,planSha256,version:f.target.version,
  commit:f.target.commit,operationId:randomUUID(),confirmed:true};
 const read=(id=command.operationId)=>send({action:'result',operationId:id});
 return {f,command,owner,status,initial,send,read,policy,disconnect(value:boolean){disconnected=value;},async close(){
  await daemon.close();await new Promise<void>(done=>server.close(done));await owner.services.close();await f.close();
 }};
}

linux('a supervised tool change pins in-flight calls, checks the actual reader and keeps the Host and permissions',async()=>{
 const site=await fixture(),old=site.owner.services.tools.reader();
 try{
  const {send,command,read,status,initial,owner,policy}=site;
  expect((await send({...command,plugin:'mishu'})).ok).toBe(false);
  expect(await send(command)).toMatchObject({ok:true,operation:{phase:'accepted'}});
  await expect.poll(async()=>(await read()).operation.phase,{timeout:8000}).toBe('succeeded');
  const after=await status(),next=owner.services.tools.reader();
  try{
   expect(await old.inspect({purpose:'testing',platform:'windows'})).toBe('v1');
   expect(await next.inspect({purpose:'testing',platform:'windows'})).toBe('v2');
   expect(after.host.activePid).toBe(initial.host.activePid);
   expect(after.instanceId).toBe(initial.instanceId);
   expect(policy).toEqual({inspect:true,desktop:false,generation:1,instance:'fixed'});
   expect(await send(command)).toMatchObject({operation:{phase:'succeeded',generation:1,member:{
    id:plugin,version:'1.0.2',digest:next.digest}}});
  }finally{next.release();}
 }finally{old.release();await site.close();}
},20000);

linux('a one-plugin rollback keeps the new business and a revoked policy while reporting mixed versions',async()=>{
 const site=await fixture(true);
 const {send,command,read,status,initial,f,owner,policy}=site;
 const old=owner.services.tools.reader();
 try{
  const request={...command,action:'rollback-plugin',generation:1};
  expect(await send(request,'id:8')).toMatchObject({ok:false});
  expect(await send({...request,plugin:'arbitrary'})).toMatchObject({ok:false});
  site.disconnect(true);
  expect(await send(request)).toMatchObject({ok:true,operation:{phase:'accepted'}});
  await expect.poll(async()=>(await read()).operation.phase,{timeout:9000}).toBe('unknown');
  expect((await status()).current.generation).toBe(2);
  site.disconnect(false);
  await expect.poll(async()=>(await read()).operation.phase,{timeout:9000}).toBe('succeeded');
  expect(await send(request)).toMatchObject({operation:{generation:2,rollback:'partial',commit:f.target.commit,
   member:{id:plugin,version:'1.0.1',digest:f.active.parts[plugin].digest}}});
  expect(await send({action:'result',operationId:command.operationId},'id:8')).toMatchObject({ok:false});
  const after=await status();
  expect(after.host.activePid).toBe(initial.host.activePid);
  expect(after.current).toMatchObject({side:'target',rolledBackPlugins:[plugin],generation:2});
  expect(policy).toMatchObject({inspect:false,desktop:false,generation:2});
  expect(await old.inspect({purpose:'testing',platform:'windows'})).toBe('v2');
  const current=owner.services.tools.reader();
  try{expect(await current.inspect({purpose:'testing',platform:'windows'})).toBe('v1');}finally{current.release();}
  expect((await send({action:'releases'})).observation).toMatchObject({members:[{
   id:plugin,version:'1.0.1',rolledBack:true}]});
 }finally{old.release();await site.close();}
},20000);

linux('rejects a plugin rollback without the matching publication and keeps the active membership',async()=>{
 const site=await fixture();
 try{
  await site.send({...site.command,action:'rollback-plugin'});
  await expect.poll(async()=>(await site.read()).operation.phase).toBe('failed');
  expect((await site.status()).current.generation).toBe(0);
 }finally{await site.close();}
},15000);

linux('Host admission changes in place while a previously admitted lease and the original tool stay usable',async()=>{
 const site=await fixture(false,true);
 const {owner,command,send,read,f,status,initial}=site,old=owner.services.host.acquire();
 try{
  await send({...command,action:'upgrade-host',plugin:null});
  await expect.poll(async()=>(await read()).operation.phase,{timeout:8000}).toBe('succeeded');
  expect((await status()).instanceId).toBe(initial.instanceId);
  expect((await status()).plugins).toEqual(initial.plugins);
  const current=owner.services.host.acquire();
  try{
   expect(current.digest).toBe(f.target.parts.logic.digest);
   expect(old.digest).toBe(f.active.parts.logic.digest);
   await old.admit({kind:'create',workspace:'chat',engine:'pi',imageCount:0});
   await current.admit({kind:'prompt',workspace:'project',engine:'codex',imageCount:0});
  }finally{current.release();}
  const id=randomUUID();
  await send({...command,operationId:id,action:'rollback-host',generation:1,plugin:null,
   commit:f.active.commit,version:f.active.version});
  await expect.poll(async()=>(await read(id)).operation.phase,{timeout:8000}).toBe('succeeded');
  expect((await status()).host.activeDigest).toBe(old.digest);
 }finally{old.release();await site.close();}
},20000);
