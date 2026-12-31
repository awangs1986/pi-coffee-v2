import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it,onTestFinished,vi} from 'vitest';
import {resolveAuthorizedWindowsTurn} from '../src/host/desktop-authority.js';
import {R16} from '../src/host/desktop-artifacts.js';
import {createR16Provider} from '../src/host/desktop-r16.js';
import {RunnerManager} from '../src/host/runners.js';
import * as operations from '../src/host/tool-registry/operations.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {r16Fixture} from './fixtures/r16-channel.js';
import {throughWorkTools} from './fixtures/work-tool-bridge.js';

const assets=process.env.PI_COFFEE_R16_TEST_ASSETS;
const row={name:'fixture',username:'dedicated',platform:'windows',host:'shared.invalid',port:22,workdir:''};
const engines=['codex','pi'] as const;
type Invoke=Parameters<Parameters<typeof throughWorkTools>[2]>[0]['invoke'];

// Load the pinned consumer package. Only the Windows wire peer and the SSHME
// readiness probe are synthetic. No login, Windows session or live model.
async function fixture(engine:typeof engines[number],mode:'view'|'business'){
 const root=await mkdtemp(join(tmpdir(),'r16-bridge-'));
 onTestFinished(()=>rm(root,{recursive:true,force:true}));
 const {channel,sent,contexts}=r16Fixture();
 const provider=await createR16Provider({root:join(root,'provider'),assets:assets!,mode,tasks:['scope/task'],channel});
 const tools=new CoffeeTools(provider);
 const server=createServer((req,res)=>{void tools.handle(req,res);});
 onTestFinished(async()=>{
  server.closeAllConnections();
  server.close();
  await tools.close();
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/coffee-tools';
 const manager=new RunnerManager(join(root,'testing'));
 const sshme=new RunnerManager(join(root,'personal'),'sshme');
 manager.run=async()=>{throw Error('unexpected SSH operation');};
 await manager.handleWeb({action:'save',runner:row});
 const [dedicated]=(await manager.list()).runners;
 const open=(scope:string,task:string)=>{
  const endpoint=tools.open(url,{scope,task,engine,projectIdentity:'a'.repeat(64),generation:'1',workspace:root,current:async()=>true,manager,sshme});
  endpoint.updateClient({ready:true,images:false});
  return endpoint;
 };
 const endpoint=open('scope','task');
 return {tools,open,endpoint,sshme,dedicated,sent,contexts,provider,manager};
}

async function search(invoke:Invoke,query:string,origin:'testing'|'sshme'='testing'):Promise<string>{
 const intent=origin==='testing'?'test':'assist';
 const result=await invoke('search',{query,origin,intent});
 expect(result.report.matches[0]).toMatchObject({name:query,origin,intent,handle:expect.any(String)});
 return result.report.matches[0].handle;
}

describe.skipIf(!assets)('R16 release through the Work registry',()=>{
 it.each(engines)('%s limits view to the selected scope and task without opening a channel on discovery',async engine=>{
  const {tools,open,endpoint,dedicated,sent,contexts}=await fixture(engine,'view');
  await tools.begin('scope','task','查看应用','web-view');
  let inspect:string;
  await throughWorkTools(engine,endpoint,async({invoke})=>{
   const status=await search(invoke,'desktop.status');
   inspect=await search(invoke,'desktop.inspect');
   expect((await invoke('search',{query:'desktop.run',origin:'testing'})).report.matches).toEqual([]);
   expect(await invoke('status',{handle:status,arguments:{}})).toMatchObject({isError:false,report:{
    status:'observed',state:'unverified',access:'view',purpose:'testing',alias:dedicated.id.slice(0,8)}});
   expect(contexts).toEqual([]);
   const read=await invoke('inspect',{handle:inspect,arguments:{window:'Document'}});
   expect(read).toMatchObject({isError:false,report:{origin:'testing',purpose:'testing',intent:'test',
    status:'observed',windowId:'w1',access:'view',view:'v1',alias:dedicated.id.slice(0,8)}});
   expect(contexts).toMatchObject([{scope:'scope',task:'task',generation:'1',mode:'view',target:{domain:'testing'}}]);
   expect(read.report.revision).toBe(contexts[0].target.revision.slice(0,12));
   expect(await invoke('status',{handle:status,arguments:{}})).toMatchObject({isError:false,report:{
    state:'connected',access:'view',buildId:R16.buildId,profile:R16.profile,assistantVersion:R16.version,
    scheduler:{engine:'rust',protocol:R16.protocol}}});
   expect(await invoke('inspect',{handle:inspect,arguments:{window:'w1',requestControl:true}}))
    .toMatchObject({isError:true,report:{status:'refused',dispatch:'not_sent',reason:'view_only'}});
  });
  for(const [scope,task] of [['scope','other'],['other','task']]){
   const outside=open(scope,task);
   await tools.begin(scope,task,'查看应用','web-outside');
   await throughWorkTools(engine,outside,async({invoke})=>{
    expect((await invoke('search',{query:'desktop.inspect',origin:'testing'})).report)
     .toMatchObject({matches:[],reason:'provider_unavailable'});
    expect(await invoke('inspect',{handle:inspect,arguments:{window:'Document'}}))
     .toMatchObject({isError:true,report:{reason:'stale_handle',dispatch:'not_sent'}});
    const target=await search(invoke,'runner.inspect');
    expect(await invoke('target',{handle:target,arguments:{}})).toMatchObject({isError:false,report:{
     purpose:'testing',alias:dedicated.id.slice(0,8),state:'configured'}});
   });
  }
  expect(contexts).toHaveLength(1);
  expect(sent.filter(m=>m.name==='inspect'||m.name==='run')).toMatchObject([{name:'inspect',args:{window:'Document'}}]);
 },30000);

 it.each(engines)('%s keeps personal observation and an authorized dedicated operation on their own R16 bindings',async engine=>{
  const {tools,endpoint,sshme,dedicated,sent,contexts}=await fixture(engine,'business');
  const home=sshme.forConversation('task');
  home.run=async(_id,op)=>{
   if(op.kind!=='test')throw Error('unexpected SSH operation');
   return {code:0,stdout:'coffee-runner-ready',stderr:''};
  };
  const saved=await home.handle({action:'save',runner:{...row,username:'personal'}}) as
   {runner:{id:string};desktopRevision:string};
  const first=await home.handle({action:'sshme',id:saved.runner.id,request:'只看我的电脑，另在测试机验证',
   multiResource:true,desktopForTurn:true,desktopRevision:saved.desktopRevision}) as {prompt:string;requestId:string};
  expect(await tools.begin('scope','task',first.prompt,first.requestId)).toBe(true);
  await throughWorkTools(engine,endpoint,async({invoke})=>{
   const personal=await search(invoke,'desktop.inspect','sshme');
   const testing=await search(invoke,'desktop.inspect');
   const write=await search(invoke,'desktop.run');
   expect((await invoke('search',{query:'desktop.run',origin:'sshme'})).report.matches).toEqual([]);
   expect(await invoke('inspect',{handle:personal,arguments:{window:'Document',purpose:'testing'}}))
    .toMatchObject({isError:true,report:{origin:'sshme',reason:'invalid_arguments',dispatch:'not_sent'}});
   expect(contexts).toEqual([]);
   const read=await invoke('inspect',{handle:personal,arguments:{window:'Document'}});
   expect(read).toMatchObject({isError:false,report:{origin:'sshme',purpose:'sshme',intent:'assist',
    alias:saved.runner.id.slice(0,8),status:'observed',windowId:'w1',access:'view'}});
   const control={window:read.report.windowId,requestControl:true};
   expect(await invoke('inspect',{handle:personal,arguments:control}))
    .toMatchObject({isError:true,report:{reason:'view_only',dispatch:'not_sent'}});
   // Both devices return the same IDs. Reading one must not grant the other.
   expect(await invoke('inspect',{handle:testing,arguments:control}))
    .toMatchObject({isError:true,report:{reason:'inspect_first',dispatch:'not_sent',purpose:'testing'}});
   const target=await invoke('inspect',{handle:testing,arguments:{window:'Document'}});
   expect(target).toMatchObject({isError:false,report:{origin:'testing',purpose:'testing',intent:'test',
    alias:dedicated.id.slice(0,8),status:'observed',windowId:'w1',access:'view'}});
   expect(contexts).toMatchObject([
    {scope:'scope',task:'task',mode:'view',target:{domain:'sshme'}},
    {scope:'scope',task:'task',mode:'control',target:{domain:'testing'}}
   ]);
   expect(contexts.map(b=>b.target.revision.slice(0,12))).toEqual([read.report.revision,target.report.revision]);
   expect(read.report.revision).not.toBe(target.report.revision);
   const edit=await invoke('inspect',{handle:testing,arguments:{window:target.report.windowId,requestControl:true}});
   expect(edit).toMatchObject({isError:false,report:{access:'control',view:'v1',purpose:'testing'}});
   const args={base:edit.report.view,steps:[{op:'set',ref:'r1',value:'fixture'}]};
   expect(await invoke('run',{handle:write,arguments:{...args,operationId:'forged'}}))
    .toMatchObject({isError:true,report:{reason:'invalid_arguments',dispatch:'not_sent'}});
   const result=await invoke('run',{handle:write,arguments:args});
   expect(result).toMatchObject({isError:false,report:{status:'delivered',dispatch:'sent',canReplay:false,
    purpose:'testing',alias:dedicated.id.slice(0,8),operationId:expect.any(String)}});
   expect(sent.filter(m=>m.name==='run')).toMatchObject([{args:{...args,operationId:result.report.operationId}}]);
   expect(sent.filter(m=>m.name==='inspect')).toHaveLength(3);
   expect(JSON.stringify([read,target,edit,result])).not.toMatch(/shared\.invalid|runners\.json/);
  });
 },30000);
});

describe.skipIf(!assets)('isolated named Work login',()=>{
 it.each(engines)('%s discovers saved Windows in its own domain, with no special login, process or document authority',async engine=>{
  const {tools,endpoint,sshme,sent,contexts,provider}=await fixture(engine,'business');
  const store=sshme.forConversation('task').connections,project='a'.repeat(64);
  const password='private-'+crypto.randomUUID();
  await store.add(project,{name:'Build',username:'builder',host:'build.invalid',platform:'windows',port:2201,password},()=>true);
  const [record]=(await store.snapshot(project)).rows;
  const open=provider.open.bind(provider);
  const visits:string[]=[];
  provider.open=async b=>{
   const grant=await resolveAuthorizedWindowsTurn(b);
   expect(grant).toMatchObject({purpose:'saved',mode:'view'});
   expect(grant?.saveTarget).toBeUndefined();
   expect(provider.work?.(b)).toBeUndefined();
   await grant!.withConnection!((row,_path,secret)=>{
    expect(secret===password).toBe(true);
    expect(row).toMatchObject({host:'build.invalid',port:2201,username:'builder'});
    visits.push(row.host);
   });
   return open(b);
  };
  await tools.begin('scope','task','只读查看 Build 的库存窗口','web-saved');
  await throughWorkTools(engine,endpoint,async({invoke})=>{
   const search=async(query:string)=>(await invoke('search',{query,target:record.target})).report;
   expect((await search('runner.exec')).matches[0]).toMatchObject({origin:'saved'});
   expect((await search('runner.transfer')).matches[0]).toMatchObject({origin:'saved'});
   const found=await search('desktop.inspect');
   expect(found.matches[0]).toMatchObject({name:'desktop.inspect',origin:'saved',target:record.target,
    invoke:{tool:engine==='pi'?'call':'inspect'}});
   expect(visits).toEqual([]);expect(sent).toEqual([]);
   expect((await search('desktop.run')).matches).toEqual([]);
   const {handle,invoke:next}=found.matches[0];
   const observe=async()=>invoke(next.tool,{handle,arguments:{window:'Fixture',image:false}});
   const observed=await observe();
   expect(observed.report).toMatchObject({purpose:'saved',target:record.target,access:'view',status:'observed'});
   expect(JSON.stringify(observed)).not.toContain(password);
   expect(visits).toEqual(['build.invalid']);
   expect(contexts).toMatchObject([{target:{domain:'saved'},mode:'view'}]);
   await store.forget(project,record.target);
   expect((await observe()).report).toMatchObject({dispatch:'not_sent'});
   expect(sent.filter(m=>m.name==='inspect')).toHaveLength(1);
   expect(sent.some(m=>m.name==='run')).toBe(false);
  });
 },30000);
});

describe.skipIf(!assets)('native SSH desktop handoff',()=>{
 it.each(engines)('%s uses the original independent login for one GUI turn only',async engine=>{
  const {tools,endpoint,provider,sshme,contexts,sent}=await fixture(engine,'business');
  const secret='test-'+crypto.randomUUID();
  const probes:string[]=[];
  tools.temporary.run=async(row,password,known,op,fence)=>{
   expect(op).toMatchObject({kind:'test',requireKnownHost:true,signal:expect.any(AbortSignal)});
   expect(known).toBe(join(homedir(),'.ssh','known_hosts'));
   expect(password===secret).toBe(true);
   expect(await fence?.current()).toBe(true);
   probes.push(row.host);
   if(probes.length===1)return {code:255,stdout:'',stderr:'Host key verification failed.'};
   return {code:0,stdout:'coffee-runner-ready',stderr:''};
  };
  await tools.begin('scope','task','read the logs via native SSH','web-log');
  await tools.settle('scope','task');
  expect(sent).toEqual([]);
  await tools.begin('scope','task','open Notepad on that computer','web-gui');
  const original=provider.open.bind(provider);
  provider.open=async binding=>{
   const grant=await resolveAuthorizedWindowsTurn(binding);
   await grant!.withConnection!((row,_known,pw)=>{
    expect(row).toMatchObject({host:'independent.invalid',username:'ops',port:2202});
    expect(pw===secret).toBe(true);
   });
   return original(binding);
  };
  await throughWorkTools(engine,endpoint,async({invoke})=>{
   for(const selectors of [{origin:'sshme'},{target:'T1'},{platform:'linux'},{resume:'auto'},{job:'other'}]){
    expect((await invoke('search',{query:'desktop.ssh',...selectors})).report)
     .toMatchObject({reason:'invalid_query',dispatch:'not_sent'});
   }
   // An unrelated ambiguous continuation must not capture an explicit GUI handoff.
   const history=vi.spyOn(operations,'continuationChoices').mockResolvedValueOnce(
    ['one','two'].map(workRef=>({workRef,origin:'testing',intent:'test',name:'runner.exec',target:'other',pending:null})));
   const resume=()=>invoke('search',{query:'runner.exec',resume:'auto'});
   try{expect((await resume()).report.reason).toBe('ambiguous_work');}finally{history.mockRestore();}
   const hint=(await invoke('search',{query:'desktop.ssh'})).report;
   expect(hint).toMatchObject({name:'desktop.ssh',available:true,dispatch:'not_sent'});
   expect(hint.matches).toBeUndefined();
   expect(hint.next).toContain('"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_DESKTOP_LOGIN_CLI"');
   const child=spawn(process.execPath,['dist/src/host/tool-registry/desktop-ssh.js','independent.invalid','ops','2202','--password-stdin'],
    {env:{COFFEE_TOOLS_URL:endpoint.url,COFFEE_TOOLS_TOKEN:endpoint.token}});
   const exit=once(child,'close');
   let log='';child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
   child.stdin.end(secret+'\n');
   expect((await exit)[0]).toBe(0);
   expect(log).not.toContain(secret);
   const {target,search:nextSearch}=JSON.parse(log);
   expect(nextSearch).toEqual({query:'desktop.inspect',target});
   expect(target).toMatch(/^T[1-8]$/);
   const find=async(query:string)=>(await invoke('search',{query,target})).report;
   expect((await find('runner.exec')).matches).toEqual([]);
   expect((await invoke('search',{query:'desktop.inspect',target,intent:'test'})).report)
    .toMatchObject({reason:'intent_not_authorized',dispatch:'not_sent'});
   const read=await find('desktop.inspect');
   expect(read.matches[0]).toMatchObject({origin:'temporary',target});
   expect(sent).toEqual([]);expect(probes).toEqual([]);
   const inspect=async(window:string,requestControl=false)=>invoke('inspect',{handle:read.matches[0].handle,arguments:{window,requestControl}});
   expect((await inspect('Notepad')).report).toMatchObject({reason:'ssh_host_key_unverified',dispatch:'not_sent'});
   expect(sent).toEqual([]);
   expect((await inspect('Notepad')).report).toMatchObject({status:'observed',windowId:'w1',target,purpose:'temporary'});
   expect((await inspect('w1',true)).report).toMatchObject({status:'observed',access:'control'});
   const write=await find('desktop.run');
   const run=await invoke('run',{handle:write.matches[0].handle,arguments:{base:'v1',steps:[{op:'launch',ref:'notepad'}]}});
   expect(run.report).toMatchObject({status:'delivered',target,purpose:'temporary'});
   expect(JSON.stringify([read,run,sent,contexts])).not.toContain(secret);
   expect(probes).toEqual(['independent.invalid','independent.invalid']);
   expect(contexts).toMatchObject([{target:{domain:'saved'},mode:'control'}]);
   expect(sent.filter(m=>m.name==='run')).toHaveLength(1);
   expect((await resume()).report.reason).toBe('ambiguous_work');
   await tools.settle('scope','task');
   await tools.begin('scope','task','continue','web-after');
   expect((await invoke('search',{query:'connections'})).report.connections).toEqual([]);
   expect((await inspect('Notepad')).report.dispatch).toBe('not_sent');
   expect((await find('desktop.inspect')).matches).toEqual([]);
  });
  expect((await sshme.forConversation('task').connections.snapshot('a'.repeat(64))).rows).toEqual([]);
 },30000);
});

it.skipIf(!assets).each(['paused','unknown'])('blocks native GUI project tests when test policy is %s and allows non-test GUI',async state=>{
 const {tools,endpoint,manager,sent}=await fixture('pi','business');
 await tools.begin('scope','task','Windows project test then ordinary GUI','web-test-gui');
 const prepare=async(intent:string)=>fetch(endpoint.url,{method:'POST',
  headers:{authorization:'Bearer '+endpoint.token,'content-type':'application/json'},
  body:JSON.stringify({tool:'desktop.ssh',args:{host:'fixture.invalid',port:22,username:'ops',intent}})}).then(r=>r.json());
 const testing=await prepare('test');
 expect(testing).toMatchObject({status:'prepared',dispatch:'not_sent'});
 await mkdir(manager.root,{recursive:true,mode:0o700});
 await writeFile(join(manager.root,'testing-policy.json'),state==='paused'?'{"version":1,"pause":"all"}':'{', {mode:0o600});
 const reason=state==='paused'?'testing_paused':'testing_policy_unknown';
 expect(await prepare('test')).toMatchObject({reason,dispatch:'not_sent'});
 expect(await prepare('assist')).toMatchObject({reason,dispatch:'not_sent'});
 await throughWorkTools('pi',endpoint,async({invoke})=>{
  expect((await invoke('search',{query:'desktop.inspect',target:testing.target})).report)
   .toMatchObject({reason,dispatch:'not_sent',matches:[]});
 });
 await tools.settle('scope','task');
 tools.continueGoal('scope','task','web-test-gui');
 expect(await prepare('assist')).toMatchObject({reason,dispatch:'not_sent'});
 await tools.begin('scope','task','Read the current window for assistance','web-gui-only');
 const ordinary=await prepare('assist');
 expect(ordinary).toMatchObject({status:'prepared',dispatch:'not_sent'});
 await throughWorkTools('pi',endpoint,async({invoke})=>{
  const find=()=>invoke('search',{query:'desktop.inspect',target:ordinary.target});
  const read=(await find()).report.matches[0];
  expect(read).toMatchObject({intent:'assist',target:ordinary.target});
  expect((await invoke('search',{query:'desktop.ssh',intent:'test'})).report)
   .toMatchObject({reason,dispatch:'not_sent',matches:[]});
  expect((await invoke('inspect',{handle:read.handle,arguments:{window:'Document'}})).report)
   .toMatchObject({reason,dispatch:'not_sent'});
 });
 expect(sent).toEqual([]);
});

it.skipIf(!assets)('keeps one-use SSH login out of saved GUI and does not silently pick the dedicated Windows device',async()=>{
 const {tools,endpoint,sent}=await fixture('pi','business');
 const text='查看这台电脑';
 const input=tools.temporary.prepare('scope','task','1',text,[{host:'temp.invalid',port:22,username:'ops',platform:'windows',keyOnly:true}]);
 await tools.begin('scope','task',text,input.requestId);
 await throughWorkTools('pi',endpoint,async({invoke})=>{
  expect((await invoke('search',{query:'desktop.inspect',target:'T1'})).report)
   .toMatchObject({reason:'reusable_login_required',dispatch:'not_sent',matches:[]});
  expect((await invoke('search',{query:'runner.exec',target:'T1'})).report.matches[0]).toMatchObject({target:'T1'});
 });
 expect(sent).toEqual([]);
});

it.skipIf(!assets)('preserves a named observation and delivery as separate outcomes until Stop without replay',async()=>{
 const {tools,endpoint,sshme,sent,contexts}=await fixture('codex','business');
 const store=sshme.forConversation('task').connections,project='a'.repeat(64);
 await store.add(project,{name:'Design',username:'builder',host:'edit.invalid',platform:'windows',port:22,keyOnly:true},()=>true);
 const [{target}]=(await store.snapshot(project)).rows;
 await tools.begin('scope','task','编辑 Design 上的工程','web-edit');
 await throughWorkTools('codex',endpoint,async({invoke})=>{
  const query=async(name:string)=>(await invoke('search',{query:'desktop.'+name,target})).report.matches[0];
  const observe=await query('inspect'),action=await query('run');
  const inspect=(window:string,requestControl:boolean)=>invoke('inspect',{handle:observe.handle,arguments:{window,requestControl,image:false}});
  const write=()=>invoke('run',{handle:action.handle,arguments:{base:'v1',steps:[{op:'set',ref:'field',value:'sample'}]}});
  expect((await write()).report).toMatchObject({dispatch:'not_sent'});
  expect((await inspect('Document',false)).report).toMatchObject({status:'observed',access:'view'});
  expect((await inspect('w1',true)).report).toMatchObject({status:'observed',access:'control'});
  const reply=(await write()).report;
  expect(reply).toMatchObject({status:'delivered',dispatch:'sent',purpose:'saved',operationId:expect.any(String)});
  expect(contexts).toMatchObject([{target:{domain:'saved'}}]);
  await tools.begin('scope','task','停止','web-stop',undefined,true);
  expect((await write()).report).toMatchObject({dispatch:'not_sent'});
  expect(sent.filter(m=>m.name==='run')).toHaveLength(1);
 });
},30000);
