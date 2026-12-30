import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {expect, it} from 'vitest';
import {WebSocket} from 'ws';
import {PiExecutorReplacement} from '../plugin/runtime/pi/pi-executor.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {NativeAgentFactory} from '../src/host/native/factory.js';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {sourceHash} from '../src/host/native/history-source.js';
import {HostServer} from '../src/host/server.js';
import {treeDigest} from '../src/host/restore-files.js';
import {resolveHostPiExtensions} from '../src/host/pi-extensions.js';
import {Workspaces} from '../src/host/workspaces.js';

async function workTask(root:string, store:Workspaces) {
  const exec = promisify(execFile);
  const source = join(root,'source'), remote = join(root,'repo.git');
  await mkdir(source);
  await exec('git',['init','-b','main'],{cwd:source});
  await exec('git',['-c','user.name=Test','-c','user.email=test@localhost','commit','--allow-empty','-m','base'],{cwd:source});
  await exec('git',['clone','--bare',source,remote],{cwd:root});
  const project = await store.registerProject('example',remote);
  return store.createConversation(project.id,undefined,randomUUID(),'pi');
}

async function fixture(kind:'chat'|'work',installed=false,resetEmpty=false,idleTimeoutMs=0) {
  const root = await mkdtemp(join(tmpdir(),'coffee-pi-transfer-'));
  const agentDir = join(root,'agent'), sessionDir = join(root,'sessions');
  const workspaces = new Workspaces(join(root,'work'),{taskRoot:join(root,'tasks')});
  const requests:any[] = [];
  const pending = Promise.withResolvers<void>();
  const provider = createServer(async(req,res)=>{
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    if (requests.length===1) await pending.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const completion = (delta:object, finish_reason:string|null) =>
      'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'selected',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.end(completion({role:'assistant',content:'Synthetic answer '+requests.length},null)+completion({},'stop')+'data: [DONE]\n\n');
  });
  await new Promise<void>(r=>provider.listen(0,'127.0.0.1',r));
  let host:HostServer|undefined, socket:WebSocket|undefined;
  const close = async()=>{
    pending.resolve();
    socket?.terminate();
    await host?.close();
    provider.closeAllConnections();
    await new Promise<void>(r=>provider.close(()=>r()));
    await rm(root,{recursive:true,force:true});
  };
  try {
    await mkdir(agentDir);
    await mkdir(sessionDir);
    const address = provider.address();
    if (!address || typeof address==='string') throw Error('Missing fixture address');
    await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{
      baseUrl:'http://127.0.0.1:'+address.port+'/v1',api:'openai-completions',apiKey:'synthetic',
      models:['default','selected'].map(id=>({id,name:id,reasoning:true,input:['text'],contextWindow:128000,maxTokens:1024}))
    }}}));
    const task = kind==='chat' ? await workspaces.createChatConversation() : await workTask(root,workspaces);
    const nativeId = kind==='chat' ? randomUUID() : task.id;
    if (nativeId!==task.id) await workspaces.commitContextReset(task.id,{id:randomUUID(),expectedNativeId:task.id},nativeId);
    const saved = SessionManager.create(task.cwd,sessionDir,{id:nativeId});
    saved.appendModelChange('fixture','selected');
    saved.appendThinkingLevelChange('high');
    saved.appendMessage({role:'user',content:'Earlier question',timestamp:Date.now()});
    saved.appendMessage({role:'assistant',content:[{type:'text',text:'Earlier answer'}],api:'openai-completions',provider:'fixture',model:'selected',
      usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()});
    if (resetEmpty) {
      saved.resetLeaf();
      saved.appendSessionInfo('Chat');
      saved.appendModelChange('fixture','selected');
      saved.appendThinkingLevelChange('high');
    }
    const file = saved.getSessionFile()!;
    const moduleFile = async(path:string)=>({path,sha256:sourceHash(await readFile(path))});
    const extension = async(version:string)=>{
      const path = join(root,version+'.mjs');
      await writeFile(path,[
        'export default pi=>{',
        installed?'':"pi.registerCommand('coffee-workspace-jobs',{handler:async args=>pi.appendEntry('coffee-workspace-jobs',{nonce:args.trim(),known:true,active:0})});",
        "pi.registerCommand('version-"+version+"',{handler:async()=>{}});",
        "pi.on('before_provider_request',event=>({...event.payload,fixtureVersion:'"+version+"',fixtureCwd:process.cwd()}));",
        '}'
      ].join('\n'));
      return {...await moduleFile(path),commands:installed?['version-'+version]:['coffee-workspace-jobs','version-'+version]};
    };
    const cli = await moduleFile(resolve('node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'));
    const original = await extension('old'), next = await extension('new');
    const packages = [];
    if (installed) {
      const [path] = resolveHostPiExtensions({PI_COFFEE_SUBAGENTS:'off',PI_COFFEE_WEB:'off',PI_COFFEE_LSP:'off',PI_COFFEE_HANDOFF:'off',PI_COFFEE_GOALPLUS:'off',PI_COFFEE_XAI_OAUTH:'off'});
      packages.push({path,sha256:await treeDigest(path),commands:['coffee-workspace-jobs','coffee-context-window','harness']});
    }
    const nativeCustody = new NativeWriterCustody(join(root,'custody'));
    const instructions = async()=> 'Work guidance for the fixture';
    const pi = new RpcPiSessionFactory({
      cwd:task.cwd,agentDir,sessionDir,provider:'fixture',model:'default',cliPath:cli.path,
      args:['--offline','--no-extensions','--no-skills','--no-tools','--no-context-files'],
      extensions:[...packages.map(entry=>entry.path),original.path],nativeCustody,instructions,envForSession:id=>workspaces.runtimeEnvironment(id)
    });
    const factory = new NativeAgentFactory({pi,workspaces,commandCustody:nativeCustody});
    host = new HostServer({port:0,token:'fixture',factory,workspaces,idleTimeoutMs});
    await host.start();
    socket = new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
    const frames:any[] = [];
    socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
    await once(socket,'open');
    const send = (frame:object)=>socket!.send(JSON.stringify({v:1,...frame}));
    send({type:'open',sessionId:task.id});
    await expect.poll(()=>frames.find(f=>['history','error'].includes(f.type)),{timeout:15000}).toMatchObject({type:'history'});
    const target = {engine:'pi' as const,taskId:task.id,expectedNativeId:nativeId,expectedOwnerEpoch:frames.find(f=>f.type==='opened').ownerEpoch};
    const options = {
      workspaces,taskId:task.id,agentDir,sessionDir,cli,nativeCustody,version:'new',extensions:[...packages,next],
      policy:{instructions,env:{PI_OFFLINE:'1'}},
      writers:async()=> (await nativeCustody.state()).state,
    };
    const waitForTurn = async(n:number)=>{
      await expect.poll(async()=> (await workspaces.lookup(task.id))?.lastRunStatus,{timeout:10000}).toBe('settled');
      await expect.poll(()=>SessionManager.open(file).buildSessionContext().messages.filter(m=>m.role==='assistant').length).toBe(n+1);
    };
    const detach=async()=>{
      const closed=once(socket!,'close');socket!.close();await closed;
      await expect.poll(async()=>{
       const response=await fetch('http://127.0.0.1:'+host!.address().port+'/api/conversations/'+task.id+'/execution',
        {headers:{authorization:'Bearer fixture'}});
       await response.body?.cancel();
       return response.status;
      },{timeout:15000}).toBe(404);
      // Registry retirement begins before its supervisor has answered.
      await expect.poll(async()=>(await nativeCustody.state()).state,{timeout:15000}).toBe('quiescent');
    };
    const reopen=async(restart=false)=>{
      socket?.terminate();
      if(restart){
        await host!.close();
        host=new HostServer({port:0,token:'fixture',workspaces,factory:new NativeAgentFactory({pi,workspaces,commandCustody:nativeCustody})});
        await host.start();
      }
      socket=new WebSocket('ws://127.0.0.1:'+host!.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
      frames.length=0;
      socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
      await once(socket,'open');
      send({type:'open',sessionId:task.id});
      await expect.poll(()=>frames.some(row=>['history','error'].includes(row.type)),{timeout:15000}).toBe(true);
      return frames.find(row=>['history','error'].includes(row.type));
    };
    return {get host(){return host!;},root,target,options,requests,pending,send,frames,file,task,original,waitForTurn,close,detach,reopen};
  } catch(error) { await close(); throw error; }
}

it('admits a new Pi task on the selected release while the original turn is still running',async()=>{
 const f=await fixture('work');
 let next:WebSocket|undefined;
 try{
  const release={engine:'pi' as const,version:'2.0.8',cli:f.options.cli,extensions:f.options.extensions};
  f.send({type:'prompt',requestId:'one',text:'Existing work'});
  await expect.poll(()=>f.requests.length,{timeout:10000}).toBe(1);
  await expect(f.host.prepareExecutorAdmission('other',release)).rejects.toThrow();
  const install=await f.host.prepareExecutorAdmission(undefined,release);
  install();
  const fresh=await f.options.workspaces.createChatConversation(randomUUID(),'pi');
  next=new WebSocket('ws://127.0.0.1:'+f.host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
  const events:any[]=[];next.on('message',raw=>events.push(JSON.parse(String(raw))));
  await once(next,'open');
  next.send(JSON.stringify({v:1,type:'open',sessionId:fresh.id}));
  await expect.poll(()=>events.some(e=>e.type==='history'),{timeout:15000}).toBe(true);
  expect(await f.host.executorActivity(undefined,release)).toMatchObject({admitting:true,current:1,previous:1,busy:1});
  expect(f.requests).toHaveLength(1);
  next.send(JSON.stringify({v:1,type:'prompt',requestId:'two',text:'Another task'}));
  await expect.poll(()=>f.requests.length,{timeout:10000}).toBe(2);
  expect(f.requests.map(row=>row.fixtureVersion)).toEqual(['old','new']);
  expect(await f.host.executorIdentity(undefined,f.task.id)).toMatchObject(f.target);
  f.pending.resolve();await f.waitForTurn(1);
 }finally{next?.terminate();await f.close();}
},60000);

it.each(['chat','work'] as const)('finishes the old Pi %s turn and switches the same native binding without replay',async kind=>{
  const f = await fixture(kind);
  try {
    const replacement = new PiExecutorReplacement(f.options);
    f.send({type:'prompt',requestId:'first',text:'Finish this first'});
    await expect.poll(()=>f.requests.length,{timeout:10000}).toBe(1);
    expect(f.requests[0]).toMatchObject({model:'selected',fixtureVersion:'old',fixtureCwd:f.task.cwd});
    expect(await f.host.handoffTask(f.target,replacement)).toMatchObject({status:'blocked'});
    f.pending.resolve();
    await f.waitForTurn(1);
    const result = await f.host.handoffTask(f.target,replacement);
    expect(result).toMatchObject({status:'switched',version:'new'});
    expect(result.ownerEpoch).not.toBe(f.target.expectedOwnerEpoch);
    const observed = await fetch('http://127.0.0.1:'+f.host.address().port+'/api/conversations/'+f.task.id+'/execution',
      {headers:{authorization:'Bearer fixture'}});
    expect(await observed.json()).toMatchObject({nativeId:f.target.expectedNativeId,version:'new',state:'connected',ownerEpoch:result.ownerEpoch});
    expect(f.requests).toHaveLength(1);
    f.send({type:'get_models',requestId:'models'});
    await expect.poll(()=>f.frames.find(r=>r.requestId==='models')).toMatchObject({current:{id:'selected'},thinkingLevel:'high'});
    f.send({type:'prompt',requestId:'second',text:'Continue in this task'});
    await expect.poll(()=>f.requests.length,{timeout:10000}).toBe(2);
    await f.waitForTurn(2);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]).toMatchObject({model:'selected',fixtureVersion:'new',fixtureCwd:f.task.cwd});
    const messages = f.requests[1].messages;
    const users = messages.filter((m:any)=>m.role==='user');
    expect(users.map((m:any)=>typeof m.content==='string'?m.content:m.content.map((block:any)=>block.text).join('')))
      .toEqual(['Earlier question','Finish this first','Continue in this task']);
    expect(JSON.stringify(messages)).toContain('Synthetic answer 1');
    const guidance = messages.filter((m:any)=>['system','developer'].includes(m.role));
    if (kind==='chat') expect(guidance).toEqual([]);
    else expect(JSON.stringify(guidance)).toContain('Work guidance for the fixture');
    expect((await SessionManager.listAll(f.options.sessionDir)).map(row=>row.id)).toEqual([f.target.expectedNativeId]);
    const back = new PiExecutorReplacement({...f.options,version:'old',extensions:[f.original]});
    const reversed = await f.host.handoffTask({...f.target,expectedOwnerEpoch:result.ownerEpoch!},back);
    expect(reversed).toMatchObject({status:'switched',version:'old'});
    expect(await readdir(f.options.nativeCustody.root)).toHaveLength(3);
    expect(f.requests).toHaveLength(2);
  } finally { await f.close(); }
},60000);

it('keeps the original owner on scope, policy, digest and duplicate binding rejection',async()=>{
  const f = await fixture('chat');
  try {
    const options = f.options;
    const wrong = [
      {...options,user:'another'},
      {...options,taskId:'other'},
      {...options,policy:{allowedModels:['fixture/default']}},
      {...options,cli:{...options.cli,sha256:'0'.repeat(64)}},
    ];
    for (const spec of wrong) {
      expect(await f.host.handoffTask(f.target,new PiExecutorReplacement(spec))).toMatchObject({status:'blocked'});
    }
    await writeFile(join(options.sessionDir,'duplicate.jsonl'),await readFile(f.file));
    expect(await f.host.handoffTask(f.target,new PiExecutorReplacement(options))).toMatchObject({status:'blocked'});
    expect(await readdir(options.nativeCustody.root)).toHaveLength(1);
    f.pending.resolve();
    f.send({type:'prompt',requestId:'original',text:'Still here'});
    await f.waitForTurn(1);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].fixtureVersion).toBe('old');
  } finally { await f.close(); }
},45000);

it('refuses to launch the replacement on unknown writer evidence',async()=>{
  const f = await fixture('chat');
  try {
    const replacement = new PiExecutorReplacement({...f.options,writers:async()=> 'unknown'});
    expect(await f.host.handoffTask(f.target,replacement)).toMatchObject({status:'unknown'});
    expect(await readdir(f.options.nativeCustody.root)).toHaveLength(1);
    expect(f.requests).toHaveLength(0);
  } finally { await f.close(); }
},45000);

it.each(['unchanged','written','unknown'] as const)('closes a mismatched Pi candidate and checks both writers before fallback (%s)',async reason=>{
  const f = await fixture('chat');
  try {
    const options = f.options;
    const fallback = new PiExecutorReplacement({...options,version:'old',extensions:[f.original]});
    const candidate = options.extensions[0];
    if (reason==='written') {
      const modified = (await readFile(candidate.path,'utf8')).replace('export default pi=>{',
        "export default pi=>{pi.on('session_start',()=>pi.appendEntry('candidate-write',{test:true}));");
      await writeFile(candidate.path,modified);
      candidate.sha256 = sourceHash(modified);
    }
    const observed:string[] = [];
    const replacement = new PiExecutorReplacement({...options,fallback,
      extensions:[{...candidate,commands:['coffee-workspace-jobs','missing-command']}],
      writers:async(_ctx,phase)=>{
        const writers = await options.writers();
        if (phase==='candidate') observed.push(writers);
        return phase==='candidate'&&reason==='unknown' ? 'unknown' : writers;
      },
    });
    const result = await f.host.handoffTask(f.target,replacement);
    expect(observed[0]).toBe('quiescent');
    expect(await readdir(options.nativeCustody.root)).toHaveLength(reason==='unchanged'?3:2);
    expect(f.requests).toHaveLength(0);
    const dir = join(options.workspaces.root,'.coffee','executor-handoffs');
    const [name] = await readdir(dir);
    const record = JSON.parse(await readFile(join(dir,name),'utf8'));
    if (reason!=='unchanged') {
      expect(result.status).toBe('unknown');
      expect(record.phase).toBe('releasing');
      if (reason==='written') expect(await readFile(f.file,'utf8')).toContain('candidate-write');
      return;
    }
    expect(result).toMatchObject({status:'rolled_back',version:'old'});
    expect(result.ownerEpoch).not.toBe(f.target.expectedOwnerEpoch);
    expect(record).toMatchObject({phase:'rolled_back',version:'old',candidateVersion:'new',ownerEpoch:result.ownerEpoch});
    expect(await f.host.handoffTask(f.target)).toMatchObject({status:'blocked'});
    f.pending.resolve();
    f.send({type:'prompt',requestId:'after',text:'Continue after rollback'});
    await f.waitForTurn(1);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({model:'selected',fixtureVersion:'old',fixtureCwd:f.task.cwd});
    expect(JSON.stringify(f.requests[0].messages)).toContain('Earlier answer');
    expect((await SessionManager.listAll(options.sessionDir)).map(row=>row.id)).toEqual([f.target.expectedNativeId]);
  } finally { await f.close(); }
},60000);

it('retains the context setting provided by the installed Harness package',async()=>{
  const f = await fixture('chat',true);
  try {
    f.send({type:'set_context',preset:'maximum',requestId:'large'});
    await expect.poll(()=>f.frames.find(row=>row.requestId==='large' && row.type==='ack'),{timeout:5000}).toBeDefined();
    const replacement = new PiExecutorReplacement(f.options);
    expect(await f.host.handoffTask(f.target,replacement)).toMatchObject({status:'switched',version:'new'});
    f.send({type:'get_models',requestId:'after'});
    await expect.poll(()=>f.frames.find(row=>row.requestId==='after')).toMatchObject({
      current:{id:'selected'},thinkingLevel:'high',context:{preset:'maximum'},
    });
    expect(f.requests).toHaveLength(0);
  } finally { await f.close(); }
},60000);

it('resumes a cleared branch without injecting its prior messages',async()=>{
  const f = await fixture('chat',false,true);
  try {
    expect(await f.host.handoffTask(f.target,new PiExecutorReplacement(f.options))).toMatchObject({status:'switched'});
    expect(f.requests).toHaveLength(0);
    f.pending.resolve();
    f.send({type:'prompt',requestId:'first',text:'After reset'});
    await expect.poll(()=>f.requests.length,{timeout:10000}).toBe(1);
    expect(f.requests[0]).toMatchObject({model:'selected',fixtureVersion:'new'});
    expect(f.requests[0].messages.map((message:{role:string})=>message.role)).toEqual(['user']);
    expect(JSON.stringify(f.requests[0].messages)).toContain('After reset');
    expect(JSON.stringify(f.requests[0].messages)).not.toContain('Earlier');
    // Pi can persist structured system metadata while sending zero system
    // messages to the provider. Wait for the actual user and assistant turn.
    await expect.poll(()=>{
      const messages=SessionManager.open(f.file).buildSessionContext().messages
        .filter(message=>message.role==='user'||message.role==='assistant');
      return {roles:messages.map(message=>message.role),content:JSON.stringify(messages)};
    }).toEqual({roles:['user','assistant'],content:expect.stringContaining('Synthetic answer 1')});
    const history=SessionManager.open(f.file).buildSessionContext().messages;
    expect(JSON.stringify(history)).not.toContain('Earlier');
  } finally { await f.close(); }
},45000);

it('probes Pi handoff readiness without appending a workspace job receipt or asking the model',async()=>{
 const f=await fixture('chat');
 try{
  const before=await readFile(f.file);
  for(let i=0;i<2;i++)expect(await f.host.handoffTask(f.target)).toMatchObject({status:'blocked'});
  expect(await readFile(f.file)).toEqual(before);
  expect(f.requests).toEqual([]);
  expect(await f.host.handoffTask(f.target,new PiExecutorReplacement(f.options))).toMatchObject({status:'switched'});
 }finally{await f.close();}
},45000);

it('allows the trusted owner to look up only a live task without waking a cold task',async()=>{
 const f=await fixture('chat');
 try{
  await f.options.workspaces.createChatConversation('cold','pi');
  expect(await f.host.executorIdentity(undefined,'cold')).toBeUndefined();
  expect(await f.host.executorIdentity('foreign',f.task.id)).toBeUndefined();
  expect(await f.host.executorIdentity(undefined,f.task.id)).toEqual(f.target);
  expect(await readdir(f.options.nativeCustody.root)).toHaveLength(1);
  expect(f.requests).toHaveLength(0);
 }finally{await f.close();}
},45000);

it('constructs a scoped Pi upgrade with real writer custody and reopens the pinned executor after idle',async()=>{
 const f=await fixture('chat',false,false,200);
 try{
  const release={engine:'pi' as const,version:'pinned-pi',cli:f.options.cli,extensions:f.options.extensions};
  await expect(f.host.drainRelease({...f.target,user:'foreign'},release)).rejects.toThrow();
  await expect(f.host.drainRelease({...f.target,expectedOwnerEpoch:'old'},release)).rejects.toThrow();
  await expect(f.host.drainRelease(f.target,{...release,writers:async()=>'quiescent'} as any)).rejects.toThrow();
  const drain=await f.host.drainRelease(f.target,release,{intervalMs:35});
  await expect.poll(()=>drain.observe(),{timeout:15000}).toMatchObject({status:'retired',version:'pinned-pi'});
  f.pending.resolve();
  f.send({type:'prompt',requestId:'first',text:'Before idle'});
  await f.waitForTurn(1);
  expect(f.requests.map(r=>r.fixtureVersion)).toEqual(['new']);
  await f.detach();
  expect((await f.reopen()).type).toBe('history');
  const live=await fetch('http://127.0.0.1:'+f.host.address().port+'/api/conversations/'+f.task.id+'/execution',
   {headers:{authorization:'Bearer fixture'}});
  expect(await live.json()).toMatchObject({nativeId:f.target.expectedNativeId,version:'pinned-pi',state:'connected'});
  f.send({type:'prompt',requestId:'after',text:'After idle'});
  await f.waitForTurn(2);
  expect(f.requests.map(r=>r.fixtureVersion)).toEqual(['new','new']);
  expect(JSON.stringify(f.requests[1].messages)).toContain('Before idle');
  await f.detach();
  await writeFile(release.extensions[0].path,'throw Error("changed")');
  expect((await f.reopen()).type).toBe('error');
  expect((await f.reopen(true)).type).toBe('error');
  expect(f.requests).toHaveLength(2);
 }finally{await f.close();}
},60000);

it('accepts a resident operator drain and only reauthorizes its exact Pi artifact after a cold restart',async()=>{
 const f=await fixture('chat',false,false,200);
 const {executorOperator}=await import('../scripts/lib/executor-operator.mjs');
 const {claimReleaseOwner}=await import('../scripts/lib/rolling-owner.mjs');
 const lease=await claimReleaseOwner(f.root);
 try{
  const release={engine:'pi' as const,version:'2.0.5',cli:f.options.cli,extensions:f.options.extensions};
  const active={status:'active',generation:1,combination:'a'.repeat(64),commit:'b'.repeat(40)};
  const operator=()=>executorOperator({root:f.root,host:f.host,assertHeld:()=>lease.assertHeld(),
   control:{status:async()=>active,lock:async(fn:Function)=>fn(lease)},
   resolve:async()=>({...active,release})});
  const run=operator();
  const account={user:null,taskId:f.task.id};
  const {owner}=await run({action:'executor-identity',...account});
  const input={action:'drain-executor',...account,owner,operationId:'pin-task',plan:'verified',profile:'pi205',expectedGeneration:1};
  await expect(run({...input,cli:release.cli})).rejects.toThrow();
  await run(input);
  await expect.poll(()=>run({action:'executor-result',operationId:input.operationId}),{timeout:15000})
   .toMatchObject({status:'retired',version:release.version});
  await f.detach();
  expect((await f.reopen(true)).type).toBe('error');
  const before=await readdir(f.options.nativeCustody.root);
  await expect(f.host.restoreExecutorRelease(undefined,'other',release)).rejects.toThrow();
  await expect(f.host.restoreExecutorRelease(undefined,f.task.id,{...release,version:'older'})).rejects.toThrow();
  await expect(f.host.restoreExecutorRelease(undefined,f.task.id,{...release,extensions:[f.original]})).rejects.toThrow();
  const restore={action:'restore-executor',...account,plan:'verified',profile:'pi205',expectedGeneration:1};
  expect(await operator()(restore)).toEqual({status:'restored',engine:'pi',version:release.version});
  await expect(operator()(restore)).rejects.toThrow();
  expect(await readdir(f.options.nativeCustody.root)).toEqual(before);
  expect(await f.host.executorIdentity(undefined,f.task.id)).toBeUndefined();
  expect((await f.reopen()).type).toBe('history');
  f.pending.resolve();
  f.send({type:'prompt',requestId:'after-restart',text:'After restart'});
  await f.waitForTurn(1);
  expect(f.requests.map(r=>r.fixtureVersion)).toEqual(['new']);
 }finally{lease.release();await f.close();}
},60000);

it.each(['unresolved','lost receipt','writer','custody replacement'] as const)('keeps an authorized cold Pi release fenced on %s evidence',async fault=>{
 const f=await fixture('chat',false,false,200);
 try{
  const release={engine:'pi' as const,version:'2.0.5',cli:f.options.cli,extensions:f.options.extensions};
  const drain=await f.host.drainRelease(f.target,release,{intervalMs:25});
  await expect.poll(()=>drain.observe().status,{timeout:15000}).toBe('retired');
  await f.detach();
  const dir=join(f.options.workspaces.root,'.coffee','executor-handoffs');
  const [record]=await readdir(dir);
  if(fault==='unresolved'){
   const id=randomUUID();
   await writeFile(join(dir,id+'.json'),JSON.stringify({id,schema:1,phase:'releasing',taskId:f.task.id}),{mode:0o600});
  }else if(fault==='lost receipt'){
   const {rename}=await import('node:fs/promises');
   await rename(join(dir,record),join(f.root,'missing.json'));
  }else if(fault==='custody replacement'){
   const {rename,cp}=await import('node:fs/promises');
   const custody=f.options.nativeCustody,prior=join(f.root,'prior-custody');
   await rename(custody.root,prior);
   await cp(prior,custody.root,{recursive:true});
   expect((await custody.state()).state).toBe('quiescent');
  }else{
   await f.options.nativeCustody.prepare({executable:process.execPath,args:['-e','']});
  }
  expect((await f.reopen(true)).type).toBe('error');
  const before=await readdir(f.options.nativeCustody.root);
  await expect(f.host.restoreExecutorRelease(undefined,f.task.id,release)).rejects.toThrow();
  expect((await f.reopen()).type).toBe('error');
  expect(await readdir(f.options.nativeCustody.root)).toEqual(before);
  expect(f.requests).toHaveLength(0);
 }finally{await f.close();}
},60000);

it('returns the resident operator to the original Pi release and restores only that route after restart',async()=>{
 const f=await fixture('chat',false,false,200);
 const {executorOperator}=await import('../scripts/lib/executor-operator.mjs');
 const {claimReleaseOwner}=await import('../scripts/lib/rolling-owner.mjs');
 const lease=await claimReleaseOwner(f.root);
 try{
  const release={engine:'pi' as const,version:'2.0.5',cli:f.options.cli,
   extensions:[{...f.options.extensions[0],commands:['coffee-workspace-jobs','missing-command']}]};
  const previous={...release,version:'2.0.4',extensions:[f.original]};
  const active={status:'active',generation:1,combination:'a'.repeat(64),commit:'b'.repeat(40)};
  const counterpart='c'.repeat(40);
  const operator=()=>executorOperator({root:f.root,host:f.host,assertHeld:()=>lease.assertHeld(),
   control:{status:async()=>active,lock:async(fn:Function)=>fn(lease)},
   resolve:async(_plan:string,profile:string)=>profile==='pi205'?{...active,release,counterpart}:
    {...active,release:previous,commit:counterpart,counterpart:active.commit}});
  const run=operator(),account={user:null,taskId:f.task.id};
  const {owner}=await run({action:'executor-identity',...account});
  const input={action:'drain-executor',...account,owner,operationId:'rollback',plan:'verified',
   profile:'pi205',fallback:'pi204',expectedGeneration:1};
  await run(input);
  const result={action:'executor-result',operationId:input.operationId};
  await expect.poll(async()=> (await run(result)).status,{timeout:15000}).not.toBe('draining');
  expect(await run(result)).toMatchObject({status:'rolled_back',version:'2.0.4',candidateVersion:'2.0.5'});
  expect((await run({action:'executor-identity',...account})).owner).not.toBe(owner);
  expect(await readdir(f.options.nativeCustody.root)).toHaveLength(3);
  expect(f.requests).toHaveLength(0);
  await f.detach();
  expect(await f.reopen()).toMatchObject({type:'history'});
  const live=await fetch('http://127.0.0.1:'+f.host.address().port+'/api/conversations/'+f.task.id+'/execution',
   {headers:{authorization:'Bearer fixture'}});
  expect(await live.json()).toMatchObject({nativeId:f.target.expectedNativeId,version:'2.0.4',state:'connected'});
  await f.detach();
  expect((await f.reopen(true)).type).toBe('error');
  const restore={action:'restore-executor',...account,plan:'verified',profile:'pi205',expectedGeneration:1};
  await expect(operator()(restore)).rejects.toThrow();
  expect(await operator()({...restore,profile:'pi204'})).toEqual({status:'restored',engine:'pi',version:'2.0.4'});
  expect(await f.reopen()).toMatchObject({type:'history'});
  f.pending.resolve();
  f.send({type:'prompt',requestId:'after-rollback',text:'Continue here'});
  await f.waitForTurn(1);
  expect(f.requests.map(row=>row.fixtureVersion)).toEqual(['old']);
  expect(JSON.stringify(f.requests[0].messages)).toContain('Earlier answer');
 }finally{lease.release();await f.close();}
},60000);

it.each(['unrelated','replaced','commands','native-write','workspace-write'] as const)(
 'withholds a resident Pi fallback on %s evidence',async fault=>{
 const f=await fixture('chat');
 try{
  const extension=f.options.extensions[0];
  const fallback={engine:'pi' as const,version:'previous',cli:f.options.cli,
   extensions:[fault==='unrelated'?extension:f.original]};
  if(fault==='commands')f.original.commands.push('unknown-command');
  if(fault==='replaced'){
   const modified=(await readFile(f.original.path,'utf8'))+'\n// changed';
   await writeFile(f.original.path,modified);
   f.original.sha256=sourceHash(modified);
  }
  const changed=fault==='native-write'||fault==='workspace-write';
  if(changed){
   const write=fault==='native-write'?"pi.appendEntry('candidate-write',{changed:true})":
    "require('node:fs').writeFileSync('candidate-write','changed')";
   const script="import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);\n"+
    (await readFile(extension.path,'utf8')).replace('export default pi=>{',
     "export default pi=>{pi.on('session_start',()=>"+write+");");
   await writeFile(extension.path,script);
   extension.sha256=sourceHash(script);
  }
  const candidate={...fallback,version:'candidate',extensions:[{...extension,commands:['coffee-workspace-jobs','missing']}]};
  const drain=await f.host.drainRelease(f.target,candidate,{fallback,intervalMs:30});
  await expect.poll(()=>drain.observe().status,{timeout:15000}).not.toBe('draining');
  expect(drain.observe().status).toBe(changed?'unknown':'blocked');
  expect(await readdir(f.options.nativeCustody.root)).toHaveLength(changed?2:1);
  expect(f.requests).toHaveLength(0);
  if(changed){
   if(fault==='workspace-write')expect(await readFile(join(f.task.cwd,'candidate-write'),'utf8')).toBe('changed');
   else expect(await readFile(f.file,'utf8')).toContain('candidate-write');
   expect(await f.host.executorIdentity(undefined,f.task.id)).toBeUndefined();
  }else expect(await f.host.executorIdentity(undefined,f.task.id)).toEqual(f.target);
 }finally{await f.close();}
},45000);
