// Real offline Pi RPC through the registered plugin, synthetic HTTP provider.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile,readFile,readdir,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {NativeAgentFactory} from '../dist/src/host/native/factory.js';
import {RpcPiSessionFactory} from '../dist/plugin/runtime/pi/pi-adapter.js';
import {Workspaces} from '../dist/src/host/workspaces.js';
import {authenticated,prepare,firstInput,open} from '../test/fixtures/v2-work.mjs';

const root=await mkdtemp(join(tmpdir(),'pi-work-'));
const agentDir=join(root,'agent'),sessionDir=join(root,'sessions');
const requests=[];
const provider=createServer(async(req,res)=>{
  let raw='';
  for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  requests.push(body);
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const choice of [{index:0,delta:{role:'assistant',content:'PI_LOOPBACK_OK'},finish_reason:null},
    {index:0,delta:{},finish_reason:'stop'}]){
    res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[choice]})+'\n\n');
  }
  res.end('data: [DONE]\n\n');
});
provider.listen(0,'127.0.0.1');
await once(provider,'listening');
try{
  await mkdir(agentDir);
  const models=['small','large'].map(id=>({id,name:id,reasoning:false,input:['text'],contextWindow:100000,maxTokens:4096}));
  await writeFile(join(agentDir,'models.json'),JSON.stringify({providers:{fixture:{
    baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',api:'openai-completions',apiKey:'synthetic',models
  }}}));
  const workspaces=new Workspaces(join(root,'projects'));
  const pi=new RpcPiSessionFactory({cwd:root,agentDir,sessionDir,provider:'fixture',model:'small',
    args:['--offline','--no-extensions'],env:{PI_OFFLINE:'1',PI_COFFEE_ACCOUNT_GUIDANCE:'ACCOUNT_FIXTURE'},
    envForSession:id=>workspaces.runtimeEnvironment(id),cwdForSession:id=>workspaces.cwd(id),
    instructions:async()=> 'PROJECT_FIXTURE RUNNER_FIXTURE'});
  const factory=new NativeAgentFactory({pi,workspaces});
  const task=randomUUID(),chat=randomUUID();
  await authenticated({root,workspaces,factory,load:file=>import(resolve('dist/src',file+'.js'))},async ctx=>{
    const prepared=await prepare(ctx,'pi',task);
    assert.equal(prepared.nativeBinding.id,task);
    const {page}=await firstInput(ctx,task,{provider:'fixture',id:'large'},'pi-first');
    assert.ok(page.entries.some(e=>e.text==='PI_LOOPBACK_OK'));
    await ctx.api('workspace',{action:'conversation',workspaceKind:'chat',engine:'pi',id:chat});
    const control=await open(ctx,chat);
    control.send({type:'prompt',requestId:'chat-input',text:'chat-control'});
    await control.next(f=>f.event?.type==='agent_settled');
    const system=r=>r.messages.filter(m=>['system','developer'].includes(m.role)).map(m=>m.content).join(' ');
    assert.equal(requests[0].model,'large');
    for(const value of ['ACCOUNT_FIXTURE','PROJECT_FIXTURE','RUNNER_FIXTURE'])assert.ok(system(requests[0]).includes(value),value);
    assert.equal(system(requests.at(-1)),'');
    assert.ok(JSON.stringify(requests.at(-1)).includes('chat-control'));
  });
  const files=async()=> (await readdir(sessionDir,{recursive:true})).filter(p=>p.endsWith('.jsonl')&&p.includes(task));
  const [file]=await files();
  assert.ok(file);
  const path=join(sessionDir,file);
  const read=async()=> (await readFile(path,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal((await read())[0].cwd,(await workspaces.lookup(task)).cwd);
  const reopened=new NativeAgentFactory({pi,workspaces});
  const session=await reopened.create({sessionId:task});
  try{
    assert.equal((await session.getModels()).current.id,'large');
    assert.ok((await session.getHistory()).entries.some(e=>e.text==='PI_LOOPBACK_OK'));
    assert.equal((await read()).filter(e=>e.message?.role==='user').length,1);
  }finally{await session.stop();await reopened.close();}
  await rename(path,join(root,'preserved.jsonl'));
  await assert.rejects(pi.create({sessionId:task,requireExisting:true}),/history is missing/);
  assert.deepEqual(await files(),[]);
  assert.equal((await workspaces.lookup(task)).nativeBinding.id,task);
  console.log('PI1 Work resumed same file and model, Chat zero guidance, explicit missing-file restore refused');
}finally{
  provider.closeAllConnections();provider.close();
  await rm(root,{recursive:true,force:true});
}
