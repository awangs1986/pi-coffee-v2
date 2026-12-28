import {join} from 'node:path';
import {it,expect} from 'vitest';
import {sha256} from '../scripts/lib/artifacts.mjs';
import {RollingController} from '../scripts/lib/rolling-controller.mjs';
import {primeGroup,observeGroup} from '../scripts/lib/rolling-owner.mjs';
import * as members from '../scripts/lib/release-members.mjs';
import {rollingFixture} from './rolling-fixture.js';

const id='runner.inspect';
type Fixture=Awaited<ReturnType<typeof rollingFixture>>;
function operator(f:Fixture,driver=members,instance=f.controllers) {
 const data={assertHeld(){},observe:()=>({ownerEpoch:'fixture',mount:'same',format:1,writer:'held',
   checkpoint:'idle',recovery:'idle',rollbackProtected:true})};
 return new RollingController({controllers:instance,root:join(f.root,'state'),minimumBytes:1,members:driver,data,
   probe:()=>observeGroup(instance)});
}
function request(f:Fixture,operationId:string,expectedGeneration:number,plugin?:string) {
 return {receipt:f.receipt,options:f.options,operationId,expectedGeneration,plugin,side:'active'};
}
async function up(f:Fixture) {
 await primeGroup(f.controllers,f.receipt,f.options,'active');
 const control=operator(f);
 expect(await control.apply({...request(f,'up',0),side:'target'})).toMatchObject({status:'active',generation:1});
 return control;
}

it('refuses unrelated changes on the plugin-only operator path and retains in-flight leases',async()=>{
 const f=await rollingFixture();
 try{
  await primeGroup(f.controllers,f.receipt,f.options,'active');
  const control=operator(f),old=f.controllers.tools.reader()!;
  const input={...request(f,'upgrade',0),side:'target',plugin:undefined};
  try{
   await expect(control.upgradePlugin(input,id)).rejects.toThrow(/standalone/);
   for(const key of ['client','handler','logic']){
    f.target.parts[key]={...f.active.parts[key]};
    f.scope.selection.target[key]={...f.scope.selection.active[key]};
   }
   f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
   const before=f.controllers.host.observe().activePid;
   expect(await control.upgradePlugin(input,id)).toMatchObject({status:'active',generation:1});
   const current=f.controllers.tools.reader()!;
   try{
    expect(await current.inspect({platform:'windows',purpose:'testing'})).toBe('v2');
    expect(await old.inspect({platform:'windows',purpose:'testing'})).toBe('v1');
   }finally{current.release();}
   expect(f.controllers.host.observe().activePid).toBe(before);
   expect(await control.apply(request(f,'retire',1,id))).toMatchObject({status:'active',side:'active'});
  }finally{old.release();}
 }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('rolls back just the selected plugin, then restores the rest without reloading the failed plugin',async()=>{
 const f=await rollingFixture();
 try{
  const control=await up(f),{controllers}=f;
  const web=controllers.web.observe().activePid,host=controllers.host.observe().activePid;
  const failed=controllers.tools.current(id)!;
  const pid=controllers.tools.observe(failed).pid!;
  if(!pid||pid<=1||pid===process.pid)throw Error('No isolated reader');
  process.kill(pid,'SIGKILL');
  await expect(observeGroup(controllers)).rejects.toThrow();
  const input=request(f,'repair',1,id);
  const result=await control.apply(input);
  expect(result).toMatchObject({generation:2,status:'active',combination:f.receipt.combinationSha256,
    side:'target',rolledBackPlugins:[id]});
  expect(controllers.web.observe().activePid).toBe(web);
  expect(controllers.host.observe().activePid).toBe(host);
  expect(f.digest('client')).toBe(f.target.parts.client.digest);
  const restored=controllers.tools.current(id)!;
  expect(restored.digest).toBe(f.active.parts[id].digest);
  const reader=controllers.tools.reader()!;
  try{expect(await reader.inspect({platform:'windows',purpose:'testing'})).toBe('v1');}finally{reader.release();}
  expect(await operator(f).apply(input)).toEqual(result);
  await expect(control.apply(request(f,'repair',1))).rejects.toThrow('conflict');
  expect(await operator(f).apply(request(f,'group',2))).toMatchObject({generation:3,status:'active',side:'active'});
  expect(controllers.tools.current(id)).toBe(restored);
  expect(controllers.web.observe().commit).toBe(f.active.commit);
  expect(controllers.host.observe().commit).toBe(f.active.commit);
  expect(f.digest('client')).toBe(f.active.parts.client.digest);
  expect(await observeGroup(controllers)).toBe(true);
 }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('refuses invalid plugin targets, stale or unrecorded combinations and changed member origins',async()=>{
 const f=await rollingFixture();
 try{
  const control=await up(f),current=await control.status();
  const input=request(f,'part',1,id);
  await expect(control.apply({...input,side:'target'})).rejects.toThrow();
  for(const plugin of ['logic','client','desktop-runner','other','',null]) {
   await expect(control.apply({...input,plugin})).rejects.toThrow();
  }
  await expect(control.apply({...input,expectedGeneration:0})).rejects.toThrow('generation');
  const other=structuredClone(f.receipt);
  other.scope.releases[f.active.commit].fingerprint=sha256('different');
  other.combinationSha256=sha256(JSON.stringify(other.scope));
  await expect(control.apply({...input,receipt:other})).rejects.toThrow();
  const fresh=new RollingController({...control,root:join(f.root,'missing')});
  await expect(fresh.apply({...input,expectedGeneration:0})).rejects.toThrow();
  expect(await control.status()).toEqual(current);
  expect(f.digest(id)).toBe(f.target.parts[id].digest);
  (await f.prepare('logic','active')).activate();
  await expect(control.apply(input)).rejects.toThrow('baseline');
  expect(f.digest(id)).toBe(f.target.parts[id].digest);
  expect(await control.status()).toEqual(current);
 }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('reopens only the recorded mixed origins and never needs the failed reader executable',async()=>{
 const {restoredSelection}=await import('../scripts/lib/rolling-owner.mjs');
 const {writeFile}=await import('node:fs/promises');
 const f=await rollingFixture(),fresh=await rollingFixture();
 try {
  const control=await up(f);
  const complete=await control.status();
  expect(()=>restoredSelection(f.receipt,{...complete,sources:sha256('other')})).toThrow();
  await control.apply(request(f,'rollback-reader',1,id));
  const current=await control.status();
  const other=structuredClone(f.receipt);
  other.scope.releases[f.target.commit].fingerprint=sha256('different');
  other.combinationSha256=sha256(JSON.stringify(other.scope));
  for(const invalid of [{sources:sha256('other')},{view:complete.view},{status:'review'},{pending:{}},
    {rolledBackPlugins:['logic']},{rolledBackPlugins:[id,id]},{rolledBackPlugins:[]}]){
   expect(()=>restoredSelection(f.receipt,{...current,...invalid})).toThrow();
  }
  expect(()=>restoredSelection(other,current)).toThrow();
  await Promise.all([f.controllers.host.close(),f.controllers.web.close(),f.controllers.tools.close()]);
  const broken=join(f.options.packages,f.target.commit+'-host',f.scope.selection.target[id].files[0]);
  await writeFile(broken,'throw Error("must not load")');
  const {side,rolledBackPlugins}=restoredSelection(f.receipt,current);
  await primeGroup(fresh.controllers,f.receipt,f.options,side,rolledBackPlugins);
  expect(fresh.controllers.host.observe().commit).toBe(f.target.commit);
  expect(fresh.controllers.web.observe().commit).toBe(f.target.commit);
  const recovered=fresh.controllers.tools.current(id)!;
  expect(recovered.digest).toBe(f.active.parts[id].digest);
  const reader=fresh.controllers.tools.reader()!;
  try{expect(await reader.inspect({platform:'windows',purpose:'testing'})).toBe('v1');}finally{reader.release();}
  expect(await operator(f,members,fresh.controllers).apply(request(f,'remaining',2))).toMatchObject({status:'active',generation:3});
  expect(fresh.controllers.tools.current(id)).toBe(recovered);
 } finally {await fresh.close();await f.close();}
},30000);

it.runIf(process.platform==='linux').each(['intent','published','remaining'])(
 'reconciles an interrupted %s rollback with its original member identity and without replay',async fault=>{
  const f=await rollingFixture();
  try{
   const control=await up(f);
   if(fault==='remaining')await control.apply(request(f,'repair',1,id));
   const input=fault==='remaining'?request(f,'remaining',2):request(f,'part',1,id);
   const commits:string[]=[];
   const driver={...members,async prepareMember(...args:any[]){
    const item=await members.prepareMember(...args);
    return {...item,activate(){
     if(fault==='intent')throw Error('interrupted');
     item.activate();
     commits.push(args[3]);
     if(fault==='published'||commits.length===3)throw Error('interrupted');
    }};
   }};
   await expect(operator(f,driver).apply(input)).rejects.toThrow('interrupted');
   const recorded=f.controllers.tools.current(id);
   const next=operator(f);
   await expect(next.reconcile({...input,plugin:fault==='remaining'?id:undefined})).rejects.toThrow('pending');
   expect(await next.result(input.operationId)).toMatchObject({status:'pending'});
   expect(await next.reconcile(input)).toMatchObject({status:fault==='intent'?'aborted':'active'});
   expect(f.controllers.tools.current(id)).toBe(recorded);
   expect(f.digest(id)).toBe((fault==='intent'?f.target:f.active).parts[id].digest);
   if(fault==='published'){
    expect(await next.status()).toMatchObject({generation:2,rolledBackPlugins:[id]});
    expect(await next.apply(request(f,'finish',2))).toMatchObject({status:'active',generation:3});
   }else expect((await next.status()).rolledBackPlugins).toBeUndefined();
   expect(commits).toEqual(fault==='intent'?[]:fault==='published'?[id]:['client','handler','logic']);
  }finally{await f.close();}
 },30000);

it.runIf(process.platform==='linux')('requires the original plugin source even if an out-of-band reader has identical bytes',async()=>{
 const f=await rollingFixture();
 try{
  const control=await up(f),current=await control.status();
  const part=f.target.parts[id],source=f.scope.selection.target[id];
  const unrecorded=await f.controllers.tools.prepare({id,version:part.version,digest:part.digest,
   root:join(f.options.packages,f.target.commit+'-host'),entry:source.files[0]});
  f.controllers.tools.activate(unrecorded,part.digest);
  await expect(control.apply(request(f,'rollback',1,id))).rejects.toThrow('baseline');
  expect(await control.status()).toEqual(current);
  expect(f.controllers.tools.current(id)).toBe(unrecorded);
 } finally {await f.close();}
},30000);

it.runIf(process.platform==='linux')('can restore the desktop declaration and the reader separately without touching a device',async()=>{
 const {DesktopReleases}=await import('../src/host/tool-registry/desktop-releases.js');
 const f=await rollingFixture(),desktop=new DesktopReleases(),key='desktop-runner';
 try {
  await primeGroup(f.controllers,f.receipt,f.options,'active');
  Object.assign(f.controllers,{desktop});
  // The exercise supplies inert declarations instead of loading a device
  // package. The actual desktop controller still enforces coexistence and pins.
  for(const side of ['active','target'] as const){
   const version=side==='active'?'0.13.2':'0.13.3';
   f[side].parts[key]={kind:'plugin',version,digest:sha256(version),assets:sha256('fixed'),coexist:true};
   f.scope.selection[side][key]={role:'host',commit:f[side].commit,files:['node_modules/@pi-coffee/desktop-provider/index.js']};
  }
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  const prepare=(side:'active'|'target')=>{
   const part=f[side].parts[key];
   return desktop.prepare({...part,id:key,load:async()=>({id:key,version:part.version,capabilities:[
    {name:'desktop.status',effect:'read',description:'Status',inputSchema:{type:'object'}},
    {name:'desktop.inspect',effect:'observe',description:'Inspect',inputSchema:{type:'object'}},
    {name:'desktop.run',effect:'write',description:'Send',inputSchema:{type:'object'}},
   ],open:async()=>{throw Error('No device access');}})});
  };
  desktop.activate(await prepare('active'),undefined);
  const driver={...members,
   readMember(...args:any[]){
    if(args[1]!==key)return members.readMember(...args);
    return desktop.current()?.digest;
   },
   async prepareMember(...args:any[]){
    if(args[3]!==key)return members.prepareMember(...args);
    const expected=desktop.current()!.digest;
    const next=await prepare(args[4]);
    return {assertReady:()=>desktop.assertReady(next,expected),activate:()=>desktop.activate(next,expected),
      discard:()=>desktop.discard(next)};
   }};
  const control=operator(f,driver);
  await control.apply({...request(f,'up',0),side:'target'});
  const reader=f.controllers.tools.current(id),held=desktop.acquire('fixture','task')!;
  try {
   expect(held.provider.version).toBe('0.13.3');
   const input=request(f,'restore-desktop',1,key);
   expect(await control.apply(input)).toMatchObject({status:'active',generation:2,rolledBackPlugins:[key]});
   expect(f.controllers.tools.current(id)).toBe(reader);
   expect(held.provider.version).toBe('0.13.3');
   const fresh=desktop.acquire('fixture','task')!;
   try{expect(fresh.provider.version).toBe('0.13.2');}finally{fresh.release();}
   const restored=desktop.current();
   expect(await control.apply(request(f,'restore-reader',2,id))).toMatchObject({status:'active',rolledBackPlugins:[key,id]});
   expect(f.digest(id)).toBe(f.active.parts[id].digest);
   expect(await control.apply(request(f,'finish',3))).toMatchObject({status:'active',generation:4,side:'active'});
   expect(desktop.current()).toBe(restored);
   expect(held.provider.version).toBe('0.13.3');
  } finally {held.release();}
 } finally {await desktop.shutdown();await f.close();}
},30000);

it.runIf(process.platform==='linux')('keeps the current route if plugin rollback loses its archive, data gate or release lock',async()=>{
 const {writeFile,readFile}=await import('node:fs/promises');
 const f=await rollingFixture();
 try{
  const control=await up(f),current=await control.status(),before=f.controllers.tools.current(id);
  const input=request(f,'repair',1,id);
  const path=join(f.options.archive,f.active.commit,'packages',f.active.commit+'-host',f.scope.selection.active[id].files[0]);
  const bytes=await readFile(path);
  await writeFile(path,'damaged reader');
  await expect(control.apply(input)).rejects.toThrow('digest');
  await writeFile(path,bytes);
  const busy=new RollingController({...control,data:{assertHeld(){},observe:()=>({writer:'held',mount:'same',
    ownerEpoch:'fixture',format:1,recovery:'busy',checkpoint:'idle',rollbackProtected:true})}});
  await expect(busy.apply(input)).rejects.toThrow('recovery');
  await control.lock(async()=>{await expect(operator(f).apply(input)).rejects.toThrow('locked');});
  expect(await control.status()).toEqual(current);
  expect(f.controllers.tools.current(id)).toBe(before);
  expect(await control.apply(input)).toMatchObject({status:'active',generation:2});
 } finally {await f.close();}
},30000);

it.runIf(process.platform==='linux')('records a full restoration when the selected plugin was the only changed member',async()=>{
 const f=await rollingFixture();
 try{
  for(const key of ['client','handler','logic']){
   f.target.parts[key]={...f.active.parts[key]};
   f.scope.selection.target[key]={...f.scope.selection.active[key]};
  }
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  const control=await up(f),host=f.controllers.host.observe().activePid;
  const restored=await control.apply(request(f,'repair',1,id));
  expect(restored).toMatchObject({side:'active',commit:f.active.commit,status:'active',generation:2});
  expect(restored.rolledBackPlugins).toBeUndefined();
  expect(f.controllers.host.observe().activePid).toBe(host);
  expect(f.digest(id)).toBe(f.active.parts[id].digest);
 }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('will not select a prior plugin marked for maintenance even in a READY group',async()=>{
 const f=await rollingFixture();
 try{
  await primeGroup(f.controllers,f.receipt,f.options,'active');
  f.active.parts[id].privileged=true;
  f.receipt.combinationSha256=sha256(JSON.stringify(f.scope));
  const control=operator(f);
  await control.apply({...request(f,'up',0),side:'target'});
  const current=await control.status();
  await expect(control.apply(request(f,'unsafe',1,id))).rejects.toThrow('maintenance');
  expect(f.digest(id)).toBe(f.target.parts[id].digest);
  expect(await control.status()).toEqual(current);
 }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux')('consumes an approved plugin intent once, checks its receipt, then returns the remaining group',async()=>{
 const {randomUUID}=await import('node:crypto');
 const {mkdir}=await import('node:fs/promises');
 const {publishRollback}=await import('../src/shared/release-rollback.js');
 const {Rollbacks}=await import('../src/web/release-rollback.js');
 const {consumeRollback}=await import('../scripts/lib/release-rollback.mjs');
 const f=await rollingFixture();
 try{
  const controller=await up(f),directory=f.root,owner='id:4',operators=[owner];
  for(const area of ['intents','claims','receipts'])await mkdir(join(directory,area),{mode:0o700});
  const store=new Rollbacks({directory,operators});
  const submit=async(generation:number,plugin:string|null,expired=false)=>{
   const operationId=randomUUID(),target=plugin?f.target:f.active;
   await publishRollback(directory,'intents',operationId,{schemaVersion:1,owner,
    expiresAt:Date.now()+(expired?-1:60000),request:{operationId,confirmed:true,generation,plugin,
     key:'approved',commit:target.commit,version:target.version,planSha256:f.receipt.combinationSha256}});
   return operationId;
  };
  let checks=0,healthy=true;
  const consume=(operationId:string)=>consumeRollback({directory,operators,controller,operationId,
   resolve:async(key:string)=>key==='approved'?{receipt:f.receipt,options:f.options}:undefined,
   authorize:async()=>true,inspect:async()=>({busy:0,devices:false,writes:false,backupReady:true,
    rollbackProtected:true,queues:{pending:0,unknown:0,digest:'f'.repeat(64)}}),
   verify:async()=>{checks++;if(!healthy)throw Error('Lost health read');return observeGroup(f.controllers);}});
  const expired=await submit(1,id,true);
  expect((await consume(expired)).state).toBe('blocked');
  const prior=f.controllers.host.observe().activePid;
  const part=await submit(1,id);
  healthy=false;
  expect((await consume(part)).state).toBe('unconfirmed');
  expect(await controller.status()).toMatchObject({generation:2,rolledBackPlugins:[id]});
  healthy=true;
  expect((await consume(part)).state).toBe('partial_rollback');
  expect(await store.status(owner,part)).toMatchObject({state:'partial_rollback',generation:2});
  await expect(store.status('id:5',part)).rejects.toMatchObject({status:404});
  expect((await consume(part)).state).toBe('partial_rollback');
  expect(checks).toBe(2);
  expect(f.controllers.host.observe().activePid).toBe(prior);
  expect(f.digest('client')).toBe(f.target.parts.client.digest);
  expect((await consume(await submit(1,null))).state).toBe('blocked');
  const whole=await submit(2,null);
  expect((await consume(whole)).state).toBe('rolled_back');
  expect(await store.status(owner,whole)).toMatchObject({state:'rolled_back',generation:3,commit:f.active.commit});
  expect(await controller.status()).toMatchObject({generation:3,side:'active'});
  expect(f.digest('client')).toBe(f.active.parts.client.digest);
 }finally{await f.close();}
},30000);

it.runIf(process.platform==='linux').each(['sources','plugin','selection'])(
 'does not certify a changed %s after a rollback receipt was lost',async drift=>{
 const {randomUUID}=await import('node:crypto');
 const {mkdir}=await import('node:fs/promises');
 const {publishRollback,intentDigest}=await import('../src/shared/release-rollback.js');
 const {consumeRollback}=await import('../scripts/lib/release-rollback.mjs');
 const f=await rollingFixture();
 try{
  const directory=f.root,owner='id:4',operationId=randomUUID();
  for(const area of ['intents','claims','receipts'])await mkdir(join(directory,area),{mode:0o700});
  const intent={schemaVersion:1,owner,expiresAt:Date.now()+60000,
   request:{operationId,confirmed:true,generation:1,plugin:id,key:'approved',
    commit:f.target.commit,version:f.target.version,planSha256:f.receipt.combinationSha256}};
  await publishRollback(directory,'intents',operationId,intent);
  await publishRollback(directory,'claims',operationId,{schemaVersion:1,operationId,owner,intentDigest:intentDigest(intent)});
  const result={operationId,generation:2,status:'active',side:'target',combination:f.receipt.combinationSha256,
    commit:f.target.commit,view:'1'.repeat(64),sources:'2'.repeat(64),plugin:id,rolledBackPlugins:[id]};
  const changed=drift==='sources'?{sources:'3'.repeat(64)}:
    drift==='plugin'?{plugin:undefined}:{rolledBackPlugins:[id,'desktop-runner']};
  let writes=0;
  const controller={result:async()=>result,status:async()=>({...result,...changed}),applyRollback:async()=>{writes++;}};
  const run=()=>consumeRollback({directory,operationId,operators:[owner],controller,authorize:async()=>true,
   resolve:async()=>{throw Error('unexpected resolution');},inspect:async()=>({}),verify:async()=>true});
  expect((await run()).state).toBe('review');
  expect((await run()).state).toBe('review');
  expect(writes).toBe(0);
 }finally{await f.close();}
});
