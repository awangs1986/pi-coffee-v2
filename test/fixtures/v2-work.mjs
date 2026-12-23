import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {setTimeout as wait} from 'node:timers/promises';

export async function until(read,accept,label){
  const deadline=Date.now()+25000;
  let result;
  do{
    result=await read();
    if(accept(result))return result;
    await wait(60);
  }while(Date.now()<deadline);
  throw Error('Timeout: '+label+' '+JSON.stringify(result)?.slice(0,450));
}
export async function prepare({root,api},engine,task){
  const cwd=join(root,task+'-source');
  await mkdir(cwd);
  await writeFile(join(cwd,'fixture.txt'),'known main');
  for(const args of [['init','-b','main'],['add','.'],['commit','-m','main']]){
    await promisify(execFile)('git',['-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd});
  }
  const project=await api('workspace',{action:'project',name:task,url:cwd});
  const operationId=task+'-op';
  await api('workspace',{action:'preparation_start',kind:'create-work',operationId,
    targetTaskId:task,projectId:project.id,branch:'main',engine},202);
  const op=await until(()=>api('workspace',{action:'preparation_get',operationId}),
    row=>['failed','completed','uncertain'].includes(row.status),'preparation');
  assert.equal(op.status,'completed',op.error);
  const rows=(await api('workspace')).conversations.filter(c=>c.id===task);
  assert.equal(rows.length,1);
  assert.equal(rows[0].engine,engine);
  assert.notEqual(rows[0].cwd,cwd);
  assert.equal(await readFile(join(rows[0].cwd,'fixture.txt'),'utf8'),'known main');
  return rows[0];
}
export async function open({base,headers,sockets},task){
  const socket=new WebSocket(base.replace('http:','ws:')+'/ws',{headers});
  sockets.push(socket);
  const frames=[];
  socket.on('message',data=>frames.push(JSON.parse(String(data))));
  await once(socket,'open');
  const send=frame=>socket.send(JSON.stringify({v:1,...frame}));
  const next=async predicate=>until(()=>{
    const f=frames.find(frame=>predicate(frame)||frame.type==='error');
    if(f?.type==='error'&&!predicate(f))throw Error(f.message);
    return f;
  },Boolean,'WS '+frames.map(f=>f.type));
  send({type:'open',sessionId:task,nativeProtocol:1});
  const opened=await next(f=>f.type==='opened');
  return {socket,frames,send,next,opened};
}
export async function firstInput(ctx,task,model,text){
  const client=await open(ctx,task);
  client.send({type:'set_model',requestId:'select',...model});
  await client.next(f=>f.type==='ack'&&f.requestId==='select');
  client.send({type:'get_models'});
  await client.next(f=>f.type==='models'&&f.current?.id===model.id);
  const requestId='first-'+task;
  const receipt=()=>ctx.api('conversations/'+task+'/commands?requestId='+requestId);
  // Freeze delivery at the client before sending. Only disconnect after a durable read.
  const control=process.env.V2_ACK_CONTROL==='1';
  if(!control)client.socket.pause();
  client.send({type:'prompt',requestId,text});
  const observed=await until(receipt,r=>r.commands.some(c=>c.requestId===requestId),'Host receipt');
  assert.ok(!JSON.stringify(observed).includes(text));
  if(control)await client.next(f=>f.type==='ack'&&f.requestId===requestId);
  else assert.ok(!client.frames.some(f=>f.type==='ack'&&f.requestId===requestId));
  assert.equal(observed.commands[0].bindingEpoch,observed.bindingEpoch);
  assert.equal(observed.conversationId,task);
  assert.deepEqual((await ctx.api('conversations/'+task+'/commands?requestId=unrelated')).commands,[]);
  client.socket.terminate();
  const final=await until(receipt,r=>r.commands[0]?.state==='settled','settlement');
  const again=await open(ctx,task);
  const page=await until(()=>ctx.api('conversations/'+task+'/page'),p=>p.entries.some(e=>e.kind==='assistant'),'reply');
  assert.equal(page.entries.filter(e=>e.kind==='user').length,1);
  assert.equal(page.entries.find(e=>e.kind==='user').text,text);
  assert.equal(final.bindingEpoch,observed.bindingEpoch);
  assert.equal(final.commands.length,1);
  if(again.opened.engine==='codex')assert.ok(final.commands[0].nativeRunId);
  else if(again.opened.engine==='x-work-probe')assert.equal(final.commands[0].nativeRunId,undefined);
  again.send({type:'prompt',requestId,text});
  const duplicate=await again.next(f=>f.requestId===requestId&&['ack','error'].includes(f.type));
  assert.equal(duplicate.type,'error');
  assert.match(duplicate.message,/already accepted/);
  assert.deepEqual((await receipt()).commands,final.commands);
  console.log(again.opened.engine,observed.commands[0].state,control?'ACK received':'before client ACK',
    'settled, same request rejected, one user input');
  return {page,again,command:final.commands[0]};
}

export async function authenticated({root,load,factory,workspaces},run){
  const {HostServer}=await load('host/server');
  const {WebServer}=await load('web/server');
  const {parseUserRoutes}=await load('web/identity');
  const legacy=join(workspaces.root,'.coffee','mishu');
  await mkdir(legacy,{recursive:true});
  const sentinel=join(legacy,'state.json');
  const original='{"fixture":"retained"}';
  if(!await readFile(sentinel,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;})){
    await writeFile(sentinel,original,{flag:'wx'});
  }
  const host=new HostServer({port:0,token:'fixture',requireUser:true,factory,workspaces,
    scopeForUser:user=>{assert.equal(user,'gitea-2');return {factory,workspaces};}});
  await host.start();
  const hostUrl='ws://127.0.0.1:'+host.address().port+'/host';
  const routes=parseUserRoutes(JSON.stringify({2:{hostUrl,hostToken:'fixture'}}));
  const origin='http://coffee.test';
  const web=new WebServer({port:0,hostUrl,identity:{giteaUrl:'http://gitea.test',clientId:'fixture',
    clientSecret:'fixture',publicUrl:origin,sharedHost:true,routes:()=>routes,
    fetch:async url=>Response.json(String(url).includes('access_token')?{access_token:'fixture'}:{id:2,login:'fixture',active:true})}});
  const cookieOf=r=>r.headers.get('set-cookie').split(';')[0];
  const sockets=[];
  try{
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    assert.equal((await fetch(base+'/api/engines/directory')).status,401);
    const login=await fetch(base+'/auth/login',{redirect:'manual'});
    const state=new URL(login.headers.get('location')).searchParams.get('state');
    const auth=await fetch(base+'/auth/callback?state='+state+'&code=2',{redirect:'manual',headers:{cookie:cookieOf(login)}});
    assert.equal(auth.status,302);
    const headers={origin,cookie:cookieOf(auth),'content-type':'application/json'};
    async function api(path,body,status=200){
      const r=await fetch(base+'/api/'+path,{headers,...(body?{method:'POST',body:JSON.stringify(body)}:{})});
      if(path.startsWith('engines/'))assert.match(r.headers.get('cache-control')??'',/no-store/);
      const value=await r.json();
      assert.equal(r.status,status,JSON.stringify(value.error));
      return value;
    }
    return await run({api,base,headers,sockets,root});
  }finally{
    for(const socket of sockets)socket.terminate();
    await web.close();
    await host.close();
    assert.equal(await readFile(sentinel,'utf8'),original);
  }
}
