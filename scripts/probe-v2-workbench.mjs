// Run from the root of a built, isolated V2 checkout.
// This fixture serves the application; browser control is separate.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {createServer as createLink,connect} from 'node:net';
import {once} from 'node:events';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {WebSocket} from 'ws';

const root=await mkdtemp(join(tmpdir(),'coffee-v2-34-'));
const compiled=path=>import(pathToFileURL(resolve('dist',path+'.js')).href);
const run=promisify(execFile);
const loopback='127.0.0.1';
const users=['alice','bob'];
const sessionIds=['history-sample','side-sample'];
const accounts=new Map();
const calls=[];
const servers=[];
const sockets=[];
let host,web,transfer,base;
// Only the fixture's own loopback traffic crosses this link. No OS network changes.
const peers=new Set();
let gapUntil=0,clockOffset=0;
const link=createLink(client=>{
  if(Date.now()<gapUntil){client.destroy();return;}
  const upstream=connect(web.address().port,loopback);
  for(const [socket,other] of [[client,upstream],[upstream,client]]){
    peers.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>{peers.delete(socket);other.destroy();});
  }
  client.pipe(upstream).pipe(client);
});
function cutLink(){
  for(const peer of peers)peer.destroy();
}

function json(res,value,status=200){
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify(value));
}
async function listen(handler){
  const server=createServer(handler);
  servers.push(server);
  await new Promise((ready,reject)=>{
    server.once('error',reject);
    server.listen(0,loopback,ready);
  });
  return 'http://'+loopback+':'+server.address().port;
}
import {localProvider} from '../test/fixtures/v2-provider.mjs';
const provider=localProvider(calls);

try{
  const [, , mode]=process.argv;
  const codex=join(process.env.PI_COFFEE_TEST_CODEX_ROOT??'','node_modules','.bin','codex');
  assert.ok(process.env.PI_COFFEE_TEST_CODEX_ROOT,'An isolated Codex CLI is required');
  const {HostServer}=await compiled('src/host/server');
  const {WebServer}=await compiled('src/web/server');
  const {GiteaAuth}=await compiled('src/web/auth');
  const {Workspaces}=await compiled('src/host/workspaces');
  const {TransferServer}=await compiled('src/host/transfer');
  const {NativeAgentFactory}=await compiled('src/host/native/agent-factory');
  const {RpcPiSessionFactory}=await compiled('src/host/pi-adapter');
  const {CodexSessionFactory}=await compiled('plugin/runtime/codex/codex-adapter');
  const {releaseAgentIds}=await compiled('plugin/agents/builtins');
  const {discoverAgents}=await compiled('src/host/agent-registry');
  await discoverAgents(releaseAgentIds);
  const modelOrigin=await listen(provider);
  const project=join(root,'sample-project');
  await mkdir(project);
  await writeFile(join(project,'fixture.txt'),'Only synthetic V2 browser test data.\n');
  for(const args of [['init','-b','main'],['add','.'],['commit','-m','Synthetic browser fixture']]){
    await run('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:project});
  }
  for(const user of users){
    const userRoot=join(root,user);
    const agentDir=join(userRoot,'pi-config'),sessionDir=join(userRoot,'pi-sessions'),codexHome=join(userRoot,'codex-config');
    await Promise.all([agentDir,sessionDir,codexHome].map(dir=>mkdir(dir,{recursive:true,mode:0o700})));
    const models=['fixture-small','fixture-large'].map(id=>({id,name:id,input:['text'],reasoning:false,contextWindow:16000,maxTokens:1024}));
    await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{
      baseUrl:modelOrigin+'/v1',api:'openai-completions',apiKey:'fixture',models
    }}}));
    await writeFile(join(codexHome,'config.toml'),`model = "gpt-6.2-sol"
model_provider = "fixture"
check_for_update_on_startup = false
[model_providers.fixture]
name = "fixture"
base_url = "${modelOrigin}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`);
    const workspaces=new Workspaces(join(userRoot,'projects'),{taskRoot:join(userRoot,'tasks'),
      // The real menu requires a configured forge. All registered repositories
      // here are local disposable copies and no forge mutation is needed.
      ...(mode==='--check-browser'?{forge:{listRepositories:async()=>[],createPullRequest:async()=>{throw Error('Unexpected publish');}}}:{})});
    await workspaces.registerProject('v2-34-sample-work',project);
    for(const id of sessionIds){
      const task=await workspaces.createChatConversation(id,'pi');
      const session=SessionManager.create(task.cwd,sessionDir);
      const count=id==='history-sample'?85:1;
      for(let n=1;n<=count;n++)session.appendMessage({role:'user',timestamp:Date.now(),
        content:`V2-34 ${user.toUpperCase()} ${id} ${n}. `+'Synthetic scroll fixture. '.repeat(8)});
      await workspaces.setNativeBinding(id,{state:'bound',id:session.getSessionId()});
    }
    const pi=new RpcPiSessionFactory({cwd:userRoot,agentDir,sessionDir,provider:'fixture',providerOnly:'fixture',
      allowedModels:models.map(model=>'fixture/'+model.id),model:'fixture-small',
      args:['--offline','--no-extensions'],cwdForSession:id=>workspaces.cwd(id),envForSession:id=>workspaces.runtimeEnvironment(id)});
    const codexEnv={HOME:codexHome,CODEX_HOME:codexHome,CODEX_SQLITE_HOME:codexHome};
    const options={cliPath:codex,codexHome,env:codexEnv,sandbox:'read-only',approvalPolicy:'never',
      model:'gpt-6.2-sol',reasoningEffort:'medium'};
    const factory=new NativeAgentFactory({agentIds:releaseAgentIds,workspaces,pi,codex:{command:codex,env:codexEnv},
      legacyCodex:new CodexSessionFactory({...options,cwd:userRoot,mappingFile:join(codexHome,'catalog.json')}),
      codexSessionOptions:id=>({...options,mappingFile:join(codexHome,id+'.json'),
        allowEmptyRecovery:()=>workspaces.canRecoverEmptyCodex(id)})});
    accounts.set(user,{workspaces,factory,workdir:userRoot});
  }
  transfer=new TransferServer({host:loopback,port:0,advertiseHost:loopback,workdir:root});
  await transfer.start();
  host=new HostServer({host:loopback,port:0,token:'fixture',requireUser:true,transfer,factory:accounts.get('alice').factory,
    scopeForUser:user=>accounts.get(user)});
  await host.start();
  const forge=await listen((req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname==='/login/oauth/authorize'){
      const state=url.searchParams.get('state');
      if(!state||url.searchParams.get('redirect_uri')!==base+'/auth/callback'){
        json(res,{error:'Unknown fixture login request'},400);
        return;
      }
      const links=users.map(user=>{
        const callback=base+'/auth/callback?'+new URLSearchParams({state,code:user});
        return '<p><a href="'+callback+'">Sign in as '+user+'</a></p>';
      });
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
      res.end('<title>V2-34 test accounts</title><h1>V2-34 test accounts</h1>'+links.join(''));
    }else if(url.pathname==='/fixture/calls')json(res,calls);
    else if(url.pathname==='/fixture/network'){
      if(req.method!=='POST'||req.headers.origin||req.headers['x-fixture-control']!=='V2-34'){
        json(res,{},403);return;
      }
      const action=url.searchParams.get('action');
      if(action==='offline')gapUntil=Date.now()+(mode==='--check-network'?1200:8500);
      else if(action==='expire')clockOffset+=8*24*60*60*1000;
      else {json(res,{},400);return;}
      cutLink();
      json(res,{action,offlineUntil:gapUntil});
    }
    else json(res,{},404);
  });
  const auth=new GiteaAuth({giteaUrl:forge,clientId:'fixture',clientSecret:'fixture',allowedUsers:users,
    cookieName:'coffee_v2_34_fixture',now:()=>Date.now()+clockOffset,
    fetch:async(url,options)=>{
      const token=String(url).endsWith('/login/oauth/access_token')
        ? JSON.parse(String(options.body)).code
        : new Headers(options.headers).get('authorization')?.split(' ').at(-1);
      if(!users.includes(token))return Response.json({}, {status:401});
      return String(url).endsWith('/login/oauth/access_token')
        ? Response.json({access_token:token,token_type:'bearer'})
        : Response.json({id:users.indexOf(token)+1,login:token});
    }});
  web=new WebServer({host:loopback,port:0,agentIds:releaseAgentIds,auth,hostToken:'fixture',
    hostUrl:'ws://'+loopback+':'+host.address().port+'/host'});
  await web.start();
  link.listen(0,loopback);
  await once(link,'listening');
  base='http://'+loopback+':'+link.address().port;
  console.log('V2-34 Web '+base);
  console.log('V2-34 provider evidence '+forge+'/fixture/calls');
  if(mode==='--check-browser'){
    const {browserCutover}=await import('../test/fixtures/v2-browser-cutover.mjs');
    await browserCutover({base,calls,users,mode:process.argv[3]??'control'});
  }else if(['--check','--check-network','--check-menu','--check-recovery'].includes(mode)){
    const recoveryCases=[];
    const {firstInput,open,prepare,until}=await import(pathToFileURL(resolve('test/fixtures/v2-work.mjs')).href);
    assert.equal((await fetch(base+'/api/workspace')).status,401);
    async function signIn(user){
      const login=await fetch(base+'/auth/login',{redirect:'manual'});
      const target=new URL(login.headers.get('location'));
      const authorize=await fetch(target);
      assert.equal(authorize.status,200);
      const state=target.searchParams.get('state');
      const callback=await fetch(base+'/auth/callback?'+new URLSearchParams({state,code:user}),{
        redirect:'manual',headers:{cookie:login.headers.get('set-cookie').split(';')[0]},
      });
      assert.equal(callback.status,303);
      return {cookie:callback.headers.get('set-cookie').split(';')[0]};
    }
    async function control(action){
      const result=await fetch(forge+'/fixture/network?action='+action,{
        method:'POST',headers:{'x-fixture-control':'V2-34'}});
      assert.equal(result.status,200);
      const data=await result.json();
      assert.equal(data.action,action);
      return data;
    }
    for(const user of users){
      const headers=await signIn(user);
      const get=async path=>{
        const started=Date.now();
        const response=await fetch(base+path,{headers});
        if(!response.ok&&path.includes('/commands?')){
          const reason=(await response.clone().json().catch(()=>({})))?.error;
          const known=['sync_unavailable','Host route authorization unavailable','Login required'];
          console.error('command lookup',JSON.stringify({status:response.status,elapsedMs:Date.now()-started,
            reason:known.includes(reason)?reason:'other'}));
        }
        assert.equal(response.status,200,path);
        return response.json();
      };
      assert.equal((await get('/auth/me')).user,user);
      assert.deepEqual((await get('/api/engines/directory')).engines.map(row=>row.id),releaseAgentIds);
      assert.equal((await get('/api/engines/pi')).engine.available,true);
      assert.equal((await get('/api/engines/codex')).engine.available,true);
      const workspace=await get('/api/workspace');
      assert.equal(workspace.conversations.length,2);
      assert.equal(workspace.projects.length,1);
      const page=await until(()=>get('/api/conversations/history-sample/page'),
        value=>value.sourceFreshness==='current'&&value.olderCursor,'fixture history for '+user);
      assert.ok(page.entries.some(entry=>entry.text.includes(user.toUpperCase())));
      assert.ok(page.olderCursor);
      const history=[...page.entries];
      for(let older=page.olderCursor;older;){
        assert.ok(history.length<85,'older history cursor must advance');
        const chunk=await get('/api/conversations/history-sample/page?cursor='+encodeURIComponent(older));
        assert.ok(chunk.entries.length>0);
        history.unshift(...chunk.entries);
        older=chunk.olderCursor;
      }
      assert.equal(history.length,85);
      assert.ok(history.every((entry,i)=>entry.text.startsWith('V2-34 '+user.toUpperCase()+' history-sample '+(i+1)+'. ')));
      console.log(user,'85 entries in original order, own markers only');
      const ctx={
        root,base,sockets,headers:{...headers,origin:base},
        async api(path,body,status=200){
          const response=await fetch(base+'/api/'+path,{headers:{...headers,origin:base,'content-type':'application/json'},
            ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
          assert.equal(response.status,status,path);
          return response.json();
        },
      };
      const engine=user==='alice'?'pi':'codex';
      const model=engine==='pi'?{provider:'fixture',id:'fixture-large'}:{provider:'codex',id:'gpt-6.3-astra'};
      const previousCalls=calls.length;
      assert.equal((await get('/api/engines/'+engine)).engine.modelCatalog,true);
      const menu=new WebSocket(base.replace('http:','ws:')+'/ws',{headers:ctx.headers});
      sockets.push(menu);
      const frames=[];
      menu.on('message',data=>frames.push(JSON.parse(String(data))));
      await once(menu,'open');
      const requestId='menu-'+engine;
      menu.send(JSON.stringify({v:1,type:'get_model_catalog',engine,requestId}));
      const catalog=await until(()=>frames.find(f=>f.requestId===requestId&&['model_catalog','error'].includes(f.type)),Boolean,'pre-Work catalog');
      assert.equal(catalog.type,'model_catalog',catalog.message);
      assert.equal(catalog.engine,engine);
      assert.ok(catalog.models.some(m=>m.provider===model.provider&&m.id===model.id),'requested nondefault model missing for '+engine);
      assert.ok(catalog.current?.id);
      assert.notEqual(catalog.current.id,model.id);
      assert.equal(calls.length,previousCalls);
      assert.equal((await get('/api/workspace')).conversations.length,2);
      console.log(engine,'pre-Work menu',catalog.current.id,'alternative',model.id,'no new task or model request');
      menu.terminate();
      if(mode==='--check-menu')continue;
      const prepared=await prepare(ctx,engine,'v2-34-'+engine+'-control');
      if(mode==='--check-network'){
        const id=prepared.id;
        const session=await open(ctx,id);
        session.send({type:'set_model',requestId:'choose',...model});
        await session.next(f=>f.type==='ack'&&f.requestId==='choose');
        session.send({type:'get_models'});
        await session.next(f=>f.type==='models'&&f.current?.id===model.id);
        const requestId='slow-'+id;
        const text='Synthetic V2-34-SLOW '+engine;
        const receipt=()=>get('/api/conversations/'+id+'/commands?requestId='+requestId);
        const before=calls.length;
        session.send({type:'prompt',requestId,text});
        await session.next(f=>f.requestId===requestId&&f.type==='ack');
        const started=await until(receipt,r=>r.commands.length===1&&calls.length>before,'provider started');
        assert.notEqual(started.commands[0].state,'settled');
        assert.equal(calls[before].model,model.id);
        const closed=once(session.socket,'close');
        const outage=await control('offline');
        await closed;
        await assert.rejects(fetch(base+'/auth/me',{headers}),/fetch failed/);
        await delay(Math.max(0,outage.offlineUntil-Date.now())+100);
        assert.equal((await get('/auth/me')).user,user);
        const side=await open(ctx,'side-sample');
        const sidePage=()=>get('/api/conversations/side-sample/page');
        const initial=await until(sidePage,p=>p.sourceFreshness==='current'&&p.entries.length,'side history');
        assert.equal(initial.entries.length,1);
        assert.ok(initial.entries[0].text.startsWith('V2-34 '+user.toUpperCase()+' side-sample 1.'));
        assert.notEqual((await receipt()).commands[0].state,'settled');
        const end=await until(receipt,r=>r.commands[0]?.state==='settled','completion while detached');
        assert.equal(end.bindingEpoch,started.bindingEpoch);
        assert.equal(end.commands.length,1);
        assert.deepEqual((await sidePage()).entries,initial.entries);
        assert.ok(!JSON.stringify(side.frames).includes(calls[before].id));
        side.socket.terminate();
        const resumed=await open(ctx,id);
        resumed.send({type:'get_models'});
        await resumed.next(f=>f.type==='models'&&f.current?.id===model.id);
        const pageUrl='/api/conversations/'+id+'/page';
        const final=await until(()=>get(pageUrl),p=>p.entries.some(e=>e.kind==='assistant'&&e.text.includes(calls[before].id)),'original reply');
        assert.deepEqual(final.entries.filter(e=>e.kind==='user').map(e=>e.text),[text]);
        assert.equal(final.bindingEpoch,started.bindingEpoch);
        const revoked=once(resumed.socket,'close');
        await control('expire');
        await revoked;
        for(const path of ['/auth/me',pageUrl]){
          assert.equal((await fetch(base+path,{headers})).status,401);
        }
        Object.assign(headers,await signIn(user));
        assert.equal((await get('/auth/me')).user,user);
        assert.deepEqual((await get(pageUrl)).entries,final.entries);
        assert.equal(calls.length,before+1);
        console.log(engine,'one request, real socket cut, B unchanged during A reply, A restored, expired login 401, fresh login matched');
        continue;
      }
      const result=await firstInput(ctx,prepared.id,model,'Synthetic Work check for '+engine);
      assert.ok(result.page.entries.some(entry=>entry.kind==='assistant'&&entry.text.includes('V2-34')));
      assert.equal(calls.at(-1)?.model,model.id);
      if(mode==='--check-recovery'){
        const task=await accounts.get(user).workspaces.lookup(prepared.id);
        assert.ok(task.nativeBinding.id);
        const latest=await until(()=>get('/api/conversations/'+task.id+'/page'),
          p=>p.sourceFreshness==='current'&&p.entries.some(e=>e.kind==='assistant'&&e.text.includes(calls.at(-1).id)),'settled baseline');
        recoveryCases.push({user,engine,id:task.id,binding:task.nativeBinding.id,epoch:latest.bindingEpoch,
          entries:latest.entries.map(({id,kind,text})=>({id,kind,text}))});
      }
    }
    assert.equal(calls.length,mode==='--check-menu'?0:2);
    console.log('V2-34 backend smoke',mode,'two scoped logins, same-ID history, total provider calls',calls.length);
    if(mode==='--check-recovery'){
      for(const socket of sockets)socket.terminate();
      cutLink();
      await new Promise(done=>link.close(done));
      await web.close();web=undefined;
      await host.close();host=undefined;
      await transfer.close();transfer=undefined;
      const {recover}=await import('./v2-release-recovery.mjs');
      await recover(root,recoveryCases,calls);
    }
  }else{
    // Keep the fixture bounded. This handler never launches or controls a browser.
    await new Promise(done=>{
      const stop=setTimeout(done,15*60*1000);
      const exit=()=>{clearTimeout(stop);done();};
      process.once('SIGINT',exit);
      process.once('SIGTERM',exit);
    });
  }
}finally{
  for(const socket of sockets)socket.terminate();
  cutLink();
  if(link.listening)await new Promise(done=>link.close(done));
  await web?.close();
  await host?.close();
  await transfer?.close();
  for(const server of servers){
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
  }
  await rm(root,{recursive:true,force:true});
}
