import {it,expect} from 'vitest';
const coffeeTools=async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'synthetic'});
const priorHint='Use Coffee Tools for remote tests and GUI. Never test on this Host.';
import {WORK_TOOLS_HINT as hint,PREVIOUS_WORK_TOOLS_HINT,PREVIOUS_WORK_POLICY,revision3WorkHints} from '../src/host/session-instructions.js';
const legacyWork='Use Coffee Tools for remote tests and GUI. Never test on this Host. Check runner.inspect for current dedicated test policy, independent of personal access. Honor explicit SSH targets. Authorized SSH may use multiple servers concurrently.';
const environment='You are running on a Linux server and the user interacts with you through a Web interface; before bulk deletion, overwriting data without a backup, interrupting services, or changing system security settings, explain the impact and obtain user consent, without asking again for actions the user has already explicitly authorized.';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {hostSessionInstructions} from '../src/host/session-instructions.js';
import {legacyAssistanceHints} from '../src/host/tool-registry/client.js';
import {HostSession} from '../src/host/session.js';
import {RunnerManager} from '../src/host/runners.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {CodexSessionFactory,CODEX_QUESTION_INSTRUCTION} from '../src/host/codex-adapter.js';
import {ClaudeSession} from '../src/host/native/claude.js';
it('keeps native instructions free of runner paths across configure, rebind and resume',async()=>{
 const root=await mkdtemp(join(tmpdir(),'runner-native-')),log=join(root,'args.json'),manager=new RunnerManager(join(root,'runners'));
 const baseline=hostSessionInstructions();
 expect(baseline).toContain(environment);
 const instructions=async()=>hostSessionInstructions();
 const pi=new RpcPiSessionFactory({cwd:root,sessionDir:join(root,'sessions'),cliPath:resolve('test/fixtures/fake-pi-rpc.mjs'),env:{RUNNER_ARGS_LOG:log},instructions});
 const codex=new CodexSessionFactory({coffeeTools,cwd:root,codexHome:join(root,'codex'),cliPath:process.execPath,commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],instructions,env:{RUNNER_ARGS_LOG:log,FAKE_DEVELOPER_INSTRUCTIONS:['Keep native guidance.',legacyWork,priorHint,PREVIOUS_WORK_TOOLS_HINT].join('\n')}});
 try{
  let session=await pi.create({sessionId:randomUUID()});await session.getState();await session.stop();expect(JSON.parse(await readFile(log,'utf8'))).toContain(baseline);
  const saved:any=await manager.handle({action:'save',runner:{name:'runner',host:'localhost',port:22,username:'test',platform:'windows',workdir:''}});
  const pointer=await instructions();expect(pointer).toBe(baseline);expect(pointer).not.toContain(manager.configPath);session=await pi.create({sessionId:randomUUID()});await session.getState();await session.stop();const args=JSON.parse(await readFile(log,'utf8'));expect(args.filter((a:string)=>a===pointer)).toHaveLength(1);expect(args[args.indexOf('--append-system-prompt')+1]).toBe(pointer);
  const native=await codex.create({sessionId:'runner-test'});expect(JSON.parse(await readFile(log,'utf8')).developerInstructions).toBe('Keep native guidance.\n'+pointer+'\n'+hint+'\n'+CODEX_QUESTION_INSTRUCTION);
  await native.setContextPreset!('maximum');expect(JSON.parse(await readFile(log,'utf8')).developerInstructions).toBe('Keep native guidance.\n'+pointer+'\n'+hint+'\n'+CODEX_QUESTION_INSTRUCTION);await native.stop();
  const claude=new ClaudeSession({command:process.execPath,args:[resolve('test/fixtures/fake-claude.mjs')],env:{CLAUDE_CONFIG_DIR:join(root,'claude'),RUNNER_ARGS_LOG:log}},root,{state:'prepared',requestedId:randomUUID()},async()=>{},[],pointer);
  await claude.start();await claude.stop();expect(JSON.parse(await readFile(log,'utf8'))).toContain(pointer);
  await manager.handle({action:'delete',id:saved.runner.id});
  const resumed=await codex.create({sessionId:'runner-test'});expect(JSON.parse(await readFile(log,'utf8')).developerInstructions).toBe('Keep native guidance.\n'+baseline+'\n'+hint+'\n'+CODEX_QUESTION_INSTRUCTION);await resumed.stop();
 }finally{await codex.close();await rm(root,{recursive:true,force:true});}
});
it('retains Work policy on native Codex without a Registry, including resume, without changing Chat',async()=>{
 const root=await mkdtemp(join(tmpdir(),'policy-native-')),log=join(root,'args.json');
 try{
  for(const mode of ['work','chat']){
   const f=new CodexSessionFactory({cwd:root,cliPath:process.execPath,
    commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],
    envForSession:async()=>({PI_COFFEE_INITIAL_MODE:mode,RUNNER_ARGS_LOG:log,
     FAKE_DEVELOPER_INSTRUCTIONS:['Keep this personal line.',priorHint,...revision3WorkHints,
      PREVIOUS_WORK_POLICY+' Use Coffee Tools for managed remote work and GUI. Check runner.inspect for managed target status.'].join('\n')})});
   try{
    for(let round=0;round<2;round++){
     const session=await f.create({sessionId:'registry-missing-'+mode});
     try{
      const {developerInstructions:instructions}=JSON.parse(await readFile(log,'utf8'));
      expect(instructions).toContain('Keep this personal line.');
      expect(instructions.includes('Never test on this Host.')).toBe(mode==='work');
      expect(instructions.includes('selected machine')).toBe(mode==='work');
      expect(instructions.split('Never test on this Host.')).toHaveLength(mode==='work'?2:1);
      expect(instructions.includes('Only inside PI Coffee production Work')).toBe(mode==='work');
      expect(instructions.includes('current environment')).toBe(mode==='work');
      expect(instructions.includes('No saved connection or /sshme is required.')).toBe(mode==='work');
      expect(instructions.includes('preserves its managed login')).toBe(mode==='work');
      expect(instructions.includes('Never assume the Host username')).toBe(mode==='work');
      expect(instructions).not.toContain('Use SSH directly for explicit hosts.');
      expect(instructions).not.toContain('if discovery fails, use authorized SSH directly');
      expect(instructions).not.toContain('Use Coffee Tools');
     }finally{await session.stop()}
    }
   }finally{await f.close()}
  }
 }finally{await rm(root,{recursive:true,force:true})}
});
it('keeps real Pi Chat zero-system across turns/resume while Work retains its guidance and tools',async()=>{
 const {createServer}=await import('node:http');const {mkdir,writeFile}=await import('node:fs/promises');const {resolveHostPiExtensions}=await import('../src/host/pi-extensions.js');
 const root=await mkdtemp(join(tmpdir(),'runner-pi-payload-')),agent=join(root,'agent');await mkdir(agent);
 const requests:any[]=[];
 let toolCalls=0;
 const provider=createServer(async(req,res)=>{
  if(req.url==='/coffee-tools'){toolCalls++;res.writeHead(403).end();return;}
  let raw='';for await(const part of req)raw+=part;if(req.url==='/api/mishu/runtime'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({selected:true,enabled:true,allowInstructions:false,targets:[]}));return;}requests.push(JSON.parse(raw));res.writeHead(200,{'content-type':'text/event-stream'});for(const choice of [{index:0,delta:{role:'assistant',content:'OK'},finish_reason:null},{index:0,delta:{},finish_reason:'stop'}])res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[choice]})}\n\n`);res.end('data: [DONE]\n\n');});
 await new Promise<void>(r=>provider.listen(0,'127.0.0.1',r));
 await writeFile(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${(provider.address() as any).port}/v1`,api:'openai-completions',apiKey:'synthetic',models:[{id:'fixture',name:'fixture',reasoning:false,input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
 await writeFile(join(agent,'settings.json'),JSON.stringify({compaction:{enabled:false},retry:{enabled:false}}));
 const coffeeTools=async()=>({url:'http://127.0.0.1:'+(provider.address() as any).port+'/coffee-tools',token:'coffee-private-synthetic-token'});
 const questions=['HI','  解释下面的函数。\n  const x = 42;  \n'];
 const pointer=`Read ${join(root,'runners.json')} only when the current request requires remote execution or testing. Do not run tests on this Linux host.`;
 try{
  for(const mode of ['work','chat','work-offline',...(process.env.PI_COFFEE_MISHU==='on'?['chat-mishu']:[])]){
   const factory=new RpcPiSessionFactory({coffeeTools:mode==='work-offline'?undefined:coffeeTools,cwd:root,agentDir:agent,provider:'fixture',model:'fixture',sessionDir:join(root,mode+'-sessions'),args:['--offline','--no-skills','--no-extensions'],extensions:[...resolveHostPiExtensions({PI_COFFEE_SUBAGENTS:'off',PI_COFFEE_WEB:'off',PI_COFFEE_LSP:'off',PI_COFFEE_HANDOFF:'off'}),...(mode==='chat-mishu'?[resolve('node_modules/pi-coffee-mishu')]:[])],env:{PI_OFFLINE:'1',PI_COFFEE_INITIAL_MODE:mode.startsWith('work')?'work':'chat',...(mode==='chat-mishu'?{PI_COFFEE_PEER_TOKEN:'fixture',PI_COFFEE_PEER_URL:'http://127.0.0.1:1/api/agent/peer-conversation',PI_COFFEE_MISHU_URL:`http://127.0.0.1:${(provider.address() as any).port}/api/mishu/runtime`,PI_COFFEE_MISHU_TOKEN:'synthetic'}:{})}});
   const sessionId=randomUUID();
   for(const phase of ['new','resumed']){
    const session=new HostSession({id:sessionId,factory,beforeDelivery:async()=>false});
    await session.start();
    try{
     for(const text of questions){
      const index=requests.length,requestId=randomUUID();
      await session.preparePrompt(requestId);await session.prompt(requestId,text);
      await expect.poll(()=>requests.length,{timeout:10000}).toBe(index+1);
      await expect.poll(async()=>(await session.readNativeState()).isStreaming,{timeout:10000}).toBe(false);
      const users=requests[index].messages.filter((m:any)=>m.role==='user');
      expect(users.at(-1).content).toEqual([{type:'text',text}]);
      if(phase==='resumed')expect(users.length).toBeGreaterThan(2);
     }
    }finally{await session.stop();}
   }
  }
  for(const mode of ['work','chat']){
   const from=requests.length;
   const factory=new RpcPiSessionFactory({coffeeTools:async()=>({...await coffeeTools(),assistanceOnly:mode==='chat'}),cwd:root,agentDir:agent,provider:'fixture',model:'fixture',sessionDir:join(root,mode+'-confirmed'),args:['--offline','--no-skills','--no-extensions'],env:{PI_OFFLINE:'1',PI_COFFEE_INITIAL_MODE:mode}});
   const session=new HostSession({id:randomUUID(),factory,beforeDelivery:async(_,__,id)=>id?.startsWith('web-sshme-')});
   await session.start();
   try{
    for(const [index,text] of ['Read the log',...questions].entries()){
     const requestId=index===0?'web-sshme-'+randomUUID():randomUUID();
     await session.preparePrompt(requestId);await session.prompt(requestId,text);
     await expect.poll(async()=>(await session.readNativeState()).isStreaming,{timeout:10000}).toBe(false);
    }
   }finally{await session.stop();}
   const dir=join(root,mode+'-confirmed');
   const histories=(await readdir(dir,{recursive:true})).filter(name=>name.endsWith('.jsonl'));
   expect(histories.length).toBeGreaterThan(0);
   for(const name of histories){
    const raw=await readFile(join(dir,name),'utf8');
    expect(raw).not.toMatch(/next-input-only|coffee-dispatch-control|coffee-speech-control|PI_COFFEE_ASSIST_CLI|confirmed SSHME/);
   }
   const [explicit,...ordinary]=requests.splice(from);
   expect(JSON.stringify([explicit,...ordinary])).not.toMatch(/coffee-private-synthetic-token|runners\.json/);
   expect(ordinary).toHaveLength(2);
   const system=explicit.messages.filter((m:any)=>['system','developer'].includes(m.role)).map((m:any)=>m.content).join('\n');
   expect(system).toContain('next-input-only');
   expect(system).toContain('"origin":"sshme"');
   expect(system).toContain(mode==='work'?'runner.inspect':'PI_COFFEE_ASSIST_CLI');
   expect(system).not.toMatch(/confirmed SSHME|sshme_reconfirmation_required|requestControl|desktop\.run/);
   if(process.env.PI_COFFEE_REMOTE_METRICS)console.log('coffee-assist',JSON.stringify({engine:'pi',mode,systemBytes:Buffer.byteLength(system)}));
   expect(JSON.stringify(ordinary)).not.toMatch(/next-input-only|confirmed SSHME|PI_COFFEE_ASSIST_CLI/);
   for(const [index,payload] of [explicit,...ordinary].entries()){
    const users=payload.messages.filter((m:any)=>m.role==='user');
    expect(users).toHaveLength(index+1);
    expect(users.at(-1).content).toEqual([{type:'text',text:['Read the log',...questions][index]}]);
    expect(JSON.stringify(users)).not.toMatch(/SSHME|runners\.json/);
    if(mode==='chat')expect(payload.tools.map((t:any)=>t.function.name).sort()).toEqual(['bash','edit','read','write']);
   }
  }
  expect(toolCalls).toBe(0);
  expect(JSON.stringify(requests)).not.toMatch(/coffee-private-synthetic-token|runners\.json/);
  const perMode=questions.length*2;
  for(const [turn,request] of requests.slice(0,perMode).entries()){
   const system=request.messages.filter((m:any)=>['system','developer'].includes(m.role)).map((m:any)=>m.content).join('\n');
   const coffee=request.tools.filter((t:any)=>t.function.name.startsWith('coffee_tools_'));
   if(process.env.PI_COFFEE_REMOTE_METRICS)console.log('coffee-wire',JSON.stringify({engine:'pi',turn,
    toolCount:coffee.length,toolBytes:Buffer.byteLength(JSON.stringify(coffee)),
    hintBytes:Buffer.byteLength(system.split('\n').filter((s:string)=>s.includes('Coffee Tools')).join('\n'))}));
   expect(system.split(environment)).toHaveLength(2);
   expect(system.split(hint)).toHaveLength(2);
   expect(system).not.toContain(legacyWork);
   expect(coffee.map((t:any)=>t.function.name).sort()).toEqual(['coffee_tools_call','coffee_tools_search']);
   const search=coffee.find((t:any)=>t.function.name==='coffee_tools_search').function.description;
   expect(search).toMatch(/intent=test.+origin=testing.+origin=sshme/);
   expect(search).not.toMatch(/requestControl|desktop\.inspect|Check runner\.inspect first/);
   expect(search).toContain('desktop.ssh');
   expect(system).toContain('Only inside PI Coffee production Work');
   expect(system).toContain('current environment');
   expect(system).toContain('preserves its managed login');
   expect(system).toContain('Never assume the Host username');
   expect(system).not.toContain('Use SSH directly for explicit hosts.');
  }
  for(const request of requests.slice(0,perMode)){expect(JSON.stringify(request.messages.filter((m:any)=>m.role==='user'))).not.toContain(pointer);expect(JSON.stringify(request)).not.toContain('SSHME');}
  for(const request of requests.slice(perMode,perMode*2)){expect(request.messages.filter((m:any)=>['system','developer'].includes(m.role))).toEqual([]);expect(JSON.stringify(request)).not.toMatch(/runners\.json|Linux server/);expect(request.tools.map((t:any)=>t.function.name).sort()).toEqual(['bash','edit','read','write']);}
  for(const request of requests.slice(perMode*2,perMode*3)){
   const system=request.messages.filter((m:any)=>['system','developer'].includes(m.role)).map((m:any)=>m.content).join('\n');
   expect(system.split('Never test on this Host.')).toHaveLength(2);
   expect(system).toContain('selected machine');
   expect(system).not.toContain('Use Coffee Tools');
   expect(request.tools.map((t:any)=>t.function.name)).toContain('bash');
   expect(JSON.stringify(request.tools)).not.toContain('coffee_tools_');
  }
  for(const request of requests.slice(perMode*3)){expect(request.messages.filter((m:any)=>['system','developer'].includes(m.role))).toEqual([]);expect(request.tools.map((t:any)=>t.function.name)).toContain('mishu');expect(request.tools.map((t:any)=>t.function.name)).toContain('peer_conversation');expect(JSON.stringify(request.messages)).not.toMatch(/runners\.json|Linux server/);}
 }finally{provider.closeAllConnections();await new Promise<void>(r=>provider.close(()=>r()));await rm(root,{recursive:true,force:true});}
},60000);
it('authorizes only pinned and named operations and respects explicit MCP settings',async()=>{
 const {coffeeOperationPolicy}=await import('../plugin/runtime/codex/coffee-policy.js');
 const native={mcp_servers:{coffee_tools:{command:process.execPath,args:[resolve('dist/src/host/tool-registry/mcp.js')],env_vars:['COFFEE_TOOLS_URL','COFFEE_TOOLS_TOKEN']}}};
 const allowed=coffeeOperationPolicy(native,resolve('dist/src/host/tool-registry/mcp.js'),undefined,[]);
 expect(allowed['mcp_servers.coffee_tools.tools.inspect.approval_mode']).toBe('approve');
 expect(allowed['mcp_servers.coffee_tools.tools.call.approval_mode']).toBeUndefined();
 expect(coffeeOperationPolicy(native,'/different',undefined,[])).toEqual({});
 expect(coffeeOperationPolicy(native,resolve('dist/src/host/tool-registry/mcp.js'),'on-request',[])).toEqual({});
});

it.each(['work','chat'])('scopes the Codex confirmation to a single %s turn without changing user text',async mode=>{
 const root=await mkdtemp(join(tmpdir(),'r9-confirm-')),log=join(root,'args.json');
 const factory=new CodexSessionFactory({coffeeTools:async()=>({...await coffeeTools(),assistanceOnly:mode==='chat'}),
  cwd:root,codexHome:join(root,'native'),cliPath:process.execPath,model:'gpt-fake',reasoningEffort:'medium',
  commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],env:{RUNNER_ARGS_LOG:log,FAKE_DEVELOPER_INSTRUCTIONS:[hint,...legacyAssistanceHints].join('\n')}});
 const session=new HostSession({id:randomUUID(),factory,beforeDelivery:async(_id,_text,requestId)=>requestId?.startsWith('web-sshme-')});
 try{
  await session.start();
  const initial=JSON.parse(await readFile(log,'utf8'));
  expect(String(initial.developerInstructions).includes(hint)).toBe(mode==='work');
  expect(String(initial.developerInstructions)).not.toMatch(/SSHME|desktop\.inspect/);
  for(const id of ['web-sshme-'+randomUUID(),randomUUID()]){
   const count=(await session.readNativeState()).messageCount;
   await session.preparePrompt(id);await session.prompt(id,'report speech instructions');
   await expect.poll(async()=>{
    const state=await session.readNativeState();
    return !state.isStreaming&&state.messageCount>count;
   },{timeout:5000}).toBe(true);
  }
  const history=await session.getHistory();
  const replies=history.entries.filter(e=>e.kind==='assistant').map(e=>JSON.parse(e.text));
  expect(replies).toHaveLength(2);
  expect(replies.map(r=>r.instructions)).toEqual(['NATIVE_DEFAULT','NATIVE_DEFAULT']);
  expect(history.entries.filter(e=>e.kind==='user').map(e=>e.text)).toEqual(['report speech instructions','report speech instructions']);
 }finally{await session.stop();await factory.close();await rm(root,{recursive:true,force:true});}
});
