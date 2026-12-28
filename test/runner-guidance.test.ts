import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Workspaces} from '../src/host/workspaces.js';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {expect,it} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {RunnerManager} from '../src/host/runners.js';

it('delivers unmodified user messages across settings changes, SSHME and steering',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-runner-guidance-'));
 const source=join(root,'source');await mkdir(source);const exec=promisify(execFile);const git=(...args:string[])=>exec('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd:source});await git('init','-b','main');await writeFile(join(source,'README.md'),'fixture');await git('add','.');await git('commit','-m','fixture');
 const workspaces=new Workspaces(join(root,'workspaces')),project=await workspaces.registerProject('fixture',source);const work=await workspaces.createConversation(project.id),chat=await workspaces.createChatConversation();
 const runners=new RunnerManager(join(root,'runners'));
 const sshme=new RunnerManager(join(root,'sshme'),'sshme');
 const local=sshme.forConversation(work.id);
 local.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
 const pointer=`Read ${runners.configPath} only when the current request requires remote execution or testing. Do not run tests on this Linux host.`;
 const factory=new RpcPiSessionFactory({cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),cwd:root,sessionDir:root});
 const host=new HostServer({port:0,token:'fixture',factory,runners,sshme,workspaces});await host.start();
 const base=`http://127.0.0.1:${host.address().port}`,socket=new WebSocket(base.replace('http','ws')+'/host',{headers:{authorization:'Bearer fixture'}}),frames:any[]=[];
 socket.on('message',data=>frames.push(JSON.parse(String(data))));
 const chatSocket=new WebSocket(base.replace('http','ws')+'/host',{headers:{authorization:'Bearer fixture'}}),chatFrames:any[]=[];chatSocket.on('message',data=>chatFrames.push(JSON.parse(String(data))));const chatOpened=once(chatSocket,'open');
 const chatPrompt=async(text:string)=>{chatFrames.length=0;chatSocket.send(JSON.stringify({v:1,type:'prompt',requestId:crypto.randomUUID(),text}));await expect.poll(()=>chatFrames.some(f=>f.event?.type==='agent_settled')).toBe(true);return JSON.stringify(chatFrames);};
 const request=async(body:object)=>{const r=await fetch(base+'/api/runners',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify(body)});expect(r.status).toBe(200);return r.json();};
 const prompt=async(text:string,requestId=crypto.randomUUID())=>{frames.length=0;socket.send(JSON.stringify({v:1,type:'prompt',requestId,text}));await expect.poll(()=>frames.some(f=>f.event?.type==='agent_settled')).toBe(true);return JSON.stringify(frames);};
 try{
  await once(socket,'open');socket.send(JSON.stringify({v:1,type:'open',sessionId:work.id}));await expect.poll(()=>frames.some(f=>f.type==='history')).toBe(true);
  expect(await host.coffeeForTask(undefined,chat.id)).toBeUndefined();
  const service=await host.coffeeForTask(undefined,work.id);
  expect(service).toBeDefined();
  const lookup=()=>fetch(service!.url,{method:'POST',headers:{authorization:'Bearer '+service!.token},body:JSON.stringify({tool:'search',args:{query:'runner.inspect'}})});
  expect((await lookup()).status).toBe(403);
  expect(await prompt('hello')).not.toMatch(/runners\.json|SSHME|sshme/);
  const {runner}=await request({action:'save',runner:{name:'Testing only',host:'192.0.2.10',port:22,username:'tester',platform:'windows',workdir:'',password:'fixture-password'}});
  await chatOpened;chatSocket.send(JSON.stringify({v:1,type:'open',sessionId:chat.id}));await expect.poll(()=>chatFrames.some(f=>f.type==='history')).toBe(true);
  expect(await chatPrompt('ordinary Chat')).not.toMatch(/runners\.json|No test server|SSHME/);
  const {runner:computer}=await local.handle({action:'save',runner:{name:'Assistance',host:'home.invalid',username:'test',port:22,platform:'windows',workdir:''}}) as any;
  const prepared=await local.handle({action:'sshme',id:computer.id,request:'Open the log'}) as any;
  const pasted=await prompt('HI');
  expect(pasted).not.toContain(pointer); // Matching text without the confirmed request id stays ordinary Work.
  const assistance=await prompt(prepared.prompt,prepared.requestId);
  expect(assistance).toContain('Open the log');expect(assistance).not.toContain(local.configPath);
  expect(assistance).not.toContain(runners.configPath);
  await expect(sshme.assistance(work.id,prepared.prompt,prepared.requestId)).rejects.toThrow();
  const first=await prompt('test now');expect(first).not.toContain(pointer);expect(first).not.toMatch(/fixture-password|SSHME|sshme/);
  expect(await prompt('continue')).not.toContain(runners.configPath);
  // An old client's one-use route action remains scoped to that Work.
  const route=(conversationId:string,body:object)=>fetch(base+'/api/sshme',{method:'POST',
   headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify({...body,conversationId})});
  const {resumeToken}=await (await route(work.id,{action:'list'})).json() as any;
  const resume={action:'resume_testing',id:computer.id,resumeToken};
  expect((await route(chat.id,resume)).status).toBe(409);
  expect(await runners.testingRestriction(work.id)).toBeUndefined();
  expect((await route(work.id,resume)).status).toBe(200);
  expect(await runners.testingRestriction(work.id)).toBeUndefined();
  expect((await route(work.id,resume)).status).toBe(409);
  await request({action:'save',runner:{...runner,name:'Changed test server',password:''}});
  expect(await prompt('next test')).not.toContain(pointer);
  await request({action:'delete',id:runner.id});expect(await prompt('after clear')).not.toContain('No test server is currently configured');
  expect(await chatPrompt('Chat after config removal')).not.toMatch(/runners\.json|No test server/);
  frames.length=0;socket.send(JSON.stringify({v:1,type:'prompt',requestId:crypto.randomUUID(),text:'hold: running task'}));await expect.poll(()=>frames.some(f=>f.event?.type==='agent_start')).toBe(true);
  const inspectMatch=async()=>{
   const response=await lookup();
   expect(response.status).toBe(200);
   const match=(await response.json() as any).matches[0];
   expect(match).toMatchObject({name:'runner.inspect',origin:'testing',intent:'test',handle:expect.any(String)});
   return match.handle as string;
  };
  const beforeChange=await inspectMatch();
  const edit=await route(work.id,{action:'save',runner:{...computer,name:'personal edit'}});
  expect(edit.status).toBe(200);
  expect((await (await lookup()).json() as any).matches[0].name).toBe('runner.inspect');
  const queued=crypto.randomUUID();
  socket.send(JSON.stringify({v:1,type:'prompt',requestId:queued,mode:'follow_up',text:'queued follow-up'}));
  const row=()=>frames.filter(f=>f.type==='queue_state').at(-1)?.items.find((r:any)=>r.requestId===queued);
  await expect.poll(()=>row()?.status).toBe('pending');
  const item=row();
  expect(item.target).toBeUndefined();
  await request({action:'save',runner:{name:'New target',host:'192.0.2.11',port:22,username:'tester',platform:'windows',workdir:''}});
  socket.send(JSON.stringify({v:1,type:'queue_action',action:'promote',requestId:crypto.randomUUID(),id:item.id,revision:item.revision}));
  await expect.poll(()=>row()?.status).toBe('failed');
  expect(row().error).toContain('测试机已变更，指令未发送');
  frames.length=0;socket.send(JSON.stringify({v:1,type:'prompt',requestId:crypto.randomUUID(),mode:'steer',text:'use the updated testing target'}));
  await expect.poll(()=>JSON.stringify(frames)).toContain('target_changed');expect(JSON.stringify(frames)).not.toContain(pointer);
  // The rejected insertion must not move the active turn to the newly saved machine.
  for(const handle of [beforeChange,await inspectMatch()]){
   const response=await fetch(service!.url,{method:'POST',headers:{authorization:'Bearer '+service!.token},
    body:JSON.stringify({tool:'call',args:{handle,arguments:{}}})});
   const result=await response.json();
   expect(result).toMatchObject({status:'refused',reason:'target_unavailable',origin:'testing',dispatch:'not_sent',canReplay:false});
   expect(result).not.toHaveProperty('alias');
   expect(result).not.toHaveProperty('revision');
  }
 }finally{socket.terminate();chatSocket.terminate();await host.close();await rm(root,{recursive:true,force:true});}
},15000);

it('binds SSHME to the full file manifest and image identities, for one delivery only',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-assist-proof-'));
 try{
  const manager=new RunnerManager(root,'sshme'),local=manager.forConversation('work');
  local.run=async()=>({code:0,stdout:'coffee-runner-ready',stderr:''});
  const {runner}=await local.handle({action:'save',runner:{name:'Assistant',host:'help.invalid',username:'user',port:22,platform:'macos',workdir:''}}) as any;
  const manifest='\n\n[已上传到工作目录的文件]\n- ../attachments/one.txt (1 B)';
  const images=[{type:'image' as const,mimeType:'image/png',data:'YWJj'}];
  const input={action:'sshme',id:runner.id,request:'Read',manifest,images,files:[{path:'../attachments/one.txt'}]};
  await expect(local.handle(input)).rejects.toThrow();
  let checks=0;
  const {prompt,requestId}=await local.handle(input,async(files,body)=>{
   expect(files).toEqual(input.files);expect(body).toBe(manifest);
   return async()=>{checks++;};
  }) as any;
  await expect(manager.assistance('work',prompt+manifest+'\n- other',requestId,images)).rejects.toThrow();
  await expect(manager.assistance('work',prompt+manifest,requestId,[])).rejects.toThrow();
  await expect(manager.assistance('work',prompt+manifest,requestId,images)).resolves.toBeTruthy();
  await expect(manager.assistance('work',prompt+manifest,requestId,images)).rejects.toThrow();
  expect(checks).toBe(1);
 }finally{await rm(root,{recursive:true,force:true});}
});

it('rejects a nested slash command before SSH and expires unused assistance requests',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-assist-lifetime-'));
 const {vi}=await import('vitest');
 try{
  const manager=new RunnerManager(root,'sshme'),local=manager.forConversation('work');
  const run=vi.spyOn(local,'run').mockResolvedValue({code:0,stdout:'coffee-runner-ready',stderr:''});
  const {runner}=await local.handle({action:'save',runner:{name:'Assistant',host:'help.invalid',username:'test',port:22,platform:'macos',workdir:''}}) as any;
  const prepare=(request:string)=>local.handle({action:'sshme',id:runner.id,request}) as Promise<any>;
  await expect(prepare('/restart')).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  const {prompt,requestId}=await prepare('查看项目');
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+601000);
  try{await expect(manager.assistance('work',prompt,requestId)).rejects.toThrow();}
  finally{clock.mockRestore();}
  const changed=await prepare('查看项目');
  await local.handle({action:'save',runner:{...runner,host:'changed.invalid'}});
  await expect(manager.assistance('work',changed.prompt,changed.requestId)).rejects.toThrow();
 }finally{await rm(root,{recursive:true,force:true});}
});
