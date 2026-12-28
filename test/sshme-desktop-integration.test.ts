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
async function fixture(engine:'pi'|'codex',chat:boolean,allow=true,installed=false){
 const root=await mkdtemp(join(tmpdir(),'v2-sshme-tools-'));
 const sshme=new RunnerManager(join(root,'personal'),'sshme'),m=sshme.forConversation('task');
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
    f.commands.push(op.command);return {code:1,stdout:'test fixture',stderr:''};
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
   await expect(f.tools.begin('user','task',request+manifest,media.requestId,images,false,revision)).resolves.toBe(false);
   expect(verify).toHaveBeenCalledOnce();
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
