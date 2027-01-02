import {it,expect} from 'vitest';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunnerManager} from '../src/host/runners.js';
import {resolveAuthorizedWindowsTurn,type ManagedProvider} from '../src/host/desktop-authority.js';
import {DesktopReleases} from '../src/host/tool-registry/desktop-releases.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {requestTool} from '../src/host/tool-registry/client.js';
import {executeAssistance} from '../src/host/tool-registry/assist.js';
import {PluginPolicy} from '../src/shared/plugin-policy.js';

const id='desktop-runner',assets='f'.repeat(64);
const row={name:'synthetic',username:'tester',host:'testing.invalid',port:22,platform:'windows',workdir:''};
async function setup(engine:'pi'|'codex',chat:boolean,hold?:()=>Promise<void>,state?:{stopFails?:boolean;unknown?:boolean}){
 const root=await mkdtemp(join(tmpdir(),'desktop-releases-'));
 const manager=new RunnerManager(join(root,'testing')),sshme=new RunnerManager(join(root,'personal'),'sshme');
 await manager.handleWeb({action:'save',runner:row,desktopAllowed:true});
 const m=sshme.forConversation('task');
 m.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
 const events:string[]=[];
 const source=(version:string,digit:string)=>({
  id,version,digest:digit.repeat(64),assets,coexist:true,
  async load():Promise<ManagedProvider>{
   events.push('load '+version);
   const schema={type:'object',properties:{},additionalProperties:false};
   return {
    id,version,capabilities:[
     {name:'desktop.status',effect:'read',description:'Status',inputSchema:schema},
     {name:'desktop.inspect',effect:'observe',description:'Inspect',inputSchema:schema},
     {name:'desktop.run',effect:'write',description:'Run',inputSchema:{...schema,properties:{base:{type:'string'}}}}
    ],
    async open(binding){
     const grant=await resolveAuthorizedWindowsTurn(binding);
     if(!grant?.withConnection)throw Error('No authority');
     await grant.withConnection(async target=>{events.push('open '+version+' '+target.host);});
     return {async invoke({name}){
      events.push(name+' '+version);
      await hold?.();
      if(state&&name==='desktop.inspect')return {status:'ok',result:{status:'observed',access:'control',view:'view-'+version,from:version}};
      if(state?.unknown&&name==='desktop.run')return {status:'effect_unknown',result:{dispatch:'unknown'}};
      return {status:'refused',reason:'synthetic_decline',result:{dispatch:'not_sent',from:version}};
     },async close(){events.push('close '+version);if(state?.stopFails)throw Error('synthetic stop failure');}};
    },
    async shutdown(){events.push('shutdown '+version);}
   };
  }
 });
 const releases=new DesktopReleases();
 const one=await releases.prepare(source('0.13.2','a'));
 releases.activate(one,undefined);
 const file=join(root,'policy.json'),policy=new PluginPolicy(file);
 await writeFile(file,JSON.stringify({instance:'fixture',generation:1,inspect:true,desktop:true}),{mode:0o600});
 const tools=new CoffeeTools(releases,undefined,policy);
 const server=createServer((req,res)=>{void tools.handle(req,res);});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools';
 const endpoint=tools.open(url,{scope:'user',task:'task',generation:'1',engine,assistanceOnly:chat,
  current:async()=>true,manager:chat?undefined:manager,sshme,workspace:root});
 const begin=async()=>{
  if(!chat)return tools.begin('user','task','inspect',crypto.randomUUID());
  const saved=(await m.list()).runners[0];
  const {runner,desktopRevision}=await m.handle({action:'save',runner:saved??{...row,host:'personal.invalid'}}) as any;
  const {prompt,requestId}=await m.handle({action:'sshme',id:runner.id,request:'inspect',desktopForTurn:true,desktopRevision}) as any;
  return tools.begin('user','task',prompt,requestId);
 };
 const send=async(tool:string,args:object)=>{
  const result=await requestTool(endpoint,tool,args,undefined,crypto.randomUUID());
  return JSON.parse((result.content[0] as {text:string}).text);
 };
 const search=async()=>(await send('search',{query:'remote window'})).matches[0];
 const call=async(handle:string)=>chat?(await executeAssistance(['desktop.inspect','{}'],{
  PI_COFFEE_ASSIST_URL:url,PI_COFFEE_ASSIST_TOKEN:endpoint.token})).report:
  send(engine==='pi'?'call':'inspect',{handle,arguments:{}});
 return {releases,one,source,begin,search,call,send,tools,events,policy,async close(){
  await tools.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});
 }};
}

for(const engine of ['pi','codex'] as const)for(const chat of [false,true]){
 it(engine+' '+(chat?'Chat':'Work')+' keeps the target while selecting each new desktop call from the active release',async()=>{
  const f=await setup(engine,chat);
  try{
   await f.begin();
   const old=await f.search();
   expect(old).toMatchObject({name:'desktop.inspect',implementation:'0.13.2'});
   expect(await f.call(old.handle)).toMatchObject({from:'0.13.2',status:'refused',reason:'synthetic_decline',dispatch:'not_sent'});
   const next=await f.releases.prepare(f.source('0.13.3','b'));
   expect(f.events).toContain('open 0.13.2 '+(chat?'personal.invalid':'testing.invalid'));
   f.releases.activate(next,f.one.digest);
   expect(f.releases.observe(f.one)).toMatchObject({state:'draining',turn:1});
   const updated=await f.search();
   expect(updated.implementation).toBe('0.13.3');
   expect(await f.call(old.handle)).toMatchObject({from:'0.13.3',status:'refused',dispatch:'not_sent'});
   await expect.poll(()=>f.releases.observe(f.one)?.state).toBe('retired');
   expect(f.events.indexOf('close 0.13.2')).toBeLessThan(f.events.findIndex(row=>row.startsWith('open 0.13.3 ')));
   await f.releases.rollback(next);
   expect((await f.search()).implementation).toBe('0.13.2');
   expect(await f.call(updated.handle)).toMatchObject({from:'0.13.2'});
   expect(f.events.filter(event=>event.startsWith('desktop.'))).toEqual(['desktop.inspect 0.13.2','desktop.inspect 0.13.3','desktop.inspect 0.13.2']);
   expect(f.events.filter(event=>event.startsWith('open ')).every(event=>event.endsWith(chat?'personal.invalid':'testing.invalid'))).toBe(true);
  }finally{await f.close();}
 });
}

it('does not cross a stale desktop view, a missing stop receipt or an unresolved write',async()=>{
 for(const state of [{stopFails:false},{stopFails:true},{unknown:true}]){
  const f=await setup('pi',false,undefined,state);
  try{
   await f.begin();
   const inspect=await f.search();
   const {view}=await f.call(inspect.handle);
   const {handle}=(await f.send('search',{query:'desktop.run'})).matches[0];
   const write=()=>f.send('call',{handle,arguments:{base:view}});
   if(state.unknown)expect(await write()).toMatchObject({status:'effect_unknown'});
   const next=await f.releases.prepare(f.source('0.13.3','b'));
   f.releases.activate(next,f.one.digest);
   expect(await write()).toMatchObject({canReplay:false});
   const result=await f.call(inspect.handle);
   if(state.unknown||state.stopFails){
    expect(result).toMatchObject({status:'refused',dispatch:'not_sent'});
    expect(f.events).not.toContain('open 0.13.3 testing.invalid');
   }else{
    expect(result).toMatchObject({from:'0.13.3'});
    expect(await write()).toMatchObject({reason:'inspect_first'});
    // A rollback may issue the same view string but is a new instance.
    await f.releases.rollback(next);
    expect(await f.call(inspect.handle)).toMatchObject({view});
    expect(await write()).toMatchObject({reason:'inspect_first'});
   }
   expect(f.events.filter(row=>row.startsWith('desktop.run'))).toEqual(state.unknown?['desktop.run 0.13.2']:[]);
  }finally{await f.close();}
 }
});

it('refuses new work while the previous lease is busy and keeps a disabled plugin masked through rollback',async()=>{
 let start!:()=>void,finish!:()=>void;
 const started=new Promise<void>(r=>{start=r;}),pending=new Promise<void>(r=>{finish=r;});
 const f=await setup('codex',false,async()=>{start();await pending;});
 try{
  await f.begin();
  const {handle}=await f.search();
  const first=f.call(handle);
  await started;
  const next=await f.releases.prepare(f.source('0.13.3','b'));
  f.releases.activate(next,f.one.digest);
  expect(await f.call(handle)).toMatchObject({reason:'desktop_busy',dispatch:'not_sent'});
  expect(f.events).not.toContain('close 0.13.2');
  finish();
  expect(await first).toMatchObject({from:'0.13.2'});
  f.policy.change({instance:'fixture',expected:1,plugin:'desktop-runner',enabled:false,confirmed:true});
  await f.releases.rollback(next);
  expect(await f.search()).toBeUndefined();
  expect(await f.call(handle)).toMatchObject({reason:'provider_unavailable',dispatch:'not_sent'});
  expect(f.events.filter(row=>row.startsWith('desktop.'))).toEqual(['desktop.inspect 0.13.2']);
 }finally{finish();await f.close();}
});

it('keeps the installed route while a candidate lacks coexistence, external-package or contract evidence',async()=>{
 const f=await setup('pi',false);
 try{
  await f.begin();
  const next=f.source('0.13.3','b');
  await expect(f.releases.prepare({...next,id:'other'})).rejects.toThrow('Invalid desktop source');
  await expect(f.releases.prepare({...next,assets:'d'.repeat(64)})).rejects.toThrow('Desktop assets changed');
  // A Work message alone no longer takes a desktop lease. Discovering a
  // desktop operation pins the provider without opening a device session.
  expect(f.releases.observe(f.one)?.turn).toBe(0);
  const original=await f.search();
  expect(original).toMatchObject({name:'desktop.inspect',implementation:'0.13.2'});
  expect(f.releases.observe(f.one)?.turn).toBe(1);
  await expect(f.releases.prepare({...next,coexist:false})).rejects.toThrow('Desktop provider busy');
  expect(f.events).toEqual(['load 0.13.2']);
  await expect(f.releases.prepare({...next,load:async()=>({...await next.load(),capabilities:[]})}))
   .rejects.toThrow('Incompatible desktop provider');
  expect(f.releases.current()).toBe(f.one);
  expect(await f.call(original.handle)).toMatchObject({from:'0.13.2'});
  const staged=await f.releases.prepare(next);
  expect(()=>f.releases.activate(staged,'d'.repeat(64))).toThrow('Desktop release changed');
  f.releases.discard(staged);
  await expect.poll(()=>f.releases.observe(staged)?.state).toBe('retired');
 }finally{await f.close();}
});

it('keeps calls and device leases separate, revokes old access and waits for the original endpoint',async()=>{
 let start!:()=>void,finish!:()=>void;
 const started=new Promise<void>(r=>{start=r;}),pending=new Promise<void>(r=>{finish=r;});
 const f=await setup('pi',false,async()=>{start();await pending;});
 try{
  await f.begin();
  const old=await f.search();
  const waiting=f.call(old.handle);
  await started;
  const next=await f.releases.prepare(f.source('0.13.3','b'));
  f.releases.activate(next,f.one.digest);
  const snapshot=f.releases.observe(f.one);
  await f.tools.revokeTools('user','task');
  await waiting;
  const between=f.releases.observe(f.one);
  finish();
  expect(snapshot).toMatchObject({turn:1,call:1,device:1,state:'draining'});
  expect(between).toMatchObject({turn:0,call:1,device:0,state:'draining'});
  await expect.poll(()=>f.releases.observe(f.one)?.state).toBe('retired');
  expect(await f.call(old.handle)).toMatchObject({reason:'permission_revoked',dispatch:'not_sent'});
  expect(f.events.filter(x=>x.startsWith('desktop.'))).toEqual(['desktop.inspect 0.13.2']);
 }finally{finish();await f.close();}
});

it('checks the complete staged provider inventory before allowing a package entrypoint',async()=>{
 const {mkdir,writeFile}=await import('node:fs/promises');
 const {sha256,dependencyArtifacts}=await import('../scripts/lib/artifacts.mjs');
 const {partDigest}=await import('../scripts/lib/release-combination.mjs');
 const {verifyDesktopPackage}=await import('../src/host/desktop-artifacts.js');
 const root=await mkdtemp(join(tmpdir(),'desktop-inventory-'));
 try{
  const dir=join(root,'node_modules/@pi-coffee/desktop-provider');
  await mkdir(join(dir,'provider'),{recursive:true});
  const entry=join(dir,'provider/index.mjs');
  await writeFile(entry,"throw Error('must not load on inspection')");
  await writeFile(join(dir,'package.json'),JSON.stringify({name:'@pi-coffee/desktop-provider',version:'0.13.3'}));
  const dependencies=await dependencyArtifacts(join(root,'node_modules'));
  const files=Object.keys(dependencies).map(name=>'node_modules/'+name);
  const digest=partDigest({role:'host',runtime:{},dependencies},files);
  const approved={root,version:'0.13.3',files,digest};
  await expect(verifyDesktopPackage(approved)).resolves.toBe(entry);
  for(const changed of [{files:files.slice(1)},{version:'0.13.4'},{digest:sha256('other')}]){
   await expect(verifyDesktopPackage({...approved,...changed})).rejects.toThrow('desktop_package_invalid');
  }
  await writeFile(entry,'changed');
  await expect(verifyDesktopPackage(approved)).rejects.toThrow('desktop_package_invalid');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('requires a matching READY combination and external asset hash before preparing any replacement',async()=>{
 const {prepareDesktopMember}=await import('../scripts/lib/desktop-activation.mjs');
 const f=await setup('pi',false);
 try{
  const commit='c'.repeat(40);
  const receipt={status:'VERIFIED',commit,combinationSha256:'',scope:{active:{parts:{[id]:f.one}},
   target:{parts:{[id]:{kind:'plugin',version:'0.13.3',digest:'b'.repeat(64),assets:'0'.repeat(64)}}},
   selection:{target:{[id]:{role:'host',commit,files:['node_modules/@pi-coffee/desktop-provider/provider/index.mjs']}}}}};
  await expect(prepareDesktopMember(f.releases,receipt,{})).rejects.toThrow('Desktop combination not READY');
  receipt.status='READY';
  await expect(prepareDesktopMember(f.releases,receipt,{})).rejects.toThrow('Desktop combination not READY');
  const {sha256}=await import('../scripts/lib/artifacts.mjs');
  receipt.combinationSha256=sha256(JSON.stringify(receipt.scope));
  await expect(prepareDesktopMember(f.releases,receipt,{})).rejects.toThrow('Desktop assets changed');
  expect(f.events).toEqual(['load 0.13.2']);
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('withdraws %s desktop immediately on disable without ending SSH or reopening the grant',async engine=>{
 const f=await setup(engine,false);
 try{
  await f.begin();
  const old=await f.search();
  await f.call(old.handle);
  f.policy.change({instance:'fixture',expected:1,plugin:'desktop-runner',enabled:false,confirmed:true});
  await Promise.all([f.tools.disableDesktop(),f.tools.disableDesktop()]);
  expect(f.events.filter(e=>e==='close 0.13.2')).toHaveLength(1);
  expect(f.tools.desktopReturned()).toBe(true);
  f.policy.change({instance:'fixture',expected:2,plugin:'desktop-runner',enabled:true,confirmed:true});
  expect(await f.search()).toBeUndefined();
  expect((await f.send('search',{query:'runner.exec',origin:'testing'})).matches[0]).toMatchObject({name:'runner.exec'});
  await f.begin();expect(await f.search()).toMatchObject({name:'desktop.inspect'});
 }finally{await f.close();}
});

it('keeps an unacknowledged stop pending without a second dispatch or blocking ordinary commands',async()=>{
 const f=await setup('codex',false,undefined,{stopFails:true});
 try{
  await f.begin();
  const old=await f.search();
  await f.call(old.handle);
  f.policy.change({instance:'fixture',expected:1,plugin:'desktop-runner',enabled:false,confirmed:true});
  expect(await f.tools.disableDesktop()).toBe(false);
  expect(await f.tools.disableDesktop()).toBe(false);
  expect(f.tools.maintenanceBlocked()).toBe(true);
  expect(f.events.filter(e=>e==='close 0.13.2')).toHaveLength(1);
  expect((await f.send('search',{query:'runner.exec',origin:'testing'})).matches[0]).toMatchObject({name:'runner.exec'});
  expect(await f.search()).toBeUndefined();
 }finally{await f.close();}
});
