import {afterEach,it,expect,vi} from 'vitest';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {RunnerManager} from '../src/host/runners.js';
import {Workspaces} from '../src/host/workspaces.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
const factory={list:async()=>[],delete:async()=>false,create:async()=>{throw new Error('No Agent should start');}};
let root='',host:HostServer,web:WebServer;
afterEach(async()=>{await web?.close();await host?.close();if(root)await rm(root,{recursive:true,force:true});});
it('rejects a legacy project auto-forward before resolving its private attachments',async()=>{
 const {assist,assistance}=await setup('project');
 const handle=vi.spyOn(assistance('alice'),'handle');
 const reply=await assist({action:'sshme',request:'continue',continuation:'8b3d7502-617c-4301-8a96-b086df13c40b',files:[{}]});
 expect(reply.status).toBe(409);
 expect(reply.body.error).toContain('更新页面');
 expect(handle).not.toHaveBeenCalled();
});
async function setup(kind?:'project'){
 root=await mkdtemp(join(tmpdir(),'coffee-runners-'));const managers=new Map<string,RunnerManager>();
 const manager=(user:string)=>{let m=managers.get(user);if(!m){m=new RunnerManager(join(root,user));managers.set(user,m);}return m;};
 const assistants=new Map<string,RunnerManager>();
 const assistance=(user:string)=>{let m=assistants.get(user);if(!m){m=new RunnerManager(join(root,user,'sshme'),'sshme');assistants.set(user,m);}return m;};
 host=new HostServer({port:0,token:'runner-test',factory,requireUser:true,scopeForUser:user=>{
  const workspaces=kind?new Workspaces(join(root,user,'projects')):undefined;
  if(workspaces&&kind)vi.spyOn(workspaces,'lookup').mockResolvedValue({
   id:'task-a',workspaceKind:kind,cwd:workspaces.root,branch:'main',archived:false,createdAt:'2026-12-27T00:00:00Z',
  });
  return {factory,workspaces,runners:manager(user),sshme:assistance(user)};
 }});await host.start();
 const base=`http://127.0.0.1:${host.address().port}`;
 const call=async(body:object,user='alice',token='runner-test',path='/api/runners')=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${token}`,'x-pi-coffee-user':user,'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
 return {manager,personal:assistance,assistance:(user:string)=>assistance(user).forConversation('task-a'),base,call,assist:(body:object,user='alice',conversationId='task-a')=>call({...body,conversationId},user,'runner-test','/api/sshme')};
}
const input={name:'Windows test',host:'192.0.2.10',port:22,username:'tester',platform:'windows',workdir:'C:/work',password:'fixture-private-password'};
it('queries desktop reports through the authenticated runner route without accepting caller-selected owners or tasks',async()=>{
 const {call,assist,base}=await setup();
 const eventId='3666d724-aa8b-4dce-9043-98fd780969b2';
 const query={action:'desktopReport',eventId};
 const report={eventId,system:{tool:'desktop.inspect',code:'window_not_found'},notes:[{actual:'no window'}]};
 const lookup=vi.spyOn(CoffeeTools.prototype,'desktopReport').mockImplementation(async(scope,id)=>
  scope==='alice'&&id===eventId?report:undefined);
 try{
  web=new WebServer({port:0,hostUrl:base.replace('http:','ws:')+'/host',hostToken:'runner-test',defaultUser:'alice',allowUnauthenticated:true});
  await web.start();
  const origin=`http://127.0.0.1:${web.address().port}`;
  const post=(from:string)=>fetch(origin+'/api/runners',{method:'POST',headers:{origin:from,'content-type':'application/json'},body:JSON.stringify(query)});
  expect((await post('http://evil.invalid')).status).toBe(403);
  expect((await call(query,'alice','invalid')).status).toBe(401);
  expect((await assist(query)).status).not.toBe(200);
  for(const extra of [{scope:'alice'},{task:'other'},{conversationId:'private'},{eventId:null}]){
   expect((await call({...query,...extra})).status).toBe(400);
  }
  expect(lookup).not.toHaveBeenCalled();
  const response=await post(origin);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({report});
  expect(lookup).toHaveBeenCalledWith('alice',eventId);
  expect((await call(query,'bob')).body).toEqual({report:null});
  expect(lookup).toHaveBeenLastCalledWith('bob',eventId);
  lookup.mockRejectedValueOnce(new Error('sensitive internal error'));
  expect(await call(query)).toEqual({status:503,body:{error:'desktop_report_unavailable'}});
 }finally{lookup.mockRestore();}
});
it('scopes runner CRUD, redacts secrets, preserves passwords on edit and conditionally adds one pointer',async()=>{
 const {call,manager}=await setup();expect((await call({action:'list'},'alice','wrong')).status).toBe(401);
 expect(await manager('alice').instruction()).toBeUndefined();
 const saved=await call({action:'save',runner:input});expect(saved.status).toBe(200);const runner=saved.body.runner;
 expect(runner).toMatchObject({name:input.name,hasPassword:true});expect(JSON.stringify(saved.body)).not.toContain(input.password);
 const pointer=await manager('alice').instruction();expect(pointer).toBe(`Read ${join(root,'alice','runners.json')} only when the current request requires remote execution or testing. Do not run tests on this Linux host.`);
 expect(pointer!.split('\n')).toHaveLength(1);
 expect((await call({action:'list'},'bob')).body.runners).toEqual([]);
 expect((await call({action:'delete',id:runner.id},'bob')).status).toBe(409);
 expect((await call({action:'save',runner:{...input,id:runner.id,password:'',name:'Renamed'}})).body.runner.hasPassword).toBe(true);
 const config=JSON.parse(await readFile(join(root,'alice','runners.json'),'utf8'));
 expect(JSON.stringify(config)).not.toContain(input.password);expect(config.runners[0].credentialFile).toBeTruthy();
 expect((await stat(config.runners[0].credentialFile)).mode&0o777).toBe(0o600);
 expect((await stat(join(root,'alice'))).mode&0o777).toBe(0o700);
 expect((await call({action:'delete',id:runner.id})).status).toBe(200);
 expect(await manager('alice').instruction()).toBeUndefined();await expect(stat(config.runners[0].credentialFile)).rejects.toMatchObject({code:'ENOENT'});
});
it('rejects option injection, unknown ids, invalid fields and cross-site Web changes',async()=>{
 const {call,base}=await setup();
 for(const patch of [{host:'-oProxyCommand=bad'},{username:'user;bad'},{platform:'other'},{port:0},{id:'../bob'},{password:'a\nb'},{workdir:'bad\u0000path'}])expect((await call({action:'save',runner:{...input,...patch}})).status).toBe(409);
 web=new WebServer({port:0,hostUrl:base.replace('http:','ws:')+'/host',hostToken:'runner-test',defaultUser:'alice',allowUnauthenticated:true});await web.start();
 const url=`http://127.0.0.1:${web.address().port}`;
 expect((await fetch(url+'/api/runners',{method:'POST',headers:{origin:'http://evil.invalid','content-type':'application/json'},body:JSON.stringify({action:'save',runner:input})})).status).toBe(403);
 const r=await fetch(url+'/api/runners',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({action:'save',runner:input})});expect(r.status).toBe(200);
 expect((await call({action:'list'})).body.runners).toHaveLength(1);
});
it('accepts only one Windows computer and describes WSL through the same SSH endpoint',async()=>{
 const {call,manager}=await setup();const windows={...input,platform:'windows',workdir:'C:/work'};
 expect((await call({action:'save',runner:{...windows,platform:'wsl',workdir:'/tmp'}})).status).toBe(409);
 expect((await call({action:'save',runner:{...windows,platform:'linux',workdir:'/tmp'}})).status).toBe(409);
 const first=await call({action:'save',runner:windows});expect(first.status).toBe(200);
 expect((await call({action:'save',runner:{...windows,name:'second'}})).status).toBe(409);
 const update=await call({action:'save',runner:{...windows,id:first.body.runner.id,name:'same computer'}});expect(update.status).toBe(200);
 expect((await call({action:'list'})).body.runners).toHaveLength(1);
 await manager('alice').instruction();const config=JSON.parse(await readFile(join(root,'alice/runners.json'),'utf8'));
 expect(config.usage.operations.join(' ')).toContain('--env');expect(config.usage.notes).toContain('wsl.exe');
});

it('reports optional WSL readiness separately from Windows connectivity over the public API',async()=>{
 const {call,manager}=await setup();const saved=await call({action:'save',runner:input}),id=saved.body.runner.id;
 const run=vi.spyOn(manager('alice'),'run').mockResolvedValueOnce({code:0,stdout:'coffee-runner-ready\r\n',stderr:''}).mockResolvedValueOnce({code:1,stdout:'',stderr:'No default distribution'});
 const response=await call({action:'test',id});expect(response.body).toMatchObject({ok:true,wslReady:false});expect(response.body.message).toContain('Windows 连接正常');
 expect(run.mock.calls).toEqual([[id,{kind:'test'}],[id,{kind:'test',environment:'wsl'}]]);
 run.mockResolvedValue({code:0,stdout:'coffee-runner-ready\n',stderr:''});expect((await call({action:'test',id})).body).toMatchObject({ok:true,wslReady:true});
 run.mockResolvedValue({code:255,stdout:'',stderr:'Connection failed'});expect((await call({action:'test',id})).body.ok).toBe(false);run.mockRestore();
});

it.each(['windows','linux','macos'])('keeps %s user assistance separate from test servers and other users',async platform=>{
 const {call,assist,assistance,manager}=await setup();
 const test=await call({action:'save',runner:input});
 const saved=await assist({action:'save',runner:{...input,platform,workdir:''}}),id=saved.body.runner?.id;
 expect(saved.status).toBe(200);expect(id).not.toBe(test.body.runner.id);
 expect((await assist({action:'list'},'bob')).body.runners).toEqual([]);
 expect((await assist({action:'list'},'alice','task-b')).body.runners).toEqual([]);
 expect((await assist({action:'sshme',id,request:'Help'},'alice','task-b')).status).toBe(409);
 expect(await assistance('alice').instruction()).toBeUndefined();
 for(const conversationId of ['', '../task-a', '/tmp/task'])expect((await assist({action:'list'},'alice',conversationId)).status).toBe(409);
 expect((await assist({action:'sshme',id:test.body.runner.id,request:'Help'})).status).toBe(409);
 expect((await call({action:'sshme',id:test.body.runner.id,request:'Help'})).status).toBe(409);
 const run=vi.spyOn(assistance('alice'),'run').mockResolvedValue({code:255,stdout:'',stderr:'private failure'});
 expect((await assist({action:'sshme',id,request:'Install editor'})).status).toBe(409);
 run.mockResolvedValue({code:0,stdout:'coffee-runner-ready\n',stderr:''});
 const ready=await assist({action:'sshme',id,request:'Install editor'});expect(ready.status).toBe(200);
 expect(ready.body.prompt).toBe('Install editor');expect(ready.body.prompt).not.toContain(input.password);
 if(platform!=='windows'){expect(ready.body.prompt).not.toContain('PowerShell');expect(run.mock.calls.every(c=>!c[1].environment)).toBe(true);}
 expect((await assist({action:'sshme',id,request:'Help'},'bob')).status).toBe(409);
 expect((await assist({action:'sshme',id,request:''})).status).toBe(409);
 expect(await manager('alice').instruction()).not.toContain('/sshme/');
 expect((await assist({action:'delete',id})).status).toBe(200);
 expect((await call({action:'list'})).body.runners).toEqual([test.body.runner]);run.mockRestore();
});

it('forwards a one-shot Windows desktop confirmation only through the scoped Web assistance route',async()=>{
 const {base,manager,assistance,assist,call}=await setup();
 web=new WebServer({port:0,hostUrl:base.replace('http:','ws:')+'/host',hostToken:'runner-test',defaultUser:'alice',allowUnauthenticated:true});
 await web.start();
 const origin='http://127.0.0.1:'+web.address().port;
 const post=(body:object,from=origin)=>fetch(origin+'/api/sshme',{method:'POST',headers:{origin:from,'content-type':'application/json'},
  body:JSON.stringify({conversationId:'task-a',...body})});
 const saved=await post({action:'save',runner:input});
 expect(saved.status).toBe(200);
 const {runner,desktopRevision}=await saved.json();
 expect(desktopRevision).toEqual(expect.any(String));
 const run=vi.spyOn(assistance('alice'),'run').mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
 const body={action:'sshme',id:runner.id,request:'Inspect only',desktopForTurn:true,desktopRevision};
 expect((await post(body,'http://other.invalid')).status).toBe(403);
 expect((await assist(body,'bob')).status).toBe(409);
 expect((await assist(body,'alice','task-b')).status).toBe(409);
 expect((await call(body)).status).toBe(409);
 expect(run).not.toHaveBeenCalled();
 const response=await post(body);
 expect(response.status).toBe(200);
 const result=await response.json();
 expect(result).toMatchObject({prompt:body.request,requestId:expect.stringMatching(/^web-sshme-/)});
 for(const secret of [input.password,desktopRevision,'assistanceGrant','credentialFile'])expect(JSON.stringify(result)).not.toContain(secret);
 expect((await post(body)).status).toBe(409);
 expect(await manager('alice').desktopPermission()).toBeUndefined();
 expect(await assistance('alice').desktopPermission()).toBeUndefined();
});

it('does not reuse a saved password after the SSH target changes without an explicit credential choice',async()=>{
 const {call}=await setup();const saved=await call({action:'save',runner:input}),id=saved.body.runner.id;
 expect((await call({action:'save',runner:{...input,id,password:'',host:'192.0.2.11'}})).status).toBe(409);
 expect((await call({action:'save',runner:{...input,id,password:'',host:'192.0.2.11',clearPassword:true}})).body.runner.hasPassword).toBe(false);
});

it('reissues short-lived SSHME page tickets only for a consumed, current personal Work relationship',async()=>{
 const {assist,assistance,personal}=await setup('project');
 const account=assistance('alice');
 const run=vi.spyOn(account,'run').mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
 const {body:save}=await assist({action:'save',continuous:true,runner:input});
 const {id}=save.runner;
 const {body:first}=await assist({action:'sshme',multiResource:true,resumable:true,id,request:'工程调试',
  projectDirectory:input.workdir,sessionRevision:save.sessionRevision,desktopForTurn:true,desktopRevision:save.desktopRevision});
 expect(first.requestId).toMatch(/^web-sshme-work-/);
 expect((await assist({action:'resume_sshme'})).body).toEqual({active:false});
 const manager=personal('alice');
 await manager.assistance('task-a','工程调试',first.requestId);
 expect(await manager.projectSource('task-a',first.requestId)).toMatchObject({workdir:input.workdir,available:true});
 const probes=run.mock.calls.length;
 const {body:page}=await assist({action:'resume_sshme'});
 expect(page).toMatchObject({active:true,id,multiResource:true,relation:first.relation});
 expect(page.continuation).not.toBe(first.continuation);
 expect(page.expiresInMs).toBeGreaterThan(0);
 expect((await assist({action:'resume_sshme'},'bob')).body).toEqual({active:false});
 expect((await assist({action:'resume_sshme'},'alice','task-b')).body).toEqual({active:false});
 const list=(await assist({action:'list'})).body;
 expect(list).toMatchObject({supportsResume:true,projectDirectory:input.workdir});
 expect(JSON.stringify(list)).not.toContain(page.continuation);
 const follow={id,continuation:page.continuation,request:'再次执行'};
 const {body:next}=await assist({action:'continue_sshme',...follow});
 expect(next.requestId).toMatch(/^web-sshme-work-/);
 await manager.assistance('task-a',follow.request,next.requestId);
 await expect(manager.assistance('task-a',follow.request,next.requestId)).rejects.toThrow();
 const {body:ordinary}=await assist({action:'associate',...follow});
 expect(await manager.claimAssociation('task-a',follow.request,ordinary.requestId)).toBe(true);
 expect(await manager.projectSource('task-a',ordinary.requestId)).toMatchObject({available:true});
 expect(await manager.projectSource('task-a','web-unassociated')).toMatchObject({available:false});
 expect(await manager.projectSource('task-a',ordinary.requestId,'/different')).toBeUndefined();
 expect(run.mock.calls.length).toBe(probes);
 const now=Date.now();
 const clock=vi.spyOn(Date,'now').mockReturnValue(now+page.expiresInMs+1);
 try{
  expect((await assist({action:'continue_sshme',...follow})).status).toBe(409);
  expect(await assist({action:'associate',...follow})).toMatchObject({status:409,body:{code:'sshme_page_expired'}});
  const {body:renewed}=await assist({action:'resume_sshme',relation:first.relation});
  expect(renewed.active).toBe(true);
  expect(renewed.continuation).not.toBe(page.continuation);
  await assist({action:'end_sshme',continuation:renewed.continuation});
  expect((await assist({action:'resume_sshme'})).body).toEqual({active:false});
  expect(await manager.projectSource('task-a',ordinary.requestId)).toMatchObject({available:false});
  expect((await assist({action:'continue_sshme',...follow,continuation:renewed.continuation})).status).toBe(409);
 }finally{clock.mockRestore();}
});

it('does not infer project location or a resumable session from saved settings, temporary loans or legacy confirmations',async()=>{
 const {assist,assistance,personal}=await setup('project');
 vi.spyOn(assistance('alice'),'run').mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
 const runner=await assist({action:'save',continuous:true,runner:input});
 const {runner:{id},sessionRevision,desktopRevision}=runner.body;
 const ask={action:'sshme',id,sessionRevision,desktopForTurn:true,desktopRevision,request:'读取文件',multiResource:true};
 for(const change of [{projectDirectory:'D:/other',resumable:true},{projectDirectory:input.workdir,resumable:true,temporaryTest:true}]){
  expect((await assist({...ask,...change})).status).toBe(409);
 }
 const {body:first}=await assist(ask);
 await personal('alice').assistance('task-a',ask.request,first.requestId);
 expect((await assist({action:'resume_sshme'})).body).toEqual({active:false});
 expect(await personal('alice').projectSource('task-a',first.requestId)).toBeUndefined();
 const {body:saved}=await assist({action:'save',continuous:true,runner:{...input,id}});
 const {body:borrow}=await assist({...ask,sessionRevision:saved.sessionRevision,desktopRevision:saved.desktopRevision,resumable:true,temporaryTest:true});
 expect(borrow.requestId).toMatch(/^web-sshme-work-test-/);
 await personal('alice').assistance('task-a',ask.request,borrow.requestId);
 expect(await personal('alice').projectSource('task-a',borrow.requestId)).toBeUndefined();
 await assist({action:'save',runner:{...input,id,host:'new.invalid'}});
 expect((await assist({action:'resume_sshme',relation:borrow.relation})).body).toEqual({active:false});
});

it('issues independent page tickets to two tabs of the same account and revokes both on end',async()=>{
 const {assist,assistance,personal}=await setup('project');
 const client=assistance('alice'),manager=personal('alice');
 const probe=vi.spyOn(client,'run').mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
 const {body:save}=await assist({action:'save',runner:input,continuous:true});
 const id=save.runner.id;
 const {body:first}=await assist({action:'sshme',multiResource:true,resumable:true,id,request:'连接一次',
  sessionRevision:save.sessionRevision,desktopForTurn:true,desktopRevision:save.desktopRevision});
 await manager.assistance('task-a','连接一次',first.requestId);
 const count=probe.mock.calls.length;
 const pages=await Promise.all([1,2].map(()=>assist({action:'resume_sshme'}).then(r=>r.body)));
 expect(pages.every(page=>page.active&&page.relation===first.relation)).toBe(true);
 expect(new Set(pages.map(page=>page.continuation)).size).toBe(2);
 const send=(index:number)=>assist({action:'associate',id,request:'同一账号 '+index,continuation:pages[index].continuation});
 const messages=await Promise.all([send(0),send(1)]);
 expect(messages.every(r=>r.status===200)).toBe(true);
 const [a,b]=messages.map(r=>r.body.requestId);
 expect(a).not.toBe(b);
 expect(await manager.claimAssociation('task-a','同一账号 0',a)).toBe(true);
 const active=await manager.assistance('task-a','同一账号 0',a);
 expect(await active?.valid()).toBe(true);
 expect(probe.mock.calls.length).toBe(count);
 expect((await assist({action:'end_sshme',continuation:pages[1].continuation})).status).toBe(200);
 expect(await active?.valid()).toBe(false);
 await expect(manager.claimAssociation('task-a','同一账号 1',b)).rejects.toThrow();
 expect((await Promise.all([send(0),send(1)])).map(r=>r.status)).toEqual([409,409]);
 expect((await assist({action:'resume_sshme'})).body).toEqual({active:false});
});

it('binds a Work connection catalog to the authenticated project and never persists the HTTP reservation itself',async()=>{
 const {call,assist}=await setup('project');
 const list={action:'connections',conversationId:'task-a'};
 expect(await call(list)).toEqual({status:200,body:{connections:[]}});
 expect((await call({...list,conversationId:'other'})).status).not.toBe(200);
 expect((await call({...list,scope:'other'})).status).not.toBe(200);
 expect((await call(list,'alice','wrong')).status).toBe(401);
 expect((await assist(list)).status).not.toBe(200);
 const request={...list,action:'temporary',retention:'conversation',text:'Test [T1]',targets:[input]};
 const {body,status}=await call(request);
 expect(status).toBe(200);
 expect(body).toMatchObject({retention:'conversation',targets:['T1']});
 expect(JSON.stringify(body)).not.toContain(input.password);
 expect((await call({...request,retention:'forever'})).status).toBe(400);
 expect((await call({...request,retention:undefined})).body.retention).toBeUndefined();
 expect((await call({...list,action:'forget_connection',target:'../users'})).status).toBe(400);
 expect((await call(list)).body).toEqual({connections:[]});
 expect((await call(list,'bob')).body).toEqual({connections:[]});
});
