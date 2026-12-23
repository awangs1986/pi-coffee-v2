// Real App Server, loopback-only Responses fixture. Run only in an isolated test account.
import {authenticated,prepare,firstInput,open,until} from '../test/fixtures/v2-work.mjs';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {NativeAgentFactory} from '../dist/src/host/native/factory.js';
import {CodexSessionFactory} from '../dist/plugin/runtime/codex/codex-adapter.js';
import {RpcPiSessionFactory} from '../dist/plugin/runtime/pi/pi-adapter.js';
import {Workspaces} from '../dist/src/host/workspaces.js';

const cliPath=resolve(process.argv[2]),root=await mkdtemp(join(tmpdir(),'v2-codex-'));
const home=join(root,'home');
await mkdir(home);
let requests=0;
const server=createServer(async(req,res)=>{
  if(!req.url.endsWith('/responses')){res.writeHead(404).end();return;}
  for await(const chunk of req)void chunk;
  requests++;
  if(requests>1){res.writeHead(400).end();return;}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const item={type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'COFFEE_LOCAL_OK',annotations:[]}]};
  const response={id:'resp_1',object:'response',status:'completed',output:[item],usage:{input_tokens:20,output_tokens:3,total_tokens:23}};
  for(const event of [
    {type:'response.created',response:{...response,status:'in_progress',output:[]}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
    {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'COFFEE_LOCAL_OK'},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response}
  ])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
  res.end();
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
await writeFile(join(home,'config.toml'),`model = "gpt-6.2-sol"
model_provider = "fixture"
check_for_update_on_startup = false
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`);
const env={HOME:home,CODEX_HOME:home,CODEX_SQLITE_HOME:home};
const workspaces=new Workspaces(join(root,'work'));
const options={cliPath,codexHome:home,env,sandbox:'read-only',approvalPolicy:'never',model:'gpt-6.2-sol',reasoningEffort:'medium'};
const crash=process.argv[3]==='exit';
const transport=crash?{cliPath:process.execPath,commandArgs:[resolve('test/fixtures/codex-transport-exit.mjs'),cliPath,root]}:{};
const createFactory=()=>new NativeAgentFactory({pi:new RpcPiSessionFactory({cwd:root,sessionDir:join(root,'pi')}),workspaces,
  codex:{command:cliPath,env},legacyCodex:new CodexSessionFactory({...options,cwd:root,mappingFile:join(root,'legacy.json')}),
  codexSessionOptions:id=>({...options,...transport,allowEmptyRecovery:()=>workspaces.canRecoverEmptyCodex(id),mappingFile:join(root,id+'.json')})});
let factory=createFactory(),session;
try{
  const status=await factory.engineAvailability('codex');
  console.log('probe',status.version,status.status);
  assert.equal(status.available,true);
  const catalog=await factory.modelCatalog('codex');
  console.log('native catalog',catalog.models.length,'models');
  const sessionId='probe-v2';
  let binding;
  if(crash){
    await authenticated({root,factory,workspaces,load:file=>import(resolve('dist/src',file+'.js'))},async ctx=>{
      await prepare(ctx,'codex',sessionId);
      const receipt=async id=>(await ctx.api('conversations/'+sessionId+'/commands?requestId='+id)).commands[0];
      const prompt=async(client,id)=>{
        client.send({type:'prompt',requestId:id,text:id});
        await client.next(f=>f.requestId===id&&f.type==='ack');
        return until(()=>receipt(id),row=>row?.state==='settled','settled '+id);
      };
      const first=await open(ctx,sessionId);
      const settled=await prompt(first,'initial');
      const original=(await workspaces.lookup(sessionId)).nativeBinding.id;
      await writeFile(join(root,'close-request'),'close');
      await until(()=>readFile(join(root,'closed'),'utf8').catch(()=>''),s=>s==='done','fixture exit');
      first.socket.terminate();
      assert.equal((await ctx.api('engines/codex/retry')).engine.status,'ready');
      const [left,right]=await Promise.all([open(ctx,sessionId),open(ctx,sessionId)]);
      assert.equal(left.opened.engine,'codex');
      assert.equal(right.opened.engine,'codex');
      assert.equal((await workspaces.lookup(sessionId)).nativeBinding.id,original);
      assert.equal(requests,1);
      assert.deepEqual(await receipt('initial'),settled);
      await prompt(left,'explicit-next');
      assert.equal(requests,2);
      console.log('two concurrent opens after exit, same thread and receipt, no replay');
    });
  }else if(process.argv[3]==='work'){
    await authenticated({root,factory,workspaces,load:file=>import(resolve('dist/src',file+'.js'))},async ctx=>{
      const prepared=await prepare(ctx,'codex',sessionId);
      assert.ok(prepared.nativeBinding.id);
      const model=catalog.models.find(m=>m.id!==options.model);
      assert.ok(model);
      const {page,command}=await firstInput(ctx,sessionId,{provider:model.provider,id:model.id},'codex-first');
      assert.ok(page.entries.some(e=>e.text.includes('COFFEE_LOCAL_OK')));
      assert.ok(command.nativeRunId&&command.nativeAcceptedAt);
      const used=await workspaces.lookup(sessionId);
      assert.equal(used.cwd,prepared.cwd);
      binding=used.nativeBinding.id;
      console.log('Work native acceptance persisted, model',model.id,'provider requests',requests);
    });
    factory=createFactory();
  }else{
    await workspaces.createChatConversation(sessionId,'codex');
    session=await factory.create({sessionId});
    const accepted=await session.prompt('Reply with COFFEE_LOCAL_OK');
    assert.ok(accepted?.nativeRunId);
    console.log('native acceptance recorded');
    for(let i=0;i<80;i++){
      if(requests&&!(await session.getState()).isStreaming)break;
      await wait(150);
    }
    assert.equal(requests,1);
    assert.ok(JSON.stringify(await session.getHistory()).includes('COFFEE_LOCAL_OK'));
    await session.stop();
    binding=(await workspaces.lookup(sessionId)).nativeBinding.id;
  }
  if(!crash){
  session=await factory.create({sessionId});
  assert.equal((await workspaces.lookup(sessionId)).nativeBinding.id,binding);
  const history=await session.getHistory();
  assert.equal(history.entries.filter(row=>row.kind==='user').length,1);
  assert.ok(history.entries.some(row=>row.kind==='assistant'&&row.text.includes('COFFEE_LOCAL_OK')));
  if(process.argv[3]==='work'){
    const source=await factory.readHistory(sessionId);
    assert.equal(source.sourceFreshness,'current');
    const messages=entries=>entries.filter(e=>e.kind==='user'||e.kind==='assistant').map(({kind,id,text})=>({kind,id,text}));
    assert.deepEqual(messages(source.history.entries),messages(history.entries));
    console.log('Passive Work history matches App Server message IDs and text');
  }
  assert.equal(requests,1);
  console.log('one request, same binding, restored user and assistant history');
  }
}finally{
  await session?.stop();
  await factory.close();
  server.closeAllConnections();
  server.close();
  await rm(root,{recursive:true,force:true});
}
