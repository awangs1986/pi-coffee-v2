import {resolveAuthorizedWindowsTurn} from '../src/host/desktop-authority.js';
import {it,expect} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {RunnerManager} from '../src/host/runners.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';
import type {DesktopProvider} from '../src/host/desktop-provider.js';

async function fixture(provider?:DesktopProvider,engine:'pi'|'codex'='pi'){
 const root=await mkdtemp(join(tmpdir(),'v2-coffee-'));
 const manager=new RunnerManager(join(root,'testing')),sshme=new RunnerManager(join(root,'sshme'),'sshme');
 const row={name:'remote',username:'test',platform:'windows',host:'test.invalid',port:22,workdir:''};
 const {runner}=await manager.handle({action:'save',runner:row}) as any;
 const sent:string[]=[];
 manager.run=async(_id,op)=>{sent.push(op.kind);return {code:0,stdout:'answer',stderr:''};};
 const tools=new CoffeeTools(provider);
 const server=createServer((req,res)=>{void tools.handle(req,res);});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools';
 const binding={scope:'a',task:'sample',engine,generation:'1',workspace:root,manager,sshme,current:async()=>true};
 const endpoint=tools.open(url,binding);
 let supportsImages:boolean|undefined=true,modelKey='a'.repeat(64);
 const model=(images?:boolean,key='b'.repeat(64))=>{
  modelKey=key;
  supportsImages=images;
  endpoint.updateClient({ready:true,images:images===true});
 };
 const request=async(tool:string,args:object,callId?:string)=>{
   const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+endpoint.token},body:JSON.stringify({tool,args,callId,modelKey,supportsImages})});return res.json() as Promise<any>;
 };
 const find=async(query:string)=>(await request('search',{query})).matches[0]?.handle;
 const call=(handle:string,args:object={},id?:string)=>request('call',{handle,arguments:args},id);
 const begin=(text='HI',id=crypto.randomUUID() as string)=>tools.begin('a','sample',text,id);
 return {url,binding,model,endpoint,request,begin,find,call,manager,sshme,sent,runner,tools,close:async()=>{await tools.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});}};
}

it('discovers without connecting, runs once without a desktop, and rejects stale or changed targets',async()=>{
 const f=await fixture();
 try{
  await f.begin();
  const h=await f.find('运行测试');
  expect(h).toBeTruthy();expect(f.sent).toEqual([]);
  const args={environment:'windows',command:'example'},id='a'.repeat(64);
  expect(await f.call(h,args,id)).toMatchObject({status:'verified',stdout:'answer',purpose:'testing'});
  expect(await f.call(h,args,id)).toMatchObject({replay:true,canReplay:false});
  await f.begin('继续');
  expect((await f.call(h,args)).reason).toBe('stale_handle');
  const next=await f.find('runner.exec');
  await f.manager.handle({action:'save',runner:{...f.runner,host:'second.invalid'}});
  expect((await f.call(next,args)).status).toBe('refused');
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();}
});

it('keeps read-only and background restrictions on the task, invalidates old views and honors revocation',async()=>{
 const calls:string[]=[];
 const provider:DesktopProvider={
  id:'desktop-runner',version:'0.7.0',capabilities:[
   {name:'desktop.inspect',description:'Observe',effect:'observe',inputSchema:{type:'object',properties:{requestControl:{type:'boolean'}},additionalProperties:false}},
   {name:'desktop.run',description:'Edit',effect:'write',inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}}
  ],
  async open(binding){
   expect(await resolveAuthorizedWindowsTurn({...binding})).toBeUndefined();
   expect(binding).not.toHaveProperty('connection');
   calls.push('open:'+(await resolveAuthorizedWindowsTurn(binding))?.mode);
   return {async invoke({name,arguments:args}){
    calls.push(name);
    return {status:'ok',result:{status:'observed',view:'fresh',access:args.requestControl?'control':'view'}};
   },async close(){calls.push('close');}};
  }
 };
 const f=await fixture(provider);
 try{
  await f.begin('不要抢鼠标');
  const old=await f.find('desktop.inspect');
  expect(calls).toEqual([]);
  expect((await f.call(old)).status).toBe('observed');
  await f.begin('继续');
  expect((await f.call(old)).status).toBe('refused');
  const run=await f.find('desktop.run');
  expect((await f.call(run,{base:'fresh'})).status).toBe('refused');
  await f.call(await f.find('desktop.inspect'));
  expect(calls.filter(x=>x.startsWith('open'))).toEqual(['open:background','open:background']);
  await f.begin('只看，别点');
  const view=await f.find('desktop.inspect');
  expect((await f.call(view,{requestControl:true})).status).toBe('refused');
  await f.manager.handleWeb({action:'delete',id:f.runner.id});
  expect((await f.call(view)).status).toBe('refused');
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it('requires the specific Codex entrypoint to agree with the Host ticket, and keeps Pi on search/call',async()=>{
 const f=await fixture();
 try{
  await f.begin();
  const handle=await f.find('runner.exec');
  const r=await f.request('inspect',{handle,arguments:{environment:'windows',command:'x'}});
  expect(r.reason).toBe('wrong_capability');
  expect(f.sent).toEqual([]);
  const reply=await f.request('exec',{handle,arguments:{environment:'windows',command:'x'}},'b'.repeat(64));
  expect(reply.stdout).toBe('answer');
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('checks the %s model, image delivery, freshness and effect before any graphical click',async engine=>{
 const sent:unknown[]=[];
 const provider:DesktopProvider={
  id:'desktop-runner',version:'0.7.0',capabilities:[
   {name:'desktop.inspect',description:'Observe',effect:'observe',inputSchema:{type:'object',properties:{requestControl:{type:'boolean'}},additionalProperties:false}},
   {name:'desktop.run',description:'Edit',effect:'write',inputSchema:{type:'object',properties:{base:{type:'string'},steps:{type:'array',items:{type:'object',properties:{op:{type:'string'}},additionalProperties:true}}},additionalProperties:false}}
  ],async open(){return {async invoke(a){
   if(a.name==='desktop.inspect')return {status:'ok',image:{mimeType:'image/png',data:'aW1n'},
     result:{status:'observed',access:'control',view:'v1',frame:'f1',visual:{canWatch:true,clickable:true}}};
   sent.push(a);return {status:'effect_unknown',result:{dispatch:'unknown'}};
  },async close(){}};}
 };
 const f=await fixture(provider,engine);
 try{
  const r=(await f.manager.handleWeb({action:'list'}) as any).runners[0];
  await f.manager.handleWeb({action:'desktop',id:r.id,desktopVersion:r.desktopVersion,desktopAllowed:true});
  await f.begin('点击');
  if(engine==='codex'){
   f.endpoint.updateClient({ready:false,images:true});
   expect(await f.request('search',{query:'desktop.inspect'})).toMatchObject({reason:'coffee_client_incomplete',matches:[]});
   f.endpoint.updateClient({ready:true,images:false});
  }
  const observe=await f.find('desktop.inspect'),run=await f.find('desktop.run');
  const read=()=>f.request(engine==='codex'?'inspect':'call',{handle:observe,arguments:{requestControl:true}});
  const write=(args:object)=>f.request(engine==='codex'?'run':'call',{handle:run,arguments:args});
  const steps=[{op:'click',frame:'f1',x:14,y:21}];
  const args={base:'v1',steps:[...steps,{op:'waitChange'}]};
  // Even a forged supportsImages:true body cannot turn on images for Codex.
  if(engine==='pi')f.model(undefined);
  const textOnly=await read();
  expect(textOnly).toMatchObject({visualGap:'model_image_unsupported',view:'v1',visual:{canWatch:false,clickable:false}});
  expect(textOnly).not.toHaveProperty('frame');
  expect(textOnly).not.toHaveProperty('image');
  expect(await write(args)).toMatchObject({dispatch:'not_sent',reason:'model_image_unsupported'});
  f.model(true);
  expect(await write(args)).toMatchObject({reason:'inspect_first'});
  expect(await read()).toMatchObject({frame:'f1',image:{mimeType:'image/png'}});
  f.model(true,'c'.repeat(64));
  expect(await write(args)).toMatchObject({reason:'inspect_first'});
  await read();
  expect(await write({base:'v1',steps})).toMatchObject({dispatch:'not_sent',reason:'visual_postcondition_required'});
  expect(sent).toHaveLength(0);
  expect((await write(args)).status).toBe('effect_unknown');
  await read();
  expect((await write(args)).status).toBe('refused');
  expect(sent).toHaveLength(1);
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('discovers work.report for %s and records a verified operation without retrying it',async engine=>{
 const {createReports}=await import('@pi-coffee/desktop-provider');
 const root=await mkdtemp(join(tmpdir(),'coffee-r12-reports-'));
 const reports=createReports(root);
 const provider={id:'desktop-runner' as const,version:'0.10.0',capabilities:[],reports,async open(){throw Error('unexpected connection');}};
 const f=await fixture(provider,engine);
 try{
  f.model(false);
  await f.begin('verify');
  const exec=await f.find('runner.exec');
  const report=await f.find('work.report');
  expect(report).toBeTruthy();
  const sent=await f.request(engine==='pi'?'call':'exec',{handle:exec,arguments:{environment:'windows',command:'sample'}});
  expect(sent).toMatchObject({status:'verified',operationId:expect.any(String)});
  const note=(operationId:string)=>f.request(engine==='pi'?'call':'report',{handle:report,arguments:{operationId,actual:'wrong document'}});
  expect(await note('not-in-this-task')).toMatchObject({reason:'report_not_found'});
  const saved=await note(sent.operationId);
  expect(saved).toMatchObject({status:'verified',eventId:expect.any(String)});
  const entries=await reports.list({scope:'a',task:'sample'});
  expect(entries).toMatchObject([{eventId:saved.eventId,kind:'business',notes:[{actual:'wrong document'}]}]);
  expect(await reports.list({scope:'other',task:'sample'})).toEqual([]);
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();await rm(root,{recursive:true,force:true});}
});

it('refuses stale POSIX assistance independently of Windows testing',async()=>{
 const f=await fixture();
 try{
  const m=f.sshme.forConversation('sample');
  const {runner}=await m.handle({action:'save',runner:{host:'mac.invalid',username:'test',platform:'macos',port:22,workdir:'',name:'mac'}}) as any;
  m.run=async(_,op)=>({code:0,stdout:op.kind==='test'?'coffee-runner-ready':op.kind==='exec'&&!op.environment?'mac':'wrong',stderr:''});
  const {prompt,requestId}=await m.handle({action:'sshme',id:runner.id,request:'读取主机名'}) as any;
  expect(await f.begin(prompt,requestId)).toBe(true);
  const h=await f.find('runner.exec');
  expect(await f.call(h,{environment:'posix',command:'hostname'})).toMatchObject({purpose:'sshme',stdout:'mac'});
  await f.begin('继续');
  expect(await f.call(h,{environment:'posix',command:'hostname'})).toMatchObject({
   reason:'sshme_reconfirmation_required',canReplay:false,dispatch:'not_sent'
  });
  expect(await f.find('runner.inspect')).toBeTruthy();
  await f.begin('新的测试任务');
  expect((await f.call(h,{environment:'posix',command:'hostname'})).reason).toBe('sshme_reconfirmation_required');
  expect((await f.call(await f.find('runner.inspect'))).purpose).toBe('testing');
  await expect(f.begin(prompt,requestId)).rejects.toThrow();
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it('does not activate an assistance-only channel for ordinary Chat',async()=>{
 const f=await fixture();
 try{
  const m=f.sshme.forConversation('sample');
  const {runner}=await m.handle({action:'save',runner:{host:'mac.invalid',username:'test',platform:'macos',port:22,workdir:'',name:'mac'}}) as any;
  m.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
  const {prompt,requestId}=await m.handle({action:'sshme',id:runner.id,request:'读取主机名'}) as any;
  const chat=f.tools.open(f.url,{...f.binding,assistanceOnly:true});
  const status=async()=>fetch(chat.url,{method:'POST',headers:{authorization:'Bearer '+chat.token},body:JSON.stringify({tool:'search',args:{query:'runner.inspect'}})});
  await f.begin('hello');expect((await status()).status).toBe(403);
  await f.begin(prompt,requestId);expect((await status()).status).toBe(200);
  await f.begin('again');expect((await status()).status).toBe(403);
 }finally{await f.close();}
});

it('transfers a small file through POSIX SSHME, verifying the content in both directions without replacing files',async()=>{
 const {writeFile,readFile,copyFile,mkdir}=await import('node:fs/promises');
 const {execFile}=await import('node:child_process');
 const {promisify}=await import('node:util');
 const f=await fixture();
 try{
  const remote=join(f.binding.workspace,'remote');
  await mkdir(remote);await writeFile(join(f.binding.workspace,'sample.txt'),'V2');
  const m=f.sshme.forConversation('sample');
  const {runner}=await m.handle({action:'save',runner:{host:'mac.invalid',username:'test',platform:'macos',port:22,workdir:'',name:'mac'}}) as any;
  m.run=async(_,op)=>{
   if(op.kind==='test')return {code:0,stdout:'coffee-runner-ready',stderr:''};
   // Git for Windows supplies MSYS sh, not a WSL or Linux target. Translate
   // only the SFTP fixture paths, keeping the actual POSIX program intact.
   const win=process.platform==='win32';
   if(op.kind==='exec')return {code:0,...await promisify(execFile)(win?'sh.exe':'/bin/sh',['-c',op.command],{env:win?
    {SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,HOME:remote,LANG:'en_US.UTF-8'}:{HOME:remote,PATH:'/bin:/usr/bin'}})};
   const path=win?(await promisify(execFile)('cygpath.exe',['-w',op.remote])).stdout.trim():op.remote;
   if(op.kind==='upload')await copyFile(op.local,path);else await copyFile(path,op.local);
   return {code:0,stdout:'',stderr:''};
  };
  const {prompt,requestId}=await m.handle({action:'sshme',id:runner.id,request:'copy'}) as any;
  await f.begin(prompt,requestId);
  const transfer=await f.find('runner.transfer'),args={direction:'upload',local:'sample.txt',remote:'folder/测试.txt'};
  expect(await f.call(transfer,args)).toMatchObject({status:'verified',bytes:2,remotePath:expect.stringContaining('folder/测试.txt')});
  expect((await f.call(transfer,args)).status).not.toBe('verified');
  const dest={...args,direction:'download',local:'check.txt'};
  expect(await f.call(transfer,dest)).toMatchObject({status:'verified',bytes:2});
  expect(await readFile(join(f.binding.workspace,'check.txt'),'utf8')).toBe('V2');
  expect((await f.call(transfer,dest)).reason).toBe('already_exists');
 }finally{await f.close();}
});

it('binds the queued target at admission even if it changes after the preliminary check',async()=>{
 const f=await fixture();
 try{
  const expected=(await f.manager.boundTarget())!.revision;
  await f.manager.handle({action:'save',runner:{...f.runner,host:'replacement.invalid'}});
  await expect(f.tools.begin('a','sample','继续','q1',undefined,false,expected)).rejects.toThrow('target_changed');
  expect(await f.request('search',{query:'runner.exec'})).toMatchObject({reason:'expired_session'});
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it('retains restrictions through a Host restart, and only removes them on explicit release',async()=>{
 const provider:DesktopProvider={id:'desktop-runner',version:'0.7.0',capabilities:[
  {name:'desktop.status',description:'Read status',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}}
 ],async open(){throw Error('Unexpected remote connection');}};
 const f=await fixture(provider);
 const resumed=new CoffeeTools(provider);
 const server=createServer((req,res)=>{void resumed.handle(req,res);});
 try{
  const row=(await f.manager.handleWeb({action:'list'}) as any).runners[0];
  await f.manager.handleWeb({action:'desktop',id:row.id,desktopAllowed:true,desktopVersion:row.desktopVersion});
  await f.begin('只看');
  await f.tools.close();
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const ep=resumed.open('http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools',{...f.binding,manager:new RunnerManager(f.manager.root)});
  const invoke=async(tool:string,args:object)=>await (await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token},body:JSON.stringify({tool,args})})).json() as any;
  async function status(text:string){
   await resumed.begin('a','sample',text,crypto.randomUUID());
   const handle=(await invoke('search',{query:'desktop.status'})).matches[0].handle;
   return invoke('call',{handle,arguments:{}});
  }
  expect((await status('继续')).access).toBe('view');
  expect((await status('不要解除只读限制')).access).toBe('view');
  await resumed.begin('a','sample','解除只读限制','conversation-relay-1');
  expect((await status('继续')).access).toBe('view');
  expect((await status('解除只读限制')).access).toBe('control');
 }finally{await resumed.close();server.closeAllConnections();server.close();await f.close();}
});

it('does not allow the generic Pi call through a named-only Codex endpoint',async()=>{
 const f=await fixture();
 try{
  const ep=f.tools.open(f.url,{...f.binding,engine:'codex'});
  const invoke=async(tool:string,args:object)=>await (await fetch(ep.url,{method:'POST',headers:{authorization:'Bearer '+ep.token},body:JSON.stringify({tool,args})})).json() as any;
  await f.begin();
  const handle=(await invoke('search',{query:'runner.exec'})).matches[0].handle;
  const args={handle,arguments:{environment:'windows',command:'example'}};
  expect((await invoke('call',args)).reason).toBe('wrong_capability');
  expect(f.sent).toEqual([]);
  expect((await invoke('exec',args)).status).toBe('verified');
 }finally{await f.close();}
});

it('reports an absent binding without launching a provider or substituting a local test',async()=>{
 const f=await fixture();
 try{
  await f.manager.handle({action:'delete',id:f.runner.id});
  await f.begin('在测试机运行测试');
  expect(await f.call(await f.find('runner.inspect'))).toMatchObject({status:'refused',reason:'target_unavailable'});
  expect(await f.call(await f.find('runner.exec'),{environment:'windows',command:'hostname'})).toMatchObject({dispatch:'not_sent',reason:'target_unavailable'});
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it('does not persist a read-only checksum command as a task-wide GUI restriction',async()=>{
 const f=await fixture({id:'desktop-runner',version:'0.8.0',capabilities:[
  {name:'desktop.status',description:'Status',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}}
 ],async open(){throw Error('status must stay local');}});
 const mode=async(text:string)=>{
  await f.begin(text);
  const handle=await f.find('desktop.status');
  return f.call(handle);
 };
 try{
  expect(await mode('用独立只读命令重新打开产物取 SHA-256')).toMatchObject({access:'control'});
  expect(await mode('再用独立只读命令重新打开产物取长度及 SHA-256')).toMatchObject({access:'control'});
  expect(await mode('继续')).toMatchObject({access:'control'});
  expect(await mode('不要抢鼠标，使用只读命令校验文件')).toMatchObject({access:'background'});
  expect(await mode('只读，不要操作桌面。用只读命令核对')).toMatchObject({access:'view'});
  expect(await mode('继续')).toMatchObject({access:'view'});
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it.each([['只看','view'],['不要抢鼠标，使用只读命令校验文件','background']])(
 'persists %s before setup and across dedicated target changes without opening a desktop',async(text,mode)=>{
 const f=await fixture({id:'desktop-runner',version:'0.10.0',capabilities:[
  {name:'desktop.status',description:'Status',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'desktop.run',description:'Action',effect:'write',inputSchema:{type:'object',properties:{},additionalProperties:false}},
 ],async open(){throw Error('unexpected device access');}});
 try{
  await f.manager.handleWeb({action:'delete',id:f.runner.id});
  await f.begin(text);
  expect(await f.find('desktop.status')).toBeUndefined();
  expect(await f.find('desktop.run')).toBeUndefined();
  expect(await f.find('runner.exec')).toBeTruthy();
  const {runner:row}=await f.manager.handleWeb({action:'save',runner:{...f.runner,id:undefined}}) as any;
  await f.begin('继续');
  expect(await f.call(await f.find('desktop.status'))).toMatchObject({access:mode});
  expect(Boolean(await f.find('desktop.run'))).toEqual(mode!=='view');
  await f.begin('解除只读限制');
  expect(await f.find('desktop.run')).toBeTruthy();
  await f.manager.handleWeb({action:'delete',id:row.id});
  await f.begin('继续');
  expect(await f.find('desktop.run')).toBeUndefined();
  expect(await f.find('runner.transfer')).toBeTruthy();
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('binds R14 to the authorized Windows runner for %s without leaking a stale connection',async engine=>{
 let authority:Awaited<ReturnType<typeof resolveAuthorizedWindowsTurn>>;
 const provider:DesktopProvider={id:'desktop-runner',version:'0.13.1',capabilities:[
  {name:'desktop.inspect',description:'Inspect',effect:'observe',inputSchema:{type:'object',properties:{},additionalProperties:false}}
 ],async open(binding){
  authority=await resolveAuthorizedWindowsTurn(binding);
  return {async invoke(){return {status:'ok',result:{status:'observed',access:'view'}};},async close(){}};
 }};
 const f=await fixture(provider,engine);
 try{
  await f.begin();
  const result=await f.request(engine==='pi'?'call':'inspect',{handle:await f.find('desktop.inspect'),arguments:{}});
  expect(result.status).toBe('observed');
  expect(JSON.stringify(result)).not.toContain('test.invalid');
  const connect=authority?.withConnection;
  expect(connect).toBeTypeOf('function');
  const selected=await connect!(async target=>({target,current:await authority!.current()}));
  expect(selected).toEqual({target:{host:'test.invalid',username:'test',port:22,platform:'windows'},current:true});
  await f.begin('继续');
  let called=false;
  await expect(connect!(()=>{called=true;})).rejects.toThrow('binding_changed');
  expect(called).toBe(false);
 }finally{await f.close();}
});

it('distinguishes a reserved runner and known offline runner without rerouting or connecting on search',async()=>{
 const {writeFile}=await import('node:fs/promises');
 const f=await fixture();
 try{
  const target=await f.manager.boundTarget('sample');
  const status=join(f.manager.root,'testing-availability.json');
  const set=(state:string,until:number,revision=target!.revision)=>writeFile(status,JSON.stringify({version:1,state,until,revision}));
  for(const state of ['busy','offline']){
   await set(state,Date.now()+30000);
   await f.begin();
   for(const name of ['runner.inspect','runner.exec']){
    const observed=await f.call(await f.find(name),name==='runner.exec'?{environment:'windows',command:'fixture'}:{});
    expect(observed).toMatchObject({purpose:'testing',reason:'runner_'+state,dispatch:'not_sent'});
    expect(observed.next).not.toMatch(/sshme/i);
   }
   expect(f.sent).toEqual([]);
  }
  for(const [until,revision] of [[Date.now()-1,target!.revision],[Date.now()+30000,'0'.repeat(64)]] as const){
   await set('busy',until,revision);
   await f.begin();
   expect(await f.call(await f.find('runner.inspect'))).toMatchObject({purpose:'testing',status:'observed'});
  }
 }finally{await f.close();}
});
