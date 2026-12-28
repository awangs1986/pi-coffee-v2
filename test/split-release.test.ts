import {expect,it} from 'vitest';
import {join} from 'node:path';
import {coordinateSplit,splitTransition} from '../scripts/lib/split-transition.mjs';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {openWebOwner} from '../scripts/lib/split-web.mjs';
import {rollingOwner} from '../scripts/lib/rolling-owner.mjs';
import {rollingFixture} from './rolling-fixture.js';

const request={operationId:'pair',host:'server',web:'site',group:'pair1',side:'target',hostGeneration:0,webGeneration:0};
const digest=(scope:any)=>sha256(JSON.stringify(scope));
function stamp(scope:any){
 scope.activeSha256=digest(scope.active);
 scope.targetSha256=digest(scope.target);
 return digest(scope);
}
function plansFor(f:any,compatible=true){
 const group=structuredClone(f.scope);
 for(const side of ['active','target']){
  const {parts}=group[side],version=side==='active'?'1':'2';
  const accepts=compatible?['1','2']:[version];
  parts.logic.provides={calls:version};
  parts.logic.requires={handler:{transport:accepts}};
  parts.handler.provides={transport:version};
  parts.handler.requires=parts.client.requires={logic:{calls:accepts}};
 }
 const project=(...remove:string[])=>{
  const scope=structuredClone(group);
  for(const side of ['active','target'])for(const key of remove){
   delete scope[side].parts[key];delete scope.selection[side][key];
  }
  return {receipt:{...f.receipt,scope,combinationSha256:stamp(scope)},
   options:{...f.options,...(remove.length?{group:request.group}:{})}};
 };
 return {host:project('client','handler'),web:project('logic','runner.inspect'),group:project()};
}

it.each(['incompatible','missing','contract','extra','selection','archive','unsealed'])(
 'rejects a %s split contract before even previewing a participant',async fault=>{
 const f=await rollingFixture();
 try{
  const plans:any=plansFor(f,fault!=='incompatible');
  const {receipt}=plans.group;
  if(fault==='contract')receipt.scope.target.parts.logic.provides.calls='1';
  if(fault==='extra')receipt.scope.target.parts.extra=receipt.scope.target.parts.logic;
  if(fault==='selection')receipt.scope.selection.target.logic.files.push('extra');
  if(fault==='archive')receipt.scope.releases[f.active.commit].version='4.0.0';
  if(fault==='unsealed')receipt.status='VERIFIED';
  if(fault==='missing')delete plans.group;
  receipt.combinationSha256=stamp(receipt.scope);
  const actions:string[]=[];
  const owner={command:async(input:any)=>{actions.push(input.action);}};
  await expect(splitTransition({web:owner,host:owner},plans,request,()=>actions.push('intent'))).rejects.toThrow();
  expect(actions).toEqual([]);
 }finally{await f.close();}
});

it.runIf(process.platform==='linux')('keeps each owner local while validating bidirectional dependencies, old readers and rollback',async()=>{
 const f=await rollingFixture();
 let host:any,web:any;
 try{
  const plans=plansFor(f);
  const resolve=(role:'web'|'host')=>async(key:string)=>{
   if(key===request.group)return plans.group;
   if(key===request[role])return plans[role];
   throw Error('Unknown key');
  };
  const config={root:join(f.root,'web'),initial:request.web,minimumBytes:1};
  host=await rollingOwner({root:join(f.root,'host'),initial:request.host,plans:f.root,minimumBytes:1,role:'host'},resolve('host'));
  const data={assertHeld(){},observe:()=>({ownerEpoch:'one',mount:'same',format:1,writer:'held',checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
  await host.services.ready({data,host:{retiringExecutors:()=>[]}});
  web=await openWebOwner(config,resolve('web'));
  for(const [role,owner] of [['web',web],['host',host]] as const){
   const cmd={action:'preview',expectedGeneration:0,plan:request[role],group:request.group,
    expectedCombination:plans[role].receipt.combinationSha256,expectedGroup:plans.group.receipt.combinationSha256};
   for(const forged of [{group:plans.group.receipt},{group:undefined},{expectedGroup:'a'.repeat(64)},{expectedCombination:'b'.repeat(64)}]){
    await expect(owner.command({...cmd,...forged})).rejects.toThrow();
   }
   const preview=await owner.command(cmd);
   expect(preview).toMatchObject({status:'eligible',group:cmd.expectedGroup,changed:role==='web'?['client','handler']:['logic','runner.inspect']});
  }
  const old=host.services.host.acquire(),browser=web.services.browser.current();
  try{
   expect(await splitTransition({host,web},plans,request,()=>{})).toMatchObject({status:'confirmed'});
   expect(old.digest).toBe(f.active.parts.logic.digest);
   await old.admit({kind:'create',workspace:'chat',engine:'pi',imageCount:0});
   const next=host.services.host.acquire();
   try{expect(next.digest).toBe(f.target.parts.logic.digest);}finally{next.release();}
   expect(host.services.host.observe().draining).toContainEqual(expect.objectContaining({digest:old.digest,refs:1}));
   await web.services.close();
   web=await openWebOwner(config,resolve('web'));
   expect(web.services.browser.get(browser.id).read('app.js')).toEqual(browser.read('app.js'));
  }finally{old.release();}
  const reverse={...request,operationId:'back',side:'active',hostGeneration:1,webGeneration:1};
  expect(await splitTransition({host,web},plans,reverse,()=>{})).toMatchObject({status:'confirmed'});
  expect(host.services.host.observe().activeDigest).toBe(f.active.parts.logic.digest);
  expect(web.services.browser.current().id).toBe(browser.id);
 }finally{await web?.services.close();await host?.services.close();await f.close();}
},30000);

it.runIf(process.platform==='linux')('only reads receipts on reopening a pair after a lost acknowledgement',async()=>{
 const f=await rollingFixture();
 try{
  const plans=plansFor(f),actions:string[]=[];
  let current:any;
  const owner=(role:'host'|'web')=>({command:async(input:any)=>{
   actions.push(role+'.'+input.action);
   const local=plans[role].receipt.scope,joint=plans.group.receipt.scope;
   const observed={commit:local.target.commit,groupView:digest([joint.target,joint.selection.target])};
   if(input.action==='preview')return {...observed,status:'eligible',generation:0,combination:input.expectedCombination,group:input.expectedGroup};
   if(input.action==='activate'){
    current={...observed,view:digest(local.target),sources:digest(local.selection.target),operationId:input.operationId,generation:1,status:'active',side:'target',combination:input.expectedCombination,group:input.expectedGroup};
    throw Error('Lost reply');
   }
   const result=role==='host'?current:{status:'not_found'};
   return input.action==='result'?result:{current:result};
  }});
  const owners={host:owner('host'),web:owner('web')};
  const setup={root:join(f.root,'decision'),owners,plans:{host:'host',web:'web',group:'group'}};
  await expect(coordinateSplit(setup,request,async(role:'host'|'web'|'group')=>plans[role])).rejects.toThrow('Lost reply');
  expect(actions).toEqual(['host.preview','web.preview','host.activate']);
  actions.length=0;
  expect(await coordinateSplit(setup,request)).toEqual({status:'review',states:{host:'confirmed',web:'review'}});
  expect(actions).toEqual(['host.result','host.status','web.result','web.status']);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const slow={...setup,owners:{...owners,web:{command:async(input:any)=>{
   if(input.action==='status'){entered.resolve();await release.promise;}
   return owners.web.command(input);
  }}}};
  const first=coordinateSplit(slow,request);
  await entered.promise;
  try{
   await expect(coordinateSplit(setup,request)).rejects.toThrow('Pair update busy');
  }finally{release.resolve();await first;}
  for(const field of ['commit','view','sources','groupView']){
   const original=current[field];
   current[field]='f'.repeat(original.length);
   actions.length=0;
   expect((await coordinateSplit(setup,request)).states.host).toBe('review');
   expect(actions).toEqual(['host.result','host.status','web.result','web.status']);
   current[field]=original;
  }
  await expect(coordinateSplit(setup,{...request,group:'other'})).rejects.toThrow('conflict');
 }finally{await f.close();}
});

it.runIf(process.platform==='linux')('SV-28 restarts the accepted split deployment offline, without granting release authority to its startup proof',async()=>{
 const {writeFile}=await import('node:fs/promises');
 const f=await rollingFixture();
 let host:any,web:any;
 try{
  const plans:any=plansFor(f);
  for(const name of ['host','web','group'])plans[name].receipt.recordSha256=sha256(name);
  const setup={host:{role:'host',root:join(f.root,'host'),plans:f.root,initial:request.host,minimumBytes:1},
    web:{root:join(f.root,'web'),initial:request.web,minimumBytes:1}};
  const resolve=(role:string)=>async(key:string)=>plans[key===request.group?'group':role];
  const data={assertHeld(){},observe:()=>({ownerEpoch:'one',mount:'same',format:1,writer:'held',checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
  const ready=()=>host.services.ready({data,host:{retiringExecutors:()=>[]}});
  host=await rollingOwner(setup.host,resolve('host'));await ready();
  web=await openWebOwner(setup.web,resolve('web'));
  expect(await splitTransition({host,web},plans,request,()=>{})).toMatchObject({status:'confirmed'});
  const pins={host:(await host.command({action:'status'})).startup,web:(await web.command({action:'status'})).startup};
  expect(pins.web).toMatchObject({generation:1,commit:f.target.commit});
  await web.services.close();await host.services.close();
  const approval=join(f.root,'accepted.json'),bootstrap={approval,uid:process.getuid!()};
  const save=(value:object)=>writeFile(approval,JSON.stringify({registration:sha256('core'),acceptedAt:Date.now(),...value}),{mode:0o600});
  await save({schema:1,pins});
  let calls=0;
  const offline=async()=>{calls++;throw Error('offline');};
  host=await rollingOwner({...setup.host,bootstrap},offline);await ready();
  web=await openWebOwner({...setup.web,bootstrap},offline);
  expect(host.services.host.observe()).toMatchObject({ready:true,commit:f.target.commit});
  expect(web.services.browser.current().id).toBe(f.target.parts.client.digest);
  expect(calls).toBe(0);
  await expect(web.command({action:'preview',plan:'other',expectedGeneration:1})).rejects.toThrow('offline');
  await web.services.close();
  await save({schema:1,pins:{...pins,web:{...pins.web,generation:2}}});
  await expect(openWebOwner({...setup.web,bootstrap},offline)).rejects.toThrow();
  await save({schema:1,pins});
  await writeFile(join(f.options.packages,f.target.commit+'-browser/public/app.js'),'changed');
  await expect(openWebOwner({...setup.web,bootstrap},offline)).rejects.toThrow();
  expect(calls).toBe(1);
 }finally{await web?.services.close();await host?.services.close();await f.close();}
},30000);

it.runIf(process.platform==='linux')('binds a supervised pair to both resident generations and refuses a unilateral signoff',async()=>{
 const {writeFile}=await import('node:fs/promises');
 const {randomUUID}=await import('node:crypto');
 const {listenRole,roleClient}=await import('../scripts/lib/supervisor-role.mjs');
 const {openSupervisor}=await import('../scripts/lib/supervisor.mjs');
 const {supervisorIntent}=await import('../src/web/supervisor.js');
 const uid=process.getuid!(),f=await rollingFixture();
 for(const key of ['client','runner.inspect']){
  f.scope.target.parts[key]={...f.scope.active.parts[key]};
  f.scope.selection.target[key]=f.scope.selection.active[key];
 }
 const plans=plansFor(f);
 for(const source of Object.values(plans))Object.assign(source.receipt,{version:f.target.version,
   recordSha256:'c'.repeat(64),checks:[{name:'http',status:'passed'}]});
 const resolve=(role:'web'|'host')=>async(key:string)=>key===request.group?plans.group:plans[role];
 const host=await rollingOwner({root:join(f.root,'host'),initial:'server',role:'host',plans:f.root,minimumBytes:1},resolve('host'));
 const web=await openWebOwner({root:join(f.root,'web'),initial:'site',minimumBytes:1},resolve('web'));
 const data={assertHeld(){},observe:()=>({ownerEpoch:'first',mount:'root',format:1,writer:'held',
   checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
 await host.services.ready({data,host:{retiringExecutors:()=>[],managedPluginPolicy:()=>({inspect:true,desktop:false})}});
 const socketPath=join(f.root,'sv.sock'),configPath=join(f.root,'site.json');
 const role=(name:string,port:number)=>({port,socketPath:join(f.root,name+'.sock'),uid,commit:f.active.commit,
  unit:'pi-coffee-'+name+'.service'});
 const config={socketPath,stateDir:f.root,deadlineMs:15000,webUid:uid,agentUids:[uid+1],
  handover:{mode:'managed',legacyJobs:0,legacyDisabled:true,writerOwners:1,archivesReadable:true},
  operators:[{uid:uid+2,actor:'id:1',permissions:['status','releases','upgrade-pair','rollback-pair'],
    webPermissions:['upgrade-pair','rollback-pair']}],
  roles:{host:role('host',8788),web:role('web',3000)},
  releasePlans:['target','active'].map(side=>({key:request.group,role:'pair',side,
   host:{key:'server',combinationSha256:plans.host.receipt.combinationSha256},
   web:{key:'site',combinationSha256:plans.web.receipt.combinationSha256},
   combinationSha256:plans.group.receipt.combinationSha256}))};
 await writeFile(configPath,JSON.stringify(config),{mode:0o600});
 const servers=await Promise.all((['host','web'] as const).map(name=>listenRole({role:name,owner:name==='host'?host:web,
  socketPath:config.roles[name].socketPath,supervisorUid:uid,supervisorSocket:socketPath})));
 const status=(name:string)=>roleClient(config,name,Date.now()+5000).command({action:'status'});
 const live=async(name:string)=>({instanceId:(await status(name)).instanceId,pid:process.pid,state:'active',healthy:true,
  version:f.active.version,commit:f.active.commit});
 const actual={host:await live('host'),web:await live('web')};
 let allowWeb=false;
 const service={inspect:async()=>actual,verifyBusiness:async(_site:unknown,_deadline:number,member:any)=>
  (member.id==='host'||allowWeb)&&(await status(member.id))[member.id].activeDigest===member.digest};
 const daemon=await openSupervisor({configPath,service});
 const send=(input:object)=>supervisorIntent({socketPath,serviceUid:uid},'id:1',input);
 const deployment={action:'upgrade-pair',key:request.group,plugin:null,operationId:randomUUID(),confirmed:true,
  generation:0,webGeneration:0,planSha256:plans.group.receipt.combinationSha256,
  version:f.target.version,commit:f.target.commit};
 const result=async(id:string)=>(await send({action:'result',operationId:id})).operation;
 try{
  const stale={...deployment,webGeneration:1,operationId:randomUUID()};
  await send(stale);
  await expect.poll(async()=>(await result(stale.operationId)).phase).toBe('failed');
  expect((await status('host')).current.generation).toBe(0);
  expect((await send(deployment)).ok).toBe(true);
  await expect.poll(async()=>(await result(deployment.operationId)).phase,{timeout:10000}).toBe('unknown');
  expect((await status('host')).current.generation).toBe(1);
  expect((await status('web')).current.generation).toBe(1);
  allowWeb=true;
  await expect.poll(async()=>(await result(deployment.operationId)).phase).toBe('succeeded');
  expect((await send(deployment)).operation).toMatchObject({phase:'succeeded',generations:{host:1,web:1}});
  const reverse={...deployment,action:'rollback-pair',generation:1,webGeneration:1,operationId:randomUUID(),
   version:f.active.version,commit:f.active.commit};
  await send(reverse);
  await expect.poll(async()=>(await result(reverse.operationId)).phase,{timeout:10000}).toBe('succeeded');
  expect((await status('web')).web.activeDigest).toBe(f.active.parts.handler.digest);
  expect((await status('host')).host.activeDigest).toBe(f.active.parts.logic.digest);
 }finally{
  await daemon.close();for(const server of servers)await new Promise<void>(done=>server.close(done));
  await web.services.close();await host.services.close();await f.close();
 }
},30000);
