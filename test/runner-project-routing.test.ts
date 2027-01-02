import {it,expect,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm,mkdir,copyFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {RunnerManager} from '../src/host/runners.js';
import {runRunner,type RunnerOperation} from '../src/host/runner-ssh.js';

vi.mock('../src/host/runner-ssh.js',()=>({runRunner:vi.fn()}));
const run=promisify(execFile);
for(const engine of ['pi','codex'] as const)it('routes '+engine+' project followups, overrides and selected dirty files independently',async()=>{
 const root=await mkdtemp(join(tmpdir(),'route-'));
 const workspace=join(root,'workspace'),personal=join(root,'personal'),other=join(root,'other'),third=join(root,'third');
 const tools=new CoffeeTools();
 const http=createServer((req,res)=>void tools.handle(req,res));
 try{
  for(const [folder,value] of [[workspace,'wrong-host'],[personal,'actual-edit'],[other,'wrong-remote'],[third,'unrelated-copy']]){
   await mkdir(folder);await writeFile(join(folder,'project.txt'),value);
  }
  const start=new RunnerManager(join(root,'machines'));
  const sshme=new RunnerManager(join(root,'assist'),'sshme');
  const manager=sshme.forConversation('work',async()=>({work:true,generation:'a'.repeat(64),
   workspace:createHash('sha256').update(JSON.stringify(workspace)).digest('hex')}));
  const received:string[]=[];
  const receiver=(home:string)=>async(op:RunnerOperation)=>{
   if(op.kind==='exec'){
    if(op.command.includes('cat project.txt'))received.push(home);
    const {stdout,stderr}=await run('/bin/sh',['-c',op.command],{cwd:home,env:{HOME:home,PATH:'/usr/bin:/bin'}});
    return {code:0,stdout,stderr};
   }
   if(op.kind==='upload'||op.kind==='download')await copyFile(...(op.kind==='upload'?[op.local,op.remote]:[op.remote,op.local]) as [string,string]);
   return {code:0,stdout:op.kind==='test'?'coffee-runner-ready':'',stderr:''};
  };
  vi.mocked(runRunner).mockImplementation((_row,_p,_k,op)=>receiver(personal)(op));
  const personalRow={host:'personal.test',platform:'linux',username:'tester',port:22,workdir:personal,name:'P'};
  const saved=await manager.handle({action:'save',runner:personalRow,continuous:true}) as any;
  const first=await manager.handle({action:'sshme',id:saved.runner.id,request:'打开我的工程',multiResource:true,
   resumable:true,projectDirectory:personal,sessionRevision:saved.sessionRevision}) as any;
  vi.spyOn(start,'boundTarget').mockResolvedValue({purpose:'testing',revision:'b'.repeat(64),
   platform:'linux',alias:'A',windows:false,valid:async()=>true,
   runner:{stateRoot:start.root,workdir:other,run:receiver(other)}} as any);
  tools.temporary.run=(r,_p,_k,op)=>receiver(r.host==='third.test'?third:other)(op);
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const url='http://127.0.0.1:'+(http.address() as any).port+'/coffee-tools';
  const projectIdentity='b'.repeat(64);
  const ep=tools.open(url,{scope:'user',task:'work',generation:'project1',projectIdentity,workspace,engine,sshme,manager:start,current:async()=>true});
  ep.updateClient({ready:true,images:false});
  const ask=async(tool:string,args:object)=>{
   const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'},body:JSON.stringify({tool,args})});
   return await res.json() as any;
  };
  const find=(args:object={})=>ask('search',{query:'runner.exec',...args});
  const exec=(handle:string,inputs?:string[])=>ask(engine==='pi'?'call':'exec',{handle,arguments:{environment:'posix',inputs,command:'cat project.txt'}});
  const begin=(prompt:string,id:string)=>tools.begin('user','work',prompt,id);
  await begin(first.prompt,first.requestId);
  expect(received).toEqual([]);
  const page=await manager.handle({action:'resume_sshme'}) as any;
  const follow=async()=>{
   const {requestId}=await manager.handle({action:'associate',id:page.id,continuation:page.continuation,request:'跑回归'}) as any;
   await begin('跑回归',requestId);
  };
  await follow();
  const select=(await find({query:'运行测试'})).matches[0];
  expect(select).toMatchObject({origin:'sshme',intent:'test',project:'personal'});
  expect(await exec(select.handle)).toMatchObject({status:'verified',stdout:'actual-edit'});
  const dedicated=(await find({origin:'testing',intent:'test'})).matches[0];
  expect(dedicated.requiresInputs).toBe(true);
  expect((await exec(dedicated.handle)).reason).toBe('project_inputs_required');
  const staged=await exec(dedicated.handle,['project.txt']);
  expect(staged).toMatchObject({status:'verified',origin:'testing',stdout:'actual-edit',inputsCount:1,cleanup:'complete'});
  const text='在指定的另一台测试机执行';
  const req=tools.temporary.prepare('user','work','project1',text,[{...personalRow,host:'other.test'}]);
  await begin(text,req.requestId);
  const temp=(await find({target:'T1'})).matches[0];
  expect(await exec(temp.handle,['project.txt'])).toMatchObject({status:'verified',origin:'temporary',target:'T1',stdout:'actual-edit',inputsDigest:staged.inputsDigest});
  expect(await readdir(other)).toEqual(['project.txt']);
  const extra=tools.temporary.prepare('user','work','project1',text,[{...personalRow,host:'third.test'}],[],
   await manager.connections.snapshot(projectIdentity));
  await begin(text,extra.requestId);
  const [savedThird]=(await find({query:'connections'})).connections;
  const plain=async()=>{
   const id='web-'+randomUUID();
   tools.rememberInput('user','work',id,sshme,first.relation)?.();
   await begin('执行下一项',id);
  };
  await plain();
  const selected=(await find({target:savedThird.target})).matches[0];
  expect(selected).toMatchObject({origin:'saved',target:savedThird.target,requiresInputs:true});
  const savedResult=await exec(selected.handle,['project.txt']);
  expect(savedResult).toMatchObject({status:'verified',origin:'saved',stdout:'actual-edit',inputsDigest:staged.inputsDigest});
  await plain();
  const resumed=(await find({resume:savedResult.workRef})).matches[0];
  expect(await exec(resumed.handle,['project.txt'])).toMatchObject({workRef:savedResult.workRef,target:savedThird.target,stdout:'actual-edit'});
  expect(await readdir(third)).toEqual(['project.txt']);
  await follow();
  expect(await exec((await find({intent:'test'})).matches[0].handle)).toMatchObject({status:'verified',origin:'sshme'});
  expect(received).toEqual([personal,other,other,third,third,personal]);
  // An admitted no-hint input may read this exact personal project for a
  // named SSH test. It must not acquire a relationship created while queued.
  const queue=(id='web-'+randomUUID())=>{
   tools.rememberInput('user','work',id,sshme)?.();
   return id;
  };
  const pending=queue();
  const tempPending=queue(tools.temporary.prepare('user','work','project1',text,[{...personalRow,host:'other.test'}]).requestId);
  await manager.handle({action:'end_sshme',continuation:page.continuation});
  const unbound=queue();
  await begin('再跑一次',randomUUID());
  expect(await find({intent:'test'})).toMatchObject({matches:[],reason:'project_connection_unavailable'});
  expect(await find({query:'desktop.inspect'})).toMatchObject({matches:[],reason:'project_connection_unavailable'});
  const explicit=(await find({origin:'testing',query:'runner.inspect'})).matches[0];
  expect(explicit).toMatchObject({origin:'testing',intent:'test'});
  const again=await manager.handle({action:'save',runner:saved.runner,continuous:true}) as any;
  const replacement=await manager.handle({action:'sshme',id:again.runner.id,request:'重连同一工程',multiResource:true,
   resumable:true,projectDirectory:personal,sessionRevision:again.sessionRevision}) as any;
  expect(replacement.relation).not.toBe(first.relation);
  await begin(replacement.prompt,replacement.requestId);
  vi.mocked(runRunner).mockClear();
  for(const id of [pending,unbound,tempPending]){
   await begin(text,id);
   const target=id===tempPending?'T1':savedThird.target;
   const savedMatch=(await find({target})).matches[0];
   expect(savedMatch).toMatchObject({target,requiresInputs:true});
   expect(await exec(savedMatch.handle,['project.txt'])).toMatchObject({reason:'project_connection_unavailable',dispatch:'not_sent'});
   expect(vi.mocked(runRunner)).not.toHaveBeenCalled();
   expect((await find({origin:'testing',query:'runner.inspect'})).matches[0]).toMatchObject({origin:'testing'});
  }
  await begin(text,queue());
  const allowed=(await find({target:savedThird.target})).matches[0];
  expect(await exec(allowed.handle,['project.txt'])).toMatchObject({status:'verified',stdout:'actual-edit'});
  expect((await find({origin:'sshme'})).matches).toEqual([]);
  // A failed attachment proof cannot fall back to the read-only path.
  const recheck=vi.fn(async()=>{}), manifest='\n\n[已上传到工作目录的文件]\n- ../attachments/example (1 B)';
  const linked=await manager.handle({action:'associate',id:again.runner.id,continuation:replacement.continuation,
   request:text,manifest,files:[{}]},async()=>recheck) as any;
  tools.rememberInput('user','work',linked.requestId,sshme)?.();
  await begin(text+manifest,linked.requestId);
  vi.mocked(runRunner).mockClear();
  recheck.mockRejectedValue(Error('changed'));
  expect(await find({origin:'sshme'})).toMatchObject({reason:'sshme_attachment_changed',matches:[]});
  const blocked=(await find({target:savedThird.target})).matches[0];
  expect(await exec(blocked.handle,['project.txt'])).toMatchObject({reason:'sshme_attachment_changed',dispatch:'not_sent'});
  expect(vi.mocked(runRunner)).not.toHaveBeenCalled();
  // Relocating the project must invalidate references to staged files even
  // when the destination did not change and the login name is identical.
  const queued=queue();
  const queuedTemp=queue(tools.temporary.prepare('user','work','project1',text,[{...personalRow,host:'other.test'}]).requestId);
  const moved=await manager.handle({action:'save',runner:{...saved.runner,workdir:''},continuous:true}) as any;
  const reset=await manager.handle({action:'sshme',id:moved.runner.id,request:'清除个人工程目录',multiResource:true,
   resumable:true,projectDirectory:'',sessionRevision:moved.sessionRevision}) as any;
  await begin(reset.prompt,queue(reset.requestId));
  expect((await find({intent:'test'})).matches[0]).toMatchObject({origin:'testing'});
  for(const resume of [staged.workRef,savedResult.workRef]){
   expect(await find({resume})).toMatchObject({status:'refused',matches:[],dispatch:'not_sent'});
  }
  for(const [id,target] of [[queued,savedThird.target],[queuedTemp,'T1']]){
   await begin(text,id);
   if(id===queued)expect.soft(await find({intent:'test'})).toMatchObject({matches:[],reason:'project_source_unverified'});
   // Independent connectivity inspection remains available to the model.
   expect((await find({origin:'testing',query:'runner.inspect'})).matches[0]).toMatchObject({origin:'testing'});
   for(const selector of [{target},{origin:'testing'}]){
    const selected=(await find(selector)).matches[0];
    expect.soft(await exec(selected.handle,['project.txt'])).toMatchObject({dispatch:'not_sent',reason:'project_connection_unavailable'});
   }
  }
  await begin('下一次测试',queue());
  expect((await find({intent:'test'})).matches[0]).toMatchObject({origin:'testing'});
  expect(received).toEqual([personal,other,other,third,third,personal,third]);
 }finally{
  await tools.close();http.closeAllConnections();http.close();vi.mocked(runRunner).mockReset();
  await rm(root,{recursive:true,force:true});
 }
});

it('borrows the confirmed personal connection for one explicit test without changing the ordinary default',async()=>{
 const root=await mkdtemp(join(tmpdir(),'borrow-'));
 const server=createServer((req,res)=>void tools.handle(req,res));
 const tools=new CoffeeTools();
 try{
  const manager=new RunnerManager(join(root,'testing'));
  const sshme=new RunnerManager(join(root,'personal'),'sshme');
  const profile=sshme.forConversation('work',async()=>({work:true,generation:'a'.repeat(64),
   workspace:createHash('sha256').update(JSON.stringify(root)).digest('hex')}));
  const row={host:'test.invalid',port:22,name:'testing',username:'test',platform:'windows',workdir:''};
  await manager.handle({action:'save',runner:row});
  const received:string[]=[];
  manager.run=async()=>{received.push('testing');return {code:0,stdout:'dedicated',stderr:''};};
  profile.run=async(_id,op)=>{
   if(op.kind==='exec')received.push('personal');
   return {code:0,stdout:'coffee-runner-ready',stderr:''};
  };
  const saved=await profile.handle({action:'save',continuous:true,runner:{...row,host:'personal.invalid'}}) as any;
  const first=await profile.handle({action:'sshme',multiResource:true,resumable:true,request:'看看文件',id:saved.runner.id,
   desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools';
  const ep=tools.open(url,{scope:'a',task:'work',generation:'1',workspace:root,engine:'pi',manager,sshme,current:async()=>true});
  const request=async(tool:string,args:object)=>(await fetch(url,{method:'POST',body:JSON.stringify({tool,args}),
   headers:{authorization:'Bearer '+ep.token,'content-type':'application/json'}})).json() as Promise<any>;
  await tools.begin('a','work',first.prompt,first.requestId);
  const q=await profile.handle({action:'associate',request:'这次借我的电脑测，然后正常回归',id:saved.runner.id,continuation:first.continuation}) as any;
  await tools.begin('a','work','这次借我的电脑测，然后正常回归',q.requestId);
  const exec=async(origin?:string)=>{
   const result=await request('search',{query:'runner.exec',origin,intent:'test'});
   return request('call',{handle:result.matches[0]?.handle,arguments:{environment:'windows',command:'check'}});
  };
  expect(await exec('sshme')).toMatchObject({status:'verified',intent:'test',origin:'sshme'});
  expect(await exec()).toMatchObject({status:'verified',origin:'testing'});
  expect(received).toEqual(['personal','testing']);
 }finally{await tools.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});}
});
