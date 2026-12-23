// V1 and V2 are independently built. Only disposable account trees are shared.
// Run from V2 with a pristine V1 build directory as argument.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {cp,mkdir,mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {WebSocket} from 'ws';
import {until} from '../test/fixtures/v2-work.mjs';
import {localProvider} from '../test/fixtures/v2-provider.mjs';

const v1=resolve(process.argv[2]),v2=process.cwd();
assert.notEqual(v1,v2);
const codex=join(process.env.PI_COFFEE_TEST_CODEX_ROOT,'node_modules','.bin','codex');
const root=await mkdtemp(join(tmpdir(),'cutover-')),data=join(root,'accounts');
const users=['alice','bob'],calls=[],records=new Map(),address='127.0.0.1';
const provider=createServer(localProvider(calls));
provider.listen(0,address);
await once(provider,'listening');
const origin='http://'+address+':'+provider.address().port;
const digest=buffer=>createHash('sha256').update(buffer).digest('hex');

async function stage(repo,phase){
 const load=name=>import(pathToFileURL(join(repo,'dist/src/host',name+'.js')).href);
 const {HostServer}=await load('server'),{TransferServer}=await load('transfer');
 const {Workspaces}=await load('workspaces'),{QueueStore}=await load('queue-store');
 const {RpcPiSessionFactory}=await load('pi-adapter'),{CodexSessionFactory}=await load('codex-adapter');
 const {NativeAgentFactory}=await load(repo===v1?'native/factory':'native/agent-factory');
 const agentIds=['pi','codex'];
 if(repo===v2)await (await load('agent-registry')).discoverAgents(agentIds);
 const accounts=new Map(),sockets=[];
 for(const user of users){
   const workdir=join(data,user),agentDir=join(workdir,'pi-config'),sessionDir=join(workdir,'pi-sessions'),home=join(workdir,'codex');
   const models=['fixture-small','fixture-large'].map(id=>({id,name:id,input:['text'],reasoning:false,contextWindow:16000,maxTokens:1024}));
   if(phase==='seed'){
     for(const dir of [home,agentDir,sessionDir])await mkdir(dir,{recursive:true,mode:0o700});
     await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{
       baseUrl:origin+'/v1',api:'openai-completions',apiKey:'fixture',models}}}));
     await writeFile(join(home,'config.toml'),`model="gpt-6.2-sol"
model_provider="fixture"
check_for_update_on_startup=false
[model_providers.fixture]
name="fixture"
base_url="${origin}/v1"
wire_api="responses"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
`);
   }
   const workspaces=new Workspaces(join(workdir,'projects'),{taskRoot:join(workdir,'tasks')});
   const pi=new RpcPiSessionFactory({cwd:workdir,agentDir,sessionDir,provider:'fixture',providerOnly:'fixture',
     allowedModels:models.map(m=>'fixture/'+m.id),model:'fixture-small',args:['--offline','--no-extensions'],
     cwdForSession:id=>workspaces.cwd(id),envForSession:id=>workspaces.runtimeEnvironment(id)});
   const env={HOME:home,CODEX_HOME:home,CODEX_SQLITE_HOME:home};
   const options={cliPath:codex,codexHome:home,env,sandbox:'read-only',approvalPolicy:'never',model:'gpt-6.2-sol',reasoningEffort:'medium'};
   const factory=new NativeAgentFactory({workspaces,pi,agentIds,codex:{command:codex,env},
     legacyCodex:new CodexSessionFactory({...options,cwd:workdir,mappingFile:join(home,'catalog.json')}),
     codexSessionOptions:id=>({...options,mappingFile:join(home,id+'.json'),allowEmptyRecovery:()=>workspaces.canRecoverEmptyCodex(id)})});
   accounts.set(user,{workdir,workspaces,factory});
 }
 const transfer=new TransferServer({host:address,port:0,advertiseHost:address,workdir:data});
 await transfer.start();
 const token=randomUUID();
 const host=new HostServer({host:address,port:0,token,requireUser:true,transfer,
   factory:accounts.get(users[0]).factory,scopeForUser:user=>accounts.get(user)});
 try{
  await host.start();
  for(const user of users){
   const {workspaces}=accounts.get(user);
   const base=address+':'+host.address().port;
   const headers={authorization:'Bearer '+token,'x-pi-coffee-user':user,'x-pi-coffee-actor':user};
   const api=async(path,body,expected=200)=>{
     const res=await fetch('http://'+base+'/api/'+path,{headers:{...headers,'content-type':'application/json'},
       ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
     const result=await res.json();
     assert.equal(res.status,expected,path+' '+(result.error||''));
     return result;
   };
   async function open(id){
     const ws=new WebSocket('ws://'+base+'/host',{headers}),frames=[];
     sockets.push(ws);
     ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
     await once(ws,'open');
     const send=value=>ws.send(JSON.stringify({v:1,...value}));
     const next=(check,start=0)=>until(()=>{
       const frame=frames.slice(start).find(f=>f.type==='error'||check(f));
       if(frame?.type==='error')throw Error(frame.message);
       return frame;
     },Boolean,phase+' '+id);
     send({type:'open',sessionId:id,nativeProtocol:1});
     const opened=await next(f=>f.type==='opened');
     const history=await next(f=>f.type==='history');
     return {send,next,frames,opened,history,ws};
   }
   let project;
   if(phase==='seed')project=await workspaces.registerProject('sample',join(root,'source'));
   for(const engine of agentIds){
    const kind=(user==='alice')===(engine==='pi')?'chat':'work';
    const id=engine+'-shared',key=user+'/'+id;
    const model=engine==='pi'?{provider:'fixture',id:'fixture-large'}:{provider:'codex',id:'gpt-6.3-astra'};
    const previous=records.get(key);
    if(phase==='seed'){
      const task=kind==='chat'?await workspaces.createChatConversation(id,engine):await workspaces.createConversation(project.id,'main',id,engine);
      await writeFile(join(task.taskRoot,'attachments','note.txt'),key);
    }
    const before=calls.length;
    const {ws,send,next,frames,opened,history}=await open(id);
    assert.equal(opened.engine,engine);
    const task=await workspaces.lookup(id);
    assert.equal(task.workspaceKind,kind==='chat'?'chat':'project');
    const grant=await api('workspace',{action:'files',id});
    const params=new URLSearchParams({scope:grant.scope,token:grant.token,fileId:'../attachments/note.txt'});
    const download=await fetch('http://'+address+':'+transfer.address().port+'/api/localsend/v2/download?'+params);
    assert.equal(download.status,200);
    assert.equal(digest(Buffer.from(await download.arrayBuffer())),digest(key));
    if(previous){
      assert.equal(task.nativeBinding?.id??id,previous.binding);
      const expected=[key+' seed',...phase==='v2-again'?[key+' append']:[]];
      assert.deepEqual(history.entries.filter(e=>e.kind==='user').map(e=>e.text),expected);
      assert.equal(history.entries.filter(e=>e.kind==='assistant').length,expected.length);
    }else{
      send({type:'set_model',requestId:'choose-'+id,...model});
      await next(f=>f.type==='ack'&&f.requestId==='choose-'+id);
    }
    const start=frames.length;
    send({type:'get_models'});
    const catalog=await next(f=>f.type==='models',start);
    assert.equal(catalog.current.id,model.id,phase+' '+key+' saved model');
    assert.equal(calls.length,before,'opening history must be passive');
    if(phase==='seed'||phase==='append'){
      const requestId=phase+'-'+id;
      send({type:'prompt',requestId,text:key+' '+phase});
      await next(f=>f.type==='ack'&&f.requestId===requestId);
      await until(()=>api('conversations/'+id+'/commands?requestId='+requestId),
        value=>value.commands?.[0]?.state==='settled','receipt '+key);
      assert.equal(calls.length,before+1);
      assert.equal(calls.at(-1).model,model.id);
      const bound=await workspaces.lookup(id);
      if(!previous)records.set(key,{binding:bound.nativeBinding?.id??id});
      else assert.equal(bound.nativeBinding?.id??id,previous.binding);
    }
    ws.terminate();
    if(kind==='work'&&engine==='codex'){
      const record=records.get(key);
      if(phase==='seed'){
        record.fork=randomUUID();
        await api('workspace',{action:'fork',id,targetId:record.fork,mode:'native',acceptDrift:true},202);
        const operation=await until(()=>api('workspace',{action:'preparation_get',operationId:record.fork}),
          op=>['failed','completed','uncertain'].includes(op.status),'native fork');
        assert.equal(operation.status,'completed',operation.error);
        record.forkBinding=(await workspaces.lookup(record.fork)).nativeBinding.id;
        assert.notEqual(record.binding,record.forkBinding);
      }
      const n=calls.length;
      const child=await open(record.fork);
      assert.equal((await workspaces.lookup(record.fork)).nativeBinding.id,record.forkBinding);
      assert.deepEqual(child.history.entries.filter(e=>e.kind==='user').map(e=>e.text),[key+' seed']);
      assert.equal(calls.length,n);
      child.ws.terminate();
      console.log(phase,'native fork history preserved');
    }
    console.log(phase,key,kind,'binding, history, model, file and request count OK');
   }
   const paused='paused-input';
   if(phase==='seed'){
     await workspaces.createChatConversation(paused,'pi');
     const queue=new QueueStore(join(workspaces.root,'.coffee','input-queues'));
     await queue.write(paused,[{id:'pending',revision:1,status:'sending',text:user+' uncertain input',imageCount:0}]);
   }else{
     const before=calls.length;
     const {next,ws}=await open(paused);
     const queue=await next(f=>f.type==='queue_state'&&f.items.length);
     assert.equal(queue.items[0].text,user+' uncertain input');
     assert.equal(queue.items[0].status,'failed');
     assert.equal(calls.length,before);
     ws.terminate();
   }
  }
 }finally{
  for(const ws of sockets)ws.terminate();
  await host.close();
  await transfer.close();
 }
}

try{
 const {execFile}=await import('node:child_process');
 const {promisify}=await import('node:util');
 const cwd=join(root,'source');
 await mkdir(cwd);
 await writeFile(join(cwd,'sample.txt'),'fixture');
 for(const args of [['init','-b','main'],['add','.'],['commit','-m','main']])
   await promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd});
 await stage(v1,'seed');
 await cp(data,join(root,'pre-cut'),{recursive:true,verbatimSymlinks:true});
 await stage(v2,'append');
 await rename(data,join(root,'post-cut'));
 await cp(join(root,'pre-cut'),data,{recursive:true,verbatimSymlinks:true});
 await stage(v1,'rollback');
 await rename(data,join(root,'rollback-used'));
 await rename(join(root,'post-cut'),data);
 await stage(v2,'v2-again');
 assert.equal(calls.length,8);
 console.log('two scopes, Chat and Work, V1 -> V2 -> frozen rollback -> V2 post-cut copy, 8 explicit requests');
}finally{
 provider.closeAllConnections();
 provider.close();
 await rm(root,{recursive:true,force:true,maxRetries:3});
}
