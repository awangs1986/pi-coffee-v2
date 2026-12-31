import {afterEach,expect,it,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import type {ConnectionScope} from '../src/host/work-connections.js';

const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
const secret='synthetic-'+randomUUID();
async function sandbox(){
 const root=await mkdtemp(join(tmpdir(),'coffee-targets-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true}));
 return root;
}
async function setup(root:string,scope='alice',workspace=root){
 const manager=new RunnerManager(join(root,scope,'testing'));
 const sshme=new RunnerManager(join(root,scope,'personal'),'sshme');
 const tools=new CoffeeTools(),server=createServer((req,res)=>void (req.url==='/work-status'?
  tools.workStatus(req,res):tools.handle(req,res)));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools';
 cleanup.push(async()=>{await tools.close();server.closeAllConnections();server.close();});
 const received:string[]=[];
 tools.temporary.run=async(row,password)=>{
  if(password!==secret)throw Error('unexpected credential');
  received.push(row.host);
  return {code:0,stdout:row.host,stderr:''};
 };
 function work(engine:'pi'|'codex',task='work',projectId='main'){
  const projectIdentity=createHash('sha256').update(JSON.stringify([scope,task,projectId])).digest('hex');
  const endpoint=tools.open(url,{scope,task,engine,projectId,projectIdentity,manager,sshme,statusUrl:url.replace('coffee-tools','work-status'),
   workspace,generation:randomUUID(),requireInputSnapshot:true,current:async()=>true});
  endpoint.updateClient({ready:true,images:false});
  const begin=async(relation?:string)=>{
   const id='web-'+randomUUID();
   tools.rememberInput(scope,task,id,sshme,relation)?.();
   await tools.begin(scope,task,'test request',id);
  };
  const add=async(name:string,level:ConnectionScope='conversation',platform='linux')=>{
   const {store,project}=sshme.connectionStores(task,projectIdentity,projectId).find(x=>x.scope===level)!;
   await store.add(project,{host:name+'.test',username:'ops',port:22,platform,name,password:secret},()=>true);
   return (await store.snapshot(project)).rows.at(-1)!.target;
  };
  const request=async(tool:string,args:object)=>{
   const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token,'content-type':'application/json'},
    body:JSON.stringify({tool,args,callId:randomUUID().replaceAll('-','').repeat(2)})});
   const raw=await response.text();
   expect(raw).not.toContain(secret);expect(raw).not.toContain(root);
   return JSON.parse(raw);
  };
  const choose=async(change:object)=>{
   const {matches}=await request('search',{query:'runner.select'});
   expect(matches[0]).toMatchObject({name:'runner.select',effect:'write',invoke:{tool:engine==='pi'?'call':'select'}});
   return request(engine==='pi'?'call':'select',{handle:matches[0].handle,arguments:change});
  };
  const search=(platform?:string,extra={})=>request('search',{query:'runner.exec',intent:'test',platform,...extra});
  const execute=(handle:string,environment='posix')=>request(engine==='pi'?'call':'exec',
   {handle,arguments:{environment,command:'printf test'}});
  const recover=async(args:object)=>{
   const {url,token}=endpoint.workStatus!;
   const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(args)});
   return response.json();
  };
  return {begin,add,request,choose,search,execute,projectIdentity,recover};
 }
 return {work,received,manager,sshme,tools};
}

it.each(['pi','codex'] as const)('keeps the dedicated %s login when the named list is empty and the same machine is requested again',async engine=>{
 const a=await setup(await sandbox()),client=a.work(engine);
 const {runner}=await a.manager.handleWeb({action:'save',runner:{name:'lab',host:'192.0.2.22',port:2222,
  platform:'windows',username:'remote-only',password:secret,workdir:'E:\\missing'}}) as any;
 const run=vi.spyOn(a.manager,'run').mockResolvedValue({code:0,stdout:'ok',stderr:''});
 await client.begin();
 const list=await client.request('search',{query:'connections'});
 expect(list).toMatchObject({connections:[],next:expect.stringContaining('excludes the dedicated test login')});
 const [match]=(await client.request('search',{query:'runner.inspect',platform:'linux',intent:'test'})).matches;
 const observed=await client.request(engine==='pi'?'call':'target',{handle:match.handle,arguments:{}});
 expect(observed).toMatchObject({state:'configured',origin:'testing',login:'managed',connectivity:'unchecked'});
 expect(JSON.stringify([observed,list])).not.toMatch(/remote-only|192\.0\.2\.22|missing/);
 expect(run).not.toHaveBeenCalled();
 await client.begin();
 const [same]=(await client.search('linux',{origin:'testing'})).matches;
 expect(await client.execute(same.handle,'wsl')).toMatchObject({origin:'testing',status:'verified',testStarted:false});
 expect(run).toHaveBeenCalledOnce();
 expect(run.mock.calls[0][0]).toBe(runner.id);
 expect(a.received).toEqual([]);
});

it.each(['pi','codex'] as const)('keeps logout from renewing %s Work or redirecting a stale input to the dedicated machine',async engine=>{
 const a=await setup(await sandbox()),client=a.work(engine);
 const issue=()=>{
  const id='web-'+randomUUID();
  a.tools.rememberInput('alice','work',id,a.sshme)?.();
  return id;
 };
 const target=await client.add('chosen','conversation','windows');
 await a.manager.handleWeb({action:'save',runner:{name:'dedicated',host:'192.0.2.22',username:'runner',port:22,platform:'windows',workdir:''}});
 const started=Promise.withResolvers<AbortSignal|undefined>(),finish=Promise.withResolvers<void>();
 let calls=0;
 a.manager.run=async(_id,op)=>{
  if(!calls++){started.resolve(op.signal);await finish.promise;}
  return {code:0,stdout:'',stderr:''};
 };
 const request=issue();
 await a.tools.begin('alice','work','test',request);
 expect(await client.choose({action:'set',scope:'conversation',platform:'windows',target})).toMatchObject({status:'verified'});
 const pinned=async()=>expect((await client.search('windows')).matches[0]).toMatchObject({target});
 await pinned();
 const [dedicated]=(await client.search('windows',{origin:'testing'})).matches;
 const running=client.execute(dedicated.handle,'windows');
 const signal=await started.promise;
 const queued=issue();
 a.tools.revokeTemporary('alice');
 const cancelled=signal?.aborted;
 finish.resolve();
 await running;
 expect(cancelled).toBe(false);
 const denied=async()=>{
  expect((await client.search('windows')).matches??[]).toEqual([]);
  expect(await client.recover({origin:'testing',platform:'windows'})).toMatchObject({status:'refused'});
 };
 await denied();
 expect(await client.execute(dedicated.handle,'windows')).toMatchObject({dispatch:'not_sent'});
 await a.tools.settle('alice','work');
 a.tools.continueGoal('alice','work',request);
 await denied();
 await a.tools.begin('alice','work','queued',queued);
 await denied();
 await client.begin();
 await pinned();
 expect(calls).toBe(1);
});

it.each(['logout','end_sshme'] as const)('delivers a queued legacy association after %s with only its surviving admission',async phase=>{
 const a=await setup(await sandbox()),client=a.work('codex');
 const home=a.sshme.forConversation('work',async()=>({work:true,workspace:'ab'.repeat(32),generation:'cd'.repeat(32)}));
 const login={name:'home',host:'192.0.2.42',username:'fixture',platform:'linux',port:22,workdir:''};
 await a.manager.handleWeb({action:'save',runner:{...login,name:'lab',host:'192.0.2.12',platform:'windows'}});
 home.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
 const dedicated=vi.spyOn(a.manager,'run').mockResolvedValue({code:0,stdout:'lab',stderr:''});
 const {runner,sessionRevision}=await home.handle({action:'save',runner:login,continuous:true}) as any;
 const page=await home.handle({action:'sshme',id:runner.id,sessionRevision,request:'连接',multiResource:true,resumable:true}) as any;
 const admit=(id:string)=>a.tools.rememberInput('alice','work',id,a.sshme)!();
 admit(page.requestId);
 await a.tools.begin('alice','work',page.prompt,page.requestId);
 const request='继续独立测试';
 const {requestId}=await home.handle({action:'associate',id:runner.id,continuation:page.continuation,request}) as any;
 const revision=(await a.manager.boundTarget('work'))!.revision;
 admit(requestId);
 a.sshme.holdQueuedAssociation('work',requestId);
 await a.tools.settle('alice','work');
 if(phase==='logout'){
  a.tools.revokeTemporary('alice');
  await a.sshme.revokeAssistance();
 }else await home.handle({action:'end_sshme',continuation:page.continuation});
 await a.tools.revalidate('alice');
 // Only false allows the authenticated plain text to reach the Agent.
 await expect(a.tools.begin('alice','work',request,requestId,undefined,false,revision)).resolves.toBe(false);
 for(const turn of ['admitted','goal']){
  if(turn==='goal'){
   await a.tools.settle('alice','work');
   a.tools.continueGoal('alice','work',requestId);
  }
  const result=await client.search('windows',{origin:'testing'});
  if(phase==='logout'){
   expect(result.matches??[]).toEqual([]);
   expect(await client.recover({origin:'testing'})).toMatchObject({status:'refused'});
   expect(await client.execute('invalid','windows')).toMatchObject({dispatch:'not_sent'});
  }else expect(result.matches[0]).toMatchObject({origin:'testing'});
 }
 if(phase==='logout')expect(dedicated).not.toHaveBeenCalled();
 else{
  const [test]=(await client.search('windows',{origin:'testing'})).matches;
  expect(await client.execute(test.handle,'windows')).toMatchObject({status:'verified',stdout:'lab'});
  expect(dedicated).toHaveBeenCalledOnce();
 }
});

it('remembers an independent conversation destination without saving credentials or inventing a test',async()=>{
 const root=await sandbox(),a=await setup(root),pi=a.work('pi');
 const windows=await pi.add('win','conversation','windows'),project=await pi.add('other','project');
 const native={host:'linux.test',port:2202,username:'ops'};
 const choice={action:'set',scope:'conversation',platform:'linux',native};
 await pi.begin();
 expect((await pi.request('search',{query:'runner.select',intent:'test',platform:'linux'})).matches[0]).toMatchObject({name:'runner.select'});
 await pi.choose({...choice,native:undefined,scope:'project',target:project});
 await pi.choose({action:'set',scope:'conversation',platform:'windows',target:windows});
 for(const bad of [{scope:'project'},{scope:'account'},{target:'testing'},{action:'restore'},
   {native:{...native,password:secret}},{native:{host:'user@host'}},{native:{host:'bad',port:0}}])
  expect(await pi.choose({...choice,...bad})).toMatchObject({status:'refused',dispatch:'not_sent'});
 expect(await pi.choose(choice)).toMatchObject({...choice,status:'verified',dispatch:'not_sent'});
 expect(a.received).toEqual([]);
 expect((await pi.request('search',{query:'connections'})).connections).toHaveLength(2);
 await a.tools.close();
 const b=await setup(root),codex=b.work('codex');
 await codex.begin();
 const expected={status:'observed',native,platform:'linux',selectedBy:'conversation',dispatch:'not_sent',matches:[]};
 expect(await codex.search('linux',{resume:'auto'})).toMatchObject(expected);
 expect(await codex.request('search',{query:'runner.inspect',platform:'linux'})).toMatchObject(expected);
 expect(await codex.recover({origin:'testing',platform:'linux'})).toMatchObject({...expected,gui:false});
 expect((await codex.search('windows')).matches[0]).toMatchObject({target:windows});
 expect((await codex.choose({scope:'conversation',action:'restore',platform:'linux'})).status).toBe('verified');
 expect((await codex.search('linux')).matches[0]).toMatchObject({target:project});
 expect(b.received).toEqual([]);
});

it('honors the explicit machine for this job even when a different destination was remembered',async()=>{
 const a=await setup(await sandbox()),c=a.work('codex');
 const once=await c.add('once');
 await c.begin();
 const native={host:'preferred.test'};
 await c.choose({action:'set',scope:'conversation',platform:'linux',native});
 const [selected]=(await c.search('linux',{target:once})).matches;
 expect(selected.target).toBe(once);
 expect(await c.execute(selected.handle)).toMatchObject({status:'verified',stdout:'once.test'});
 expect(a.received).toEqual(['once.test']);
 expect(await c.search('linux')).toMatchObject({native,dispatch:'not_sent',matches:[]});
});

it('keeps native preferences usable when an unrelated saved login inventory cannot be read',async()=>{
 const a=await setup(await sandbox()),client=a.work('codex');
 const folder=join(a.sshme.forConversation('work').root,'connections',client.projectIdentity);
 await mkdir(folder,{recursive:true,mode:0o700});
 await writeFile(join(folder,'index.json'),'{incomplete',{mode:0o600});
 await client.begin();
 const native={host:'named.example'};
 expect(await client.choose({action:'set',scope:'conversation',platform:'linux',native})).toMatchObject({status:'verified'});
 expect(await client.search('linux')).toMatchObject({native,matches:[]});
 expect(a.received).toEqual([]);
});

it('preserves a native Windows preference when the rollback version edits Linux',async()=>{
 const a=await setup(await sandbox()),c=a.work('codex');
 const windows=await c.add('windows','conversation','windows');
 const replacement=await c.add('replacement','conversation','windows');
 const linux=await c.add('linux'),nextLinux=await c.add('next-linux');
 await c.begin();
 for(const [platform,target] of [['windows',windows],['linux',linux]]){
  expect(await c.choose({action:'set',scope:'conversation',platform,target})).toMatchObject({status:'verified'});
 }
 const native={host:'independent.test'};
 expect(await c.choose({action:'set',scope:'conversation',platform:'windows',native})).toMatchObject({status:'verified'});
 expect(await c.search('windows')).toMatchObject({native});
 expect((await c.search('linux')).matches[0]).toMatchObject({target:linux});
 const path=join(a.sshme.forConversation('work').root,'connections',c.projectIdentity,'targets.json');
 const {choices,nativeChoices}=JSON.parse(await readFile(path,'utf8'));
 expect(choices).toEqual(expect.arrayContaining([{platform:'windows',target:windows},{platform:'linux',target:linux}]));
 expect(choices).toHaveLength(2);
 expect(nativeChoices).toEqual([{platform:'windows',native}]);
 // The old writer only writes revision and managed choices.
 const legacyWrite=(win:string,lin:string)=>writeFile(path,JSON.stringify({revision:randomUUID(),
  choices:[{platform:'windows',target:win},{platform:'linux',target:lin}]}),{mode:0o600});
 await legacyWrite(windows,nextLinux);
 expect(await c.search('windows')).toMatchObject({native});
 expect((await c.search('linux')).matches[0]).toMatchObject({target:nextLinux});
 await c.choose({action:'clear',scope:'conversation',platform:'linux'});
 expect(await c.search('windows')).toMatchObject({native});
 const after=JSON.parse(await readFile(path,'utf8'));
 expect(after.choices).toEqual([{platform:'windows',target:windows}]);
 expect(after.nativeChoices).toEqual([{platform:'windows',native}]);
 await legacyWrite(replacement,nextLinux);
 expect((await c.search('windows')).matches[0]).toMatchObject({target:replacement});
});

it('does not report a saved destination when writing the preference fails',async()=>{
 const a=await setup(await sandbox()),c=a.work('pi');
 await c.begin();
 const store=a.sshme.connectionStores('work',c.projectIdentity,'main')[0].store;
 vi.spyOn(store,'updateTestChoices').mockRejectedValueOnce(Object.assign(Error('write failed'),{code:'ENOSPC'}));
 const action={action:'set',scope:'conversation',native:{host:'new.test'}};
 expect(await c.choose(action)).toMatchObject({status:'refused',reason:'selection_storage_failed',dispatch:'not_sent'});
 expect((await store.testChoices(c.projectIdentity)).choices).toEqual([]);
 expect(await c.choose(action)).toMatchObject({status:'verified',native:{host:'new.test'}});
 expect(await c.search()).toMatchObject({native:action.native,matches:[]});
});

it('persists independent Windows and Linux choices across a Pi to Codex switch and cold restart without running a test on selection',async()=>{
 const root=await sandbox(),a=await setup(root),pi=a.work('pi');
 const windows=await pi.add('win','conversation','windows'),linux=await pi.add('linux');
 await pi.begin();
 for(const [platform,target] of [['windows',windows],['linux',linux]]){
  const choice={scope:'conversation',action:'set',platform,target};
  expect(await pi.choose(choice)).toMatchObject({status:'verified',dispatch:'not_sent',...choice});
 }
 expect(a.received).toEqual([]);
 await a.tools.close();
 const b=await setup(root),codex=b.work('codex');
 await codex.begin();
 for(const [platform,target] of [['linux',linux],['windows',windows]]){
  const [match]=(await codex.search(platform)).matches;
  expect(match).toMatchObject({target,selection:'conversation',locked:true});
  expect((await codex.search(platform,{query:'runner.transfer'})).matches[0])
   .toMatchObject({name:'runner.transfer',target,selection:'conversation',locked:true});
  expect(await codex.execute(match.handle,platform==='windows'?'windows':'posix')).toMatchObject({status:'verified',target});
 }
 expect(b.received).toEqual(['linux.test','win.test']);
});

it('uses the selected Work test destination when discovery omits the default intent',async()=>{
 const a=await setup(await sandbox()),client=a.work('pi');
 const selected=await client.add('selected'),other=await client.add('other','project');
 await client.begin();
 expect((await client.choose({action:'set',scope:'project',target:other,platform:'linux'})).status).toBe('verified');
 expect((await client.choose({action:'set',scope:'conversation',target:selected})).status).toBe('verified');
 for(const query of ['runner.inspect','runner.exec','runner.transfer']){
  const result=await client.request('search',{query});
  expect(result.matches[0]).toMatchObject({intent:'test',target:selected,locked:true});
 }
 expect((await client.choose({action:'set',scope:'conversation',platform:'linux',target:other})).status).toBe('verified');
 const {matches}=await client.request('search',{query:'runner.exec',platform:'linux'});
 expect(matches[0]).toMatchObject({target:other,locked:true});
 expect((await client.execute(matches[0].handle)).status).toBe('verified');
 expect(a.received).toEqual(['other.test']);
});

it.each(['pi','codex'] as const)('binds %s test handles to the selected platform, including WSL and unqualified discovery',async engine=>{
 const a=await setup(await sandbox()),client=a.work(engine);
 const windows=await client.add('windows','conversation','windows'),linux=await client.add('linux');
 await client.begin();
 for(const [platform,target] of [['windows',windows],['linux',linux]])
  expect((await client.choose({action:'set',scope:'conversation',target,platform})).status).toBe('verified');
 const [win]=(await client.request('search',{query:'runner.exec',platform:'windows'})).matches;
 expect(await client.execute(win.handle,'wsl')).toMatchObject({status:'refused',reason:'unsupported_environment',dispatch:'not_sent'});
 for(const query of ['runner.exec','运行测试']){
  const unspecified=await client.request('search',{query});
  expect(unspecified).toMatchObject({matches:[],reason:'platform_required',dispatch:'not_sent'});
 }
 expect(a.received).toEqual([]);
 expect(await client.execute(win.handle,'windows')).toMatchObject({status:'verified',target:windows});
 const [posix]=(await client.search('linux')).matches;
 expect(await client.execute(posix.handle)).toMatchObject({status:'verified',target:linux});
 await client.begin();
 // An explicit request may target WSL on a specific Windows login.
 const [wsl]=(await client.search('linux',{target:windows})).matches;
 expect(await client.execute(wsl.handle,'windows')).toMatchObject({status:'refused',dispatch:'not_sent'});
 expect(await client.execute(wsl.handle,'wsl')).toMatchObject({status:'verified',target:windows});
 expect(a.received).toEqual(['windows.test','linux.test','windows.test']);
});

it('keeps scoped defaults and private locks separate and never moves a previously issued operation',async()=>{
 const root=await sandbox(),a=await setup(root),pi=a.work('pi');
 const local=await pi.add('mine'),project=await pi.add('team','project');
 const other=await pi.add('next','project'),account=await pi.add('all','account');
 await pi.begin();
 const set=(scope:string,target:string)=>pi.choose({scope,target,action:'set',platform:'linux'});
 for(const [scope,target] of [['account',local],['project',local],['account',project]]){
  expect(await set(scope,target)).toMatchObject({status:'refused',reason:'login_scope_required',dispatch:'not_sent'});
 }
 for(const [scope,target] of [['account',account],['project',project],['conversation',local]]){
  expect(await set(scope,target)).toMatchObject({status:'verified',scope,target});
 }
 const fork=a.work('codex','fork'),away=a.work('pi','other','other');
 await fork.begin();await away.begin();
 const first=(await fork.search('linux')).matches[0];
 expect(first).toMatchObject({selection:'project',target:project,locked:false});
 expect((await away.search('linux')).matches[0]).toMatchObject({selection:'account',target:account});
 expect(await fork.choose({action:'set',scope:'conversation',target:local})).toMatchObject({status:'refused'});
 expect(await set('project',other)).toMatchObject({status:'verified'});
 expect((await pi.search('linux')).matches[0]).toMatchObject({selection:'conversation',target:local});
 expect((await fork.search('linux')).matches[0]).toMatchObject({selection:'project',target:other});
 expect(a.received).toEqual([]);
 expect(await fork.execute(first.handle)).toMatchObject({target:project,status:'verified'});
 expect(a.received).toEqual(['team.test']);
 expect(await pi.choose({scope:'conversation',action:'restore',platform:'linux'})).toMatchObject({status:'verified'});
 expect((await pi.search('linux')).matches[0]).toMatchObject({selection:'project',target:other,locked:false});
 expect(await pi.choose({scope:'project',action:'clear',platform:'linux'})).toMatchObject({status:'verified'});
 expect((await pi.search('linux')).matches[0]).toMatchObject({selection:'account',target:account});
 const bob=(await setup(root,'bob')).work('pi');
 await bob.begin();
 expect((await bob.search('linux')).matches[0]).toMatchObject({origin:'testing'});
 expect(await bob.choose({action:'set',scope:'account',target:account})).toMatchObject({status:'refused'});
});

it('keeps a logs-only SSHME connection separate from tests and fences the exact relationship and the legacy dedicated login',async()=>{
 const a=await setup(await sandbox()),client=a.work('codex');
 const shared=await client.add('team','project');
 const device=a.sshme.forConversation('work',async()=>({work:true,workspace:'ab'.repeat(32),generation:'cd'.repeat(32)}));
 const remote={host:'personal.test',name:'owner',platform:'linux',username:'owner',port:22,workdir:''};
 const dedicated={...remote,name:'Dedicated',host:'dedicated.test',platform:'windows'};
 const saved=await a.manager.handle({action:'save',runner:dedicated}) as any;
 const receiver=vi.spyOn(device,'run').mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
 const connect=async(id?:string)=>{
  const {runner,sessionRevision}=await device.handle({action:'save',runner:{...remote,id},continuous:true}) as any;
  const first=await device.handle({action:'sshme',multiResource:true,resumable:true,request:'inspect logs',
   id:runner.id,sessionRevision}) as any;
  await a.sshme.assistance('work','inspect logs',first.requestId);
  return {...first,id:runner.id};
 };
 const first=await connect();
 await client.begin(first.relation);
 receiver.mockClear();
 expect((await client.search()).matches[0]).toMatchObject({origin:'testing'});
 const set=(scope:string,platform:string,target:string)=>client.choose({action:'set',scope,platform,target});
 expect((await set('project','linux',shared)).status).toBe('verified');
 const firstTest=(await client.search('linux',{job:'same-suite'})).matches[0];
 expect(firstTest).toMatchObject({selection:'project',target:shared,locked:false});
 a.tools.temporary.run=async row=>{
  a.received.push(row.host);
  return {code:0,stdout:'COFFEE_TEST_CASE_STARTED_V1\n',stderr:''};
 };
 expect(await client.execute(firstTest.handle)).toMatchObject({testStarted:true,target:shared});
 await client.begin(first.relation);
 const logs=await client.request('search',{query:'runner.exec',origin:'sshme',intent:'assist'});
 expect(await client.execute(logs.matches[0].handle)).toMatchObject({origin:'sshme',dispatch:'sent'});
 await client.begin(first.relation);
 const continued=(await client.search('linux',{job:'same-suite',resume:'auto'})).matches[0];
 expect(continued).toMatchObject({selection:'history',target:shared});
 expect(await client.execute(continued.handle)).toMatchObject({testStarted:true,target:shared});
 receiver.mockClear();
 expect((await client.search('windows')).matches[0]).toMatchObject({origin:'testing'});
 expect((await set('project','linux','sshme')).status).toBe('refused');
 expect((await set('conversation','linux','sshme')).status).toBe('verified');
 expect((await set('conversation','windows','testing')).status).toBe('verified');
 expect((await client.search('linux')).matches[0]).toMatchObject({origin:'sshme',locked:true});
 expect(receiver).not.toHaveBeenCalled();
 const next=await connect(first.id);
 await a.manager.handle({action:'save',runner:{...dedicated,id:saved.runner.id,password:secret}});
 await client.begin(next.relation);
 for(const platform of ['windows','linux']){
  expect(await client.search(platform)).toMatchObject({matches:[],reason:'target_changed'});
 }
 expect((await client.choose({action:'restore',scope:'conversation',platform:'linux'})).status).toBe('verified');
 expect((await client.search('linux')).matches[0]).toMatchObject({selection:'project',target:shared});
 expect(a.received).toEqual(['team.test','team.test']);
 expect(await a.sshme.hasLiveWorkSession('work')).toBe(true);
});

it('resumes an evidenced test on a continuously authorized personal login without registering a personal project',async()=>{
 const a=await setup(await sandbox()),client=a.work('codex');
 const device=a.sshme.forConversation('work',async()=>({work:true,workspace:'ab'.repeat(32),generation:'cd'.repeat(32)}));
 const login={name:'owner',host:'192.0.2.71',username:'ops',platform:'linux',port:22,workdir:''};
 const connect=async(id?:string)=>{
  const {runner,sessionRevision}=await device.handle({action:'save',runner:{...login,id},continuous:true}) as any;
  const first=await device.handle({action:'sshme',multiResource:true,resumable:true,request:'assist',id:runner.id,sessionRevision}) as any;
  await a.sshme.assistance('work','assist',first.requestId);
  return {id:runner.id,relation:first.relation};
 };
 vi.spyOn(device,'run').mockImplementation(async(_id,op)=>{
  if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
  a.received.push(login.host);
  return {code:1,stdout:'COFFEE_TEST_CASE_STARTED_V1\n',stderr:''};
 });
 const first=await connect(),job='lint',platform='linux';
 const resume=()=>client.search(platform,{job,resume:'auto'});
 await client.begin(first.relation);
 const initial=(await client.search(platform,{job,origin:'sshme'})).matches[0];
 expect(initial).toMatchObject({selectedBy:'explicit',origin:'sshme'});
 const receipt=await client.execute(initial.handle);
 expect(receipt).toMatchObject({dispatch:'sent',testStarted:true});
 await client.begin(first.relation);
 const [next]=(await resume()).matches;
 expect(next).toMatchObject({selection:'history',origin:'sshme',workRef:receipt.workRef});
 expect(next.handle).not.toBe(initial.handle);
 expect(await client.execute(next.handle)).toMatchObject({dispatch:'sent',testStarted:true});
 expect(await client.recover({origin:'sshme',intent:'test',platform,job})).toMatchObject({status:'observed',address:login.host});
 expect(await a.sshme.projectSource('work','unused')).toBeUndefined();
 await client.begin();
 expect((await resume()).matches).toEqual([]);
 const replacement=await connect(first.id);
 await client.begin(replacement.relation);
 expect(await resume()).toMatchObject({matches:[],reason:'target_changed'});
 expect(await client.recover({origin:'sshme',intent:'test',platform,job})).toMatchObject({reason:'target_changed'});
 expect(a.received).toEqual([login.host,login.host]);
});

it.each(['current','ended','replaced','single-use','missing proof'] as const)(
 'checks a previous personal receipt without opening the personal login on a fresh goal turn (%s)',async state=>{
 const a=await setup(await sandbox()),client=a.work('codex');
 const home=a.sshme.forConversation('work',async()=>({work:true,workspace:'ab'.repeat(32),generation:'cd'.repeat(32)}));
 const login={name:'home',host:'192.0.2.42',username:'owner',platform:'linux',port:22,workdir:''};
 const laboratory={...login,name:'lab',host:'192.0.2.54',platform:'windows'};
 await a.manager.handleWeb({action:'save',runner:laboratory});
 const lab=vi.spyOn(a.manager,'run').mockImplementation(async()=>{throw Error('unexpected SSH dispatch');});
 const local=a.sshme.connectionStores('work',client.projectIdentity,'main')[0];
 await local.store.add(local.project,{name:'other-login',host:login.host,username:'other',platform:'linux',port:22,keyOnly:true},()=>true);
 const alias=(await local.store.snapshot(local.project)).rows[0].target;
 home.run=async(_id,op)=>{
  if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
  a.received.push(login.host);
  return {code:255,stdout:'',stderr:''};
 };
 const once=state==='single-use';
 const {runner,sessionRevision}=await home.handle({action:'save',runner:{...login,password:secret},...(once?{}:{continuous:true})}) as any;
 const input=await home.handle({action:'sshme',id:runner.id,multiResource:true,request:'只看日志',
  ...(once?{}:{resumable:true,sessionRevision})}) as any;
 a.tools.rememberInput('alice','work',input.requestId,a.sshme)?.();
 await a.tools.begin('alice','work',input.prompt,input.requestId);
 const [match]=(await client.request('search',{query:'runner.exec',origin:'sshme',intent:'assist'})).matches;
 const lost=await client.execute(match.handle);
 expect(lost).toMatchObject({dispatch:'unknown',operationId:expect.any(String),workRef:expect.any(String)});
 await a.tools.settle('alice','work');
 if(state==='ended')await home.handle({action:'end_sshme',continuation:input.continuation});
 if(state==='replaced')await home.handle({action:'save',runner:{...login,id:runner.id,password:secret}});
 if(state==='missing proof')await rm(join(a.sshme.root,'active','work.json'));
 const grant=vi.spyOn(a.sshme,'workInput'),claim=vi.spyOn(a.sshme,'assistance'),connected=vi.spyOn(home,'run');
 a.tools.continueGoal('alice','work',input.requestId);
 const result=await client.recover({origin:'testing'});
 if(state==='current'){
  expect(result).toMatchObject({status:'observed',origin:'testing',address:laboratory.host,canReplay:false});
  expect(await client.recover({origin:'testing',platform:'windows',job:'other'})).toMatchObject({status:'observed',address:laboratory.host});
  expect(await client.recover({origin:alias})).toMatchObject({status:'refused',reason:'reconcile_required'});
  expect(await client.recover({origin:'testing',operationId:lost.operationId})).toMatchObject({reason:'receipt_unavailable'});
  expect(await client.recover({origin:'sshme',operationId:randomUUID()})).toMatchObject({reason:'receipt_unavailable'});
  expect(await client.recover({origin:'sshme',operationId:lost.operationId})).toMatchObject({
   reason:'reconcile_required',operationId:lost.operationId,workRef:lost.workRef,canReplay:false});
 }else{
  expect(result.status).toBe('refused');
  expect(result.address).toBeUndefined();
 }
 expect(grant).not.toHaveBeenCalled();expect(claim).not.toHaveBeenCalled();
 expect(lab).not.toHaveBeenCalled();expect(connected).not.toHaveBeenCalled();
 expect(a.received).toEqual([login.host]);
});

it('narrows platform-only continuations before asking which test to resume',async()=>{
 const a=await setup(await sandbox()),client=a.work('pi');
 const linux=await client.add('linux'),windows=await client.add('win','conversation','windows'),locked=await client.add('locked');
 a.tools.temporary.run=async row=>{
  a.received.push(row.host);
  return {code:0,stdout:'COFFEE_TEST_CASE_STARTED_V1\n',stderr:''};
 };
 const start=async(platform:string,target:string,job:string)=>{
  await client.begin();
  const [match]=(await client.search(platform,{job,target})).matches;
  const result=await client.execute(match.handle,platform==='windows'?'windows':'posix');
  expect(result).toMatchObject({target,testStarted:true});
 };
 const resume=(platform?:string)=>client.request('search',{query:'runner.exec',resume:'auto',platform});
 await start('linux',linux,'lint');
 await start('windows',windows,'lint');
 await client.begin();
 expect(await resume('linux')).toMatchObject({matches:[{target:linux,selection:'history',job:'lint',platform:'linux'}]});
 expect(await resume('windows')).toMatchObject({matches:[{target:windows,selection:'history',job:'lint',platform:'windows'}]});
 const ambiguous={status:'needs_decision',reason:'ambiguous_work',matches:[],dispatch:'not_sent'};
 expect(await resume()).toMatchObject(ambiguous);
 expect(await resume('linux')).toMatchObject(ambiguous);
 expect(a.received).toEqual(['linux.test','win.test']);
 await client.begin();
 expect((await client.choose({action:'set',scope:'conversation',platform:'linux',target:locked})).status).toBe('verified');
 const [selected]=(await resume('linux')).matches;
 expect(selected).toMatchObject({selection:'conversation',target:locked,locked:true,job:'lint'});
 expect(await client.execute(selected.handle)).toMatchObject({target:locked,status:'verified'});
 await start('linux',linux,'unit');
 await client.begin();
 const choices=await resume('linux');
 expect(choices).toMatchObject(ambiguous);
 expect(choices.choices.map((c:any)=>c.job).sort()).toEqual(['lint','unit']);
 expect(await resume('windows')).toMatchObject(ambiguous);
 expect(a.received).toEqual(['linux.test','win.test','locked.test','linux.test']);
});

it('applies Linux choices learned from a unique job in both implicit discovery and recovery',async()=>{
 const a=await setup(await sandbox()),client=a.work('pi');
 const old=await client.add('origin'),locked=await client.add('selected'),shared=await client.add('default','project');
 a.tools.temporary.run=async row=>{
  a.received.push(row.host);
  return {code:0,stdout:'COFFEE_TEST_CASE_STARTED_V1\n',stderr:''};
 };
 const job='lint',platform='linux',scope='conversation';
 const query=async(extra={})=>(await client.search(undefined,{job,...extra})).matches[0];
 const recover=(origin:string,operationId?:string)=>client.recover({origin,intent:'test',job,operationId});
 await client.begin();
 const initial=await client.execute((await client.search(platform,{target:old,job})).matches[0].handle);
 expect(initial).toMatchObject({target:old,testStarted:true});
 expect(a.received.splice(0)).toEqual(['origin.test']);
 expect((await client.choose({action:'set',scope:'project',platform,target:shared})).status).toBe('verified');
 await client.begin();
 expect(await query()).toMatchObject({selection:'history',target:old});
 expect(await recover(old)).toMatchObject({origin:old,reason:'managed_login_only'});
 expect((await client.choose({action:'set',scope,platform,target:locked})).status).toBe('verified');
 await client.begin();
 const match=await query();
 expect(match).toMatchObject({selection:'conversation',target:locked,locked:true});
 expect(await query({query:'runner.transfer'})).toMatchObject({target:locked});
 expect(await query({resume:initial.workRef})).toMatchObject({selectedBy:'receipt',target:old});
 expect(await recover(old)).toMatchObject({reason:'target_changed'});
 expect(await recover(locked)).toMatchObject({origin:locked,reason:'managed_login_only'});
 const applied=await client.execute(match.handle);
 expect(applied).toMatchObject({target:locked,status:'verified'});
 expect(a.received).toEqual(['selected.test']);
 expect((await client.choose({action:'restore',scope,platform})).status).toBe('verified');
 expect(await query()).toMatchObject({selection:'project',target:shared});
 expect(await recover(shared)).toMatchObject({origin:shared,reason:'managed_login_only'});
 expect(await recover(locked,applied.operationId)).toMatchObject({origin:locked,operationId:applied.operationId,status:'verified'});
 expect(await recover(shared,applied.operationId)).toMatchObject({reason:'receipt_unavailable'});
 expect(await query({resume:initial.workRef})).toMatchObject({target:old});
 expect(a.received).toEqual(['selected.test']);
});

it('reports the exact applied scope, overrides old test history, and keeps an unsettled operation pinned after restore',async()=>{
 const a=await setup(await sandbox()),client=a.work('pi');
 const old=await client.add('old'),next=await client.add('next'),shared=await client.add('shared','project');
 let lost=false;
 a.tools.temporary.run=async row=>{
  a.received.push(row.host);
  return {code:lost?255:1,stdout:lost?'':'COFFEE_TEST_CASE_STARTED_V1\n',stderr:''};
 };
 const job='lint',platform='linux';
 const query=async(extra={})=>(await client.search(platform,{job,...extra})).matches[0];
 const lock=(target:string)=>client.choose({action:'set',scope:'conversation',platform,target});
 const restore=()=>client.choose({action:'restore',scope:'conversation',platform});
 await client.begin();
 const first=await client.execute((await query({target:old})).handle);
 expect(first).toMatchObject({testStarted:true,dispatch:'sent'});
 await client.begin();
 expect(await query()).toMatchObject({selection:'history',target:old});
 expect((await client.choose({action:'set',scope:'project',target:shared,platform})).status).toBe('verified');
 const previous=(await client.request('search',{query:'runner.select'})).matches[0];
 expect((await lock(next)).status).toBe('verified');
 expect(await client.request('call',{handle:previous.handle,arguments:{action:'clear',scope:'conversation',platform}}))
  .toMatchObject({status:'refused',reason:'selection_changed',dispatch:'not_sent'});
 expect(await query({resume:'auto'})).toMatchObject({selection:'conversation',selectedBy:'conversation',locked:true,target:next});
 const plain=async()=>client.request('search',{query:'runner.exec',resume:'auto'});
 expect((await plain()).matches[0]).toMatchObject({target:next,selection:'conversation'});
 expect(await query({resume:first.workRef})).toMatchObject({selectedBy:'receipt',target:old});
 expect((await restore()).status).toBe('verified');
 expect((await plain()).matches[0]).toMatchObject({target:shared,selection:'project'});
 const selected=await query({resume:'auto'});
 expect(selected).toMatchObject({selection:'project',selectedBy:'project',locked:false,target:shared});
 lost=true;
 const pending=await client.execute(selected.handle);
 expect(pending).toMatchObject({dispatch:'unknown',target:shared});
 await client.begin();
 await lock(next);
 for(const state of ['lock','restore']){
  if(state==='restore')await restore();
  const expected={reason:'reconcile_required',operationId:pending.operationId,dispatch:'not_sent',matches:[]};
  expect(await client.search(platform,{job,resume:'auto'})).toMatchObject(expected);
  expect(await client.request('search',{query:'runner.exec',resume:'auto',platform})).toMatchObject(expected);
 }
 expect(a.received).toEqual(['old.test','shared.test']);
});

it('borrows the same live personal login for one named job across retries without moving the project or promoting a one-shot',async()=>{
 const root=await sandbox(),a=await setup(root),client=a.work('pi');
 const normal=await client.add('normal'),platform='linux',job='server';
 const device=a.sshme.forConversation('work',async()=>({work:true,workspace:'ab'.repeat(32),generation:'cd'.repeat(32)}));
 const login={name:'owner',host:'192.0.2.47',username:'ops',platform,port:22,workdir:''};
 const receiver=vi.spyOn(device,'run').mockImplementation(async(_id,op)=>{
  if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
  a.received.push(login.host);return {code:1,stdout:'COFFEE_TEST_CASE_STARTED_V1\n',stderr:'failure'};
 });
 const {runner,sessionRevision}=await device.handle({action:'save',runner:login,continuous:true}) as any;
 const first=await device.handle({action:'sshme',multiResource:true,resumable:true,request:'read logs',id:runner.id,sessionRevision}) as any;
 await a.sshme.assistance('work','read logs',first.requestId);
 await client.begin(first.relation);
 const scope='conversation',loan={action:'borrow',scope,target:'sshme',job,platform};
 expect((await client.choose({action:'set',scope,target:normal,platform})).status).toBe('verified');
 expect(await client.choose(loan)).toMatchObject({...loan,status:'verified',dispatch:'not_sent'});
 expect(await client.recover({origin:'testing',platform})).toMatchObject({reason:'ambiguous_work'});
 expect(await client.recover({origin:'testing',platform,job})).toMatchObject({reason:'target_changed'});
 expect(await client.recover({origin:'sshme',intent:'test',platform,job})).toMatchObject({status:'observed',address:login.host});
 for(const prompt of ['run','repair']){
  await client.begin(first.relation);
  const [selected]=(await client.search(platform,{job,...(prompt==='repair'?{resume:'auto'}:{})})).matches;
  expect(selected).toMatchObject({origin:'sshme',intent:'test',selection:'borrow',locked:true,job});
  expect((await client.search(platform,{job:'other'})).matches[0]).toMatchObject({target:normal,selection:'conversation'});
  expect(await client.execute(selected.handle)).toMatchObject({testStarted:true,dispatch:'sent',origin:'sshme'});
 }
 expect(await a.sshme.projectSource('work','unused')).toBeUndefined();
 expect(a.received).toEqual([login.host,login.host]);
 const expired=(await client.search(platform,{job})).matches[0];
 expect((await client.choose({action:'finish',scope,job,platform})).status).toBe('verified');
 expect(await client.execute(expired.handle)).toMatchObject({status:'refused',dispatch:'not_sent'});
 await client.begin(first.relation);
 expect((await client.search(platform,{job})).matches[0]).toMatchObject({target:normal,selection:'conversation'});
 expect(await a.sshme.hasLiveWorkSession('work')).toBe(true);
 expect((await client.choose(loan)).status).toBe('verified');
 await device.handle({action:'end_sshme',continuation:first.continuation});
 await client.begin(first.relation);
 expect(await client.search(platform,{job})).toMatchObject({reason:'target_changed',matches:[]});
 const single=await device.handle({action:'sshme',id:runner.id,multiResource:true,request:'test once',temporaryTest:true}) as any;
 a.tools.rememberInput('alice','work',single.requestId,a.sshme)?.();
 await a.tools.begin('alice','work','test once',single.requestId);
 expect(await client.choose(loan)).toMatchObject({status:'refused',dispatch:'not_sent'});
 expect(receiver.mock.calls.filter(([,op])=>op.kind==='exec')).toHaveLength(2);
});

it('requires trusted equivalent environments and the verified current dirty tree to move a busy unlocked test',async()=>{
 const root=await sandbox(),workspace=join(root,'project'),home=join(root,'receiver');
 await mkdir(workspace);await mkdir(home);
 const run=promisify(execFile);
 const git=async(...args:string[])=>(await run('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd:workspace})).stdout.trim();
 const file=join(workspace,'project.txt'),changed='actual dirty source';
 await git('init','-b','main');await writeFile(file,'base');await git('add','project.txt');await git('commit','-m','fixture');
 await writeFile(file,changed);await writeFile(join(home,'project.txt'),'wrong receiver copy');
 const a=await setup(root,'alice',workspace),client=a.work('pi');
 const original=await client.add('reserved','project'),alternative=await client.add('spare','project');
 const platform='linux',job='smoke';
 const entry=a.sshme.connectionStores('work',client.projectIdentity,'main').find(r=>r.scope==='project')!;
 const {rows}=await entry.store.snapshot(entry.project);
 const [revision,targetRevision]=rows.map(row=>a.tools.temporary.saved('work',a.manager,entry.store,entry.project,row).revision);
 const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
 const environment={platform,commit:await git('rev-parse','HEAD'),inputsDigest:digest(digest(changed)+'\tproject.txt\n'),
  tools:digest('node22'),dependencies:digest('same package tree')};
 const proof={job,projectIdentity:client.projectIdentity,target:alternative,targetRevision,
  original:environment,replacement:environment};
 const availability=join(a.manager.root,'testing-availability.json');
 await mkdir(a.manager.root,{recursive:true});
 const publish=async(equivalence?:object,state='busy')=>writeFile(availability,JSON.stringify({
  version:1,revision,state,until:Date.now()+60000,equivalence}),{mode:0o600});
 const search=()=>client.search(platform,{job,equivalent:alternative});
 const execute=(handle:string,inputs?:string[])=>client.request('call',{handle,arguments:{
  environment:'posix',command:'cat project.txt',inputs}});
 const received:string[]=[];
 a.tools.temporary.run=async(row,_password,_file,op,check)=>{
  if(check&&!await check.current())throw Error('target_changed');
  if(row.host!=='spare.test')throw Error('wrong target');
  if(op.kind==='exec'){
   if(op.command.includes('cat project.txt'))received.push(row.host);
   const {stdout,stderr}=await run('/bin/sh',['-c',op.command],{cwd:home,env:{HOME:home,PATH:'/usr/bin:/bin'}});
   return {code:0,stdout,stderr};
  }
  if(op.kind==='upload')await copyFile(op.local,op.remote);
  return {code:0,stdout:'',stderr:''};
 };
 await client.begin();
 await client.choose({action:'set',scope:'project',target:original,platform});
 await publish();
 const reserved=(await client.search(platform,{job})).matches[0];
 expect(await execute(reserved.handle)).toMatchObject({reason:'runner_busy',dispatch:'not_sent'});
 for(const equivalent of [undefined,{...proof,targetRevision:'0'.repeat(64)},
   ...Object.keys(environment).map(key=>({...proof,replacement:{...environment,[key]:'different'}}))]){
  await publish(equivalent);
  expect(await search()).toMatchObject({reason:'equivalence_unverified',dispatch:'not_sent',matches:[]});
 }
 await publish(proof,'offline');
 expect(await search()).toMatchObject({reason:'runner_offline',matches:[]});
 await publish(proof);
 const lookup=async()=>{
  const result=await search();
  expect(result.matches[0]).toMatchObject({target:alternative,selection:'equivalent',
   change:{from:original,to:alternative,reason:'runner_busy'}});
  return result.matches[0].handle;
 };
 const stale=await lookup();
 await client.choose({action:'set',scope:'conversation',target:original,platform});
 expect(await search()).toMatchObject({reason:'target_locked',matches:[]});
 expect(await execute(stale,['project.txt'])).toMatchObject({dispatch:'not_sent'});
 await client.choose({action:'clear',scope:'conversation',platform});
 expect(await execute(await lookup())).toMatchObject({reason:'project_inputs_required',dispatch:'not_sent'});
 const mismatched=await lookup();
 await writeFile(file,'later edit');
 expect(await execute(mismatched,['project.txt'])).toMatchObject({reason:'equivalence_unverified',dispatch:'not_sent'});
 expect(received).toEqual([]);
 await writeFile(file,changed);
 expect(await execute(await lookup(),['project.txt'])).toMatchObject({
  status:'verified',target:alternative,inputsDigest:environment.inputsDigest,stdout:changed,cleanup:'complete',
  change:{from:original,to:alternative,reason:'runner_busy'}
 });
 expect(received).toEqual(['spare.test']);
});
