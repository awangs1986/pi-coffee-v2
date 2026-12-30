import {it,expect,vi} from 'vitest';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import {resolveAuthorizedWindowsTurn,type ManagedProvider} from '../src/host/desktop-authority.js';
import type {DesktopBinding} from '../src/host/desktop-provider.js';
import {operationNames} from '../src/host/tool-registry/client.js';
import {executeAssistance} from '../src/host/tool-registry/assist.js';
import {createV2DesktopProvider} from '../src/host/desktop-r10.js';
import {throughWorkTools} from './fixtures/work-tool-bridge.js';

const schema=(properties:object)=>({type:'object',properties,additionalProperties:false});
const row={name:'personal',username:'fixture',platform:'windows',host:'personal.invalid',port:22,workdir:''};
async function fixture(engine:'pi'|'codex',chat:boolean,allow=true,installed=false,personalRoot?:string){
 const root=await mkdtemp(join(tmpdir(),'v2-sshme-tools-'));
 const sshme=new RunnerManager(personalRoot??join(root,'personal'),'sshme'),m=sshme.forConversation('task');
 const manager=new RunnerManager(join(root,'work'));
 await manager.handleWeb({action:'save',runner:{...row,host:'testing.invalid'}});
 const commands:string[]=[];
 manager.run=async(_id,op)=>{
  if(op.kind!=='exec')throw Error('unexpected device operation');
  commands.push(op.command);
  return {code:0,stdout:'Test-A',stderr:''};
 };
 const testing=vi.spyOn(manager,'boundTarget'),persist=vi.spyOn(manager,'desktopLimit');
 m.run=vi.fn(async()=>({code:0,stdout:'coffee-runner-ready',stderr:''}));
 const opens:DesktopBinding[]=[],hosts:string[]=[],modes:string[]=[],sent:string[]=[];
 const users:string[]=[],inputs:object[]=[];
 const close=vi.fn(async()=>{});
 const provider:ManagedProvider={id:'desktop-runner',version:'0.13.2',accepts:()=>allow,
  reports:{report:vi.fn(),record:vi.fn(),list:vi.fn()} as any,
  capabilities:[
   {name:'desktop.status',effect:'read',description:'status',inputSchema:schema({})},
   {name:'desktop.inspect',effect:'observe',description:'observe',inputSchema:schema({window:{type:'string'},requestControl:{type:'boolean'},image:{type:'boolean'}})},
   {name:'desktop.run',effect:'write',description:'edit',inputSchema:schema({base:{type:'string'},steps:{type:'array',items:schema({
    op:{type:'string'},frame:{type:'string'},x:{type:'number'}})}})}
  ],
  async open(binding){
   const grant=await resolveAuthorizedWindowsTurn(binding);
   if(!grant?.withConnection)throw Error('desktop_not_authorized');
   opens.push(binding);modes.push(grant.mode);
   await grant.withConnection(async(target,knownHosts)=>{
    if(!knownHosts.startsWith(grant.runnerRoot))throw Error('wrong root');
    hosts.push(target.host);users.push(target.username);
   });
   return {close,async invoke({name,arguments:args}){
    sent.push(name);inputs.push(args);
    if(args.window==='declined')return {status:'refused',reason:'fixture_access_denied',phase:'observe',
     result:{dispatch:'not_sent',detail:'read only',purpose:'other',origin:'other',intent:'other',revision:'other',alias:'other'}};
    if(name==='desktop.run')return {status:'effect_unknown',result:{dispatch:'unknown'}};
    return {status:'ok',result:{status:'observed',view:'view-1',access:args.requestControl?'control':'view',frame:'private',visual:{canWatch:true}},
     image:{mimeType:'image/png',data:'iVBORw0KGgo='}};
   }};
  }};
 const boundary=vi.fn(async()=>{throw Error('fixture_connection_boundary');});
 if(installed){
  const original=sshme.assistance.bind(sshme);
  vi.spyOn(sshme,'assistance').mockImplementation(async(...args)=>{
   const selected=await original(...args);
   return selected&&{...selected,withConnection:boundary};
  });
 }
 const tools=new CoffeeTools(installed?await createV2DesktopProvider({root:join(root,'provider')}):provider);
 const server=createServer((req,res)=>{void tools.handle(req,res);});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools';
 const endpoint=tools.open(url,{scope:'user',task:'task',engine,generation:'1',workspace:root,current:async()=>true,
  sshme,manager:chat?undefined:manager,assistanceOnly:chat});
 endpoint.updateClient({ready:true,images:true});
 const request=async(tool:string,args:object,callId?:string)=>{
  const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token},
   body:JSON.stringify({tool,args,callId,supportsImages:true,modelKey:'a'.repeat(64)})});
  return response.json() as Promise<any>;
 };
 const find=async(name:string)=>(await request('search',{query:name})).matches?.[0]?.handle;
 const call=async(name:string,args:object={},handle?:string,callId?:string)=>{
  const op=chat||engine==='pi'?'call':Object.keys(operationNames).find(k=>operationNames[k as keyof typeof operationNames]===name)!;
  return request(op,{handle:handle??await find(name),arguments:args},callId);
 };
 const begin=(prompt:string,requestId='ordinary')=>tools.begin('user','task',prompt,requestId);
 const assist=async(request='协助我操作窗口',desktop=true)=>{
  const existing=(await m.list()).runners[0];
  const {runner,desktopRevision}=await m.handle({action:'save',runner:existing??row}) as any;
  const {prompt,requestId}=await m.handle({action:'sshme',id:runner.id,request,...(desktop?{desktopForTurn:true,desktopRevision}:{})}) as any;
  expect(await begin(prompt,requestId)).toBe(true);
  return {runner,requestId,prompt};
 };
 const cli=(...args:string[])=>executeAssistance(args,{PI_COFFEE_ASSIST_URL:url,PI_COFFEE_ASSIST_TOKEN:endpoint.token});
 const select=async(query:string,origin:'sshme'|'testing')=>{
  const result=await request('search',{query,origin});
  expect(result.matches?.[0]).toMatchObject({name:query,origin,intent:origin==='testing'?'test':'assist'});
  return result.matches[0].handle as string;
 };
 const mixed=async()=>{
  const {runner,desktopRevision}=await m.handle({action:'save',runner:{...row,host:'testing.invalid',username:'personal'}}) as any;
  const first=await m.handle({action:'sshme',id:runner.id,request:'从我的电脑取文件，另在测试机验证',multiResource:true,
    desktopForTurn:true,desktopRevision}) as any;
  expect(await begin(first.prompt,first.requestId)).toBe(true);
  return runner;
 };
 return {root,select,mixed,endpoint,begin,assist,tools,find,call,hosts,opens,modes,sent,testing,persist,m,request,close,provider,cli,boundary,commands,manager,sshme,users,inputs,
  dispose:async()=>{await tools.close();server.closeAllConnections();server.close();await rm(root,{force:true,recursive:true});}};
}

it.each(['pi','codex'] as const)('%s Work forwards the selected GUI grant and preserves provider outcomes over its native bridge',async engine=>{
 const f=await fixture(engine,false);
 try{
  const personal=await f.mixed();
  const [dedicated]=(await f.manager.list()).runners;
  f.endpoint.updateClient({ready:true,images:false});
  await throughWorkTools(engine,f.endpoint,async({invoke})=>{
   const search=async(origin:'testing'|'sshme')=>{
    const response=await invoke('search',{query:'desktop.inspect',origin,intent:origin==='testing'?'test':'assist'});
    expect(response.report.matches[0]).toMatchObject({name:'desktop.inspect',origin});
    expect(response.report.matches[0].description).toMatch(/without control.+ID.+requestControl/);
    if(process.env.PI_COFFEE_REMOTE_METRICS)console.log('coffee-discovery',JSON.stringify({engine,origin,
     descriptionBytes:Buffer.byteLength(response.report.matches[0].description)}));
    return response.report.matches[0].handle;
   };
   const selected=await search('testing'),home=await search('sshme');
   expect(f.opens).toEqual([]);
   const args={window:'fixture',image:false};
   const denied={window:'declined',image:false};
   const forged=await invoke('inspect',{handle:home,arguments:{...args,purpose:'testing'}});
   expect(forged).toMatchObject({isError:true,report:{reason:'invalid_arguments',purpose:'sshme',dispatch:'not_sent'}});
   expect(f.opens).toEqual([]);
   const first=await invoke('inspect',{handle:home,arguments:args});
   expect(first).toMatchObject({isError:false,report:{origin:'sshme',purpose:'sshme',alias:personal.id.slice(0,8),
    status:'observed',view:'view-1',access:'view'}});
   const blocked=await invoke('inspect',{handle:selected,arguments:denied});
   expect(blocked).toMatchObject({isError:true,report:{origin:'testing',purpose:'testing',intent:'test',
    alias:dedicated.id.slice(0,8),revision:f.opens[1].target.revision.slice(0,12),
    status:'refused',phase:'observe',reason:'fixture_access_denied',detail:'read only',dispatch:'not_sent'}});
   expect(JSON.stringify([first,blocked])).not.toMatch(/testing\.invalid|\.json|private|other/);
   expect(f.users).toEqual(['personal','fixture']);
   expect(f.hosts).toEqual(['testing.invalid','testing.invalid']);
   expect(f.inputs).toEqual([args,denied]);
   await f.m.handle({action:'delete',id:personal.id});
   await f.tools.revalidate('user','task');
   expect((await invoke('inspect',{handle:home,arguments:args})).report).toMatchObject({reason:'sshme_reconfirmation_required'});
   expect((await invoke('inspect',{handle:selected,arguments:args})).report).toMatchObject({
    status:'observed',origin:'testing',purpose:'testing',alias:dedicated.id.slice(0,8)});
   expect(f.inputs).toEqual([args,denied,args]);
   expect(f.commands).toEqual([]);
  });
 }finally{await f.dispose();}
},15000);

for(const engine of ['pi','codex'] as const)for(const personalFirst of [true,false]){
 it(engine+' resumes verified work by reference, never by the most recent target, personal first '+personalFirst,async()=>{
  const f=await fixture(engine,false);
  try{
   const {runner,desktopRevision,sessionRevision}=await f.m.handle({action:'save',continuous:true,runner:row}) as any;
   const first=await f.m.handle({action:'sshme',id:runner.id,request:'处理两项工作',multiResource:true,
    desktopForTurn:true,desktopRevision,sessionRevision}) as any;
   await f.begin(first.prompt,first.requestId);
   const personal:string[]=[];
   f.manager.run=async(_,op)=>{
    if(op.kind!=='exec')throw Error('unexpected operation');
    f.commands.push(op.command);return {code:1,stdout:'TAP version 13\nnot ok 1 - assertion\n1..1',stderr:''};
   };
   f.m.run=async(_,op)=>{
    if(op.kind!=='exec')throw Error('unexpected operation');
    personal.push(op.command);return {code:1,stdout:'personal fixture',stderr:''};
   };
   const send=async(text:string)=>{
    const link=await f.m.handle({action:'associate',id:runner.id,request:text,continuation:first.continuation}) as any;
    await f.begin(text,link.requestId);
   };
   const search=(resume:string,options:object={})=>f.request('search',{query:'runner.exec',resume,...options});
   const issue=(handle:string,command:string)=>f.call('runner.exec',{environment:'windows',command},handle);
   const start=async(origin:'testing'|'sshme')=>issue(await f.select('runner.exec',origin),origin==='sshme'?'read file':'run project');
   const a=await start(personalFirst?'sshme':'testing'),b=await start(personalFirst?'testing':'sshme');
   const [file,test]=personalFirst?[a,b]:[b,a];
   expect(file.workRef).toBeTruthy();expect(test.workRef).toBeTruthy();
   expect(test.workRef).not.toBe(file.workRef);
   await send('继续');
   const preselected=await f.select('runner.exec','testing');
   const ambiguous=await search('auto');
   expect(ambiguous).toMatchObject({status:'needs_decision',reason:'ambiguous_work',matches:[],dispatch:'not_sent'});
   expect(ambiguous.choices.map((entry:any)=>entry.workRef).sort()).toEqual([file.workRef,test.workRef].sort());
   expect(JSON.stringify(ambiguous)).not.toMatch(/read file|run project|\.invalid|fixture|\.json/);
   expect(await f.request('search',{query:'runner.exec'})).toMatchObject({reason:'ambiguous_work',matches:[]});
   expect(await search(test.workRef)).toMatchObject({reason:'ambiguous_work',matches:[]});
   expect(await f.request('search',{query:'runner.exec',intent:'test'})).toMatchObject({reason:'ambiguous_work'});
   expect(await issue(preselected,'not authorized')).toMatchObject({reason:'ambiguous_work'});
   expect(f.commands).toEqual(['run project']);expect(personal).toEqual(['read file']);
   await send('延续文件工作');
   const fileMatch=await search(file.workRef);
   expect(fileMatch.matches[0]).toMatchObject({origin:'sshme',intent:'assist',workRef:file.workRef});
   expect(await issue(fileMatch.matches[0].handle,'read next')).toMatchObject({workRef:file.workRef,origin:'sshme'});
   await f.m.handle({action:'end_sshme',continuation:first.continuation});
   await f.begin('继续上次测试','web-next');
   const choices=await search('auto');
   expect(JSON.stringify(choices)).not.toContain(file.workRef);
   await f.begin('继续上次文件','web-file');
   expect(await search(file.workRef)).toMatchObject({reason:'sshme_reconfirmation_required',matches:[]});
   await f.begin('继续上次测试','web-test');
   const testMatch=await search('auto',{intent:'test'});
   expect(testMatch.matches[0]).toMatchObject({origin:'testing',workRef:test.workRef});
   expect(await issue(testMatch.matches[0].handle,'run next')).toMatchObject({workRef:test.workRef,origin:'testing'});
   const [configured]=(await f.manager.list()).runners;
   await f.manager.handle({action:'save',runner:{...configured,host:'replacement.invalid'}});
   await f.begin('继续上次测试','web-replaced');
   expect(await search(test.workRef)).toMatchObject({reason:'target_changed',dispatch:'not_sent',matches:[]});
   expect(f.commands).toEqual(['run project','run next']);expect(personal).toEqual(['read file','read next']);
  }finally{await f.dispose();}
 });
}

it.each(['pi','codex'] as const)('%s does not carry one-shot work into a fresh confirmation of the same SSH login',async engine=>{
 const f=await fixture(engine,false);
 try{
  const first=await f.assist();
  const previous=await f.call('runner.exec',{environment:'windows',command:'read once'});
  expect(previous).toMatchObject({workRef:expect.any(String),origin:'sshme',status:'verified'});
  const next=await f.assist();
  expect(next.runner.id).toBe(first.runner.id);
  const stale=await f.request('search',{query:'runner.exec',resume:previous.workRef});
  expect(stale).toMatchObject({reason:'target_changed',matches:[],dispatch:'not_sent'});
  expect(await f.call('runner.exec',{environment:'windows',command:'read new'})).toMatchObject({status:'verified'});
  expect(vi.mocked(f.m.run).mock.calls.filter(([,op])=>op.kind==='exec'&&op.command.startsWith('read'))).toHaveLength(2);
 }finally{await f.dispose();}
});
for(const engine of ['pi','codex'] as const)for(const personalFirst of [true,false]){
 it(engine+' uses independently scoped handles over one address, personal first '+personalFirst,async()=>{
  const f=await fixture(engine,false);
  try{
   const runner=await f.mixed();
   const transfer=await f.select('runner.transfer','sshme');
   const exec=await f.select('runner.exec','testing');
   const file='synthetic file',read:string[]=[];
   f.m.run=async(id,op)=>{
    expect(id).toBe(runner.id);
    read.push(op.kind);
    if(op.kind==='exec')return {code:0,stderr:'',stdout:JSON.stringify({
     root:'C:/fixture',bytes:file.length,sha256:createHash('sha256').update(file).digest('hex')})};
    if(op.kind!=='download')throw Error('unexpected device operation');
    await writeFile(op.local,file);
    return {code:0,stderr:'',stdout:''};
   };
   expect(f.hosts).toEqual([]);
   expect(f.commands).toEqual([]);
   const download=()=>f.call('runner.transfer',{direction:'download',local:'sample.txt',remote:'file.txt'},transfer,'d'.repeat(64));
   const regression=()=>f.call('runner.exec',{environment:'windows',command:'project test'},exec,'e'.repeat(64));
   const first=await (personalFirst?download():regression());
   const second=await (personalFirst?regression():download());
   const [personal,test]=personalFirst?[first,second]:[second,first];
   expect(personal).toMatchObject({status:'verified',purpose:'sshme',origin:'sshme',intent:'assist',bytes:file.length});
   expect(test).toMatchObject({status:'verified',purpose:'testing',origin:'testing',intent:'test',stdout:'Test-A'});
   expect(await readFile(join(f.root,'sample.txt'),'utf8')).toBe(file);
   expect(personal.operationId).not.toBe(test.operationId);
   expect(await f.tools.operation('user','task',personal.operationId)).toMatchObject({origin:'sshme',status:'verified'});
   expect(await f.tools.operation('other','task',test.operationId)).toBeUndefined();
   expect(await f.tools.operation('user','other',test.operationId)).toBeUndefined();
   expect(await regression()).toMatchObject({replay:true,operationId:test.operationId});
   expect(await f.call('runner.exec',{environment:'windows',command:'reassigned'},exec,'d'.repeat(64))).toMatchObject({reason:'operation_conflict'});
   await f.m.handle({action:'delete',id:runner.id});
   await f.tools.revalidate('user','task');
   expect(await download()).toMatchObject({reason:'sshme_reconfirmation_required',dispatch:'not_sent'});
   expect(await f.request('search',{query:'runner.exec',origin:'sshme'})).toMatchObject({matches:[],reason:'sshme_reconfirmation_required'});
   expect(await f.call('runner.exec',{environment:'windows',command:'next test'},exec)).toMatchObject({status:'verified',purpose:'testing'});
   expect(f.commands).toEqual(['project test','next test']);
   expect(read).toEqual(['exec','download']);
  }finally{await f.dispose();}
 });
}

for(const engine of ['pi','codex'] as const){
 it(engine+' joins ordinary and associated insertions without replacing active Work capabilities',async()=>{
  const f=await fixture(engine,false);
  try{
   const steer=(text:string,id:string,target?:string)=>f.tools.begin('user','task',text,id,undefined,true,target);
   await f.begin('run tests','web-initial');
   const exec=await f.select('runner.exec','testing');
   const run=(command:string)=>f.call('runner.exec',{environment:'windows',command},exec);
   await expect(steer('summary','web-summary')).resolves.toBeFalsy();
   await expect(steer('forged','web-sshme-continue-fake')).rejects.toThrow();
   await expect(steer('stale','web-stale','stale-test-revision')).rejects.toThrow('target_changed');
   expect(await run('first')).toMatchObject({origin:'testing',status:'verified'});
   const {runner,desktopRevision,sessionRevision}=await f.m.handle({action:'save',continuous:true,runner:row}) as any;
   const first=await f.m.handle({action:'sshme',id:runner.id,request:'协助读取文件',multiResource:true,
    desktopForTurn:true,desktopRevision,sessionRevision}) as any;
   const associate=(request:string)=>f.m.handle({action:'associate',id:runner.id,request,continuation:first.continuation}) as Promise<any>;
   await f.begin(first.prompt,first.requestId);
   const ordinary=await associate('测试优先');
   await f.begin('测试优先',ordinary.requestId);
   const narrow=await associate('只看');
   await expect(steer('只看',narrow.requestId)).resolves.toBe(false);
   expect(await f.request('search',{query:'desktop.run',origin:'sshme'})).toMatchObject({matches:[]});
   const current=await f.select('runner.exec','testing');
   const personal=await f.select('runner.inspect','sshme');
   const summary=await associate('总结进度');
   await expect(steer('总结进度',summary.requestId)).resolves.toBe(false);
   await expect(steer('总结进度',summary.requestId)).rejects.toThrow();
   expect(await f.call('runner.inspect',{},personal)).toMatchObject({origin:'sshme'});
   const stale=await associate('继续我的文件');
   await f.m.handle({action:'end_sshme',continuation:first.continuation});
   await expect(steer('继续我的文件',stale.requestId)).rejects.toThrow();
   expect(await f.call('runner.exec',{environment:'windows',command:'second'},current)).toMatchObject({origin:'testing',status:'verified'});
   expect(f.commands).toEqual(['first','second']);
   expect(f.hosts).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' refuses to change a queued secondary test target before any personal dispatch',async()=>{
  const f=await fixture(engine,false);
  try{
   const {runner,desktopRevision}=await f.m.handle({action:'save',runner:row}) as any;
   const first=await f.m.handle({action:'sshme',id:runner.id,request:'read file',multiResource:true,
    desktopForTurn:true,desktopRevision}) as any;
   await expect(f.tools.begin('user','task',first.prompt,first.requestId,undefined,false,'old-test')).rejects.toThrow('target_changed');
   expect(await f.request('search',{query:'runner.inspect',origin:'sshme'})).toMatchObject({reason:'expired_session'});
   expect(f.commands).toEqual([]);
   expect(f.hosts).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' requires an authentic association and unchanged attachments before delivering a continuation',async()=>{
  const f=await fixture(engine,false);
  try{
   const {runner,desktopRevision,sessionRevision}=await f.m.handle({action:'save',continuous:true,runner:row}) as any;
   const first=await f.m.handle({action:'sshme',id:runner.id,request:'协助读取文件',multiResource:true,
    desktopForTurn:true,desktopRevision,sessionRevision}) as any;
   await f.begin(first.prompt,first.requestId);
   const request='下一个文件',manifest='\n\n[已上传到工作目录的文件]\n- ../attachments/data.txt (1 B)';
   const input={action:'associate',id:runner.id,continuation:first.continuation,request};
   const proof=await f.m.handle({...input,manifest,files:[{}]},async()=>async()=>{throw Error('stale');}) as any;
   await expect(f.begin(request+manifest,proof.requestId)).rejects.toThrow();
   await expect(f.begin(request,'web-sshme-continue-forged')).rejects.toThrow();
   const signed=await f.m.handle(input) as any;
   await expect(f.begin('tampered',signed.requestId)).rejects.toThrow();
   await expect(f.begin(request,signed.requestId)).rejects.toThrow();
   const next=await f.m.handle(input) as any;
   const queued=await f.m.handle({...input,request:'独立项目测试'}) as any;
   const images=[{type:'image',data:'YQ==',mimeType:'image/png'}];
   const verify=vi.fn(async()=>{});
   const media=await f.m.handle({...input,manifest,files:[{}],images},async()=>verify) as any;
   const altered=await f.m.handle({...input,manifest,files:[{}],images},async()=>async()=>{throw Error('stale');}) as any;
   const revision=(await f.manager.boundTarget('task'))!.revision;
   await f.m.handle({action:'end_sshme',continuation:first.continuation});
   await expect(f.begin(request,next.requestId)).rejects.toThrow();
   // Revocation invalidates the destination even when the upload remains
   // intact. Only the independent text below can still be delivered.
   await expect(f.tools.begin('user','task',request+manifest,media.requestId,images,false,revision)).rejects.toThrow();
   expect(verify).not.toHaveBeenCalled();
   expect(await f.request('search',{query:'runner.exec',origin:'sshme'})).toMatchObject({matches:[]});
   await expect(f.tools.begin('user','task',request+manifest,altered.requestId,images,false,revision)).rejects.toThrow();
   await expect(f.tools.begin('user','task','独立项目测试',queued.requestId,undefined,false,revision)).resolves.toBe(false);
   expect(await f.request('search',{query:'runner.exec',origin:'sshme'})).toMatchObject({matches:[]});
   expect(await f.select('runner.inspect','testing')).toBeTruthy();
   await expect(f.tools.begin('user','task','独立项目测试',queued.requestId,undefined,false,revision)).rejects.toThrow();
   expect(f.commands).toEqual([]);
   expect(f.hosts).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' uses a same-page association on demand only and discards unused proofs with the turn',async()=>{
  const f=await fixture(engine,false);
  try{
   const {runner,desktopRevision,sessionRevision}=await f.m.handle({action:'save',continuous:true,runner:row}) as any;
   const first=await f.m.handle({action:'sshme',id:runner.id,request:'协助读取文件',multiResource:true,
    desktopForTurn:true,desktopRevision,sessionRevision}) as any;
   await f.begin(first.prompt,first.requestId);
   const associate=async(request:string)=>await f.m.handle({action:'associate',id:runner.id,request,continuation:first.continuation}) as any;
   const summary=await associate('汇报进度');
   expect(await f.begin('汇报进度',summary.requestId)).toBe(false);
   expect(await f.call('runner.inspect')).toMatchObject({origin:'testing'});
   await f.tools.settle('user','task');
   await expect(f.sshme.assistance('task','汇报进度',summary.requestId)).rejects.toThrow();
   const message='读取我的电脑，然后独立测试',mixed=await associate(message);
   expect(await f.begin(message,mixed.requestId)).toBe(false);
   const [personal,test,again]=await Promise.all([f.select('runner.inspect','sshme'),
    f.select('runner.inspect','testing'),f.select('runner.inspect','sshme')]);
   expect(await f.call('runner.inspect',{},personal)).toMatchObject({origin:'sshme'});
   expect(await f.call('runner.inspect',{},test)).toMatchObject({origin:'testing'});
   expect(await f.call('runner.inspect',{},again)).toMatchObject({origin:'sshme'});
   expect(f.hosts).toEqual([]);
   expect(f.commands).toEqual([]);
   const stale=await associate('另一次读取');
   await f.begin('另一次读取',stale.requestId);
   await f.m.handle({action:'end_sshme',continuation:first.continuation});
   expect(await f.request('search',{query:'runner.exec',origin:'sshme'})).toMatchObject({reason:'sshme_reconfirmation_required',matches:[]});
   expect(await f.call('runner.inspect')).toMatchObject({origin:'testing'});
  }finally{await f.dispose();}
 });
 it(engine+' keeps an in-flight test and both desktop permissions separate when a personal login is replaced',async()=>{
  const f=await fixture(engine,false);
  let release!:()=>void,started!:()=>void;
  const waiting=new Promise<void>(done=>{release=done;}),running=new Promise<void>(done=>{started=done;});
  try{
   const personal=await f.mixed();
   const inspect=await f.select('desktop.inspect','sshme');
   const dedicated=await f.select('desktop.inspect','testing');
   const exec=await f.select('runner.exec','testing');
   const testInput=await f.select('desktop.run','testing');
   expect(f.opens).toHaveLength(0);
   const personalView=await f.call('desktop.inspect',{requestControl:true,image:true},inspect);
   expect(personalView).toMatchObject({status:'observed',origin:'sshme',intent:'assist'});
   expect(await f.call('desktop.run',{base:personalView.view,steps:[{op:'click',frame:personalView.frame}]},testInput))
    .toMatchObject({reason:'inspect_first',dispatch:'not_sent'});
   expect(await f.call('desktop.inspect',{requestControl:true,image:true},dedicated)).toMatchObject({origin:'testing',status:'observed'});
   expect(f.opens.map(b=>b.target.purpose)).toEqual(['sshme','testing']);
   const activeTest=f.opens[1];
   f.manager.run=async(_,op)=>{
    started();await waiting;
    if(op.signal?.aborted)throw Error('wrong resource aborted');
    return {code:0,stderr:'',stdout:'still running'};
   };
   const result=f.call('runner.exec',{environment:'windows',command:'test'},exec);
   await running;
   await f.m.handle({action:'save',runner:{...personal,host:'new.invalid'}});
   await f.tools.revalidate('user','task');
   expect(await f.opens[0].current()).toBe(false);
   expect(await activeTest.current()).toBe(true);
   expect(await f.call('desktop.inspect',{},inspect)).toMatchObject({reason:'sshme_reconfirmation_required'});
   release();
   expect(await result).toMatchObject({status:'verified',stdout:'still running',origin:'testing'});
   expect(await f.call('desktop.inspect',{},dedicated)).toMatchObject({status:'observed',origin:'testing'});
   expect(f.sent).toEqual(['desktop.inspect','desktop.inspect','desktop.inspect']);
  }finally{release();await f.dispose();}
 });
 it(engine+' keeps an explicit old page request scoped to one target and never escalates a supplied purpose',async()=>{
  const f=await fixture(engine,false);
  try{
   await f.assist();
   expect(await f.request('search',{query:'runner.exec',origin:'testing'})).toMatchObject({matches:[],dispatch:'not_sent'});
   expect(await f.request('search',{query:'runner.exec',origin:'sshme',intent:'test'})).toMatchObject({matches:[],dispatch:'not_sent'});
   await f.begin('ordinary');
   expect(await f.request('search',{query:'runner.exec',origin:'sshme'})).toMatchObject({matches:[],reason:'sshme_reconfirmation_required'});
   expect(f.commands).toEqual([]);
   expect(f.hosts).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' cancels an in-flight personal command without stopping another call to runner.exec',async()=>{
  const f=await fixture(engine,false);
  let finish!:()=>void;
  const released=new Promise<void>(done=>{finish=done;});
  try{
   const personal=await f.mixed();
   const assist=await f.select('runner.exec','sshme'),test=await f.select('runner.exec','testing');
   const entered:string[]=[];
   const run=(source:string):RunnerManager['run']=>async(_,op)=>{
    entered.push(source);
    await released;
    return {code:op.signal?.aborted?255:0,stdout:source,stderr:''};
   };
   f.m.run=run('personal');
   f.manager.run=run('dedicated');
   const p=f.call('runner.exec',{environment:'windows',command:'read'},assist);
   const t=f.call('runner.exec',{environment:'windows',command:'test'},test);
   await expect.poll(()=>entered.length).toBe(2);
   await f.m.handle({action:'delete',id:personal.id});
   await f.tools.revalidate('user','task');
   expect(await p).toMatchObject({status:'effect_unknown',canReplay:false});
   finish();
   expect(await t).toMatchObject({status:'verified',stdout:'dedicated'});
   expect(entered.sort()).toEqual(['dedicated','personal']);
  }finally{finish();await f.dispose();}
 });
}

for(const engine of ['codex','pi'] as const)for(const chat of [false,true]){
 it(engine+' '+(chat?'Chat':'Work')+' discovers and uses only its confirmed Windows SSHME target for one turn',async()=>{
  const f=await fixture(engine,chat);
  try{
   const {runner}=await f.assist();
   const target=await f.call('runner.inspect');
   expect(target).toMatchObject({purpose:'sshme',alias:runner.id.slice(0,8)});
   expect(await f.find('work.report')).toBeUndefined();
   const inspect=await f.find('desktop.inspect');
   expect(inspect).toBeTruthy();
   expect(await f.call('desktop.status')).toMatchObject({purpose:'sshme',alias:target.alias});
   expect(f.hosts).toEqual([]);
   expect(await f.call('desktop.run',{base:'view-1'})).toMatchObject({reason:'inspect_first'});
   const first=await f.call('desktop.inspect',{window:'demo',image:false},inspect);
   expect(first).toMatchObject({status:'observed',purpose:'sshme',alias:target.alias});
   if(chat)expect(first.image).toBeUndefined();
   const result=await f.call('desktop.inspect',{window:'demo',requestControl:true,image:true},inspect);
   expect(result).toMatchObject({status:'observed',image:{mimeType:'image/png'}});
   expect(f.opens[0].target).toMatchObject({purpose:'sshme',alias:target.alias});
   expect(f.hosts).toEqual(['personal.invalid']);
   if(chat){
    expect(result.frame).toBeUndefined();
    expect(result.visual.canWatch).toBe(false);
    expect(await f.call('desktop.run',{base:'view-1',steps:[{op:'other',x:5}]})).toMatchObject({reason:'model_image_unsupported'});
   }else expect(result.frame).toBe('private');
   const h=await f.find('desktop.run'),id='b'.repeat(64),edit={base:'view-1',steps:[{op:'invoke'}]};
   expect(await f.call('desktop.run',edit,h,id)).toMatchObject({status:'effect_unknown',canReplay:false});
   expect(await f.call('desktop.run',edit,h,id)).toMatchObject({replay:true,canReplay:false});
   expect(f.sent).toEqual(['desktop.inspect','desktop.inspect','desktop.run']);
   expect(f.provider.reports?.record).not.toHaveBeenCalled();
   expect(f.testing).not.toHaveBeenCalled();
   expect(f.persist).not.toHaveBeenCalled();
   expect(f.tools.desktopWork('user','task')).toBeUndefined();
   await f.tools.settle('user','task');
   expect(await f.opens[0].current()).toBe(false);
   expect(await f.request('search',{query:'desktop.inspect'})).toMatchObject({reason:'expired_session'});
   await f.begin('在专用测试机检查项目');
   if(chat)expect(await f.request('search',{query:'desktop.inspect'})).toMatchObject({reason:'expired_session'});
   else{
    expect(await f.call('runner.inspect')).toMatchObject({purpose:'testing',state:'configured'});
    expect((await f.call('desktop.inspect',{},inspect)).status).toBe('refused');
   }
   expect(f.hosts).toEqual(['personal.invalid']);
  }finally{await f.dispose();}
 });
}

for(const engine of ['codex','pi'] as const)for(const chat of [false,true]){
 it(engine+' '+(chat?'Chat':'Work')+' uses the installed provider and propagates a connection refusal without fallback',async()=>{
  const f=await fixture(engine,chat,true,true);
  try{
   const {runner}=await f.assist();
   const alias=runner.id.slice(0,8);
   const status=chat?(await f.cli('desktop.status')).report:await f.call('desktop.status');
   expect(status).toMatchObject({status:'observed',state:'unverified',purpose:'sshme',alias});
   expect(await f.find('desktop.run')).toBeTruthy();
   expect(f.boundary).not.toHaveBeenCalled();
   const args={window:'Fixture',image:false};
   const report=chat?(await f.cli('desktop.inspect',JSON.stringify(args))).report:await f.call('desktop.inspect',args);
   expect(report).toMatchObject({status:'refused',reason:'fixture_connection_boundary',purpose:'sshme',alias,canReplay:false});
   expect(f.boundary).toHaveBeenCalledOnce();
   expect(f.testing).not.toHaveBeenCalled();
   f.tools.end('user','task');
   if(chat)await expect(f.cli('desktop.inspect',JSON.stringify(args))).rejects.toThrow();
   expect(f.boundary).toHaveBeenCalledOnce();
  }finally{await f.dispose();}
 });
}

it('revokes on target change, respects view and background requests, and rejects a forged or consumed ID',async()=>{
 const f=await fixture('pi',false);
 try{
  await expect(f.begin('hi','web-sshme-forged')).rejects.toThrow();
  const {prompt,requestId}=await f.assist('只看，别点');
  expect(await f.find('desktop.run')).toBeUndefined();
  expect(await f.call('desktop.inspect',{requestControl:true})).toMatchObject({reason:'view_only'});
  expect((await f.call('desktop.inspect')).status).toBe('observed');
  await expect(f.begin(prompt,requestId)).rejects.toThrow();
  const {runner}=await f.assist('不要抢鼠标');
  expect((await f.call('desktop.inspect')).status).toBe('observed');
  expect(f.modes).toEqual(['view','background']);
  await f.m.handle({action:'delete',id:runner.id});
  await f.tools.revalidate('user','task');
  expect(await f.request('search',{query:'desktop.inspect'})).toMatchObject({reason:'expired_session'});
  expect(await f.opens[1].current()).toBe(false);
  expect(f.testing).not.toHaveBeenCalled();
 }finally{await f.dispose();}
});

it('keeps legacy SSH-only clients and an unavailable provider off the desktop even with an approved testing target',async()=>{
 for(const allow of [true,false]){
  const f=await fixture('codex',false,allow);
  try{
   await f.assist('inspect',!allow);
   expect(await f.find('desktop.inspect')).toBeUndefined();
   expect(await f.call('runner.inspect')).toMatchObject({purpose:'sshme'});
   expect(f.hosts).toEqual([]);
   expect(f.testing).not.toHaveBeenCalled();
  }finally{await f.dispose();}
 }
});


for(const engine of ['pi','codex'] as const)it(engine+' Work tests remain available after personal access ends and old personal operations cannot drift',async()=>{
 const f=await fixture(engine,false);
 try{
  await f.begin('test before any SSHME');
  expect(await f.call('runner.inspect')).toMatchObject({purpose:'testing'});
  const original=await readFile(f.manager.configPath,'utf8');
  const {runner,requestId,prompt}=await f.assist();
  const handle=await f.find('runner.exec');
  await f.tools.settle('user','task');
  await expect(f.begin(prompt,requestId)).rejects.toThrow(/sshme/i);
  await f.begin('跑一下测试','web-default');
  expect(await f.call('runner.exec',{command:'personal file',environment:'windows'},handle)).toMatchObject({
   reason:'sshme_reconfirmation_required',status:'refused',dispatch:'not_sent',canReplay:false
  });
  const exec=await f.find('运行测试');
  expect(exec).toBeTruthy();
  expect(f.commands).toEqual([]);
  const args={command:'regression',environment:'windows'};
  expect(await f.call('runner.exec',args,exec,'a'.repeat(64))).toMatchObject({status:'verified',purpose:'testing',stdout:'Test-A'});
  expect(await f.call('runner.exec',args,exec,'a'.repeat(64))).toMatchObject({replay:true,canReplay:false});
  await f.m.handle({action:'delete',id:runner.id});
  await f.tools.revalidate('user','task');
  expect(await f.call('runner.exec',{...args,command:'smoke'},exec)).toMatchObject({status:'verified',purpose:'testing'});
  await f.begin('再在 Test-A 上验证','web-explicit');
  expect(await f.call('runner.exec',{...args,command:'named'})).toMatchObject({status:'verified',purpose:'testing'});
  expect(f.commands).toEqual(['regression','smoke','named']);
  expect(await readFile(f.manager.configPath,'utf8')).toBe(original);
  expect(vi.mocked(f.m.run).mock.calls.every(([,op])=>op.kind==='test')).toBe(true);
  expect(f.hosts).toEqual([]);
 }finally{await f.dispose();}
});

for(const engine of ['pi','codex'] as const){
 it(engine+' distinguishes current dedicated policy from an expired personal turn and network reachability',async()=>{
  const f=await fixture(engine,false);
  try{
   const {runner}=await f.assist();
   const previous=await f.find('runner.inspect');
   expect(await f.call('runner.inspect',{},previous)).not.toHaveProperty('testingPolicy');
   await f.tools.settle('user','task');
   await f.m.handle({action:'delete',id:runner.id});
   await f.begin('run regression','work-after-personal');
   expect(await f.call('runner.inspect',{},previous)).toMatchObject({status:'refused'});
   const search=await f.request('search',{query:'runner.inspect',intent:'test'});
   const [match]=search.matches;
   expect(match).toMatchObject({origin:'testing',availability:'unverified'});
   expect(await f.call('runner.inspect',{},match.handle)).toMatchObject({
    status:'observed',state:'configured',purpose:'testing',testingPolicy:'allowed',connectivity:'unchecked'
   });
   expect(f.commands).toEqual([]);
   expect(f.hosts).toEqual([]);
   const exec=await f.find('runner.exec');
   await writeFile(join(f.manager.root,'testing-policy.json'),JSON.stringify({version:1,pause:'dedicated'}));
   const blocked=await f.call('runner.inspect',{},match.handle);
   expect(blocked).toMatchObject({reason:'testing_paused',purpose:'testing'});
   expect(blocked).not.toHaveProperty('testingPolicy');
   expect(await f.call('runner.exec',{command:'regression',environment:'windows'},exec))
    .toMatchObject({reason:'testing_paused',dispatch:'not_sent'});
   expect(f.commands).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' keeps independent testing policies across personal changes and checks them again before dispatch',async()=>{
  const f=await fixture(engine,false);
  try{
   const policy=join(f.manager.root,'testing-policy.json');
   const pause=JSON.stringify({version:1,tasks:{task:'all'}});
   const exec={command:'must stay blocked',environment:'windows'};
   await writeFile(policy,JSON.stringify({version:1,tasks:{other:'all'}}));
   await f.begin('test');
   const handle=await f.find('runner.exec');
   expect(handle).toBeTruthy();
   await writeFile(policy,pause);
   expect(await f.call('runner.exec',exec,handle)).toMatchObject({reason:'testing_paused',dispatch:'not_sent'});
   const {runner}=await f.assist();
   expect(await f.call('runner.inspect')).toMatchObject({purpose:'sshme'});
   await f.tools.settle('user','task');
   const {resumeToken}=await f.m.handle({action:'list'}) as any;
   await f.m.handle({action:'resume_testing',id:runner.id,resumeToken});
   await f.m.handle({action:'delete',id:runner.id});
   await f.begin('test after ending assistance');
   expect(await f.call('runner.inspect')).toMatchObject({reason:'testing_paused',purpose:'testing'});
   expect(await f.call('runner.exec',exec)).toMatchObject({reason:'testing_paused',dispatch:'not_sent'});
   expect(await readFile(policy,'utf8')).toBe(pause);
   await writeFile(policy,JSON.stringify({version:1,pause:'unexpected'}));
   await f.begin('report progress');
   const result=await f.call('runner.inspect');
   expect(result).toMatchObject({reason:'testing_policy_unknown',purpose:'testing'});
   expect(JSON.stringify(result)).not.toMatch(/sshme|\.json|unexpected/i);
   expect(f.commands).toEqual([]);
   expect(f.hosts).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' does not consult a broken personal inventory during a new Work test',async()=>{
  const f=await fixture(engine,false);
  try{
   await f.assist();
   await f.tools.settle('user','task');
   await writeFile(f.m.configPath,'broken');
   await f.begin('run tests');
   expect(await f.call('runner.exec',{command:'smoke',environment:'windows'})).toMatchObject({status:'verified',purpose:'testing'});
   expect(f.commands).toEqual(['smoke']);
   await expect(f.tools.begin('user','task','old queued input','queue',undefined,false,'sshme-paused')).rejects.toThrow('target_changed');
   expect(f.hosts).toEqual([]);
  }finally{await f.dispose();}
 });
 it(engine+' reports invalid testing settings locally and preserves confirmed personal access',async()=>{
  const f=await fixture(engine,false);
  try{
   await writeFile(f.manager.configPath,'broken input');
   await f.begin('report progress');
   const broken=await f.call('runner.inspect');
   expect(broken).toMatchObject({reason:'testing_config_invalid',dispatch:'not_sent',purpose:'testing'});
   expect(JSON.stringify(broken)).not.toMatch(/broken input|runners\.json|sshme/i);
   await f.assist();
   expect(await f.call('runner.inspect')).toMatchObject({purpose:'sshme'});
   expect(f.commands).toEqual([]);
  }finally{await f.dispose();}
 });
}

it('ends the previous turn, documents and handles when a certified empty thread changes generation',async()=>{
 const f=await fixture('codex',true);
 try{
  await f.assist();
  const old=await f.find('runner.inspect');
  expect(f.endpoint.rebindGeneration('invalid','2')).toBe(false);
  expect(await f.call('runner.inspect',{},old)).toMatchObject({purpose:'sshme'});
  expect(f.endpoint.rebindGeneration('1','2')).toBe(true);
  expect(await f.request('search',{query:'runner.inspect'})).toMatchObject({reason:'expired_session'});
  expect(f.endpoint.rebindGeneration('1','3')).toBe(false);
  await f.assist();
  expect((await f.call('runner.inspect',{},old)).status).toBe('refused');
  f.endpoint.dispose();
  expect(f.endpoint.rebindGeneration('2','3')).toBe(false);
 }finally{await f.dispose();}
});

for(const engine of ['pi','codex'] as const)for(const chat of [false,true]){
 it(engine+' continuous personal assistance preserves the active turn on insertion and restricts later turns '+(chat?'Chat':'Work'),async()=>{
  const f=await fixture(engine,chat);
  try{
   const {runner,desktopRevision,sessionRevision}=await f.m.handle({action:'save',continuous:true,runner:row}) as any;
   const first=await f.m.handle({action:'sshme',id:runner.id,request:'只看',desktopForTurn:true,desktopRevision,sessionRevision}) as any;
   expect(await f.begin(first.prompt,first.requestId)).toBe(true);
   const inspect=await f.find('desktop.inspect');
   expect((await f.call('desktop.inspect',{},inspect)).status).toBe('observed');
   const follow=async(request:string)=>await f.m.handle({action:'sshme',id:runner.id,request,continuation:first.continuation}) as any;
   const insert=await follow('先汇报');
   const steer=(id:string)=>f.tools.begin('user','task',insert.prompt,id,undefined,true);
   await expect(steer('web-sshme-forged')).rejects.toThrow();
   expect(await f.opens[0].current()).toBe(true);
   expect(await steer(insert.requestId)).toBe(true);
   await expect(steer(insert.requestId)).rejects.toThrow();
   expect(await f.opens[0].current()).toBe(true);
   expect((await f.call('desktop.inspect',{},inspect)).status).toBe('observed');
   for(let i=0;i<3;i++){
    await f.tools.settle('user','task');
    const next=await follow('继续');
    expect(await f.begin(next.prompt,next.requestId)).toBe(true);
    expect(await f.call('runner.inspect')).toMatchObject({purpose:'sshme'});
    expect(await f.find('desktop.run')).toBeUndefined();
    expect((await f.call('desktop.inspect')).status).toBe('observed');
   }
   expect(f.testing).not.toHaveBeenCalled();
   expect(f.hosts).toEqual(Array(4).fill('personal.invalid'));
   await f.m.handle({action:'end_sshme',continuation:first.continuation});
   await f.tools.revalidate('user','task');
   expect(await f.request('search',{query:'runner.inspect'})).toMatchObject({reason:'expired_session'});
  }finally{await f.dispose();}
 });
}

it.each(['pi','codex'] as const)('limits explicit personal testing to the confirmed Work request for %s',async engine=>{
 const f=await fixture(engine,false);
 try{
  const dedicated=await f.manager.list();
  const {runner}=await f.m.handle({action:'save',runner:row}) as any;
  const input={action:'sshme',id:runner.id,request:'Run this test here',multiResource:true,temporaryTest:true};
  const launch=async()=>{
   const {prompt,requestId}=await f.m.handle(input) as any;
   await f.begin(prompt,requestId);
   return (await f.request('search',{query:'runner.exec',intent:'test'})).matches[0];
  };
  const match=await launch();
  expect(match).toMatchObject({origin:'sshme',intent:'test'});
  await expect(f.tools.begin('user','task','independent test','web-next',undefined,true)).rejects.toThrow('loan_in_progress');
  const loan=await f.call('runner.exec',{environment:'windows',command:'fixture-test'},match.handle);
  expect(loan).toMatchObject({purpose:'sshme',intent:'test',status:'verified'});
  expect(f.commands).toEqual([]);
  expect(vi.mocked(f.m.run).mock.calls.filter(([,op])=>op.kind==='exec'&&op.command==='fixture-test')).toHaveLength(1);
  expect(await f.manager.list()).toEqual(dedicated);
  await f.begin('Next project test','web-next-test');
  expect(await f.request('search',{query:'runner.exec',resume:loan.workRef})).toMatchObject({
   matches:[],reason:'intent_not_authorized',dispatch:'not_sent'
  });
  expect((await f.request('search',{query:'runner.exec',intent:'test'})).matches[0]).toMatchObject({origin:'testing'});
  const second=await launch();
  await writeFile(join(f.manager.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
  expect(await f.call('runner.exec',{environment:'windows',command:'must-not-run'},second.handle))
    .toMatchObject({purpose:'sshme',reason:'testing_paused',dispatch:'not_sent'});
  expect(f.commands).toEqual([]);
 }finally{await f.dispose();}
});

it.each(['pi','codex'] as const)('stops the dedicated desktop on plain %s steering but preserves an independent SSH handle',async engine=>{
 const f=await fixture(engine,false);
 try{
  const admit=(text:string,steer=false)=>{
   const id='web-'+crypto.randomUUID();
   f.tools.rememberInput('user','task',id,f.sshme)?.();
   return f.tools.begin('user','task',text,id,undefined,steer);
  };
  await admit('查看测试机');
  const inspect=await f.select('desktop.inspect','testing');
  const edit=await f.select('desktop.run','testing');
  const run=await f.select('runner.exec','testing');
  const view=await f.call('desktop.inspect',{requestControl:true,image:true},inspect);
  expect(view).toMatchObject({status:'observed',access:'control',frame:expect.any(String)});
  const binding=f.opens[0];
  expect(await binding.current()).toBe(true);
  await admit('停止',true);
  expect(await binding.current()).toBe(false);
  expect(binding.signal.aborted).toBe(true);
  expect(f.tools.desktopWork('user','task')).toBeUndefined();
  await expect.poll(()=>f.close.mock.calls.length).toBe(1);
  expect((await f.request('search',{query:'desktop.inspect',origin:'testing'})).matches).toEqual([]);
  expect(await f.call('desktop.inspect',{},inspect)).toMatchObject({status:'refused',dispatch:'not_sent'});
  expect(await f.call('desktop.run',{base:view.view,steps:[{op:'click',frame:view.frame}]},edit))
   .toMatchObject({status:'refused',dispatch:'not_sent'});
  expect(await f.call('runner.exec',{environment:'windows',command:'separate'},run)).toMatchObject({status:'verified'});
  expect(f.sent).toEqual(['desktop.inspect']);
  expect(f.commands).toEqual(['separate']);
  await admit('再看看');
  expect(await f.select('desktop.inspect','testing')).toBeTruthy();
 }finally{await f.dispose();}
});

it.each(['pi','codex'] as const)('stops an unused personal association on %s without withdrawing dedicated testing',async engine=>{
 const f=await fixture(engine,false);
 try{
  const {runner,desktopRevision,sessionRevision}=await f.m.handle({action:'save',continuous:true,runner:row}) as any;
  const first=await f.m.handle({action:'sshme',id:runner.id,request:'read my file',multiResource:true,
    desktopForTurn:true,desktopRevision,sessionRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  const associate=(request:string)=>f.m.handle({action:'associate',id:runner.id,request,continuation:first.continuation}) as Promise<any>;
  await f.begin('summarize',(await associate('summarize')).requestId);
  const handle=await f.select('runner.exec','testing');
  await f.tools.begin('user','task','停止',(await associate('停止')).requestId,undefined,true);
  expect((await f.request('search',{query:'runner.exec',origin:'sshme'})).matches??[]).toEqual([]);
  expect(await f.call('runner.exec',{environment:'windows',command:'dedicated'},handle)).toMatchObject({origin:'testing'});
  expect(f.commands).toEqual(['dedicated']);
  expect(f.opens).toEqual([]);
 }finally{await f.dispose();}
});

it('rejects a borrowed desktop action when testing pauses during provider open',async()=>{
 const f=await fixture('pi',false);
 try{
  const prior=f.provider.open.bind(f.provider);
  f.provider.open=async binding=>{
   const session=await prior(binding);
   await writeFile(join(f.manager.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
   return session;
  };
  const {runner,desktopRevision}=await f.m.handle({action:'save',runner:row}) as any;
  const first=await f.m.handle({action:'sshme',id:runner.id,request:'run test here',multiResource:true,
   temporaryTest:true,desktopForTurn:true,desktopRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  const [match]=(await f.request('search',{query:'desktop.inspect',intent:'test'})).matches;
  expect(match.origin).toBe('sshme');
  await f.call('desktop.inspect',{window:'fixture'},match.handle);
  expect(f.opens).toHaveLength(1);
  expect(f.sent).toEqual([]);
 }finally{await f.dispose();}
});

it.each(['pi','codex'] as const)('%s accepts a named personal self-check on the first confirmed Work request only',async engine=>{
 const f=await fixture(engine,false);
 try{
  const {runner,desktopRevision}=await f.m.handle({action:'save',runner:row}) as any;
  const first=await f.m.handle({action:'sshme',id:runner.id,multiResource:true,desktopForTurn:true,desktopRevision,
   request:'在我的电脑上执行一次项目自检'}) as any;
  await f.begin(first.prompt,first.requestId);
  const find=(query:string)=>f.request('search',{query,origin:'sshme',intent:'test'});
  const inspect=(await find('runner.inspect')).matches[0];
  expect(inspect).toMatchObject({origin:'sshme',intent:'test'});
  expect(await f.call('runner.inspect',{},inspect.handle)).toMatchObject({purpose:'sshme',intent:'test'});
  expect(await f.select('desktop.inspect','sshme')).toBeTruthy();
  expect((await find('desktop.inspect')).matches).toEqual([]);
  expect((await find('desktop.run')).matches).toEqual([]);
  const handle=(await find('runner.exec')).matches[0].handle;
  expect(await f.call('runner.exec',{environment:'windows',command:'self-check'},handle))
   .toMatchObject({purpose:'sshme',intent:'test',status:'verified'});
  expect(vi.mocked(f.m.run).mock.calls.filter(([,op])=>op.kind==='exec'&&op.command==='self-check')).toHaveLength(1);
  expect(f.commands).toEqual([]);
  expect((await f.request('search',{query:'runner.exec',intent:'test'})).matches[0]).toMatchObject({origin:'testing'});
  await writeFile(join(f.manager.root,'testing-policy.json'),JSON.stringify({version:1,pause:'all'}));
  expect(await f.call('runner.exec',{environment:'windows',command:'blocked'},(await find('runner.exec')).matches[0].handle))
   .toMatchObject({dispatch:'not_sent',reason:'testing_paused'});
  await f.begin('next','next-request');
  expect((await find('runner.exec')).matches).toEqual([]);
  expect(f.commands).toEqual([]);
 }finally{await f.dispose();}
});

it.each(['pi','codex'] as const)('%s clarifies plain Work without requesting a second login or dispatching a personal action',async engine=>{
 const f=await fixture(engine,false);
 try{
  const profile=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const saved=await profile.handle({action:'save',runner:row,continuous:true}) as any;
  const first=await profile.handle({action:'sshme',id:saved.runner.id,request:'读文件并测试',multiResource:true,
    desktopForTurn:true,desktopRevision:saved.desktopRevision,resumable:true,sessionRevision:saved.sessionRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  const start=async(origin:'testing'|'sshme')=>f.call('runner.exec',{environment:'windows',command:'check'},await f.select('runner.exec',origin));
  const home=await start('sshme'),dedicated=await start('testing');
  const next=(id:string)=>{
   f.tools.rememberInput('user','task',id,f.sshme,first.relation)?.();
   return f.begin('继续',id);
  };
  await next('web-clarify');
  const resume=(resume:string)=>f.request('search',{query:'runner.exec',resume});
  const choices=await resume('auto');
  expect(choices).toMatchObject({status:'needs_decision',reason:'ambiguous_work',dispatch:'not_sent'});
  expect(choices.choices).toEqual(expect.arrayContaining([
   expect.objectContaining({origin:'sshme',workRef:home.workRef}),expect.objectContaining({origin:'testing',workRef:dedicated.workRef})
  ]));
  expect(JSON.stringify(choices)).not.toMatch(/confirmationRequired|\/sshme|\.invalid/);
  expect(f.commands).toEqual(['check']);
  expect(f.opens).toEqual([]);
  expect(vi.mocked(f.m.run).mock.calls.filter(([,op])=>op.kind==='exec'&&op.command==='check')).toHaveLength(1);
  await next('web-selected');
  const selected=(await resume(home.workRef)).matches[0];
  expect(await f.call('runner.exec',{environment:'windows',command:'next'},selected.handle))
   .toMatchObject({origin:'sshme',workRef:home.workRef,status:'verified'});
 }finally{await f.dispose();}
});

it.each(['pi','codex'] as const)('%s continues ten Work turns after one SSHME confirmation, including a page renewal and an independent test',async engine=>{
 const f=await fixture(engine,false);
 try{
  const profile=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const saved=await profile.handle({action:'save',runner:row,continuous:true}) as any;
  const id=saved.runner.id;
  const first=await profile.handle({action:'sshme',id,request:'读取个人工程',multiResource:true,
    desktopForTurn:true,desktopRevision:saved.desktopRevision,resumable:true,sessionRevision:saved.sessionRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  await f.tools.settle('user','task');
  // The initial Windows confirmation probes Windows and optional WSL.
  const initial=vi.mocked(f.m.run).mock.calls.map(([,op])=>op);
  expect(initial).toEqual([{kind:'test'},{kind:'test',environment:'wsl'}]);
  let page=first;
  for(let i=0;i<10;i++){
   if(i===4){
    page=await profile.handle({action:'resume_sshme',relation:first.relation});
    expect(page.relation).toBe(first.relation);
    expect(page.continuation).not.toBe(first.continuation);
   }
   const text=i===6?'在专用测试机验证':'继续';
   const link=await profile.handle({action:'associate',id,continuation:page.continuation,request:text}) as any;
   await f.begin(text,link.requestId);
   const origin=i===6?'testing':'sshme';
   const handle=await f.select('runner.exec',origin);
   expect(await f.call('runner.exec',{environment:'windows',command:'marker-'+i},handle))
    .toMatchObject({status:'verified',origin});
   await f.tools.settle('user','task');
  }
  expect(f.commands).toEqual(['marker-6']);
  const calls=vi.mocked(f.m.run).mock.calls.map(([,operation])=>operation);
  expect(calls.filter(op=>op.kind==='test')).toEqual(initial);
  expect(calls.filter(op=>op.kind==='exec')).toHaveLength(9);
  await profile.handle({action:'end_sshme',continuation:page.continuation});
  await f.begin('下一项','ordinary-after-end');
  expect(await f.request('search',{query:'runner.inspect',origin:'sshme'})).toMatchObject({reason:'sshme_reconfirmation_required'});
  expect(await f.select('runner.inspect','testing')).toBeTruthy();
 }finally{await f.dispose();}
});

it.each(['initial','explicit continuation','active steer','deferred steer','original before steer'] as const)(
 'keeps every accepted file check on autonomous personal work (%s)',async phase=>{
 const f=await fixture('codex',false);
 try{
  const home=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const {runner,desktopRevision,sessionRevision}=await home.handle({action:'save',runner:row,continuous:true}) as any;
  const id=runner.id,manifest='\n\n[已上传到工作目录的文件]\n- ../attachments/sample (1 B)';
  let changed='';
  const bind=(name:string)=>async()=>async()=>{if(changed===name)throw Error('changed');};
  const begin=async(requestId:string,text:string,steer=false)=>{
   f.tools.rememberInput('user','task',requestId,f.sshme)?.();
   const personal=await f.tools.begin('user','task',text,requestId,undefined,steer);
   if(personal&&!steer)await f.tools.confirmDelivery('user','task',requestId);
  };
  const page=await home.handle({action:'sshme',id,request:'仅后台',multiResource:true,resumable:true,
   desktopForTurn:true,desktopRevision,sessionRevision,manifest,files:[{}]},bind('initial')) as any;
  await begin(page.requestId,page.prompt+manifest);
  let requestId=page.requestId;
  if(phase!=='initial'){
   const follow=async(action:string,request:string,steer=false)=>{
    const {requestId}=await home.handle({action,id,request,continuation:page.continuation,manifest,files:[{}]},
     bind(steer?'added':'original')) as any;
    await begin(requestId,request+manifest,steer);
    return requestId;
   };
   requestId=await follow(phase==='explicit continuation'?'continue_sshme':'associate','继续');
   if(phase==='active steer')await f.select('runner.inspect','sshme');
   if(phase!=='explicit continuation')await follow('associate','只看',true);
  }
  const renew=async()=>{
   await f.tools.settle('user','task');
   f.tools.continueGoal('user','task',requestId);
  };
  await renew();
  const handle=await f.select('desktop.inspect','sshme');
  expect(await f.call('desktop.inspect',{window:'fixture'},handle)).toMatchObject({status:'observed'});
  expect(f.modes).toEqual([phase==='initial'||phase==='explicit continuation'?'background':'view']);
  changed=phase==='initial'?'initial':phase==='explicit continuation'||phase==='original before steer'?'original':'added';
  await renew();
  expect(await f.request('search',{query:'runner.exec',origin:'sshme'})).toMatchObject({
   matches:[],reason:'sshme_attachment_changed',dispatch:'not_sent'});
  expect(await f.request('search',{query:'desktop.inspect',origin:'sshme'})).toMatchObject({matches:[]});
  const test=await f.select('runner.exec','testing');
  expect(await f.call('runner.exec',{environment:'windows',command:'independent'},test)).toMatchObject({status:'verified'});
  expect(f.commands).toEqual(['independent']);
  expect(f.hosts).toHaveLength(1);
 }finally{await f.dispose();}
});

for(const engine of ['pi','codex'] as const){
 it.each([['只看','view'],['仅后台','background'],['只看','changed']] as const)(
  engine+' preserves the original attachment and personal restriction on deferred goal access (%s, %s)',async(request,expected)=>{
  const f=await fixture(engine,false);
  try{
   const home=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
   const saved=await home.handle({action:'save',runner:row,continuous:true}) as any;
   const id=saved.runner.id;
   const first=await home.handle({action:'sshme',id,request:'协助',multiResource:true,resumable:true,
    desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
   await f.begin(first.prompt,first.requestId);
   const manifest='\n\n[已上传到工作目录的文件]\n- ../attachments/sample (1 B)';
   let changed=false;
   const {requestId}=await home.handle({action:'associate',id,request,manifest,files:[{}],continuation:first.continuation},
    async()=>async()=>{if(changed)throw Error('changed');}) as any;
   await f.begin(request+manifest,requestId);
   const test=await f.select('runner.exec','testing');
   expect(await f.call('runner.exec',{environment:'windows',command:'dedicated'},test)).toMatchObject({status:'verified'});
   await f.tools.settle('user','task');
   changed=expected==='changed';
   f.tools.continueGoal('user','task',requestId);
   const lookup=await f.request('search',{query:'desktop.inspect',origin:'sshme'});
   if(changed){
    expect(lookup).toMatchObject({matches:[],reason:'sshme_attachment_changed'});
    expect(f.modes).toEqual([]);
   }else{
    expect(await f.call('desktop.inspect',{window:'fixture'},lookup.matches[0].handle)).toMatchObject({status:'observed'});
    expect(f.modes).toEqual([expected]);
   }
   expect(await f.select('runner.inspect','testing')).toBeTruthy();
   expect(f.commands).toEqual(['dedicated']);
  }finally{await f.dispose();}
 });

 it.each(['thinking','queue','stale','attachment','cancel'] as const)(engine+' keeps long Work access scoped to the accepted input (%s)',async phase=>{
  const f=await fixture(engine,false);
  const profile=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
   const saved=await profile.handle({action:'save',runner:row,continuous:true}) as any;
   const id=saved.runner.id,request='继续';
   const first=await profile.handle({action:'sshme',id,request,multiResource:true,resumable:true,
    desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
   await f.begin(request,first.requestId);
   const stale=await f.select('runner.inspect','sshme');
   const check=vi.fn(async()=>{});
   const manifest=phase==='attachment'?'\n\n[已上传到工作目录的文件]\n- ../attachments/example (1 B)':'';
   const next=await profile.handle({action:'associate',id,continuation:first.continuation,request,manifest,
    ...(manifest?{files:[{}]}:{})},async()=>check) as any;
   const revision=(await f.manager.boundTarget('task'))!.revision;
   if(phase==='queue'||phase==='cancel'){
    f.sshme.holdQueuedAssociation('task',next.requestId);
    if(phase==='cancel')f.sshme.discardAssociation('task',next.requestId);
    clock.mockReturnValue(now+3_600_000);
    if(phase==='cancel'){
     await expect(f.tools.begin('user','task',request,next.requestId,undefined,false,revision)).rejects.toThrow();
     return;
    }
    await f.tools.begin('user','task',request,next.requestId,undefined,false,revision);
   }else await f.begin(request+manifest,next.requestId);
   if(phase==='stale')expect(await f.call('runner.inspect',{},stale)).toMatchObject({reason:'stale_handle',dispatch:'not_sent'});
   if(phase==='thinking')clock.mockReturnValue(now+3_600_000);
   if(phase==='attachment'){
    check.mockRejectedValue(Error('changed'));
    expect(await f.request('search',{query:'runner.inspect',origin:'sshme'})).toMatchObject({reason:'sshme_attachment_changed',matches:[]});
   }else{
    const handle=await f.select('runner.inspect','sshme');
    expect(await f.call('runner.inspect',{},handle)).toMatchObject({origin:'sshme'});
   }
   expect(await f.select('runner.inspect','testing')).toBeTruthy();
   await f.tools.settle('user','task');
   await expect(f.begin(request+manifest,next.requestId)).rejects.toThrow();
   expect(f.commands).toEqual([]);
  }finally{clock.mockRestore();await f.dispose();}
 });
}

it('bounds long Work access to the original session, never reviving a late draft or a revoked queue entry',async()=>{
 const f=await fixture('codex',false),clock=vi.spyOn(Date,'now');
 const now=Date.now(),request='继续';
 try{
  const profile=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const saved=await profile.handle({action:'save',runner:row,continuous:true}) as any;
  const id=saved.runner.id;
  const first=await profile.handle({action:'sshme',id,request,multiResource:true,resumable:true,
    desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  await f.begin(request,first.requestId);
  const input={action:'associate',id,request,continuation:first.continuation};
  const draft=await profile.handle(input) as any,queued=await profile.handle(input) as any;
  f.sshme.holdQueuedAssociation('task',queued.requestId);
  clock.mockReturnValue(now+3_600_000);
  f.sshme.holdQueuedAssociation('task',draft.requestId);
  await expect(f.begin(request,draft.requestId)).rejects.toThrow();
  await f.begin('普通输入','unassociated');
  expect(await f.request('search',{query:'runner.inspect',origin:'sshme'})).toMatchObject({reason:'sshme_input_not_associated'});
  const page=await profile.handle({action:'resume_sshme',relation:first.relation}) as any;
  await profile.handle({action:'end_sshme',continuation:page.continuation});
  const revision=(await f.manager.boundTarget('task'))!.revision;
  await f.tools.begin('user','task',request,queued.requestId,undefined,false,revision);
  expect(await f.request('search',{query:'runner.inspect',origin:'sshme'})).toMatchObject({reason:'sshme_reconfirmation_required'});
  expect(await f.select('runner.inspect','testing')).toBeTruthy();
  expect(f.commands).toEqual([]);
 }finally{clock.mockRestore();await f.dispose();}
});

it.each(['initial','plain','steer','deferred steer'])('keeps the %s personal desktop restriction on a fresh Host and engine',async stage=>{
 const first=await fixture('pi',false);
 const context=async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)});
 try{
  const personal=first.sshme.forConversation('task',context);
  const saved=await personal.handle({action:'save',continuous:true,runner:row}) as any;
  const page=await personal.handle({action:'sshme',id:saved.runner.id,request:stage==='initial'?'只能后台':'协助我',
   multiResource:true,resumable:true,desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  await first.begin(page.prompt,page.requestId);
  const associate=(request:string)=>personal.handle({action:'associate',id:saved.runner.id,request,continuation:page.continuation}) as Promise<any>;
  if(stage==='deferred steer')await first.begin('请稍等',(await associate('请稍等')).requestId);
  if(stage==='plain'){
   const id='web-'+crypto.randomUUID();
   first.tools.rememberInput('user','task',id,first.sshme,page.relation)?.();
   await first.begin('只看',id);
   expect(first.hosts).toEqual([]);
  }else if(stage!=='initial')await first.tools.begin('user','task','只看',(await associate('只看')).requestId,undefined,true);
  first.tools.withdraw('user','task');
  const next=await fixture('codex',false,true,false,first.sshme.root);
  try{
   const other=next.sshme.forConversation('task',context);
   const fresh=await other.handle({action:'resume_sshme'}) as any;
   expect(fresh).toMatchObject({active:true,relation:page.relation});
   const request=await other.handle({action:'continue_sshme',id:fresh.id,continuation:fresh.continuation,request:'继续'}) as any;
   await next.begin(request.prompt,request.requestId);
   const handle=await next.select('desktop.inspect','sshme');
   expect((await next.call('desktop.inspect',{window:'fixture'},handle)).status).toBe('observed');
   expect(next.modes).toEqual([stage==='initial'?'background':'view']);
  }finally{await next.dispose();}
 }finally{await first.dispose();}
});

it.each(['active','deferred','failed lookup','held lookup'])('steers ordinary Work without transferring the %s personal capability',async phase=>{
 const f=await fixture('pi',false);
 const gate=Promise.withResolvers<string|undefined>();
 try{
  const home=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const saved=await home.handle({action:'save',continuous:true,runner:row}) as any;
  const first=await home.handle({action:'sshme',request:'连接',multiResource:true,resumable:true,id:saved.runner.id,
   desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  const admit=(text:string,steer=false)=>{
   const id='web-'+crypto.randomUUID();
   f.tools.rememberInput('user','task',id,f.sshme,first.relation)?.();
   return f.tools.begin('user','task',text,id,undefined,steer);
  };
  await admit('普通消息');
  const test=await f.select('runner.exec','testing');
  if(phase!=='deferred')await f.select('desktop.run','sshme');
  if(phase==='failed lookup')vi.spyOn(f.sshme,'relationVersion').mockRejectedValueOnce(Error('fixture'));
  if(phase==='held lookup')vi.spyOn(f.sshme,'relationVersion').mockReturnValueOnce(gate.promise);
  await expect(admit('只看',true)).resolves.toBe(false);
  expect(await f.call('runner.exec',{environment:'windows',command:'independent'},test)).toMatchObject({stdout:'Test-A'});
  expect((await f.request('search',{query:'desktop.run',origin:'sshme'})).matches).toEqual([]);
  if(phase==='failed lookup'){
   expect((await f.request('search',{query:'runner.inspect',origin:'sshme'})).matches).toEqual([]);
  }else{
   gate.resolve(first.relation);
   await admit('继续');
   expect((await f.request('search',{query:'desktop.run',origin:'sshme'})).matches).toEqual([]);
   expect(await f.select('runner.inspect','sshme')).toBeTruthy();
  }
  expect(f.hosts).toEqual([]);
 }finally{gate.resolve(undefined);await f.dispose();}
});

it('keeps an admitted explicit continuation through queue delay and never downgrades revoked attachment input',async()=>{
 const f=await fixture('codex',false),clock=vi.spyOn(Date,'now'),now=Date.now();
 try{
  const home=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const saved=await home.handle({action:'save',continuous:true,runner:row}) as any;
  const first=await home.handle({action:'sshme',request:'连接',multiResource:true,resumable:true,id:saved.runner.id,
   desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  const req={id:saved.runner.id,continuation:first.continuation,request:'明确请求'};
  const admitted=await home.handle({...req,action:'continue_sshme'}) as any;
  const draft=await home.handle({...req,action:'continue_sshme'}) as any;
  f.sshme.holdQueuedAssociation('task',admitted.requestId);
  const revision=(await f.manager.boundTarget('task'))!.revision;
  clock.mockReturnValue(now+3_600_000);
  await expect(f.tools.begin('user','task',req.request,admitted.requestId,undefined,false,revision)).resolves.toBe(true);
  await expect(f.begin(req.request,draft.requestId)).rejects.toThrow();
  await expect(f.begin(req.request,admitted.requestId)).rejects.toThrow();
  const page=await home.handle({action:'resume_sshme',relation:first.relation}) as any;
  const images=[{type:'image' as const,mimeType:'image/png',data:'YWJj'}];
  const attachment=await home.handle({...req,action:'associate',continuation:page.continuation,images}) as any;
  f.sshme.holdQueuedAssociation('task',attachment.requestId);
  await home.handle({action:'end_sshme',continuation:page.continuation});
  await expect(f.tools.begin('user','task',req.request,attachment.requestId,images,false,revision)).rejects.toThrow();
  expect(f.hosts).toEqual([]);
 }finally{clock.mockRestore();await f.dispose();}
});

it.each(['logout','checkout','in-flight admission','cancel','other task','close'])(
 'retires only the matching unclaimed Work input upon %s',async phase=>{
 const f=await fixture('pi',false);
 try{
  const home=f.sshme.forConversation('task',async()=>({work:true,workspace:'a'.repeat(64),generation:'b'.repeat(64)}));
  const saved=await home.handle({action:'save',continuous:true,runner:row}) as any;
  const first=await home.handle({action:'sshme',request:'连接',multiResource:true,resumable:true,id:saved.runner.id,
   desktopForTurn:true,desktopRevision:saved.desktopRevision,sessionRevision:saved.sessionRevision}) as any;
  await f.begin(first.prompt,first.requestId);
  const id='web-'+crypto.randomUUID();
  const accepted=f.tools.rememberInput('user','task',id,f.sshme,first.relation)!;
  if(phase!=='in-flight admission')accepted();
  if(phase==='logout'||phase==='in-flight admission')f.tools.revokeTemporary('user');
  if(phase==='checkout')f.tools.revokeTemporary('user','task');
  if(phase==='other task')f.tools.revokeTemporary('user','other');
  if(phase==='cancel')f.tools.forgetInput('user','task',id);
  if(phase==='in-flight admission')accepted();
  if(phase==='close'){
   await f.tools.close();
   expect(f.tools.forgetInput('user','task',id)).toBeUndefined();
   return;
  }
  await f.begin('普通队列输入',id);
  expect(await f.select('runner.inspect','testing')).toBeTruthy();
  const result=await f.request('search',{query:'runner.inspect',origin:'sshme'});
  if(phase==='other task')expect(result.matches[0]).toMatchObject({origin:'sshme'});
  else expect(result.matches).toEqual([]);
  expect(f.commands).toEqual([]);
  expect(f.hosts).toEqual([]);
 }finally{await f.dispose();}
});
