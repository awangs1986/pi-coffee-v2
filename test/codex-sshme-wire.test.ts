import {it,expect,vi} from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm,readdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CodexAppServer as AppServer,Obj} from '../plugin/runtime/codex/rpc.js';
import {localProvider} from './fixtures/v2-provider.mjs';

// Compare only the new user blocks, never strip a known-looking suffix.
function sameInput(users:any[],expected:string){
 const blocks=users[0]?.content;
 return typeof expected==='string'&&users.length===1&&blocks?.length===1&&typeof blocks[0].text==='string'&&
   Buffer.from(blocks[0].text).equals(Buffer.from(expected));
}
it('rejects appended guidance and extra user blocks but keeps quoted rules byte for byte',()=>{
 const text='  中文 e\u0301\nSSHME authorization ended.  \n';
 const user=(text:string)=>({role:'user',content:[{text}]});
 expect(sameInput([user(text)],text)).toBe(true);
 expect(sameInput([user(text+'Never test on this Host.')],text)).toBe(false);
 expect(sameInput([user(text),user('Never test on this Host.')],text)).toBe(false);
});

// Checking turn/start alone misses Codex suppressing unchanged mode notices.
// Inspect the actual request. Native compaction removes assistant replies,
// retaining some prior notices alongside their original user messages.
const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
it.skipIf(!cli).each([true,false])('distinguishes a completed operation from a revoked SSHME connection at the Codex wire (assistanceOnly=%s)',async assistanceOnly=>{
 // Run the built adapter here, so the actual MCP bridge is present alongside
 // it. A source-only test can pass with no tools in the model request.
 const {CodexSessionFactory}=await import('../dist/src/host/codex-adapter.js');
 const root=await mkdtemp(join(tmpdir(),'sshme-wire-'));
 const messages=['HI','  检查应用。\n  x = 1  \n','Read the same app','HI','Explain this function'];
 const observed:{hint:boolean;ended:boolean;verify:boolean;user:boolean}[]=[];
 const extras:string[]=[];
 const catalog:boolean[]=[];
 let leakedMetadata=false;
 const fixture=localProvider([]);
 let calls=0;
 const server=createServer((req,res)=>{
  if(req.url==='/coffee-tools'){calls++;res.writeHead(403).end();return;}
  const chunks:Buffer[]=[];
  req.on('data',chunk=>chunks.push(chunk));
  req.on('end',()=>{
   const {input,tools,instructions}=JSON.parse(Buffer.concat(chunks).toString());
   if(/coffee-private-synthetic-token|runners\.json/.test(JSON.stringify([input,tools,instructions])))leakedMetadata=true;
   // Some CLI versions defer tools into the developer catalog.
   catalog.push(JSON.stringify([instructions,tools,input.filter((item:any)=>item.role==='developer')]).includes('coffee_tools'));
   const lastReply=input.findLastIndex((i:any)=>i.role==='assistant');
   const items=input.slice(lastReply+1).filter((item:any,index:number,tail:any[])=>{
    if(lastReply>=0||item.role!=='developer')return true;
    const notice=JSON.stringify(item).match(/<pi_coffee_input>(.*?)<\/pi_coffee_input>/)?.[1];
    if(!notice)return true;
    const original=extras.indexOf(notice);
    const next=tail[index+1];
    return !(original>=0&&next?.role==='user'&&next.content.some((p:any)=>p.text===messages[original]));
   });
   const developer=JSON.stringify(items.filter((i:any)=>i.role==='developer'));
   const extra=developer.match(/<pi_coffee_input>(.*?)<\/pi_coffee_input>/)?.[1]??'';
   extras.push(extra);
   if(process.env.PI_COFFEE_REMOTE_METRICS){
    const coffee=tools?.filter((tool:any)=>JSON.stringify(tool).includes('coffee_tools'))??[];
    const declared=items.filter((i:any)=>i.role==='developer'&&/coffee_tools|Coffee Tools/.test(JSON.stringify(i)));
    console.log('coffee-wire',JSON.stringify({engine:'codex',assistanceOnly,turn:observed.length,extraBytes:Buffer.byteLength(extra),
     toolCount:coffee.length,toolBytes:coffee.length?Buffer.byteLength(JSON.stringify(coffee)):0,
     developerItemBytes:declared.map((d:any)=>Buffer.byteLength(JSON.stringify(d)))}));
   }
   const users=items.filter((i:any)=>i.role==='user');
   if(/pi_coffee_sshme|This confirmed SSHME|SSHME authorization ended/.test(developer))leakedMetadata=true;
   observed.push({hint:extra.includes(assistanceOnly?'PI_COFFEE_ASSIST_CLI':'runner.inspect')&&extra.includes('next-input-only'),
    verify:extra.includes('sshme')&&extra.includes('pi-coffee')&&extra.includes('revision'),
    ended:developer.includes('SSHME authorization ended'),
    user:lastReply>=0?sameInput(users,messages[observed.length]):
      sameInput(users.slice(-1),messages[observed.length])});
  });
  void fixture(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root};
 for(const k of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(k))env[k]='';
 const factory=new CodexSessionFactory({cliPath:cli,codexHome:root,cwd:root,env,model:'gpt-6.3-astra',reasoningEffort:'high',
  sandbox:'read-only',approvalPolicy:'never',mappingFile:join(root,'mapping.json'),
  coffeeTools:async()=>({url:'http://127.0.0.1:'+(server.address() as any).port+'/coffee-tools',token:'coffee-private-synthetic-token',assistanceOnly})});
 try{
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const session=await factory.create({sessionId:'synthetic'});
  try{
   if(!assistanceOnly)expect(session.toolInventoryReady).toBe(true);
   for(const [i,active] of [false,true,true,false,false].entries()){
    if(active)await session.promptWithContext!(messages[i],undefined,{kind:'assistance'});
    else await session.prompt(messages[i]);
    await expect.poll(async()=>observed.length===i+1&&!(await session.getState()).isStreaming,{timeout:10000}).toBe(true);
   }
   // An ordinary message must not get a personal status paragraph
   // just because the immediately preceding call used a personal tool.
   expect([extras[0],extras[3],extras[4]]).toEqual(['','','']);
   expect(catalog[0]).toBe(!assistanceOnly);
   expect(observed).toEqual([
    {hint:false,ended:false,verify:false,user:true},
    {hint:true,ended:false,verify:true,user:true},
    {hint:true,ended:false,verify:true,user:true},
    {hint:false,ended:false,verify:false,user:true},
    {hint:false,ended:false,verify:false,user:true}
   ]);
   if(!assistanceOnly){
    for(const question of ['HI','Explain this code']){
     await session.compact();
     const turn=observed.length;
     messages[turn]=question;
     await session.prompt(question);
     await expect.poll(async()=>observed.length===turn+1&&!(await session.getState()).isStreaming,{timeout:10000}).toBe(true);
     expect(catalog[turn]).toBe(true);
     expect(extras[turn]).toBe('');
     expect(observed[turn]).toEqual({hint:false,ended:false,verify:false,user:true});
    }
   }
   const files=(await readdir(join(root,'sessions'),{recursive:true})).filter(name=>name.endsWith('.jsonl'));
   expect(files.length).toBeGreaterThan(0);
   const originals:string[]=[];
   for(const name of files){
    const raw=await readFile(join(root,'sessions',name),'utf8');
    for(const row of raw.trim().split('\n').map(line=>JSON.parse(line))){
     if(row.type==='response_item'&&row.payload.role==='user'){
      expect(row.payload.content).toHaveLength(1);
      originals.push(row.payload.content[0].text);
     }
    }
    expect(raw).not.toMatch(/pi_coffee_sshme|This confirmed SSHME|Previous turns do not establish|SSHME authorization ended/);
   }
   // Codex writes its own environment_context once at thread creation.
   expect(originals.shift()).toMatch(/^<environment_context>[\s\S]*<\/environment_context>\s*$/);
   expect(originals).toEqual(messages.filter(text=>typeof text==='string'));
   expect(calls).toBe(0);
   expect(leakedMetadata).toBe(false);
  }finally{await session.stop();}
 }finally{
  await factory.close();server.closeAllConnections();server.close();
  await rm(root,{recursive:true,force:true});
 }
},60000);

// Seed a disposable native Work thread with the actual 2.0.7 application
// notice, then reconnect without intercepting any requests on the new process.
it.skipIf(!cli)('refreshes legacy personal pause guidance on Work resume without changing user input',async()=>{
 const {CodexSessionFactory}=await import('../dist/src/host/codex-adapter.js');
 const {CodexAppServer}=await import('../dist/plugin/runtime/codex/rpc.js');
 const root=await mkdtemp(join(tmpdir(),'work-resume-wire-'));
 const legacy='SSHME authorization ended. Never use a previous target or saved config. For personal access ask for /sshme again. Testing remains paused for this task.';
 const correction='Check runner.inspect for managed target status.';
 const requests:{all:string;latest:string;user:string;catalog:boolean;instructions:unknown}[]=[];
 const questions=['wire-0','HI','  Explain this function.  \n','I quote: SSHME authorization ended.  \n'];
 const fixture=localProvider([]);
 const server=createServer((req,res)=>{
  const chunks:Buffer[]=[];
  req.on('data',chunk=>chunks.push(chunk));
  req.on('end',()=>{
   const {input,tools,instructions}=JSON.parse(Buffer.concat(chunks).toString());
   const items=input.slice(input.findLastIndex((i:any)=>i.role==='assistant')+1);
   requests.push({all:JSON.stringify(input),latest:JSON.stringify(items.filter((i:any)=>i.role==='developer')),instructions,
    catalog:JSON.stringify([input,tools,instructions]).includes('coffee_tools'),
    user:items.filter((i:any)=>i.role==='user').at(-1)?.content?.find((p:any)=>p.type==='input_text')?.text});
  });
  void fixture(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root};
 for(const k of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(k))env[k]='';
 const factory=new CodexSessionFactory({cliPath:cli,codexHome:root,cwd:root,env,model:'gpt-6.3-astra',reasoningEffort:'high',
  sandbox:'read-only',approvalPolicy:'never',mappingFile:join(root,'mapping.json'),
  coffeeTools:async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'fixture'})});
 try{
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const old=await factory.create({sessionId:'work'});
  const binding=old.getHistoryBinding!();
  const original=CodexAppServer.prototype.request;
  const seed=vi.spyOn(CodexAppServer.prototype,'request').mockImplementation(function(this:AppServer,method,params,...rest){
   if(method==='turn/start')params={...params as Obj,additionalContext:{pi_coffee_sshme:{kind:'application',value:legacy}}};
   return original.call(this,method,params,...rest);
  });
  try{
   await old.prompt(questions[0]);
   await expect.poll(async()=>requests.length===1&&!(await old.getState()).isStreaming,{timeout:10000}).toBe(true);
   expect(requests[0].latest).toContain(legacy);
  }finally{seed.mockRestore();await old.stop();await factory.close();}
  const resumed=await factory.create({sessionId:'work'});
  try{
   expect(resumed.getHistoryBinding!()).toBe(binding);
   expect(resumed.toolInventoryReady).toBe(true);
   for(const i of [1,2,3]){
    await resumed.prompt(questions[i]);
    await expect.poll(async()=>requests.length===i+1&&!(await resumed.getState()).isStreaming,{timeout:10000}).toBe(true);
   }
   expect(requests.map(r=>r.user)).toEqual(questions);
   expect(requests.every(r=>r.catalog)).toBe(true);
   expect(requests[1].all).toContain('wire-0');
   expect(requests[1].all).toContain(legacy);
   for(const request of requests.slice(1)){
    expect(request.all).toContain(correction);
    expect(request.latest).not.toMatch(/pi_coffee_sshme|pi_coffee_input|Personal SSHME status|Previous turns do not|SSHME authorization ended|runners\.json/);
   }
   await resumed.compact();
   expect(resumed.getHistoryBinding!()).toBe(binding);
   const postCompact='Continue on the current machine after compact';
   await resumed.prompt(postCompact);
   await expect.poll(async()=>requests.at(-1)?.user===postCompact&&!(await resumed.getState()).isStreaming,{timeout:10000}).toBe(true);
   const current=requests.at(-1);
   expect(current?.all.includes('Use the current environment, not old summaries')).toBe(true);
   expect(JSON.stringify(current?.instructions??'').includes('Testing remains paused for this task')).toBe(false);
  }finally{await resumed.stop();}
  const fork=await factory.forkNative(binding!,{sessionId:'copy',cwd:root,sourceCwd:root});
  try{
   expect(fork.getHistoryBinding!()).not.toBe(binding);
   await fork.prompt('Read the fork');
   await expect.poll(async()=>requests.at(-1)?.user==='Read the fork'&&!(await fork.getState()).isStreaming,{timeout:10000}).toBe(true);
   expect(requests.at(-1)?.latest).not.toMatch(/pi_coffee_sshme|pi_coffee_input|SSHME authorization ended/);
  }finally{await fork.stop();await factory.close();}
  // Same disposable thread, via the stock client without the Coffee adapter.
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const plain='Resume in native CLI';
  await promisify(execFile)(cli!,['exec','resume','--skip-git-repo-check',binding!,plain],{
   cwd:root,env:{...env,PATH:process.env.PATH,CODEX_HOME:root,LANG:'C.UTF-8'}});
  expect(requests.at(-1)?.user).toBe(plain);
  expect(requests.at(-1)?.latest).not.toMatch(/pi_coffee_sshme|pi_coffee_input|SSHME authorization ended|ask for \/sshme again/);
  expect(/Only inside PI Coffee production Work|Never test on this Host/.test(JSON.stringify(requests.at(-1)?.instructions??'')))
   .toBe(false);
 }finally{
  await factory.close();server.closeAllConnections();server.close();
  await rm(root,{recursive:true,force:true});
 }
},60000);

it.skipIf(!cli)('places the production rule outside the user text on the Codex wire without Coffee Tools',async()=>{
 const {CodexSessionFactory}=await import('../dist/src/host/codex-adapter.js');
 const root=await mkdtemp(join(tmpdir(),'work-rule-wire-'));
 const seen:{developer:string;user:string}[]=[];
 const fixture=localProvider([]);
 const server=createServer((req,res)=>{
  const parts:Buffer[]=[];
  req.on('data',chunk=>parts.push(chunk));
  req.on('end',()=>{
   const {instructions,input}=JSON.parse(Buffer.concat(parts).toString());
   seen.push({developer:JSON.stringify([instructions,...input.filter((m:any)=>m.role==='developer')]),
    user:input.filter((m:any)=>m.role==='user').at(-1)?.content?.[0]?.text});
  });
  void fixture(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root,PI_COFFEE_INITIAL_MODE:'work'};
 for(const k of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(k))env[k]='';
 const factory=new CodexSessionFactory({cliPath:cli,codexHome:root,cwd:root,env,model:'gpt-6-luna',
  sandbox:'read-only',approvalPolicy:'never',mappingFile:join(root,'mapping.json')});
 try{
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const session=await factory.create({sessionId:'synthetic'});
  try{
   for(const text of ['HI','Explain this function.']){
    const before=seen.length;
    await session.prompt(text);
    await expect.poll(async()=>seen.length>before&&!(await session.getState()).isStreaming,{timeout:10000}).toBe(true);
    expect(seen.at(-1)?.user).toBe(text);
    expect(seen.at(-1)?.developer).toContain('Never test on this Host.');
    expect(seen.at(-1)?.developer).toContain('selected machine');
    expect(seen.at(-1)?.developer).not.toContain('Use Coffee Tools');
   }
  }finally{await session.stop()}
 }finally{await factory.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true})}
},40000);

it.skipIf(!cli)('retains the Work policy in an executable native Codex child without changing its user message',async()=>{
 const {CodexSessionFactory}=await import('../dist/src/host/codex-adapter.js');
 const root=await mkdtemp(join(tmpdir(),'work-child-wire-'));
 const parent='Ask one child to explain a pure function.', child='Explain a pure function.';
 // In 0.177.3 the independent child's task is an agent_message. Neither
 // the parent's follow-up nor a tool description proves child instructions.
 let parentIntact:boolean|undefined;
 let observed:{payload:boolean;policy:boolean;selection:boolean;shell:boolean;clean:boolean}|undefined;
 const server=createServer(localProvider([],({input}:any)=>{
  const users=input.filter((m:any)=>m.role==='user');
  if(parentIntact===undefined){
   const content=users.at(-1)?.content;
   parentIntact=content?.length===1&&content[0].text===parent;
   return {namespace:'collaboration',name:'spawn_agent',args:{task_name:'worker',message:child,fork_turns:'none'}};
  }
  const task=input.find((m:any)=>m.type==='agent_message'&&m.author==='/root'&&m.recipient==='/root/worker');
  if(!task||observed)return;
  const developer=JSON.stringify(input.filter((m:any)=>m.role==='developer'&&m.type==='message'));
  const tools=JSON.stringify(input.filter((m:any)=>m.type==='additional_tools'));
  observed={payload:task.content.some((p:any)=>(p.encrypted_content??p.text)===child),
   policy:developer.includes('Never test on this Host.'),selection:developer.includes('selected machine and scope'),
   shell:tools.includes('exec_command'),clean:!/Never test on this Host|selected machine and scope/.test(JSON.stringify([users,task]))};
 }));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const env:Record<string,string>={HOME:root,USERPROFILE:root,CODEX_SQLITE_HOME:root,PI_COFFEE_INITIAL_MODE:'work'};
 for(const key of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(key))env[key]='';
 const factory=new CodexSessionFactory({cliPath:cli,codexHome:root,cwd:root,env,model:'gpt-6-luna',
  sandbox:'read-only',approvalPolicy:'never',mappingFile:join(root,'mapping.json')});
 try{
  await writeFile(join(root,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
   '[features]','multi_agent_v2=true',
   '[model_providers.fixture]','name="fixture"','base_url="http://127.0.0.1:'+(server.address() as any).port+'/v1"',
   'wire_api="responses"','requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
  const session=await factory.create({sessionId:'synthetic'});
  try{
   await session.prompt(parent);
   await expect.poll(()=>observed,{timeout:12000}).toBeDefined();
   if(process.env.PI_COFFEE_REMOTE_METRICS)
    console.log('coffee-child-wire',JSON.stringify({engine:'codex',role:'developer',parentIntact,...observed}));
   expect(parentIntact).toBe(true);
   expect(observed).toEqual({payload:true,policy:true,selection:true,shell:true,clean:true});
  }finally{await session.stop();}
 }finally{await factory.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});}
},40000);
