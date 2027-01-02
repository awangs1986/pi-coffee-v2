import {afterEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,rename,symlink} from 'node:fs/promises';
import {HostServer} from '../src/host/server.js';
import {RunnerManager} from '../src/host/runners.js';
import {Workspaces} from '../src/host/workspaces.js';
import {runRunner} from '../src/host/runner-ssh.js';

vi.mock('../src/host/runner-ssh.js',()=>({runRunner:vi.fn()}));
const io=vi.mocked(runRunner);
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{
 for(const close of cleanup.splice(0).reverse())await close();
 io.mockReset();
});

const login={name:'Personal',host:'personal.invalid',username:'owner',port:22,
 platform:'windows',workdir:'C:/project',password:'fixture-private-only'};

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'coffee-continuity-'));
 const source=join(root,'repo');
 cleanup.push(()=>rm(root,{recursive:true,force:true}));
 await mkdir(source);
 const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd:source});
 await git('init','-b','main');await writeFile(join(source,'README'),'demo');await git('add','.');await git('commit','-m','fixture');
 const alice=new Workspaces(join(root,'alice','work'));
 const project=await alice.registerProject('demo',source);
 await alice.createConversation(project.id,undefined,'work');
 await alice.createChatConversation('chat');
 io.mockImplementation(async(row,password,_known,op)=>{
  if(password!==login.password)return {code:1,stdout:'',stderr:'denied'};
  return {code:0,stdout:op.kind==='test'?'coffee-runner-ready':row.host,stderr:''};
 });
 let host:HostServer,current:Workspaces;
 const factory={list:async()=>[{id:'legacy',name:'test',messageCount:1,preview:'test',running:false,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}],
  delete:async()=>true,create:async()=>({getState:async()=>({isStreaming:false,messageCount:0}),
   getHistory:async()=>({entries:[],leafId:null}),onEvent:()=>()=>{},stop:async()=>{},
   backgroundState:async()=>({known:true,active:0}),prompt:async()=>{throw Error('no model');}} as any)};
 const boot=async()=>{
  const sshme=new RunnerManager(join(root,'alice','personal'),'sshme');
  current=new Workspaces(join(root,'alice','work'));
  host=new HostServer({host:'127.0.0.1',port:0,token:'fixture',factory,requireUser:true,
   scopeForUser:user=>({factory,workspaces:user==='alice'?current:new Workspaces(join(root,user,'work')),
    sshme:user==='alice'?sshme:new RunnerManager(join(root,user,'personal'),'sshme'),
    runners:new RunnerManager(join(root,user,'testing'))})});
  await host.start();
  return sshme;
 };
 let owner=await boot();
 cleanup.push(()=>host.close());
 const send=async(path:string,input?:object,user='alice')=>{
  const response=await fetch('http://127.0.0.1:'+host.address().port+'/api/'+path,{
   headers:{authorization:'Bearer fixture','x-pi-coffee-user':user,'content-type':'application/json'},
   ...(input?{method:'POST',body:JSON.stringify(input)}:{})});
  const body=await response.json();
  expect(JSON.stringify(body)).not.toContain(login.password);
  expect(JSON.stringify(body)).not.toContain(root+'/alice/personal');
  return {status:response.status,body};
 };
 const issue=(input:object,task='work',user='alice')=>send('sshme',{conversationId:task,...input},user);
 const prepare=async(task='work')=>{
  const {body:save}=await issue({action:'save',runner:login,continuous:true},task);
  const first=await issue({action:'sshme',request:'connect',id:save.runner.id,sessionRevision:save.sessionRevision,
   desktopForTurn:true,desktopRevision:save.desktopRevision,resumable:true,
   ...(task==='work'?{multiResource:true,projectDirectory:login.workdir}:{})},task);
  expect(first.status).toBe(200);
  return {...first.body,id:save.runner.id};
 };
 return {root,issue,send,prepare,owner:()=>owner,workspace:()=>current,
  restart:async()=>{await host.close();owner=await boot();}};
}

it('restores only the consumed relationship after a Host restart, with a new ticket and no replay',async()=>{
 const f=await fixture(),first=await f.prepare();
 await f.owner().assistance('work','connect',first.requestId);
 const follow={action:'continue_sshme',id:first.id,continuation:first.continuation,request:'read'};
 const old=await f.issue(follow);
 expect(old.status).toBe(200);
 io.mockClear();
 await f.restart();
 expect((await f.send('workspace')).body.sshmeActive).toEqual(['work']);
 expect((await f.send('workspace',undefined,'bob')).body.sshmeActive).toEqual([]);
 const {body:resumed}=await f.issue({action:'resume_sshme',relation:first.relation});
 expect(resumed).toMatchObject({active:true,relation:first.relation,id:first.id,multiResource:true});
 expect(resumed.continuation).not.toBe(first.continuation);
 expect((await f.issue(follow)).status).toBe(409);
 await expect(f.owner().assistance('work','read',old.body.requestId)).rejects.toThrow();
 const next=await f.issue({...follow,continuation:resumed.continuation});
 const target=await f.owner().assistance('work','read',next.body.requestId);
 expect(await f.owner().projectSource('work',next.body.requestId)).toMatchObject({available:true,workdir:login.workdir});
 expect(io).not.toHaveBeenCalled();
 expect(await target!.runner.run({kind:'exec',command:'hostname'})).toMatchObject({code:0,stdout:login.host});
 expect(io).toHaveBeenCalledTimes(1);
});

it.each(['end','cold logout','credential replacement','archive'] as const)(
 'does not revive a revoked relationship after %s',async reason=>{
 const f=await fixture(),first=await f.prepare();
 await f.owner().assistance('work','connect',first.requestId);
 const data={id:first.id,continuation:first.continuation};
 const queued=await f.issue({...data,action:'associate',request:'read'});
 expect(queued.status).toBe(200);
 if(reason==='end')expect((await f.issue({action:'end_sshme',continuation:first.continuation})).status).toBe(200);
 if(reason==='cold logout'){
  await f.restart();
  expect((await f.send('revoke-files',{})).status).toBe(200);
 }
 if(reason==='credential replacement')
  expect((await f.issue({action:'save',runner:{...login,id:first.id,password:'fixture-replaced'}})).status).toBe(200);
 if(reason==='archive'){
  expect((await f.send('workspace',{action:'archive',id:'work'})).status).toBe(200);
  expect((await f.send('workspace',{action:'restore',id:'work'})).status).toBe(200);
 }
 await f.restart();
 expect((await f.issue({action:'resume_sshme'})).body).toEqual({active:false});
 expect((await f.send('workspace')).body.sshmeActive).toEqual([]);
 expect((await f.issue({action:'list'})).body.runners).toHaveLength(1);
 await expect(f.owner().assistance('work','read',queued.body.requestId)).rejects.toThrow();
});

it('keeps the project and connection through engine replacement and compaction but retires old requests',async()=>{
 const f=await fixture(),first=await f.prepare();
 let active=await f.owner().assistance('work','connect',first.requestId);
 let previous=first.continuation;
 for(const from of ['pi','codex'] as const){
  const ws=f.workspace(),sourceNativeId=(await ws.lookup('work'))?.nativeBinding?.id;
  const work={id:randomUUID(),from,to:'codex' as const,status:'preparing' as const,
   ...(from==='codex'?{purpose:'compaction' as const,version:'1',sourceNativeId}:{}),at:new Date().toISOString()};
  const before=await f.issue({action:'continue_sshme',id:first.id,request:'old',continuation:previous});
  expect(before.status).toBe(200);
  await ws.beginTakeover('work',work);
  await ws.commitTakeover('work',work,{id:randomUUID(),state:'bound'});
  expect(await active?.valid()).toBe(false);
  const {body:page}=await f.issue({action:'resume_sshme',relation:first.relation});
  expect(page).toMatchObject({active:true,relation:first.relation});
  expect(page.continuation).not.toBe(previous);
  await expect(f.owner().assistance('work','old',before.body.requestId)).rejects.toThrow();
  const next=await f.issue({action:'continue_sshme',id:page.id,request:'next',continuation:page.continuation});
  active=await f.owner().assistance('work','next',next.body.requestId);
  expect(await active?.valid()).toBe(true);
  expect(await f.owner().projectSource('work',next.body.requestId)).toMatchObject({available:true,workdir:login.workdir});
  previous=page.continuation;
 }
});

it.each(['chat','legacy'])('permanent deletion cleans only this account’s %s connection and credentials',async task=>{
 const f=await fixture();
 const saved=await f.issue({action:'save',runner:login},task);
 expect(saved.status).toBe(200);
 expect((await f.issue({action:'save',runner:login},'work')).status).toBe(200);
 expect((await f.issue({action:'save',runner:login},task,'bob')).status).toBe(200);
 expect((await f.send('runners',{action:'save',runner:login})).status).toBe(200);
 const root=f.owner().forConversation(task).root;
 const credentials=async()=>(await readdir(root).catch(e=>{
  if(e.code!=='ENOENT')throw e;
  return [];
 })).filter(n=>n.endsWith('.password'));
 expect(await credentials()).toHaveLength(1);
 await writeFile(join(root,'unrelated-note'),'preserved');
 await mkdir(join(root,'connections'));
 await writeFile(join(root,'connections','fixture'),'private');
 const body={action:'delete',id:task,confirmation:task,includeLocalFiles:true};
 expect((await f.send('workspace',{action:'archive',id:task})).status).toBe(200);
 expect((await f.send('workspace',{...body,confirmation:'wrong'})).status).toBe(409);
 expect(await credentials()).toHaveLength(1);
 const result=await f.send('workspace',body);
 expect(result.status,JSON.stringify(result.body)).toBe(200);
 expect(await credentials()).toHaveLength(0);
 await expect(readdir(join(root,'connections'))).rejects.toMatchObject({code:'ENOENT'});
 expect(await readFile(join(root,'unrelated-note'),'utf8')).toBe('preserved');
 expect((await f.issue({action:'list'},task)).body.runners).toHaveLength(0);
 expect((await f.issue({action:'list'},'work')).body.runners).toHaveLength(1);
 expect((await f.issue({action:'list'},task,'bob')).body.runners).toHaveLength(1);
 expect((await f.send('runners',{action:'list'})).body.runners).toHaveLength(1);
});

it('keeps an interrupted cleanup retryable and never follows a substituted conversation directory',async()=>{
 const f=await fixture();
 for(const id of ['chat','work'])expect((await f.issue({action:'save',runner:login},id)).status).toBe(200);
 const root=f.owner().forConversation('chat').root;
 const body={action:'delete',id:'chat',confirmation:'chat',includeLocalFiles:true};
 expect((await f.send('workspace',{action:'archive',id:'chat'})).status).toBe(200);
 await rename(root,root+'-original');
 await symlink(f.owner().forConversation('work').root,root);
 const failure=await f.send('workspace',body);
 expect(failure.status).toBe(409);
 expect(failure.body.error).toMatch(/清理/);
 expect((await f.issue({action:'list'},'work')).body.runners).toHaveLength(1);
 await rm(root);
 await rename(root+'-original',root);
 expect((await f.send('workspace',body)).status).toBe(200);
 expect((await readdir(root)).filter(n=>n.endsWith('.password'))).toHaveLength(0);
 expect((await f.issue({action:'list'},'work')).body.runners).toHaveLength(1);
});

it('does not resurrect a prepared, one-shot, or legacy page-only grant as continuous after restart',async()=>{
 const f=await fixture();
 for(const phase of ['prepared','single','legacy']){
  const {body:save}=await f.issue({action:'save',runner:{...login,id:(await f.issue({action:'list'})).body.runners[0]?.id},continuous:true});
  const {body:pending}=await f.issue({action:'sshme',id:save.runner.id,request:'read',
   ...(phase==='single'?{}:{sessionRevision:save.sessionRevision}),
   ...(phase==='prepared'?{multiResource:true,resumable:true}:{}),desktopForTurn:true,desktopRevision:save.desktopRevision});
  expect(pending.requestId).toBeTruthy();
  if(phase!=='prepared')expect(await (await f.owner().assistance('work','read',pending.requestId))!.valid()).toBe(true);
  await f.restart();
  expect((await f.issue({action:'resume_sshme'})).body).toEqual({active:false});
  await expect(f.owner().assistance('work','read',pending.requestId)).rejects.toThrow();
 }
});

it('continues explicit Chat assistance after a context reset without granting ordinary Work access',async()=>{
 const f=await fixture(),first=await f.prepare('chat');
 const active=await f.owner().assistance('chat','connect',first.requestId);
 await f.workspace().commitContextReset('chat',{id:randomUUID(),expectedNativeId:'chat'},randomUUID());
 expect(await active?.valid()).toBe(false);
 await f.restart();
 const {body:page}=await f.issue({action:'resume_sshme',relation:first.relation},'chat');
 expect(page).toMatchObject({active:true,relation:first.relation,multiResource:false});
 expect(await f.owner().hasLiveWorkSession('chat')).toBe(false);
 const input={request:'read',id:page.id,continuation:page.continuation};
 expect((await f.issue({...input,action:'associate'},'chat')).status).toBe(409);
 const {body:next}=await f.issue({...input,action:'continue_sshme'},'chat');
 expect(await (await f.owner().assistance('chat','read',next.requestId))!.valid()).toBe(true);
});

it('deletes a single private connection without following untrusted credential references',async()=>{
 const f=await fixture(),first=await f.prepare();
 await f.owner().assistance('work','connect',first.requestId);
 await f.issue({action:'save',runner:login},'chat');
 const personal=f.owner().forConversation('work'),other=f.owner().forConversation('chat');
 const original=JSON.parse(await readFile(personal.configPath,'utf8'));
 const external=JSON.parse(await readFile(other.configPath,'utf8')).runners[0].credentialFile;
 const password=original.runners[0].credentialFile;
 original.runners[0].credentialFile=external;
 await writeFile(personal.configPath,JSON.stringify(original));
 await mkdir(join(personal.root,'connections'));
 await writeFile(join(personal.root,'connections','preserved'),'demo');
 expect((await f.issue({action:'delete',id:first.id})).status).toBe(200);
 expect(await readFile(external,'utf8')).toBe(login.password);
 await expect(readFile(password)).rejects.toMatchObject({code:'ENOENT'});
 expect(await readdir(join(personal.root,'connections'))).toEqual(['preserved']);
 expect((await f.issue({action:'list'})).body.runners).toHaveLength(0);
});

it('retains a retryable single connection entry when credential cleanup fails',async()=>{
 const f=await fixture(),first=await f.prepare();
 const active=await f.owner().assistance('work','connect',first.requestId);
 const personal=f.owner().forConversation('work');
 const password=JSON.parse(await readFile(personal.configPath,'utf8')).runners[0].credentialFile;
 await rm(password);await mkdir(password);
 const remove={action:'delete',id:first.id};
 expect((await f.issue(remove)).status).toBe(409);
 expect(await active?.valid()).toBe(false);
 expect((await f.issue({action:'list'})).body.runners).toHaveLength(1);
 await rm(password,{recursive:true});
 expect((await f.issue(remove)).status).toBe(200);
 expect((await f.issue({action:'list'})).body.runners).toHaveLength(0);
});

it('pins only an active relationship number on cold admission, without credentials or a page grant',async()=>{
 const f=await fixture(),first=await f.prepare();
 expect(await f.owner().relationVersion('work')).toBeUndefined();
 await f.owner().assistance('work','connect',first.requestId);
 await f.restart();
 io.mockClear();
 const privateFile=f.owner().forConversation('work').configPath;
 await rename(privateFile,privateFile+'.offline');
 expect(await f.owner().relationVersion('work')).toBe(first.relation);
 expect(await f.owner().relationVersion('chat')).toBeUndefined();
 expect(f.owner().resumableTasks()).toEqual([]);
 expect(io).not.toHaveBeenCalled();
 await rename(privateFile+'.offline',privateFile);
 const {body:restored}=await f.issue({action:'resume_sshme',relation:first.relation});
 expect(restored.active).toBe(true);
 await f.issue({action:'end_sshme',continuation:restored.continuation});
 expect(await f.owner().relationVersion('work')).toBeUndefined();
});

it('never resurrects a superseded endpoint after returning to an older inventory',async()=>{
 const f=await fixture(),first=await f.prepare();
 await f.owner().assistance('work','connect',first.requestId);
 const path=f.owner().forConversation('work').configPath;
 const raw=await readFile(path,'utf8'),config=JSON.parse(raw);
 config.runners[0].host='alternate.invalid';
 await writeFile(path,JSON.stringify(config));
 await f.restart();
 expect((await f.issue({action:'resume_sshme'})).body).toEqual({active:false});
 await writeFile(path,raw);
 await f.restart();
 expect((await f.issue({action:'resume_sshme'})).body).toEqual({active:false});
 expect((await f.send('workspace')).body.sshmeActive).toEqual([]);
});

it('isolates a broken relation store from workspace reads and leaves logout retryable',async()=>{
 const f=await fixture(),first=await f.prepare();
 const live=await f.owner().assistance('work','connect',first.requestId);
 const active=join(f.owner().root,'active');
 const record=await readFile(join(active,'work.json'),'utf8');
 for(const forbidden of [login.password,login.host,login.workdir,first.requestId,first.continuation,'credentialFile'])
  expect(record).not.toContain(forbidden);
 await rename(active,active+'.backup');await writeFile(active,'broken');
 expect((await f.send('workspace')).status).toBe(200);
 await expect(f.owner().relationVersion('work')).rejects.toThrow();
 expect(await f.send('revoke-files',{})).toEqual({status:503,body:{error:'sshme_revocation_pending'}});
 expect(await live?.valid()).toBe(false);
 await rm(active);await rename(active+'.backup',active);
 expect((await f.send('revoke-files',{})).status).toBe(200);
 await f.restart();
 expect((await f.issue({action:'resume_sshme'})).body).toEqual({active:false});
});
