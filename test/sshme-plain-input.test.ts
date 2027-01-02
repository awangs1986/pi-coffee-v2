import {afterEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm,chmod,readFile} from 'node:fs/promises';
import {WebSocket} from 'ws';
import {Workspaces} from '../src/host/workspaces.js';
import {HostServer} from '../src/host/server.js';
import {RunnerManager} from '../src/host/runners.js';
import {SavedAssistance,assistanceWorkspace} from '../src/host/sshme-continuity.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';

const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.restoreAllMocks();for(const close of cleanup.splice(0).reverse())await close();});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'coffee-passive-input-'));
 cleanup.push(()=>rm(root,{recursive:true,force:true}));
 const source=join(root,'source');await mkdir(source);
 const git=(...args:string[])=>promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd:source});
 await git('init','-b','main');await writeFile(join(source,'README'),'hello');await git('add','.');await git('commit','-m','initial');
 const ws=new Workspaces(join(root,'workspaces'));
 const project=await ws.registerProject('demo',source);
 const task=(await ws.createConversation(project.id)).id;
 const runners=new RunnerManager(join(root,'testing')),sshme=new RunnerManager(join(root,'personal'),'sshme');
 const personal=sshme.forConversation(task),prompt='hold: explain the current code';
 const row={name:'fixture',host:'home.invalid',username:'demo',platform:'windows',port:22,workdir:''};
 await runners.handleWeb({action:'save',runner:{...row,host:'testing.invalid'}});
 const calls:string[]=[];
 for(const [manager,endpoint] of [[personal,'home'],[runners,'testing']] as const)
  manager.run=vi.fn(async(_id,op)=>{
   if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
   if(op.kind!=='exec')throw Error('unexpected operation');
   calls.push(endpoint);return {code:0,stdout:endpoint,stderr:''};
  });
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 const host=new HostServer({token:'fixture',host:'127.0.0.1',port:0,workspaces:ws,sshme,runners,factory});
 await host.start();cleanup.push(()=>host.close());
 const base='http://127.0.0.1:'+host.address().port,headers={authorization:'Bearer fixture'};
 const open=async()=>{
  const socket=new WebSocket(base.replace('http:','ws:')+'/host',{headers}),frames:any[]=[];
  socket.on('message',data=>frames.push(JSON.parse(String(data))));
  cleanup.push(async()=>socket.terminate());
  await once(socket,'open');
  const send=(value:object)=>socket.send(JSON.stringify({v:1,...value}));
  const until=async(find:(frame:any)=>boolean)=>{
   await expect.poll(()=>frames.find(find),{timeout:4000}).toBeDefined();
   return frames.find(find);
  };
  send({type:'open',sessionId:task});
  await until(frame=>frame.type==='history');
  return {socket,frames,send,until};
 };
 const initial=await open();
 const ep=(await host.coffeeForTask(undefined,task))!;
 const ask=async(tool:string,args:object)=>{
  const out=await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'},
   body:JSON.stringify({tool,args,callId:randomUUID().replaceAll('-','').repeat(2)})});
  return out.json() as Promise<any>;
 };
 const find=(origin:string)=>ask('search',{query:'runner.exec',origin});
 const execute=(handle:string)=>ask('call',{handle,arguments:{environment:'windows',command:'hostname'}});
 const connect=async(hostname=row.host)=>{
  const previous=(await personal.list()).runners[0];
  const saved=await personal.handle({action:'save',runner:{...row,host:hostname,id:previous?.id},continuous:true}) as any;
  const first=await personal.handle({action:'sshme',id:saved.runner.id,request:'connect',resumable:true,multiResource:true,
   sessionRevision:saved.sessionRevision,desktopForTurn:true,desktopRevision:saved.desktopRevision}) as any;
  (await sshme.assistance(task,'connect',first.requestId))?.endPersonalTurn?.();
  vi.mocked(personal.run).mockClear();
  return {...first,id:saved.runner.id};
 };
 const first=await connect();
 const send=async(relation=first.relation,text=prompt)=>{
  const requestId='web-'+randomUUID();
  const start=initial.frames.length;
  initial.send({type:'prompt',text,requestId,...(relation?{sshmeRelation:relation}:{})});
  await initial.until(frame=>frame.requestId===requestId&&frame.type==='ack');
  await initial.until(frame=>initial.frames.indexOf(frame)>=start&&frame.event?.type==='agent_start');
  expect(initial.frames.filter(frame=>frame.requestId===requestId&&frame.type==='ack')).toHaveLength(1);
  return requestId;
 };
 const receipt=async(id:string)=>{
  const r=await fetch(base+'/api/conversations/'+task+'/commands?requestId='+encodeURIComponent(id),{headers});
  expect(r.status).toBe(200);
  return (await r.json()).commands;
 };
 const reboot=()=>new RunnerManager(sshme.root,'sshme').forConversation(task,assistanceWorkspace(ws,task));
 const api=(body:object)=>fetch(base+'/api/sshme',{method:'POST',headers:{...headers,'content-type':'application/json'},
  body:JSON.stringify({conversationId:task,...body})});
 return {initial,open,first,runners,sshme,personal,connect,prompt,send,find,execute,calls,receipt,task,reboot,api};
}

it.each(['image','file'])('delivers an ordinary %s once and keeps the next personal request on the same login',async kind=>{
 const f=await fixture();
 const requestId='web-'+randomUUID();
 const text=kind==='image'?'picture':'report\n\n[已上传到工作目录的文件]\n- ../attachments/report.txt (3 B)';
 const images=kind==='image'?[{type:'image',mimeType:'image/png',data:'YWJj'}]:undefined;
 f.initial.send({type:'prompt',requestId,text,images});
 await f.initial.until(frame=>frame.type==='ack'&&frame.requestId===requestId);
 await f.initial.until(frame=>frame.event?.type==='agent_settled');
 expect(f.initial.frames.filter(frame=>frame.event?.type==='agent_start')).toHaveLength(1);
 expect(f.personal.run).not.toHaveBeenCalled();
 await f.send();
 const result=await f.find('sshme');
 expect(await f.execute(result.matches[0].handle)).toMatchObject({origin:'sshme',stdout:'home'});
 expect(f.calls).toEqual(['home']);
},12000);

it('accepts plain Work once, keeps it through a WebSocket reconnect and opens only the requested resource',async()=>{
 const f=await fixture();
 const requestId=await f.send();
 expect(f.personal.run).not.toHaveBeenCalled();
 f.initial.socket.close();await once(f.initial.socket,'close');
 const viewer=await f.open();
 const history=JSON.stringify(viewer.frames.find(frame=>frame.type==='history'));
 expect(history.split(f.prompt)).toHaveLength(2);
 expect(history).not.toContain(f.first.relation);
 expect(history).not.toContain(f.first.continuation);
 const testing=(await f.find('testing')).matches[0];
 expect(await f.execute(testing.handle)).toMatchObject({origin:'testing',stdout:'testing'});
 expect(f.personal.run).not.toHaveBeenCalled();
 const [a,b]=await Promise.all([f.find('sshme'),f.find('sshme')]);
 expect(a.matches[0]).toMatchObject({origin:'sshme'});
 expect(b.matches[0]).toMatchObject({origin:'sshme'});
 expect(f.personal.run).not.toHaveBeenCalled();
 expect(await f.execute(b.matches[0].handle)).toMatchObject({origin:'sshme',stdout:'home'});
 expect(f.calls).toEqual(['testing','home']);
 // Reconcile the original input after reconnect without resending it.
 const receipt=await f.receipt(requestId);
 expect(receipt).toMatchObject([{requestId,state:'running'}]);
 expect(JSON.stringify(receipt)).not.toContain(f.first.relation);
 expect(JSON.stringify(receipt)).not.toContain(f.first.continuation);
 expect(f.calls).toEqual(['testing','home']);
},12000);

it.each(['replacement before','replacement after','broken status'])('keeps ordinary Work and independent tests when the personal binding fails (%s)',async phase=>{
 const f=await fixture();
 if(phase==='replacement before')await f.connect('second.invalid');
 if(phase==='broken status')vi.spyOn(SavedAssistance.prototype,'read').mockRejectedValueOnce(Error('fixture-private-only'));
 await f.send();
 if(phase==='replacement after')await f.connect('second.invalid');
 const result=await f.find('sshme');
 expect(result).toMatchObject({matches:[],reason:phase==='broken status'?'sshme_preparation_failed':'sshme_input_not_associated'});
 expect(JSON.stringify(result)).not.toContain('fixture-private-only');
 const testing=(await f.find('testing')).matches[0];
 expect(await f.execute(testing.handle)).toMatchObject({origin:'testing',stdout:'testing'});
 expect(f.calls).toEqual(['testing']);
},12000);

it.each([['只看','view'],['只能后台','background']])('cannot restore a broader grant after failing to save a %s insertion',async(text,mode)=>{
 const f=await fixture();
 await f.send();
 const dedicated=(await f.find('testing')).matches[0],original=(await f.find('sshme')).matches[0];
 const next={action:'continue_sshme',id:f.first.id,continuation:f.first.continuation,request:'later'};
 const queued=await f.personal.handle(next) as any;
 const fault=vi.spyOn(SavedAssistance.prototype,'save').mockRejectedValueOnce(Error('fixture failure'));
 // The double failure also runs on platforms without POSIX directory modes.
 if(mode==='background')vi.spyOn(SavedAssistance.prototype,'forget').mockRejectedValueOnce(Error('fixture delete failure'));
 const requestId='web-'+randomUUID();
 f.initial.send({type:'prompt',mode:'steer',requestId,text,sshmeRelation:f.first.relation});
 await f.initial.until(frame=>frame.type==='ack'&&frame.requestId===requestId);
 await f.initial.until(frame=>frame.event?.type==='queue_update'&&frame.event.steering?.includes(text));
 // The grant update is serialized with a subsequent request for this device.
 const resume={action:'resume_sshme',relation:f.first.relation};
 const live=await f.personal.handle(resume);
 expect(fault).toHaveBeenCalledWith(expect.objectContaining({mode,relation:f.first.relation}));
 expect(await f.execute(dedicated.handle)).toMatchObject({origin:'testing',status:'verified'});
 expect(await f.execute(original.handle)).toMatchObject({status:'refused',dispatch:'not_sent'});
 expect([live,await f.reboot().handle(resume)]).toEqual([{active:false},{active:false}]);
 await expect(f.personal.handle(next)).rejects.toThrow();
 await expect(f.sshme.assistance(f.task,next.request,queued.requestId)).rejects.toThrow();
 expect((await f.personal.list()).runners).toHaveLength(1);
 expect(f.calls).toEqual(['testing']);
 const another='web-'+randomUUID();
 f.initial.send({type:'prompt',mode:'steer',requestId:another,text:'总结'});
 await f.initial.until(frame=>frame.event?.type==='queue_update'&&frame.event.steering?.includes('总结'));
 expect(f.initial.frames.filter(frame=>frame.requestId===requestId&&frame.type==='ack')).toHaveLength(1);
 const renewed=await f.connect();
 expect(renewed.relation).not.toBe(f.first.relation);
 expect(await f.personal.handle(resume)).toEqual({active:false});
 expect(await f.reboot().handle({...resume,relation:renewed.relation})).toMatchObject({active:true});
},12000);

it('delivers plain steering while the narrower permission is pending, without reviving personal access',async()=>{
 const f=await fixture();
 await f.send();
 const dedicated=(await f.find('testing')).matches[0];
 const original=(await f.find('sshme')).matches[0];
 const gate=Promise.withResolvers<void>(),restrict=f.sshme.restrictInput.bind(f.sshme);
 const pending=vi.spyOn(f.sshme,'restrictInput').mockImplementationOnce(async(...args)=>{
  await gate.promise;
  return restrict(...args);
 });
 try{
  const requestId='web-'+randomUUID(),text='只看';
  f.initial.send({type:'prompt',mode:'steer',requestId,text,sshmeRelation:f.first.relation});
  await f.initial.until(frame=>frame.type==='ack'&&frame.requestId===requestId);
  await f.initial.until(frame=>frame.event?.type==='queue_update'&&frame.event.steering?.includes(text));
  expect(pending).toHaveBeenCalled();
  expect(await f.execute(dedicated.handle)).toMatchObject({origin:'testing',status:'verified'});
  expect(await f.execute(original.handle)).toMatchObject({status:'refused',dispatch:'not_sent'});
  gate.resolve();
  expect(await f.find('sshme')).toMatchObject({matches:[]});
  expect(f.calls).toEqual(['testing']);
 }finally{gate.resolve();}
},12000);

// Pause the actual record read, below RunnerManager's serialization queue.
// Stubbing relationVersion itself would miss a second read queued behind it.
it.each(['admission','recovering page','replace','end'])('delivers ordinary Work while the personal record read is held (%s)',async phase=>{
 const f=await fixture();
 const gate=Promise.withResolvers<void>();
 const read=SavedAssistance.prototype.read;
 const blocked=vi.spyOn(SavedAssistance.prototype,'read').mockImplementationOnce(async function(this:SavedAssistance){
  const snapshot=await read.call(this);
  await gate.promise;
  return snapshot;
 });
 let resume:Promise<unknown>|undefined;
 try{
  if(phase==='recovering page'){
   f.sshme.retireConversation(f.task);
   resume=f.personal.handle({action:'resume_sshme',relation:f.first.relation});
  }
  if(phase==='recovering page'||phase==='admission'){
   await f.send(phase==='admission'?f.first.relation:null,'HI');
   await f.initial.until(frame=>frame.event?.type==='agent_settled');
  }
  await f.send(phase==='recovering page'?null:f.first.relation);
  if(phase==='recovering page')expect(blocked).toHaveBeenCalled();
  else expect(blocked).not.toHaveBeenCalled();
  const testing=(await f.find('testing')).matches[0];
  expect(await f.execute(testing.handle)).toMatchObject({origin:'testing',stdout:'testing'});
  expect(f.personal.run).not.toHaveBeenCalled();
  expect(f.calls).toEqual(['testing']);
  if(phase==='replace'||phase==='end'){
   const access=f.find('sshme');
   await expect.poll(()=>blocked.mock.calls.length).toBeGreaterThan(0);
   if(phase==='replace')await f.connect('second.invalid');
   else await f.personal.handle({action:'end_sshme',continuation:f.first.continuation});
   gate.resolve();
   expect(await access).toMatchObject({matches:[],reason:phase==='end'?'sshme_reconfirmation_required':'sshme_input_not_associated'});
   expect(f.calls).toEqual(['testing']);
  }
 }finally{gate.resolve();await resume;}
},12000);

// Root can bypass directory mode bits. Windows uses ACLs for these checks.
it.skipIf(process.platform==='win32'||process.geteuid?.()===0).each(['active only','all private storage'])(
 'withholds personal control when revocation cannot write to %s',async fault=>{
 const f=await fixture();
 await f.send();
 const dedicated=(await f.find('testing')).matches[0],personal=(await f.find('sshme')).matches[0];
 const current={action:'resume_sshme',relation:f.first.relation};
 const inventory=async()=>JSON.parse(await readFile(f.personal.configPath,'utf8'));
 const before=await inventory();
 const active=join(f.sshme.root,'active'),login=f.personal.root;
 const marker=join(login,'unrelated');await writeFile(marker,'untouched');
 const denied=fault==='all private storage';
 const save=vi.spyOn(SavedAssistance.prototype,'save');
 const forget=vi.spyOn(SavedAssistance.prototype,'forget');
 try{
  await chmod(active,0o500);
  if(denied)await chmod(login,0o500);
  const steer='web-'+randomUUID();
  f.initial.send({type:'prompt',mode:'steer',requestId:steer,text:'只看',sshmeRelation:f.first.relation});
  await f.initial.until(frame=>frame.event?.type==='queue_update'&&frame.event.steering?.includes('只看'));
  const status=await f.personal.handle(current).then(result=>result,error=>String(error.message));
  expect(forget).toHaveBeenCalled();
  expect(await f.execute(dedicated.handle)).toMatchObject({origin:'testing',status:'verified'});
  expect(await f.execute(personal.handle)).toMatchObject({status:'refused',dispatch:'not_sent'});
  expect((await f.personal.list()).runners).toHaveLength(1);
  expect(await readFile(marker,'utf8')).toBe('untouched');
  if(!denied){
   expect(save).toHaveBeenCalled();
   expect([status,await f.reboot().handle(current)]).toEqual([{active:false},{active:false}]);
   const updated=await inventory();
   expect(updated.routeRevision).not.toBe(before.routeRevision);
   expect({...updated,routeRevision:before.routeRevision}).toEqual(before);
   const profile=(await f.personal.list()).runners[0];
   await f.personal.handle({action:'save',runner:{...profile,name:'new label'}});
   expect((await f.personal.list()).runners[0].name).toBe('new label');
  }else{
   expect(status).toMatch(/撤销未确认/);
   const response=await f.api(current);
   expect(response.status).toBe(409);
   expect(await response.json()).toMatchObject({code:'sshme_revocation_pending',error:expect.stringContaining('撤销未确认')});
   expect(await f.find('sshme')).toMatchObject({reason:'sshme_revocation_pending',matches:[]});
   await expect(f.reboot().handle(current)).rejects.toThrow(/撤销未确认/);
   expect(await inventory()).toEqual(before);
  }
  f.initial.send({type:'prompt',mode:'steer',requestId:'web-'+randomUUID(),text:'总结'});
  await f.initial.until(frame=>frame.event?.type==='queue_update'&&frame.event.steering?.includes('总结'));
  expect(f.calls).toEqual(['testing']);
 }finally{
  await chmod(login,0o700);await chmod(active,0o700);
 }
 expect(await f.personal.handle(current)).toEqual({active:false});
 expect(await f.reboot().handle(current)).toEqual({active:false});
 const renewed=await f.connect();
 expect(renewed.relation).not.toBe(f.first.relation);
 expect(await f.reboot().handle({...current,relation:renewed.relation})).toMatchObject({active:true});
},15000);

it('delivers HI, summaries and plain steering without even starting device reads and pins the original version',async()=>{
 const f=await fixture();
 const spies=[
  vi.spyOn(f.runners,'boundTarget'),vi.spyOn(f.runners,'desktopPermission'),vi.spyOn(f.runners,'desktopLimit'),
  vi.spyOn(f.sshme,'projectSource'),vi.spyOn(f.sshme,'relationVersion')
 ];
 for(const text of ['HI','总结']){
  await f.send(f.first.relation,text);
  await f.initial.until(frame=>frame.event?.type==='agent_settled');
 }
 await f.send();
 const requestId='web-'+randomUUID();
 f.initial.send({type:'prompt',mode:'steer',requestId,text:'再说两句',sshmeRelation:f.first.relation});
 await f.initial.until(frame=>frame.event?.type==='queue_update'&&frame.event.steering?.includes('再说两句'));
 expect(spies.map(spy=>spy.mock.calls.length)).toEqual([0,0,0,0,0]);
 expect(f.calls).toEqual([]);
 const old=(await f.runners.list()).runners[0];
 await f.runners.handle({action:'save',runner:{...old,host:'new.invalid'}});
 expect((await f.find('testing')).matches).toEqual([]);
 expect(f.calls).toEqual([]);
},12000);
