import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {expect} from 'vitest';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {requestTool} from '../src/host/tool-registry/client.js';
import type {rollingFixture} from './rolling-fixture.js';

const id='runner.inspect';
type Fixture=Awaited<ReturnType<typeof rollingFixture>>;
type Account='alice'|'bob';

function gate(){
 return {accepted:Promise.withResolvers<string>(),reply:Promise.withResolvers<void>()};
}

// A loopback registry shares only the exercise's reader controller. Device
// calls terminate here and leave a count independent of the Host receipts.
export async function openTools(f:Fixture,correlation:string){
 const releases=f.controllers.tools;
 const devices={alice:gate(),bob:gate()};
 const received:{scope:string;task:string;operationId:string}[]=[];
 const service=new CoffeeTools({
  id:'desktop-runner',version:'0.13.2',capabilities:[
   {name:'desktop.inspect',effect:'observe',description:'Observe',inputSchema:{type:'object',properties:{},additionalProperties:false}},
   {name:'desktop.run',effect:'write',description:'Send',inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}}
  ],
  async open(binding){
   const {scope,task}=binding;
   if((scope!=='alice'&&scope!=='bob')||task!==correlation||binding.target.purpose!=='testing')throw Error('Unexpected binding');
   return {async close(){},async invoke({name,operationId,signal}){
    if(name==='desktop.inspect')return {status:'ok',result:{status:'observed',view:scope,access:'control'}};
    received.push({scope,task,operationId});
    devices[scope].accepted.resolve(operationId);
    await devices[scope].reply.promise;
    if(signal.aborted||!await binding.current())return {status:'effect_unknown',result:{dispatch:'unknown'}};
    return {status:'ok',result:{status:'delivered',dispatch:'sent'}};
   }};
  }
 },releases);
 const server=createServer((req,res)=>{void service.handle(req,res);});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/coffee-tools';
 const pending:Promise<unknown>[]=[];
 async function close(){
  devices.alice.reply.resolve();devices.bob.reply.resolve();
  await Promise.allSettled(pending);
  // CoffeeTools.close also shuts down the controller owned by rollingFixture.
  for(const scope of ['alice','bob'])service.withdraw(scope,correlation);
  server.closeAllConnections();server.close();
 }
 async function channel(scope:Account,engine:'pi'|'codex'){
  const manager=new RunnerManager(join(f.root,'tools',scope));
  await manager.handleWeb({action:'save',desktopAllowed:true,runner:{
   name:scope,platform:'windows',username:'fixture',host:scope+'.invalid',port:22,workdir:''
  }});
  const endpoint=service.open(url,{scope,task:correlation,generation:'1',engine,manager,workspace:f.root,current:async()=>true});
  const begin=(request=correlation)=>service.begin(scope,correlation,'exercise',request);
  const send=async(name:string,args:object)=>{
   const reply=await requestTool({...endpoint,registry:true,access:'session'},name,args,undefined,crypto.randomUUID());
   const content=reply.content[0];
   if(content.type!=='text')throw Error('Missing tool report');
   return JSON.parse(content.text);
  };
  const search=async(query:string)=>(await send('search',{query})).matches[0];
  const call=(name:string,handle:string,args:object={})=>send(engine==='pi'?'call':name,{handle,arguments:args});
  let reader:string,device:string;
  async function discover(n:number){
   await begin();
   const match=await search(id);
   expect(match).toMatchObject({name:id,implementation:'1.0.'+n});
   reader=match.handle;
  }
  const read=()=>call('target',reader);
  const check=async(n:number)=>expect(await read()).toMatchObject({
   status:'observed',purpose:'testing',implementation:'1.0.'+n,summary:'v'+n
  });
  const run=()=>call('run',device,{base:scope});
  async function observe(){
   expect(await call('inspect',(await search('desktop.inspect')).handle)).toMatchObject({status:'observed',view:scope});
  }
  async function dispatch(){
   await observe();
   device=(await search('desktop.run')).handle;
   const result=run();
   pending.push(result);
   const operationId=await Promise.race([devices[scope].accepted.promise,result.then(()=>{throw Error('Device did not receive operation');})]);
   return {scope,task:correlation,operationId,result};
  }
  return {begin,search,read,check,discover,dispatch,run,observe,
   async receipt(operationId:string){
    device=(await search('desktop.run')).handle;
    expect(await run()).toMatchObject({operationId,status:'delivered',dispatch:'sent',replay:true,canReplay:false});
   }};
 }
 try{
  const alice=await channel('alice','codex'),bob=await channel('bob','pi');
  const before=releases.current(id)!;
  const activity=()=>service.toolActivity('alice',correlation);
  const refused={reason:'permission_revoked',dispatch:'not_sent'};
  let failed:typeof before;
  let held:Awaited<ReturnType<typeof bob.dispatch>>;
  let blocked:Awaited<ReturnType<typeof alice.dispatch>>;
  const onlyOriginals=()=>expect(received).toEqual([held,blocked].map(({scope,task,operationId})=>({scope,task,operationId})));
  return {
   async hold(){
    expect(before.digest).toBe(f.active.parts[id].digest);
    for(const user of [alice,bob]){await user.discover(1);await user.check(1);}
    held=await bob.dispatch();
    expect(await service.toolActivity('bob',correlation)).toMatchObject({inFlight:1});
   },
   async switched(){
    expect(f.digest(id)).toBe(f.target.parts[id].digest);
    // The other plugin's live request keeps its own endpoint. An idle
    // runner.inspect handle no longer holds a reader across a switch.
    expect(releases.observe(before).state).not.toBe('active');
    for(const user of [alice,bob])await user.check(2);
    devices.bob.reply.resolve();
    expect(await held.result).toMatchObject({operationId:held.operationId,status:'delivered',dispatch:'sent'});
    for(const user of [alice,bob]){await user.discover(2);await user.check(2);}
    await bob.receipt(held.operationId);
    expect(received).toEqual([{scope:'bob',task:correlation,operationId:held.operationId}]);
   },
   async fault(rollback?:()=>Promise<void>){
    blocked=await alice.dispatch();
    const bad=failed=releases.current(id)!;
    expect(bad.digest).toBe(f.target.parts[id].digest);
    // Terminate only the disposable reader child created by this fixture.
    const {pid}=releases.observe(bad);
    if(!pid||pid<=1||pid===process.pid)throw Error('Missing test reader child');
    process.kill(pid,'SIGKILL');
    expect(await bob.read()).toMatchObject({status:'error',reason:'effect_unknown',canReplay:false});
    if(rollback)await rollback();
    else await releases.rollback(bad);
    const recovered=releases.current(id)!;
    expect(recovered.digest).toBe(f.active.parts[id].digest);
    await bob.check(1);
    await bob.discover(1);await bob.check(1);
    expect(await activity()).toMatchObject({inFlight:1,revoked:false});
    expect(await service.operation('alice',correlation,blocked.operationId)).toMatchObject({status:'effect_unknown',canReplay:false});
    expect(await service.operation('bob',correlation,blocked.operationId)).toBeUndefined();
    await service.revokeTools('alice',correlation);
    devices.alice.reply.resolve();
    expect(await blocked.result).toMatchObject({status:'effect_unknown',canReplay:false});
    await expect.poll(activity).toMatchObject({revoked:true,unresolved:1,inFlight:0});
    expect(await alice.run()).toMatchObject(refused);
    onlyOriginals();
    expect(releases.current(id)).toBe(recovered);
    expect(releases.observe(recovered).state).toBe('active');
   },
   async restored(){
    expect(f.digest(id)).toBe(f.active.parts[id].digest);
    expect(await alice.run()).toMatchObject(refused);
    await alice.begin(correlation+'-new');
    expect(await alice.search('desktop.run')).toBeUndefined();
    expect(await activity()).toMatchObject({revoked:true,unresolved:1,inFlight:0});
    await bob.discover(1);await bob.check(1);await bob.observe();await bob.receipt(held.operationId);
    await expect.poll(()=>releases.observe(failed).state).toBe('retired');
    onlyOriginals();
   },
   close
  };
 }catch(error){await close();throw error;}
}
