import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {RunnerManager} from '../src/host/runners.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0))await close();});
const ready={code:0,stdout:'coffee-runner-ready',stderr:''};
async function fixture(platform='windows',password='fixture-only'){
 const root=await mkdtemp(join(tmpdir(),'coffee-sshme-grant-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
 const manager=new RunnerManager(root,'sshme'),personal=manager.forConversation('task-a');
 const run=vi.spyOn(personal,'run').mockResolvedValue(ready);
 const device={name:'Home',host:'home.invalid',port:22,username:'owner',platform,workdir:''};
 const save=(edit:object)=>personal.handle({action:'save',runner:{...device,...edit}}) as Promise<any>;
 const {runner,desktopRevision}=await save({password});
 const id=runner.id,request='Inspect my editor';
 const prepare=(revision=desktopRevision)=>personal.handle({action:'sshme',id,request,desktopForTurn:true,desktopRevision:revision}) as Promise<any>;
 const consume=(requestId:string)=>manager.assistance('task-a',request,requestId);
 const config=async()=>JSON.parse(await readFile(personal.configPath,'utf8'));
 const testing=new RunnerManager(join(root,'testing'));
 await testing.handle({action:'save',runner:{...device,name:'Test-A',host:'test.invalid',platform:'windows'}});
 const dedicated=await testing.boundTarget('task-a');
 return {root,manager,personal,run,save,id,desktopRevision,request,prepare,consume,config,testing,dedicated};
}

it.each(['fixture-only',''])('scopes a one-use Windows grant to its confirmed connection (%s)',async password=>{
 const f=await fixture('windows',password);
 const {requestId}=await f.prepare();
 await expect(f.manager.assistance('task-b',f.request,requestId)).rejects.toThrow();
 await expect(f.manager.assistance('task-a','different request',requestId)).rejects.toThrow();
 const delivered=await Promise.allSettled([f.consume(requestId),f.consume(requestId)]);
 expect(delivered.map(x=>x.status).sort()).toEqual(['fulfilled','rejected']);
 const target=delivered.find(x=>x.status==='fulfilled')!.value!;
 const grant=target.assistanceGrant!;
 expect(target.purpose).toBe('sshme');
 expect(grant.revision).toBe(target.revision);
 expect(grant.runnerRoot).toBe(f.personal.root);
 expect(grant.id).not.toBe(f.desktopRevision);
 expect(await grant.current()).toBe(true);
 await target.withConnection((row,knownHosts,value)=>{
  expect(row.host).toBe('home.invalid');
  expect(knownHosts).toBe(join(f.personal.root,'known_hosts'));
  expect(value).toBe(password||undefined);
 });
 expect(await f.personal.desktopPermission()).toBeUndefined();
 expect(await f.personal.boundTarget()).toBeUndefined();
 const stored=JSON.stringify([await f.config(),await f.personal.list()]);
 for(const secret of [grant.id,f.desktopRevision,requestId,'fixture-only'])expect(stored).not.toContain(secret);
 expect((await readdir(f.personal.root)).filter(name=>name.startsWith('desktop-'))).toEqual([]);
 await expect(f.prepare()).rejects.toThrow();
 grant.revoke();
 expect(await grant.current()).toBe(false);
 expect(await target.valid()).toBe(false);
 const open=vi.fn();
 await expect(target.withConnection(open)).rejects.toThrow('target_changed');
 await expect(target.runner.run({kind:'exec',command:'hostname'})).rejects.toThrow('target_changed');
 expect(open).not.toHaveBeenCalled();
 expect(f.run.mock.calls.every(([,op])=>op.kind==='test')).toBe(true);
});

it.each(['windows','linux','macos'])('does not infer desktop access from %s SSH availability or forged fields',async platform=>{
 const f=await fixture(platform);
 if(platform!=='windows')expect(f.desktopRevision).toBeUndefined();
 const legacy={action:'sshme',id:f.id,request:f.request};
 const flags={desktopForTurn:true,desktopRevision:randomUUID()};
 for(const attempt of [{...legacy,...flags},{...legacy,desktopForTurn:true},{...legacy,desktopRevision:f.desktopRevision},
  {...legacy,desktopForTurn:'true',desktopRevision:f.desktopRevision},{action:'test',id:f.id,...flags},
  {action:'save',runner:{},...flags}]){
  await expect(f.personal.handle(attempt)).rejects.toThrow();
 }
 await expect(new RunnerManager(f.root).handleWeb({action:'list',...flags})).rejects.toThrow();
 expect(f.run).not.toHaveBeenCalled();
 const {requestId}=await f.personal.handle(legacy) as any;
 const target=await f.consume(requestId);
 expect(target?.purpose).toBe('sshme');
 expect(target?.assistanceGrant).toBeUndefined();
});

it('rejects a stale save response before SSH even if a different tab kept the runner ID',async()=>{
 const f=await fixture();
 const next=await f.save({id:f.id,host:'changed.invalid',password:'replacement'});
 await expect(f.prepare()).rejects.toThrow();
 expect(f.run).not.toHaveBeenCalled();
 const target=await f.consume((await f.prepare(next.desktopRevision)).requestId);
 expect(await target?.withConnection(row=>row.host)).toBe('changed.invalid');
});

it.each(['before','during','after'])('rejects a changed credential %s the SSH check',async phase=>{
 const f=await fixture();
 const change=async()=>writeFile((await f.config()).runners[0].credentialFile,'replacement');
 if(phase==='before')await change();
 if(phase==='during')f.run.mockImplementationOnce(async()=>{await change();return ready;});
 if(phase==='after'){
  const first=await f.prepare();
  await change();
  await expect(f.consume(first.requestId)).rejects.toThrow();
  await expect(f.consume(first.requestId)).rejects.toThrow();
 }else await expect(f.prepare()).rejects.toThrow();
 if(phase==='before')expect(f.run).not.toHaveBeenCalled();
});

it.each(['host','password','key','delete','file','config','replacement'])('permanently invalidates live SSHME desktop access on %s change',async change=>{
 const f=await fixture();
 const target=(await f.consume((await f.prepare()).requestId))!;
 const grant=target.assistanceGrant!;
 expect(await grant.current()).toBe(true);
 const config=await f.config();
 if(change==='host')await f.save({id:f.id,host:'other.invalid',password:'other'});
 if(change==='password')await f.save({id:f.id,password:'other'});
 if(change==='key')await f.save({id:f.id,clearPassword:true});
 if(change==='delete')await f.personal.handle({action:'delete',id:f.id});
 if(change==='file')await writeFile(config.runners[0].credentialFile,'replacement');
 if(change==='config')await writeFile(f.personal.configPath,JSON.stringify({...config,runners:[...config.runners,...config.runners]}));
 if(change==='replacement'){
  const next=await f.save({id:f.id});
  const newer=await f.consume((await f.prepare(next.desktopRevision)).requestId);
  expect(newer?.assistanceGrant?.id).not.toBe(grant.id);
  expect(await grant.current()).toBe(false);
  grant.revoke();
  expect(await newer?.assistanceGrant?.current()).toBe(true);
 }
 const open=vi.fn();
 await expect(target.withConnection(open)).rejects.toThrow('target_changed');
 expect(open).not.toHaveBeenCalled();
 if(change==='config')await writeFile(f.personal.configPath,JSON.stringify(config));
 if(change==='file')await writeFile(config.runners[0].credentialFile,'fixture-only');
 expect(await grant.current()).toBe(false);
 expect(await target.valid()).toBe(false);
});

it('restarts with separate testing and personal resources, no restored consent and no stale resume actions',async()=>{
 const f=await fixture();
 const {requestId}=await f.prepare();
 const other=new RunnerManager(f.root,'sshme');
 const restarted=new RunnerManager(f.testing.root);
 expect((await restarted.boundTarget('task-a'))?.revision).toBe(f.dedicated!.revision);
 expect((await restarted.boundTarget('task-b'))?.revision).toBe(f.dedicated!.revision);
 await expect(other.assistance('task-a',f.request,requestId)).rejects.toThrow();
 const saved=await f.personal.handle({action:'list'}) as any;
 expect(saved.resumeToken).toBeTruthy();
 const resume={action:'resume_testing',id:f.id,resumeToken:saved.resumeToken};
 await expect(other.forConversation('task-b').handle(resume)).rejects.toThrow();
 await f.save({id:f.id});
 await expect(f.personal.handle(resume)).rejects.toThrow();
 const latest=await f.personal.handle({action:'list'}) as any;
 await f.personal.handle({...resume,resumeToken:latest.resumeToken});
 expect(await f.dedicated!.valid()).toBe(true);
 expect((await f.personal.list()).runners[0]).toMatchObject({id:f.id,hasPassword:true});
 await expect(f.personal.handle({...resume,resumeToken:latest.resumeToken})).rejects.toThrow();
 await expect(f.consume(requestId)).rejects.toThrow();
 await f.save({id:f.id});
 expect(await f.dedicated!.valid()).toBe(true);
});
it('replaces only the obsolete runner entrypoint, retaining an exact private backup and credentials',async()=>{
 const {testing:m}=await fixture();
 const {runners:[existing]}=await m.list();
 await m.handle({action:'save',runner:{...existing,password:'sample'}});
 const saved=JSON.parse(await readFile(m.configPath,'utf8'));
 saved.usage.command[1]='/retired/dist/src/host/runner-cli.js';
 saved.future='preserved';
 const old=JSON.stringify(saved);await writeFile(m.configPath,old);
 await m.refreshCli();
 const next=JSON.parse(await readFile(m.configPath,'utf8'));
 expect(next.runners).toEqual(saved.runners);
 expect(next.future).toBe('preserved');
 expect(next.usage.command[1]).not.toBe(saved.usage.command[1]);
 expect(await readFile(next.runners[0].credentialFile,'utf8')).toBe('sample');
 await m.refreshCli();
 const backups=(await readdir(m.root)).filter(n=>n.startsWith('runners.json.before-'));
 expect(backups).toHaveLength(1);
 expect(await readFile(join(m.root,backups[0]),'utf8')).toBe(old);
});

it('forgetting a personal credential invalidates only personal access',async()=>{
 const f=await fixture();
 const {requestId}=await f.prepare();
 const {resumeToken:stale}=await f.personal.handle({action:'list'}) as any;
 await f.personal.handle({action:'delete',id:f.id});
 await expect(f.consume(requestId)).rejects.toThrow();
 const other=new RunnerManager(f.root,'sshme');
 expect(await f.dedicated!.valid()).toBe(true);
 const personal=other.forConversation('task-a');
 const listing=await personal.handle({action:'list'}) as any;
 expect(listing).toMatchObject({runners:[],pausedWithoutLogin:true});
 await expect(personal.handle({action:'resume_testing',id:f.id,resumeToken:stale})).rejects.toThrow();
 await personal.handle({action:'resume_testing',id:null,resumeToken:listing.resumeToken});
 expect(await f.dedicated!.valid()).toBe(true);
});
it.each(['prepared','active','command'])('expires %s SSHME consent on scoped logout without changing test configuration',async state=>{
 const f=await fixture();
 const requestId=state==='command'?(await f.personal.handle({action:'sshme',id:f.id,request:f.request}) as any).requestId:(await f.prepare()).requestId;
 const target=state==='prepared'?undefined:await f.consume(requestId);
 if(target)expect(await target.valid()).toBe(true);
 const {HostServer}=await import('../src/host/server.js');
 const host=new HostServer({port:0,token:'loopback',sshme:f.manager,factory:{list:async()=>[]} as any});
 await host.start();
 try{
  const response=await fetch('http://127.0.0.1:'+host.address().port+'/api/revoke-files',{method:'POST',headers:{authorization:'Bearer loopback'}});
  expect(response.ok).toBe(true);
  if(target){
   expect(await target.valid()).toBe(false);
   await expect(target.withConnection(()=>{throw Error('reached device');})).rejects.toThrow('target_changed');
  }else await expect(f.consume(requestId)).rejects.toThrow(/过期/);
  expect(await f.dedicated!.valid()).toBe(true);
  expect((await new RunnerManager(f.testing.root).boundTarget('task-a'))?.revision).toBe(f.dedicated!.revision);
 }finally{await host.close();}
});

it.each(['windows','linux','macos'])('binds continuous %s assistance to the confirming page and each queued input',async platform=>{
 const f=await fixture(platform);
 const saved=await f.personal.handle({action:'save',continuous:true,runner:(await f.personal.list()).runners[0]}) as any;
 expect(saved.sessionRevision).toBeTruthy();
 const first=await f.personal.handle({action:'sshme',id:f.id,request:f.request,sessionRevision:saved.sessionRevision,
  ...(platform==='windows'?{desktopForTurn:true,desktopRevision:saved.desktopRevision}:{})}) as any;
 const next={action:'sshme',continuation:first.continuation,id:f.id,request:'继续'};
 expect(first.continuation).toBeTruthy();
 await expect(f.personal.handle(next)).rejects.toThrow();
 const a=await f.consume(first.requestId);
 await expect(f.manager.forConversation('task-b').handle(next)).rejects.toThrow();
 await expect(f.personal.handle({...next,continuation:randomUUID()})).rejects.toThrow();
 const b=await f.personal.handle(next) as any,c=await f.personal.handle({...next,request:'继续二'}) as any;
 expect(await a?.valid()).toBe(true);
 expect(f.run.mock.calls.length).toBe(platform==='windows'?2:1);
 await expect(f.manager.assistance('task-a','改动后',b.requestId)).rejects.toThrow();
 const second=await f.manager.assistance('task-a',next.request,b.requestId);
 expect(second?.purpose).toBe('sshme');
 expect(!!second?.assistanceGrant).toBe(platform==='windows');
 expect(await a?.valid()).toBe(false);
 await expect(f.manager.assistance('task-a',next.request,b.requestId)).rejects.toThrow();
 const third=await f.manager.assistance('task-a','继续二',c.requestId);
 expect(await third?.valid()).toBe(true);
 expect(await second?.valid()).toBe(false);
 expect(JSON.stringify([await f.config(),await f.personal.handle({action:'list'})])).not.toContain(first.continuation);
 await expect(new RunnerManager(f.root,'sshme').forConversation('task-a').handle(next)).rejects.toThrow();
 const queued=await f.personal.handle(next) as any;
 await expect(f.personal.handle({action:'end_sshme',continuation:randomUUID()})).rejects.toThrow();
 expect(await third?.valid()).toBe(true);
 await f.personal.handle({action:'end_sshme',continuation:first.continuation});
 expect(await third?.valid()).toBe(false);
 await expect(f.personal.handle(next)).rejects.toThrow();
 await expect(f.manager.assistance('task-a',next.request,queued.requestId)).rejects.toThrow();
 expect(await f.dedicated!.valid()).toBe(true);
});

it.each(['logout','change','resume','delete','credential'])('invalidates a continuous grant on %s, with no future delegation',async reason=>{
 const f=await fixture();
 const runner=(await f.personal.list()).runners[0];
 const {sessionRevision,desktopRevision}=await f.personal.handle({action:'save',continuous:true,runner}) as any;
 const request={action:'sshme',id:f.id,request:f.request,sessionRevision,desktopForTurn:true,desktopRevision};
 await expect(f.personal.handle({...request,sessionRevision:randomUUID()})).rejects.toThrow();
 const first=await f.personal.handle(request) as any;
 const t=await f.consume(first.requestId),follow={action:'sshme',id:f.id,request:'继续',continuation:first.continuation};
 const queued=await f.personal.handle(follow) as any;
 if(reason==='logout')f.manager.revokeAssistance();
 if(reason==='change')await f.save({id:f.id,host:'alternate.invalid',password:'fixture2'});
 if(reason==='resume')await f.personal.handle({action:'resume_testing',id:f.id,resumeToken:(await f.personal.handle({action:'list'}) as any).resumeToken});
 if(reason==='delete')await f.personal.handle({action:'delete',id:f.id});
 if(reason==='credential')await writeFile((await f.config()).runners[0].credentialFile,'rotated');
 await expect(f.personal.handle(follow)).rejects.toThrow();
 await expect(f.manager.assistance('task-a',follow.request,queued.requestId)).rejects.toThrow();
 expect(await t?.valid()).toBe(false);
 expect(await f.dedicated!.valid()).toBe(true);
});

it.each(['windows','linux','macos'])('retires command-only %s assistance when that request ends',async platform=>{
 const f=await fixture(platform);
 const prepare=async()=>await f.personal.handle({action:'sshme',id:f.id,request:f.request}) as any;
 const {requestId}=await prepare();
 const t=await f.consume(requestId);
 expect(t?.assistanceGrant).toBeUndefined();
 expect(await t?.valid()).toBe(true);
 t?.endPersonalTurn?.();
 expect(await t?.valid()).toBe(false);
 await expect(t!.withConnection(()=>true)).rejects.toThrow();
 await expect(f.consume(requestId)).rejects.toThrow();
 const next=await prepare();
 await writeFile((await f.config()).runners[0].credentialFile,'different');
 await expect(f.consume(next.requestId)).rejects.toThrow();
});

it('holds an optional page association without consuming an operation or opening SSH',async()=>{
 const f=await fixture('linux');
 const {sessionRevision}=await f.personal.handle({action:'save',continuous:true,runner:(await f.personal.list()).runners[0]}) as any;
 const first=await f.personal.handle({action:'sshme',request:f.request,id:f.id,multiResource:true,sessionRevision}) as any;
 expect(first.requestId).toMatch(/^web-sshme-work-/);
 const original=await f.consume(first.requestId);
 const count=f.run.mock.calls.length;
 const follow={action:'associate',id:f.id,continuation:first.continuation,request:'read next'};
 const linked=await f.personal.handle(follow) as any;
 expect(linked.requestId).toMatch(/^web-sshme-continue-/);
 expect(linked.prompt).toBeUndefined();
 expect(await original!.valid()).toBe(true);
 expect(f.run).toHaveBeenCalledTimes(count);
 await expect(f.manager.assistance('task-a','different',linked.requestId)).rejects.toThrow();
 await expect(f.manager.assistance('task-a',follow.request,linked.requestId)).rejects.toThrow();
 await f.manager.claimAssociation('task-a',follow.request,linked.requestId);
 await expect(f.manager.claimAssociation('task-a',follow.request,linked.requestId)).rejects.toThrow();
 const personal=await f.manager.assistance('task-a',follow.request,linked.requestId);
 expect(personal?.purpose).toBe('sshme');
 await expect(f.manager.assistance('task-a',follow.request,linked.requestId)).rejects.toThrow();
 await expect(f.personal.handle({...follow,continuation:randomUUID()})).rejects.toThrow();
});

it('cannot use another conversation or restored login to redeem a pending Work association',async()=>{
 const f=await fixture('linux');
 const {sessionRevision}=await f.personal.handle({action:'save',continuous:true,runner:(await f.personal.list()).runners[0]}) as any;
 const first=await f.personal.handle({action:'sshme',id:f.id,multiResource:true,sessionRevision,request:f.request}) as any;
 await f.consume(first.requestId);
 const next=await f.personal.handle({action:'associate',continuation:first.continuation,request:'summarize',id:f.id}) as any;
 await f.manager.claimAssociation('task-a','summarize',next.requestId);
 const restored=new RunnerManager(f.root,'sshme');
 restored.forConversation('task-a');
 await expect(restored.assistance('task-a','summarize',next.requestId)).rejects.toThrow();
 await expect(f.manager.assistance('task-b','summarize',next.requestId)).rejects.toThrow();
 f.manager.revokeAssistance();
 await expect(f.manager.assistance('task-a','summarize',next.requestId)).rejects.toThrow();
});

it.each(['created','absent','wrong-kind'])('binds the initial /sshme request only on actual Work creation (%s)',async kind=>{
 const f=await fixture('linux');
 const id=randomUUID();
 let context:null|{work:boolean;workspace:string;generation:string}=null;
 const page=f.manager.forConversation(id,async()=>context);
 vi.spyOn(page,'run').mockResolvedValue(ready);
 const {runner,sessionRevision}=await page.handle({action:'save',continuous:true,runner:{
  name:'Home',host:'home.invalid',port:22,username:'owner',platform:'linux',workdir:'/source'
 }}) as any;
 expect(await page.handle({action:'list'})).toMatchObject({supportsResume:true,pendingTask:true});
 const first=await page.handle({action:'sshme',id:runner.id,sessionRevision,resumable:true,multiResource:true,
  projectDirectory:runner.workdir,request:'run here'}) as any;
 expect(await page.handle({action:'resume_sshme'})).toEqual({active:false});
 expect(await f.manager.projectSource(id,first.requestId)).toBeUndefined();
 if(kind!=='absent')context={work:kind==='created',workspace:'b'.repeat(64),generation:'d'.repeat(64)};
 const request=f.manager.assistance(id,'run here',first.requestId);
 if(kind!=='created'){
  await expect(request).rejects.toThrow();
  expect(await page.handle({action:'resume_sshme'})).toEqual({active:false});
  return;
 }
 const access=await request;
 expect(await access?.valid()).toBe(true);
 expect(await f.manager.projectSource(id,first.requestId)).toMatchObject({available:true,workdir:runner.workdir});
 expect(await page.handle({action:'resume_sshme'})).toMatchObject({active:true,relation:first.relation});
 context={work:true,workspace:'b'.repeat(64),generation:'c'.repeat(64)};
 expect(await page.handle({action:'resume_sshme'})).toEqual({active:false});
 expect(await f.manager.projectSource(id,first.requestId)).toBeUndefined();
 expect(await access?.valid()).toBe(false);
});
