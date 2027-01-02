import {resolveAuthorizedWindowsTurn} from '../src/host/desktop-authority.js';
import {it,expect,vi} from 'vitest';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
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
 const close=async()=>{await tools.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});};
 let endpoint:ReturnType<CoffeeTools['open']>;
 try{endpoint=tools.open(url,binding);}catch(error){await close();throw error;}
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
 return {url,binding,model,endpoint,request,begin,find,call,manager,sshme,sent,runner,tools,close};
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

it.each([
 ['testing','127.0.0.1'],['sshme','localhost'],['testing','0:0:0:0:0:0:0:1'],
 ['testing','::FFFF:7F00:1'],['testing','0:0:0:0:0:0:0:0']
] as const)('denies a managed %s test at %s before spawning SSH',async(origin,host)=>{
 const f=await fixture();
 try{
  const log=join(f.manager.root,'ssh-probe');
  // This executable accepts no commands and has no network implementation.
  await writeFile(join(f.manager.root,'ssh'),'#!'+process.execPath+'\n'+`
   require('node:fs').appendFileSync(${JSON.stringify(log)},'probe\\n');
   const encoded=process.argv.at(-1).match(/-EncodedCommand ([A-Za-z0-9+/=]+)/);
   const script=Buffer.from(encoded[1],'base64').toString('utf16le');
   const marker=script.match(/coffee-[0-9a-f]{32}:started/);
   if(marker)console.log(marker[0]);
   console.log('coffee-runner-ready');
  `,{mode:0o700});
  vi.stubEnv('PATH',f.manager.root);
  const loopback={...f.runner,host};
  if(origin==='testing'){
   f.manager.run=RunnerManager.prototype.run;
   await f.manager.handle({action:'save',runner:loopback});
   await f.begin();
  }else{
   const profile=f.sshme.forConversation('sample');
   const {runner}=await profile.handle({action:'save',runner:{...loopback,id:undefined}}) as any;
   const first=await profile.handle({action:'sshme',id:runner.id,multiResource:true,request:'my computer'}) as any;
   await f.begin(first.prompt,first.requestId);
   const help=(await f.request('search',{query:'runner.exec',origin,intent:'assist'})).matches[0];
   expect(await f.call(help.handle,{environment:'windows',command:'ordinary'})).toMatchObject({status:'verified',businessStarted:'started'});
  }
  const prior=await readFile(log,'utf8').catch(()=>'');
  const match=(await f.request('search',{query:'runner.exec',origin,intent:'test'})).matches[0];
  expect(match).toMatchObject({origin,intent:'test'});
  const run=()=>f.call(match.handle,{environment:'windows',command:'test'});
  expect(await run()).toMatchObject({reason:'local_target',status:'refused',dispatch:'not_sent',canReplay:false});
  expect(await run()).toMatchObject({reason:'local_target',dispatch:'not_sent'});
  expect(await f.call(match.handle,{environment:'windows',command:'alternate',workdir:'login'}))
   .toMatchObject({reason:'local_target',dispatch:'not_sent',businessStarted:'not_started'});
  const transfer=(await f.request('search',{query:'runner.transfer',origin,intent:'test'})).matches[0];
  expect(await f.call(transfer.handle,{direction:'download',remote:'fixture.txt',local:'out.txt'}))
   .toMatchObject({reason:'local_target',status:'refused',dispatch:'not_sent'});
  expect(await readFile(log,'utf8').catch(()=>'')).toBe(prior);
 }finally{vi.unstubAllEnvs();await f.close();}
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

it.each(['pi','codex'] as const)('keeps %s SSH working when the desktop manifest cannot register',async engine=>{
 const f=await fixture({id:'desktop-runner',version:'0.13.2',capabilities:[
  {name:'desktop.status',description:'Status',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  // An invalid schema must not leave just the first capability registered.
  {name:'desktop.inspect',description:'Inspect',effect:'observe',inputSchema:{type:'object',properties:{}}},
 ],async open(){throw Error('unexpected device access');}},engine);
 try{
  f.model(true);
  await f.begin('test the project');
  expect(await f.find('desktop.status')).toBeUndefined();
  expect(await f.find('desktop.inspect')).toBeUndefined();
  expect(await f.find('runner.transfer')).toBeTruthy();
  const handle=await f.find('runner.exec');
  expect(await f.request(engine==='codex'?'exec':'call',{handle,arguments:{command:'build',environment:'windows'}}))
   .toMatchObject({status:'verified',purpose:'testing',stdout:'answer'});
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('retains an unknown %s desktop stop without revoking unrelated Runner work',async engine=>{
 const writes:string[]=[];
 const f=await fixture({id:'desktop-runner',version:'0.13.2',capabilities:[
  {name:'desktop.inspect',description:'Inspect',effect:'observe',inputSchema:{type:'object',properties:{requestControl:{type:'boolean'}},additionalProperties:false}},
  {name:'desktop.run',description:'Edit',effect:'write',inputSchema:{type:'object',properties:{base:{type:'string'}},additionalProperties:false}}
 ],async open(){return {
  async invoke(req){
   if(req.name==='desktop.inspect')return {status:'ok',result:{status:'observed',view:'selected',access:req.arguments.requestControl?'control':'view'}};
   writes.push(req.operationId);
   return {status:'effect_unknown',result:{dispatch:'unknown'}};
  },
  async close(){throw Error('device offline');}
 };}},engine);
 try{
  f.model(true);
  await f.begin('edit');
  const invoke=(tool:string,handle:string,args:object)=>
   f.request(engine==='codex'?tool:'call',{handle,arguments:args});
  const read=await f.find('desktop.inspect');
  await invoke('inspect',read,{});
  const {view}=await invoke('inspect',read,{requestControl:true});
  const edit=await f.find('desktop.run');
  expect(await invoke('run',edit,{base:view})).toMatchObject({status:'effect_unknown',canReplay:false});
  await f.begin('a new independent test');
  expect(await f.tools.toolActivity('a','sample')).toMatchObject({unknown:true,revoked:false,unresolved:1});
  expect(f.tools.maintenanceBlocked()).toBe(true);
  expect(await f.find('desktop.inspect')).toBeUndefined();
  const command=await f.find('runner.exec');
  expect(command).toBeTruthy();
  expect(await invoke('exec',command,{command:'build',environment:'windows'}))
   .toMatchObject({status:'verified',purpose:'testing',stdout:'answer'});
  expect(f.sent).toEqual(['exec']);
  expect(writes).toHaveLength(1);
  expect(await f.tools.toolActivity('a','sample')).toMatchObject({unknown:true,unresolved:1});
 }finally{await f.close();}
});

it.each(['pi','codex'] as const)('keeps %s Runner access if the registered desktop policy becomes unavailable',async engine=>{
 let broken=false,opened=false;
 const provider={
  id:'desktop-runner' as const,version:'0.13.2',capabilities:[
   {name:'desktop.inspect',description:'Inspect',effect:'observe',inputSchema:{type:'object',properties:{},additionalProperties:false}}
  ] as const,
  accepts(){if(broken)throw Error('offline');return true;},
  async open(){opened=true;throw Error('unexpected access');}
 };
 const f=await fixture(provider,engine);
 try{
  f.model(true);
  await f.begin();
  const desktop=await f.find('desktop.inspect');
  expect(desktop).toBeTruthy();
  broken=true;
  expect(await f.find('desktop.inspect')).toBeUndefined();
  const command=await f.find('runner.exec');
  expect(await f.request(engine==='codex'?'exec':'call',{handle:command,arguments:{environment:'windows',command:'build'}}))
   .toMatchObject({status:'verified',purpose:'testing',stdout:'answer'});
  expect(await f.request(engine==='codex'?'inspect':'call',{handle:desktop,arguments:{}}))
   .toMatchObject({status:'refused',dispatch:'not_sent'});
  expect(opened).toBe(false);
  expect(f.sent).toEqual(['exec']);
 }finally{await f.close();}
});

it.each([false,true])('keeps remote work available with a damaged task restriction (desktop installed: %s)',async installed=>{
 const {readdir,readFile,writeFile}=await import('node:fs/promises');
 const f=await fixture(installed?{id:'desktop-runner',version:'0.13.2',capabilities:[
  {name:'desktop.status',description:'Status',effect:'read',inputSchema:{type:'object',properties:{},additionalProperties:false}}
 ],async open(){throw Error('unexpected device access');}}:undefined);
 try{
  await f.begin('只看');
  const old=await f.find('desktop.status');
  expect(!!old).toBe(installed);
  const file=join(f.manager.root,(await readdir(f.manager.root)).find(name=>name.startsWith('limit-'))!);
  await writeFile(file,'broken restriction');
  await f.tools.begin('a','sample','继续',crypto.randomUUID(),undefined,true);
  if(old)expect(await f.call(old)).toMatchObject({status:'refused',dispatch:'not_sent'});
  await f.begin('检查项目');
  expect(await f.find('desktop.status')).toBeUndefined();
  expect(await f.call(await f.find('runner.exec'),{environment:'windows',command:'build'}))
   .toMatchObject({status:'verified',purpose:'testing'});
  expect(f.sent).toEqual(['exec']);
  expect(await readFile(file,'utf8')).toBe('broken restriction');
 }finally{await f.close();}
});

it('waits for the first matching lookup, shares concurrent preparation and cannot acquire a changed grant',async()=>{
 const f=await fixture({id:'desktop-runner',version:'0.13.2',capabilities:[
  {name:'desktop.inspect',description:'View',effect:'observe',inputSchema:{type:'object',properties:{},additionalProperties:false}},
 ],async open(){throw Error('discovery must not launch a client');}});
 const gate=Promise.withResolvers<void>();
 try{
  const before=f.manager.desktopPermission.bind(f.manager);
  const config=vi.spyOn(f.manager,'boundTarget'),project=vi.spyOn(f.sshme,'projectSource');
  const permission=vi.spyOn(f.manager,'desktopPermission').mockImplementation(async()=>{await gate.promise;return before();});
  await f.begin();
  expect([config,project,permission].map(s=>s.mock.calls.length)).toEqual([0,0,0]);
  await Promise.all([f.find('runner.inspect'),f.find('runner.exec')]);
  expect([config,project,permission].map(s=>s.mock.calls.length)).toEqual([1,1,0]);
  const pending=Promise.all([f.find('window'),f.find('窗口')]);
  await expect.poll(()=>permission.mock.calls.length).toBe(1);
  await f.tools.begin('a','sample','总结','new-message',undefined,true);
  await f.manager.handle({action:'save',runner:{...f.runner,host:'other.invalid'}});
  gate.resolve();
  expect(await pending).toEqual([undefined,undefined]);
  expect(f.sent).toEqual([]);
  await f.begin();
  expect(await f.find('window')).toBeTruthy();
 }finally{gate.resolve();await f.close();}
});

it('reports the selection reason at inspection and identifies a missing GUI provider without an SSH attempt',async()=>{
 const f=await fixture();
 try{
  await f.begin();
  for(const [args,selectedBy] of [[{intent:'test'},'dedicated_default'],[{origin:'testing'},'explicit']] as const){
   const [match]=(await f.request('search',{query:'runner.inspect',...args})).matches;
   const inspected=await f.call(match.handle);
   expect(inspected).toMatchObject({origin:'testing',intent:'test',selectedBy,engine:'pi'});
   expect(JSON.stringify(inspected)).not.toContain(f.runner.host);
  }
  expect(await f.request('search',{query:'window'})).toMatchObject({reason:'provider_unavailable',matches:[],layer:'provider'});
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});

it.each(['codex','pi'] as const)('advertises a usable %s invocation for each match and corrects the wrong route without touching a device',async engine=>{
 const f=await fixture(undefined,engine);
 try{
  await f.begin();
  const {throughWorkTools}=await import('./fixtures/work-tool-bridge.js');
  await throughWorkTools(engine,f.endpoint,async({invoke})=>{
   for(const [query,entry,required] of [['runner.inspect','target',[]],['runner.exec','exec',['environment','command']],
    ['runner.transfer','transfer',['direction','local','remote']]] as const){
    const result=await invoke('search',{query,intent:'test'});
    const match=result.report.matches[0];
    const tool=engine==='pi'?'call':entry;
    expect(match).toMatchObject({name:query,origin:'testing',invoke:{tool,
     name:engine==='pi'?'coffee_tools_call':'mcp__coffee_tools__'+entry,required}});
    expect(JSON.stringify(match.invoke)).not.toContain(match.handle);
    if(query==='runner.inspect'){
     const args={handle:match.handle,arguments:{}};
     if(engine==='codex'){
      const wrong=await invoke('inspect',args);
      expect(wrong).toMatchObject({isError:true,report:{reason:'wrong_capability',dispatch:'not_sent',invoke:match.invoke}});
      expect(JSON.stringify(wrong)).not.toMatch(/sshme_reconfirmation_required|\/sshme/);
     }
     expect((await invoke(match.invoke.tool,args)).report).toMatchObject({purpose:'testing',status:'observed'});
    }
   }
  });
  expect(f.sent).toEqual([]);
 }finally{await f.close();}
});
