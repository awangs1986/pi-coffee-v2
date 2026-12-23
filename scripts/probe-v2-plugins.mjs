// Runs against private copies of the compiled Host. No live Agent or credentials.
import {cp,mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {createEngineDirectory} from '../public/engine-directory.js';

const tmp=await mkdtemp(resolve('.scratch-plugin-'));
const id='x-coffee-probe';
try{
  for(const folder of ['src','plugin','packages','public']){
    await cp(join('dist',folder),join(tmp,folder),{recursive:true,filter:path=>!path.endsWith('agents/codex')});
  }
  const path=join(tmp,'plugin/agents',id);
  await mkdir(path);
  await writeFile(join(path,'index.js'),`
    import {capabilitiesFor} from '../../../src/shared/protocol.js';
    export default {id:'x-coffee-probe',name:'Coffee Probe',chat:true,
      connect({options:{pi}}){
        return {capabilities:capabilitiesFor('pi'),
          async probe(){return {available:true,status:'ready',modelCatalog:true}},
          models:()=>pi.modelCatalog('pi'),
          open:({sessionId})=>pi.create({sessionId})
        };
      }
    };`);
  const {NativeAgentFactory}=await import(join(tmp,'src/host/native/factory.js'));
  const {Workspaces}=await import(join(tmp,'src/host/workspaces.js'));
  const {RpcPiSessionFactory}=await import(join(tmp,'plugin/runtime/pi/pi-adapter.js'));
  const {HostServer}=await import(join(tmp,'src/host/server.js'));
  const {WebServer}=await import(join(tmp,'src/web/server.js'));
  const workspaces=new Workspaces(join(tmp,'projects'));
  const pi=new RpcPiSessionFactory({cwd:tmp,sessionDir:join(tmp,'sessions'),cliPath:resolve('test/fixtures/fake-pi-rpc.mjs')});
  const factory=new NativeAgentFactory({pi,workspaces});
  await workspaces.createChatConversation('before-removal','codex');
  assert.equal((await factory.engineAvailability('codex')).available,false);
  await assert.rejects(factory.create({sessionId:'before-removal'}),/disabled or unavailable/);
  assert.ok((await factory.list()).some(row=>row.id==='before-removal'&&row.engine==='codex'));
  const host=new HostServer({port:0,token:'probe',requireUser:true,factory,workspaces,scopeForUser:()=>({factory,workspaces})});
  await host.start();
  const web=new WebServer({port:0,allowUnauthenticated:true,defaultUser:'alice',hostToken:'probe',hostUrl:'ws://127.0.0.1:'+host.address().port+'/host'});
  let socket;
  try{
    await web.start();
    const url='http://127.0.0.1:'+web.address().port;
    let rows=[],directory;
    const browser=createEngineDirectory({fetch:(path,options)=>fetch(url+path,options),onChange:(data,meta)=>{rows=data;if(meta)directory=meta;}});
    browser.setScope('alice');
    for(let i=0;i<120&&!rows.find(row=>row.id===id)?.available;i++)await new Promise(r=>setTimeout(r,25));
    assert.ok(rows.find(row=>row.id===id)?.available);
    assert.ok(directory.chatEngines.includes(id));
    assert.equal(directory.mishuEnabled,false);
    browser.setScope(undefined);
    const reply=await fetch(url+'/api/workspace',{method:'POST',headers:{'content-type':'application/json',origin:url},
      body:JSON.stringify({action:'conversation',workspaceKind:'chat',id:'new-task',engine:id})});
    assert.equal(reply.status,200);
    socket=new WebSocket(url.replace('http:','ws:')+'/ws');
    const messages=[];
    socket.on('message',data=>messages.push(JSON.parse(String(data))));
    await once(socket,'open');
    async function send(frame,expect){
      socket.send(JSON.stringify({v:1,...frame}));
      for(let i=0;i<200;i++){
        const result=messages.find(expect);
        if(result)return result;
        await new Promise(r=>setTimeout(r,30));
      }
      throw Error('Missing '+frame.type+' result. Received '+messages.map(m=>m.type));
    }
    const catalog=await send({type:'get_model_catalog',engine:id,requestId:'probe'},m=>m.type==='model_catalog');
    assert.ok(catalog.models.some(model=>model.id==='fake-large'));
    const opened=await send({type:'open',sessionId:'new-task',nativeProtocol:1},m=>m.type==='opened');
    assert.equal(opened.engine,id);
    await send({type:'prompt',requestId:'one',text:'probe'},m=>m.event?.type==='agent_settled');
    console.log('Host/Web/WS discovery, catalog, task creation and first input passed');
  }finally{socket?.close();await web.close();await host.close();}
  // A new process proves that no registration from the earlier import survives removal.
  await rm(join(path,'index.js'));
  const out=await promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {NativeAgentFactory} from './src/host/native/factory.js';
    import {Workspaces} from './src/host/workspaces.js';
    import {RpcPiSessionFactory} from './plugin/runtime/pi/pi-adapter.js';
    const workspaces=new Workspaces(process.cwd()+'/projects');
    const f=new NativeAgentFactory({pi:new RpcPiSessionFactory({sessionDir:process.cwd()+'/sessions'}),workspaces});
    assert.ok((await f.list()).some(row=>row.id==='new-task'&&row.engine==='x-coffee-probe'));
    assert.equal((await f.readHistory('new-task')).sourceFreshness,'unknown');
    await assert.rejects(f.create({sessionId:'new-task'}),/disabled or unavailable/);
    assert.equal((await f.engineAvailability('pi')).available,false);
    await assert.rejects(f.modelCatalog('pi'),/disabled or unavailable/);
    await f.close();
    console.log('Disabled Pi and removed plugins retained task identities and blocked execution');
  `],{cwd:tmp,env:{PATH:process.env.PATH,HOME:tmp,PI_COFFEE_DISABLED_AGENTS:'pi'}});
  console.log(out.stdout.trim());
}finally{await rm(tmp,{recursive:true,force:true});}
