import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,readFile,readdir,rm,stat,mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {temporaryConnections} from '../public/temporary-ssh.js';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
const identity='ab'.repeat(32),secret='synthetic-'+randomUUID();
async function sandbox(){
 const root=await mkdtemp(join(tmpdir(),'coffee-connections-'));
 cleanups.push(()=>rm(root,{recursive:true,force:true}));
 return root;
}
async function work(root:string,engine:'pi'|'codex',task='work',project=identity,scope='alice',current?:()=>Promise<boolean>){
 const manager=new RunnerManager(join(root,scope,'test'));
 const sshme=new RunnerManager(join(root,scope,'personal'),'sshme');
 const tools=new CoffeeTools(),server=createServer((req,res)=>void tools.handle(req,res));
 const received:string[]=[];
 tools.temporary.run=async(row,password)=>{
  received.push(row.host);
  expect(password).toBe(secret);
  return {code:0,stdout:row.host+' '+password,stderr:''};
 };
 server.listen(0,'127.0.0.1');await once(server,'listening');
 cleanups.push(async()=>{await tools.close();server.closeAllConnections();server.close();});
 const generation=randomUUID();
 const ep=tools.open('http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools',
  {scope,task,engine,workspace:root,generation,manager,sshme,projectIdentity:project,requireInputSnapshot:!!current,current:current??(async()=>true)});
 ep.updateClient({ready:true,images:false});
 const request=async(tool:string,args:object)=>{
  const res=await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'},
   body:JSON.stringify({tool,args,callId:randomUUID().replaceAll('-','').repeat(2)})});
  const text=await res.text();
  expect(text).not.toContain(secret);expect(text).not.toContain(root);
  return JSON.parse(text);
 };
 const prepare=async(host:string,keep=true)=>{
  const vault=temporaryConnections();
  const split=vault.take(vault.mask('在 ops@'+host+' 密码 '+secret+' 跑测试',scope,task),scope,task);
  expect(split.text).not.toContain(secret);
  const ticket=tools.temporary.prepare(scope,task,generation,split.text,split.targets,[],keep?
   await sshme.forConversation(task).connections.snapshot(project):undefined);
  split.forget();
  return {text:split.text,id:ticket.requestId};
 };
 const begin=({text,id}:{text:string;id:string}={text:'next',id:randomUUID()})=>tools.begin(scope,task,text,id);
 const list=async()=> (await request('search',{query:'connections'})).connections;
 const search=(target:string,query='runner.exec')=>request('search',{query,intent:'test',target});
 const handle=async(target:string)=>(await search(target)).matches[0]?.handle;
 const run=(handle:string)=>request(engine==='pi'?'call':'exec',{handle,arguments:{environment:'posix',command:'printf marker'}});
 return {prepare,begin,list,search,handle,run,received,tools,sshme,manager,request,generation};
}

it.each(['pi','codex'] as const)('pins %s Work connections before durable admission and clears them on logout',async engine=>{
 const root=await sandbox();
 let interrupt:(()=>void)|undefined;
 const a=await work(root,engine,'work',identity,'alice',async()=>{interrupt?.();interrupt=undefined;return true;});
 const accept=(input={text:'queued',id:'web-'+randomUUID()})=>{
  a.tools.rememberInput('alice','work',input.id,a.sshme)?.();
  return input;
 };
 await a.begin(accept(await a.prepare('initial.test')));
 const [first]=await a.list();
 expect(first.host).toBe('initial.test');
 const stale=accept();
 await a.begin(accept(await a.prepare('next.test')));
 expect(await a.list()).toHaveLength(2);
 await a.begin(stale);
 expect(await a.list()).toEqual([]);
 expect(await a.handle(first.target)).toBeUndefined();
 await a.begin();
 expect(await a.list()).toEqual([]);
 const queued=accept();
 a.tools.revokeTemporary('alice');
 await a.begin(queued);expect(await a.list()).toEqual([]);
 const delivered=accept();
 interrupt=()=>a.tools.revokeTemporary('alice','work');
 await a.begin(delivered);
 expect(await a.list()).toEqual([]);
 await a.begin(accept());
 expect(await a.list()).toHaveLength(2);
 expect(a.received).toEqual([]);
});
it('retains two submitted Work endpoints across engine takeover and restart, independent of T1 and the dedicated runner',async()=>{
 const root=await sandbox();
 const a=await work(root,'pi');
 await a.begin(await a.prepare('first.test'));
 const first=await a.handle('T1');
 expect(await a.run(first)).toMatchObject({status:'verified',origin:'saved'});
 await a.begin(await a.prepare('second.test'));
 expect(await a.run(await a.handle('T1'))).toMatchObject({status:'verified',origin:'saved'});
 expect(a.received).toEqual(['first.test','second.test']);
 await a.tools.close();
 const b=await work(root,'codex');
 await b.begin();
 expect(await b.handle('T1')).toBeUndefined();
 const rows=await b.list();
 expect(rows).toMatchObject([{host:'first.test',platform:'linux'},{host:'second.test',platform:'linux'}]);
 expect(rows[0].target).toMatch(/^S[a-f0-9]{16}$/);
 expect(rows[0].target).not.toBe(rows[1].target);
 expect((await b.search(rows[0].target,'desktop.run')).matches).toEqual([]);
 expect((await b.run(first)).reason).toMatch(/stale_handle|wrong_capability/);
 await Promise.all(rows.reverse().map(async({target}:any)=>b.run(await b.handle(target))));
 expect(b.received.sort()).toEqual(['first.test','second.test']);
 expect((await b.manager.list()).runners).toEqual([]);
 for(const other of [await work(root,'codex','fork'),await work(root,'pi','work','cd'.repeat(32)),await work(root,'pi','work',identity,'bob')]){
  await other.begin();expect(await other.list()).toEqual([]);
  expect(await other.handle(rows[0].target)).toBeUndefined();
 }
});
it.each(['pi','codex'] as const)('%s uses a dedicated test and a saved machine in either order in an ordinary Work turn',async engine=>{
 const root=await sandbox(),a=await work(root,engine);
 await a.begin(await a.prepare('third.test'));
 const [saved]=await a.list();
 await a.manager.handle({action:'save',runner:{host:'dedicated.test',name:'Test',platform:'windows',username:'tester',port:22,workdir:''}});
 a.manager.run=async()=>{a.received.push('dedicated.test');return {code:0,stdout:'dedicated',stderr:''};};
 const dedicated=async()=>{
  const {matches}=await a.request('search',{query:'runner.exec',intent:'test'});
  expect(matches[0]).toMatchObject({origin:'testing',intent:'test'});
  return a.request(engine==='pi'?'call':'exec',{handle:matches[0].handle,arguments:{environment:'windows',command:'check'}});
 };
 const third=async()=>a.run(await a.handle(saved.target));
 for(const pair of [[dedicated,third],[third,dedicated]]){
  await a.begin();
  for(const execute of pair)expect(await execute()).toMatchObject({status:'verified',dispatch:'sent',workRef:expect.any(String)});
 }
 expect(a.received).toEqual(['dedicated.test','third.test','third.test','dedicated.test']);
});
it.each(['pi','codex'] as const)('%s narrows continuation by saved ID, never by an old T1 or a recreated address',async engine=>{
 const a=await work(await sandbox(),engine);
 const runOn=async(host:string)=>{
  await a.begin(await a.prepare(host));
  return a.run(await a.handle('T1'));
 };
 const first=await runOn('first.test'),second=await runOn('second.test');
 const resume=(resume:string,target?:string)=>a.request('search',{query:'runner.exec',resume,target});
 await a.begin();
 expect(await resume('auto')).toMatchObject({reason:'ambiguous_work',matches:[]});
 expect(await resume(first.workRef)).toMatchObject({reason:'ambiguous_work',matches:[]});
 await a.begin();
 expect(await resume(first.workRef,second.target)).toMatchObject({reason:'work_not_found',matches:[]});
 expect(await resume(first.workRef,'T1')).toMatchObject({status:'refused',matches:[]});
 const selected=(await resume('auto',first.target)).matches[0];
 expect(selected).toMatchObject({workRef:first.workRef,origin:'saved',target:first.target});
 expect(await a.run(selected.handle)).toMatchObject({workRef:first.workRef,target:first.target,status:'verified'});
 await a.begin(await a.prepare('first.test'));
 expect(await resume(first.workRef)).toMatchObject({reason:'target_changed',matches:[]});
 expect(a.received).toEqual(['first.test','second.test','first.test']);
});
it('identifies the exact unknown step of a saved task without sending it to a replacement',async()=>{
 const a=await work(await sandbox(),'pi');
 await a.begin(await a.prepare('first.test'));
 const first=await a.run(await a.handle('T1'));
 const resume=()=>a.request('search',{query:'runner.exec',resume:first.workRef});
 await a.begin();
 a.tools.temporary.run=async row=>{a.received.push(row.host);return {code:255,stdout:'',stderr:''};};
 const uncertain=await a.run((await resume()).matches[0].handle);
 expect(uncertain).toMatchObject({workRef:first.workRef,dispatch:'unknown',canReplay:false});
 expect(uncertain.operationId).not.toBe(first.operationId);
 await a.begin(await a.prepare('first.test'));
 expect(await resume()).toMatchObject({reason:'reconcile_required',workRef:first.workRef,operationId:uncertain.operationId,
  matches:[],dispatch:'not_sent',canReplay:false});
 expect(a.received).toEqual(['first.test','first.test']);
});
it.each([true,false])('preserves the selected target in a stopped test receipt, retained %s',async retained=>{
 const a=await work(await sandbox(),'pi');
 await a.begin(await a.prepare('first.test',retained));
 const target=retained?(await a.list())[0].target:'T1',origin=retained?'saved':'temporary';
 const handle=await a.handle(target);
 await mkdir(a.manager.root,{recursive:true});
 await writeFile(join(a.manager.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
 expect(await a.run(handle)).toMatchObject({origin,target,purpose:origin,intent:'test',reason:'testing_paused',dispatch:'not_sent'});
 expect(a.received).toEqual([]);
});
it('does not retain a draft, cancelled preparation, mismatched input, or one-shot connection',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 const draft=await a.prepare('draft.test');
 await a.begin();expect(await a.list()).toEqual([]);
 await expect(a.begin({...draft,text:'changed'})).rejects.toThrow();
 a.tools.temporary.revoke('alice','work',draft.id);
 await expect(a.begin(draft)).rejects.toThrow();
 await a.begin(await a.prepare('once.test',false));
 expect((await a.run(await a.handle('T1'))).status).toBe('verified');
 await a.begin();expect(await a.list()).toEqual([]);
});
it('replaces only the named host, rejects an older draft and erases only its credentials on deletion',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 await a.begin(await a.prepare('first.test'));
 await a.begin(await a.prepare('second.test'));
 const [old,other]=await a.list();
 const stale=await a.prepare('first.test');
 await a.begin(await a.prepare('first.test'));
 const [kept,replaced]=await a.list();
 expect(kept.target).toBe(other.target);
 expect(replaced.target).not.toBe(old.target);
 expect(await a.handle(old.target)).toBeUndefined();
 await expect(a.begin(stale)).rejects.toThrow();
 await a.begin();
 const queued=await a.handle(replaced.target);
 const owner=a.sshme.forConversation('work');
 await owner.connections.forget(identity,replaced.target);
 expect((await a.run(queued)).status).toBe('refused');
 expect(a.received).toEqual([]);
 await a.begin();expect(await a.list()).toEqual([kept]);
 const folder=join(owner.root,'connections',identity);
 expect(await readdir(folder)).toEqual(expect.arrayContaining(['index.json',kept.target+'.password']));
 expect((await readdir(folder)).filter(name=>name.endsWith('.password'))).toHaveLength(1);
 expect((await stat(join(folder,kept.target+'.password'))).mode&0o777).toBe(0o600);
 expect(await readFile(join(folder,'index.json'),'utf8')).not.toContain(secret);
 const otherWork=await work(root,'pi','work2');
 await otherWork.begin(await otherWork.prepare('first.test'));
 await a.sshme.deleteConversation('work');
 await expect(stat(folder)).rejects.toMatchObject({code:'ENOENT'});
 expect(await otherWork.list()).toHaveLength(1);
});

it('keeps an unchanged named login discoverable in an admitted turn when another is rotated',async()=>{
 const a=await work(await sandbox(),'pi','work',identity,'alice',async()=>true);
 const store=a.sshme.forConversation('work').connections;
 for(const name of ['one','two']){
  await store.add(identity,{name,username:'ops',host:name+'.test',platform:'linux',port:22,password:secret},()=>true);
 }
 const begin=()=>{
  const id='web-'+randomUUID();
  a.tools.rememberInput('alice','work',id,a.sshme)?.();
  return a.begin({id,text:'read logs'});
 };
 await begin();
 const [one,two]=await a.list();
 const before=await store.snapshot(identity);
 const runner={...before.rows[0],id:one.target,name:'one',workdir:''};
 const {rows:[next]}=await store.save(before,[{runner,password:secret}],()=>true);
 expect(await a.list()).toEqual([two]);
 expect(await a.handle(one.target)).toBeUndefined();
 expect(await a.handle(next.target)).toBeUndefined();
 expect(await a.run(await a.handle(two.target))).toMatchObject({status:'verified'});
 await begin();
 expect(await a.run(await a.handle(next.target))).toMatchObject({status:'verified'});
 expect(a.received).toEqual(['two.test','one.test']);
});

it('revokes a private handle before a retryable cleanup failure and keeps shared logins after deletion and restart',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 const entries=a.sshme.connectionStores('work',identity,'project');
 for(const {scope,store,project} of entries){
  await store.add(project,{name:scope,username:'ops',host:scope+'.test',platform:'linux',port:22,password:secret},()=>true);
 }
 await a.begin();
 const [privateRecord]=await a.list();
 const stale=await a.handle(privateRecord.target);
 const blocked=join(a.sshme.root,'active','work.json');
 await mkdir(blocked,{recursive:true});
 await expect(a.sshme.deleteConversation('work')).rejects.toThrow(/重试删除/);
 expect((await a.run(stale)).status).toBe('refused');
 expect(a.received).toEqual([]);
 await rm(blocked,{recursive:true});
 await a.sshme.deleteConversation('work');
 const restored=new RunnerManager(a.sshme.root,'sshme');
 for(const {scope,store,project} of restored.connectionStores('work',identity,'project')){
  const {rows}=await store.snapshot(project);
  if(scope==='conversation')expect(rows).toEqual([]);
  else{
   expect(rows).toMatchObject([{name:scope,hasPassword:true}]);
   expect((await store.login(project,rows[0].target)).password===secret).toBe(true);
  }
 }
});

it('holds only the matching admitted Work login beyond the preparation deadline',async()=>{
 const a=await work(await sandbox(),'pi');
 const prepare=async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  try{
   const queued=await a.prepare('queued.test'),draft=await a.prepare('draft.test'),cancelled=await a.prepare('cancelled.test');
   a.tools.temporary.admitted('alice','work',queued.id);
   a.tools.temporary.admitted('different','work',draft.id);
   a.tools.temporary.admitted('alice','work',cancelled.id);
   a.tools.temporary.revoke('alice','work',cancelled.id);
   vi.advanceTimersByTime(600001);
   return {queued,draft,cancelled};
  }finally{vi.useRealTimers();}
 };
 const {queued,draft,cancelled}=await prepare();
 for(const input of [draft,cancelled])await expect(a.begin(input)).rejects.toThrow('temporary_target_expired');
 await a.begin();expect(await a.list()).toEqual([]);
 await a.begin(queued);expect(await a.list()).toMatchObject([{host:'queued.test'}]);
});

it('keeps queued additions separate from unrelated credentials changed after admission',async()=>{
 const a=await work(await sandbox(),'pi','work',identity,'alice',async()=>true);
 const accept=async(host:string)=>{
  const input=await a.prepare(host);
  a.tools.rememberInput('alice','work',input.id,a.sshme)?.();
  return input;
 };
 await a.begin(await accept('first.test'));
 const later=await accept('second.test');
 await a.begin(await accept('first.test'));
 const [replaced]=await a.list();
 await a.begin(later);
 expect((await a.list()).map((r:any)=>r.host)).toEqual(['second.test']);
 expect(await a.handle(replaced.target)).toBeUndefined();
 expect(await a.run(await a.handle('T1'))).toMatchObject({status:'verified'});
 expect(a.received).toEqual(['second.test']);
 await a.begin(await accept('third.test'));
 expect(await a.list()).toHaveLength(3);
});

it.each(['list','target'])('cannot reinstall a saved connection after logout during the last asynchronous %s check',async action=>{
 let check=0;
 const a=await work(await sandbox(),'pi','work',identity,'alice',async()=>{
  if(check>0&&!--check)a.tools.revokeTemporary('alice','work');
  return true;
 });
 const accept=(input={id:'web-'+randomUUID(),text:'next'})=>{
  a.tools.rememberInput('alice','work',input.id,a.sshme)?.();
  return input;
 };
 await a.begin(accept(await a.prepare('first.test')));
 const [row]=await a.list();
 await a.begin(accept());
 check=2;
 if(action==='list')expect(await a.list()).toEqual([]);
 else expect(await a.handle(row.target)).toBeUndefined();
 expect(check).toBe(0);
 expect(await a.handle(row.target)).toBeUndefined();
 expect(a.received).toEqual([]);
});

it('round-trips an accepted mixed IPv6 address without invalidating other logins',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 await a.begin(await a.prepare('first.test'));
 const store=a.sshme.forConversation('work').connections;
 const row={host:'::ffff:192.0.2.34',username:'user',platform:'linux',port:22};
 const {requestId:id}=a.tools.temporary.prepare('alice','work',a.generation,'test',[row],[],await store.snapshot(identity));
 await a.begin({text:'test',id});
 const rows=await a.list();
 expect(rows.map((r:any)=>r.host)).toEqual(['first.test',row.host]);
 await store.forget(identity,rows[1].target);
 await a.begin();
 expect(await a.list()).toMatchObject([{host:'first.test'}]);
});
it('does not republish a saved handle when logout occurs during dispatch preparation',async()=>{
 const a=await work(await sandbox(),'pi');
 const claim=a.tools.temporary.claim.bind(a.tools.temporary);
 vi.spyOn(a.tools.temporary,'claim').mockImplementationOnce(async(...args)=>{
  const result=await claim(...args);
  a.tools.revokeTemporary('alice','work');
  return result;
 });
 await expect(a.begin(await a.prepare('pending.test'))).rejects.toThrow();
 expect(a.received).toEqual([]);
});

it('never sends an old saved password when the user explicitly adds a key login',async()=>{
 const a=await work(await sandbox(),'pi');
 await a.begin(await a.prepare('first.test'));
 const [old]=await a.list();
 const vault=temporaryConnections();
 const add=async(text:string)=>{
  const split=vault.take(text,'alice','work');
  const {requestId:id}=a.tools.temporary.prepare('alice','work',a.generation,split.text,split.targets,[],
   await a.sshme.forConversation('work').connections.snapshot(identity));
  await a.begin({id,text:split.text});
  return a.run(await a.handle('T1'));
 };
 // Omitting the method retains the saved login.
 expect(await add('在 ops@first.test 跑测试')).toMatchObject({status:'verified'});
 const passwords:boolean[]=[];
 a.tools.temporary.run=async(_row,password)=>{
  passwords.push(password!==undefined);
  return {code:0,stdout:'key-only',stderr:''};
 };
 expect(await add('为本项目保存 SSH 登录 ops@first.test，使用现有密钥')).toMatchObject({status:'verified'});
 expect(passwords).toEqual([false]);
 expect(await a.handle(old.target)).toBeUndefined();
 await a.begin();
 const [latest]=await a.list();
 expect(await a.run(await a.handle(latest.target))).toMatchObject({status:'verified'});
 expect(passwords).toEqual([false,false]);
});

it('keeps the same stored login on a negated key instruction and does not apply ambiguous switches',async()=>{
 const a=await work(await sandbox(),'codex');
 await a.begin(await a.prepare('first.test'));
 const [original]=await a.list();
 const vault=temporaryConnections();
 for(const text of [
  'Run tests on ops@first.test, do not use an SSH key',
  'Save SSH login ops@first.test for this project, do not use existing SSH key',
  "Run tests on ops@first.test, don't use the default key",
  'Run tests on ops@first.test, never use an existing key',
  '在 ops@first.test 跑测试，不要使用现有密钥'
 ]){
  const split=vault.take(text,'alice','work');
  const {requestId:id}=a.tools.temporary.prepare('alice','work',a.generation,split.text,split.targets,[],
   await a.sshme.forConversation('work').connections.snapshot(identity));
  await a.begin({id,text:split.text});
  expect(await a.list(),text).toEqual([original]);
  expect(await a.run(await a.handle('T1'))).toMatchObject({status:'verified'});
 }
 expect(()=>vault.take('Run tests on ops@first.test, should I use an SSH key?','alice','work')).toThrow();
 expect(()=>vault.take('在 ops@first.test 跑测试，不要用密钥，又要用密钥','alice','work')).toThrow();
 expect(vault.take('Save SSH login ops@first.test, use an existing SSH key','alice','work').targets)
  .toMatchObject([{host:'first.test',keyOnly:true}]);
 await a.begin();
 expect(await a.run(await a.handle(original.target))).toMatchObject({status:'verified'});
});

it('keeps one-use key and password overrides separate from persistent logins after a restart',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 await a.begin(await a.prepare('first.test'));
 const [original]=await a.list();
 const vault=temporaryConnections();
 for(const line of ['在 ops@first.test 使用现有密钥跑测试','在 ops@first.test 密码 alternative 看日志，登录用完即删']){
  const draft=vault.mask(line+'；保存 SSH 登录 ops@second.test 密码 '+secret,'alice','work');
  const split=vault.take(draft,'alice','work');
  expect(split.retention).toEqual(['once','conversation']);
  const {requestId:id}=a.tools.temporary.prepare('alice','work',a.generation,split.text,split.targets,[],
   await a.sshme.forConversation('work').connections.snapshot(identity),split.retention);
  const seen:(string|undefined)[]=[];
  a.tools.temporary.run=async(_row,password)=>{seen.push(password);return {code:0,stdout:'ok',stderr:''};};
  await a.begin({id,text:split.text});
  expect(await a.run(await a.handle('T1'))).toMatchObject({origin:'temporary',status:'verified'});
  expect(await a.run(await a.handle('T2'))).toMatchObject({origin:'saved',status:'verified'});
  expect(seen).toEqual([line.includes('密钥')?undefined:'alternative',secret]);
  expect(await a.list()).toEqual([original,expect.objectContaining({host:'second.test'})]);
 }
 await a.tools.close();
 const b=await work(root,'codex');await b.begin();
 for(const row of await b.list())expect((await b.run(await b.handle(row.target))).status).toBe('verified');
 expect(b.received).toEqual(['first.test','second.test']);
});

it.each(['pi','codex'] as const)('separates %s scoped SSH maintenance from paused project tests',async engine=>{
 const a=await work(await sandbox(),engine);
 await a.begin(await a.prepare('host1.test'));await a.begin(await a.prepare('host2.test'));
 const [one,two]=await a.list();
 const path=join(a.manager.root,'testing-policy.json');await mkdir(a.manager.root,{recursive:true});
 await writeFile(path,JSON.stringify({version:1,pause:'all'}));
 const query=(target:string,query='runner.exec')=>a.request('search',{target,query,intent:'maintain'});
 const invoke=(handle:string,command:string,more={})=>a.request(engine==='pi'?'call':'exec',{handle,arguments:{environment:'posix',command,...more}});
 const paused=await a.handle(one.target);
 expect(await a.run(paused)).toMatchObject({reason:'testing_paused',dispatch:'not_sent'});
 for(const origin of ['testing','sshme',undefined])
  expect((await a.request('search',{origin,intent:'maintain',query:'runner.exec'})).matches).toEqual([]);
 for(const row of [one,two]){
  expect((await query(row.target,'desktop.inspect')).matches).toEqual([]);
  expect((await query(row.target,'runner.transfer')).matches[0]).toMatchObject({intent:'maintain'});
  const [match]=(await query(row.target,'日志')).matches;
  expect(match).toMatchObject({intent:'maintain',target:row.target,name:'runner.exec'});
  const ok=await invoke(match.handle,'tail -n 20 /var/log/service.log');
  expect(ok).toMatchObject({origin:'saved',intent:'maintain',status:'verified'});
  expect(ok.stdout).toBe(row.host+' [redacted]');
  const step=await a.request('search',{query:'runner.exec',resume:ok.workRef});
  expect(step.matches[0]).toMatchObject({intent:'maintain',target:row.target});
  for(const command of ['npm test','hostname; npm test','tail -n 9 $(npm test)','tail -n 9 /var/log/a\nnpm test'])
   expect(await invoke((await query(row.target)).matches[0].handle,command)).toMatchObject({status:'refused',dispatch:'not_sent'});
  expect(await invoke((await query(row.target)).matches[0].handle,'hostname',{inputs:['package.json']})).toMatchObject({status:'refused',dispatch:'not_sent'});
 }
 expect(a.received).toEqual([one.host,two.host]);
 await rm(path);
 expect(await a.run(await a.handle(one.target))).toMatchObject({intent:'test',status:'verified'});
 await a.begin();
 expect((await a.request('search',{query:'runner.inspect',intent:'test'})).matches[0]).toMatchObject({origin:'testing'});
});

it('keeps maintenance receipts usable on a personal project without staging or silently choosing between tasks',async()=>{
 const a=await work(await sandbox(),'codex');
 const source=vi.spyOn(a.sshme,'projectSource').mockResolvedValue({revision:'b'.repeat(64),workdir:'/repo',available:false});
 await a.begin(await a.prepare('ops.test'));
 const [row]=await a.list();
 const check=async(selector:object)=>{
  const hit=(await a.request('search',{query:'runner.exec',...selector})).matches[0];
  expect(hit.intent).toBe('maintain');
  expect(hit.requiresInputs).toBeUndefined();
  return a.request('exec',{handle:hit.handle,arguments:{environment:'posix',command:'uptime'}});
 };
 const initial=await check({intent:'maintain',target:row.target});
 expect(initial.status).toBe('verified');expect(source).not.toHaveBeenCalled();
 await a.begin();
 expect(await check({resume:initial.workRef})).toMatchObject({status:'verified',workRef:initial.workRef});
 expect(await a.run(await a.handle(row.target))).toMatchObject({reason:'project_connection_unavailable',dispatch:'not_sent'});
 expect(a.received).toEqual(['ops.test','ops.test']);
});

it('uses remote test evidence across engines, not a later login, setup failure or another project',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 await a.begin(await a.prepare('first.test'));
 await a.begin(await a.prepare('second.test'));
 const [first,second]=await a.list();
 const test={query:'runner.exec',intent:'test',job:'format',platform:'linux'};
 let output='TAP version 13\nnot ok 1 - assertion\n1..1\n';
 a.tools.temporary.run=async row=>{
  a.received.push(row.host);
  return {code:1,stdout:output,stderr:'failed'};
 };
 const launch=async(target:string,job='format')=>{
  await a.begin();
  const selected=await a.request('search',{...test,job,target});
  expect(selected).toMatchObject({matches:[{target}]});
  return a.run(selected.matches[0].handle);
 };
 const failed=await launch(first.target);
 expect(failed).toMatchObject({status:'error',testStarted:true});
 output='missing dependency';
 expect(await launch(second.target)).toMatchObject({status:'error',testStarted:false});
 await a.begin();
 expect((await a.request('search',{...test,resume:'auto'})).matches[0]).toMatchObject({target:first.target,workRef:failed.workRef});
 const plain=await a.request('search',{query:'runner.exec',resume:'auto'});
 expect(plain.matches[0]).toMatchObject({target:first.target,workRef:failed.workRef});
 output='TAP version 13\nok 1 - sample\n1..1\n';
 await launch(second.target,'different');
 await a.tools.close();
 const b=await work(root,'codex');
 await b.begin();
 expect(await b.request('search',{query:'runner.exec',resume:failed.workRef})).toMatchObject({reason:'work_not_found'});
 const lookup=await b.request('search',{...test,resume:'auto'});
 expect(lookup.matches[0]).toMatchObject({target:first.target});
 expect(lookup.matches[0]).not.toHaveProperty('workRef');
 expect(await b.run(lookup.matches[0].handle)).toMatchObject({target:first.target,status:'verified'});
 expect(b.received).toEqual(['first.test']);
 await b.begin();
 const choices=await b.request('search',{query:'runner.exec',intent:'test',resume:'auto'});
 expect(choices).toMatchObject({reason:'ambiguous_work',dispatch:'not_sent',matches:[],choices:expect.arrayContaining([
  expect.objectContaining({target:first.target}),expect.objectContaining({target:second.target})])});
 expect((await b.request('search',test)).matches).toEqual([]);
 expect(b.received).toEqual(['first.test']);
 for(const other of [await work(root,'codex','fork'),await work(root,'codex','work','cd'.repeat(32)),await work(root,'pi','work',identity,'bob')]){
  await other.begin();
  expect(await other.request('search',{...test,resume:'auto'})).toMatchObject({matches:[],reason:'work_not_found'});
 }
});

it('never treats a dependency error or a successful shell launch as continuation proof and fences a lost receipt on takeover',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 await a.begin(await a.prepare('origin.test'));
 const [row]=await a.list();
 const query={query:'runner.exec',intent:'test'};
 const resume={...query,resume:'auto'};
 let code=0,stdout='connected';
 a.tools.temporary.run=async()=>({code,stdout,stderr:''});
 const run=async()=>{await a.begin();return a.run(await a.handle(row.target));};
 expect((await run()).testStarted).toBe(false);
 await a.begin();
 expect(await a.request('search',{query:'runner.exec',resume:'auto'})).toMatchObject({matches:[],reason:'work_not_found'});
 code=1;stdout='TAP version 13\n# Error: Cannot find module sample\nnot ok 1 - file.test.js\n  failureType: \'testCodeFailure\'\n# fail 1\n';
 expect((await run()).testStarted).toBe(false);
 code=1;stdout='no test cases started';
 await run();
 await a.begin();
 expect(await a.request('search',resume)).toMatchObject({matches:[],reason:'work_not_found'});
 stdout='COFFEE_TEST_CASE_STARTED_V1\n';
 const started=await run();
 await a.begin();
 expect((await a.request('search',resume)).matches[0]).toMatchObject({target:row.target,workRef:started.workRef});
 code=255;stdout='';
 const lost=await run();
 await a.tools.close();
 const b=await work(root,'codex');
 await b.begin();
 expect(await b.request('search',resume)).toMatchObject({reason:'reconcile_required',matches:[],operationId:lost.operationId});
 expect(b.received).toEqual([]);
});

it('keeps file transfer receipts separate from the last started test and ignores the order of late replies',async()=>{
 const root=await sandbox(),a=await work(root,'pi');
 await a.begin(await a.prepare('first.test'));await a.begin(await a.prepare('second.test'));
 const [first,second]=await a.list();
 await writeFile(join(root,'report.md'),'abc');
 const evidence={code:1,stdout:'TAP version 13\nnot ok 1 - sample\n1..1',stderr:''};
 let accept!:()=>void,release!:()=>void;
 const running=new Promise<void>(r=>accept=r),wait=new Promise<void>(r=>release=r);
 a.tools.temporary.run=async(row,_pass,_file,op)=>{
  if(op.kind==='exec'&&op.command==='printf marker'){
   a.received.push(row.host);
   if(row.host==='first.test'){accept();await wait;}
   return evidence;
  }
  return {code:0,stdout:'/tmp/reports\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n3',stderr:''};
 };
 await a.begin();
 const one=a.run(await a.handle(first.target));
 await running;
 const two=await a.run(await a.handle(second.target));
 release();
 expect(await one).toMatchObject({testStarted:true});
 expect(two).toMatchObject({testStarted:true});
 const handle=(await a.search(first.target,'runner.transfer')).matches[0].handle;
 const upload=await a.request('call',{handle,arguments:{direction:'upload',remote:'report.md',local:'report.md'}});
 expect(upload).toMatchObject({status:'verified'});
 await a.begin();
 const resume=(query:string)=>a.request('search',{query,resume:'auto',intent:'test'});
 expect((await resume('runner.exec')).matches[0]).toMatchObject({target:second.target,workRef:two.workRef});
 expect((await resume('runner.transfer')).matches[0]).toMatchObject({target:first.target,workRef:upload.workRef});
 expect(a.received).toEqual(['first.test','second.test']);
});
