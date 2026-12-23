import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {authenticated,prepare,firstInput,open,until} from './v2-work.mjs';
import {mkdir,readFile,writeFile} from "node:fs/promises";

const mode=process.argv[2],id='x-work-probe';
const load=file=>import(resolve('src',file+'.js'));
const {NativeAgentFactory}=await load('host/native/factory');
const {Workspaces}=await load('host/workspaces');
const restart=['disabled','removed','restored','upgraded','rollback'].includes(mode);
const root=join(process.env.HOME,restart?'chat':mode);
await mkdir(root,{recursive:true});
let calls=0;
function unexpected(){calls++;throw Error('Unrelated native factory invoked');}
const guard={list:async()=>[],modelCatalog:unexpected,create:unexpected};
const workspaces=new Workspaces(join(root,'projects'));
if(mode==='scopes'){
  const create=async name=>{
    const ws=new Workspaces(join(root,name),{
      chatRoot:join(root,name+'-chats'),
      peerEnvironment:()=>({V2_SCOPE_MARKER:'private-fixture-'+name}),
    });
    await ws.createChatConversation('shared',id);
    const agent=new NativeAgentFactory({workspaces:ws,pi:guard});
    const trace=()=>readFile(join(ws.root,'probe.log'),'utf8');
    return {ws,agent,trace};
  };
  const a=await create('alice'),b=await create('bob');
  const check=()=>a.agent.engineAvailability(id);
  const reads=await Promise.all([check(),check(),b.agent.engineAvailability(id)]);
  assert.ok(reads.every(r=>r.available));
  assert.deepEqual(reads.map(r=>r.reason),['Readiness fixture alice','Readiness fixture alice','Readiness fixture bob']);
  assert.equal(await a.trace(),'check alice\n');
  await a.agent.engineAvailability(id,true);
  assert.equal(await a.trace(),'check alice\ncheck alice\n');
  assert.equal(await b.trace(),'check bob\n');
  const sessions=[];
  let aClosed=false;
  try{
    for(const [owner,{ws,agent,trace}] of [['alice',a],['bob',b]]){
      const directory=agent.engineDirectory();
      const models=await agent.modelCatalog(id);
      assert.deepEqual(models.models.map(m=>m.id),[owner+'-small',owner+'-large']);
      const session=await agent.create({sessionId:'shared'});
      sessions.push(session);
      const task=await ws.lookup('shared');
      const stored=JSON.parse(await readFile(join(ws.root,task.nativeBinding.id+'.json'),'utf8'));
      assert.equal(stored.cwd,task.cwd);
      assert.ok(stored.cwd.startsWith(ws.chatRoot+'/'));
      const observed=JSON.stringify({directory,models,task,trace:await trace()});
      assert.ok(!observed.includes('private-fixture-'));
      assert.ok(!observed.includes(owner==='alice'?'bob':'alice'));
    }
    await sessions.shift().stop();
    await a.agent.close();
    aClosed=true;
    assert.match(await a.trace(),/close alice/);
    assert.doesNotMatch(await b.trace(),/alice|close/);
    assert.equal((await b.agent.readHistory('shared')).sourceFreshness,'current');
    assert.equal((await sessions[0].getState()).isStreaming,false);
  }finally{
    await Promise.all(sessions.map(session=>session.stop()));
    await Promise.all([aClosed?undefined:a.agent.close(),b.agent.close()]);
  }
  assert.match(await b.trace(),/close bob/);
  assert.equal(calls,0);
  console.log('P2 same Task ID, distinct catalogs, isolated retry and close');
}else{
  const factory=new NativeAgentFactory({workspaces,pi:guard,legacyCodex:guard,codexSessionFactory:unexpected});
  await authenticated({root,load,factory,workspaces},async({api,base,headers,sockets})=>{
    const directory=await api('engines/directory');
    const expected=['pi','codex','claude','cursor','grok','antigravity'];
    const present=!['baseline','mismatch','disabled','removed'].includes(mode);
    if(present)expected.push(id);
    assert.deepEqual(directory.engines.map(e=>e.id).sort(),expected.sort());
    assert.equal(directory.mishuEnabled,false);
    assert.deepEqual(directory.engines.filter(e=>!e.enabled).map(e=>e.id).sort(),mode==='no-defaults'?['codex','pi']:[]);
    const checkpoint=join(root,'checkpoint.json');
    if(restart){
      if(present)assert.equal(directory.engines.find(e=>e.id===id).name,mode==='upgraded'?'Independent V2':'Independent');
      const {native,entries,trace,epoch}=JSON.parse(await readFile(checkpoint,'utf8'));
      const existing=(await api('workspace')).conversations.find(c=>c.id==='work');
      assert.equal(existing.engine,id);
      assert.equal(existing.nativeBinding.id,native);
      const page=()=>api('conversations/work/page');
      const initial=await page();
      assert.equal(initial.bindingEpoch,epoch);
      assert.deepEqual(initial.entries.map(e=>e.text),entries.map(e=>e.text));
      const read=()=>factory.readHistory('work');
      if(!present){
        await assert.rejects(factory.create({sessionId:'work'}),/disabled or unavailable/);
        assert.equal((await read()).sourceFreshness,'unknown');
        assert.deepEqual((await page()).entries,initial.entries);
        assert.equal(await readFile(join(workspaces.root,'probe.log'),'utf8'),trace);
        assert.deepEqual(JSON.parse(await readFile(join(workspaces.root,native+'.json'),'utf8')).entries,entries);
      }else{
        assert.deepEqual((await read()).history.entries,entries);
        const socket=await open({base,headers,sockets},'work');
        socket.send({type:'prompt',text:'work-two',requestId:'continue'});
        await socket.next(f=>f.event?.type==='agent_settled');
        const result=await until(read,r=>r.history.entries.length>=4,'append');
        assert.deepEqual(result.history.entries.slice(0,2),entries);
        assert.deepEqual(result.history.entries.slice(2).map(e=>e.text),['work-two','large reply work-two']);
        assert.equal((await workspaces.lookup('work')).nativeBinding.id,native);
      }
    }else if(!present){
      await assert.rejects(factory.modelCatalog(id),/disabled or unavailable/);
    }else{
      const chat=mode!=='work-only';
      assert.equal(directory.chatEngines.includes(id),chat);
      const row=directory.engines.find(e=>e.id===id);
      assert.equal(row.enabled,true);
      assert.equal(row.chat,chat);
      assert.equal(row.capabilities.models,true);
      for(const key of ['images','thinking','steer','followUp','commands','compact'])assert.equal(row.capabilities[key],false);
      for(const suffix of ['','/retry']){
        const status=(await api('engines/'+id+suffix)).engine;
        assert.equal(status.available,true);
        assert.equal(status.id,id);
      }
      const catalog=await factory.modelCatalog(id);
      assert.deepEqual(catalog.models.map(m=>m.id),['small','large']);
      const task='control';
      await api('workspace',{action:'conversation',workspaceKind:'chat',engine:id,id:task},chat?200:409);
      if(!chat)assert.ok(!(await workspaces.lookup(task)));
      else{
        const session=await factory.create({sessionId:task});
        assert.equal((await session.getModels()).current.provider,'independent');
        await session.stop();
        const binding=(await workspaces.lookup(task)).nativeBinding.id;
        assert.ok(binding&&binding!==task);
        if(mode==='no-defaults'){
          const selected=await open({api,base,headers,sockets,root},task);
          assert.equal(selected.opened.capabilities.speed,true);
          selected.send({type:'set_speed',requestId:'plugin-speed',mode:'fast'});
          await selected.next(f=>f.type==='ack'&&f.requestId==='plugin-speed');
          const updated=await selected.next(f=>f.type==='models'&&f.requestId==='plugin-speed');
          assert.equal(updated.speed.mode,'fast');
          selected.socket.terminate();
          console.log('Independent speed control acknowledged without Pi or Codex');
        }
        if(mode==='chat'){
          const ctx={api,base,headers,sockets,root};
          const prepared=await prepare(ctx,id,'work');
          const native=prepared.nativeBinding.id;
          assert.notEqual(native,binding);
          assert.notEqual(native,prepared.id);
          assert.notEqual(prepared.cwd,(await workspaces.lookup(task)).cwd);
          const log=()=>readFile(join(workspaces.root,'probe.log'),'utf8');
          assert.ok((await log()).includes('stop '+native));
          const {page}=await firstInput(ctx,prepared.id,catalog.models[1],'work-one');
          assert.equal(page.entries.at(-1).text,'large reply work-one');
          const stored=JSON.parse(await readFile(join(workspaces.root,native+'.json'),'utf8'));
          assert.equal(stored.cwd,prepared.cwd);
          assert.equal(stored.selected,1);
          assert.equal(stored.entries.length,2);
          await writeFile(checkpoint,JSON.stringify({native,entries:stored.entries,trace:(await log())+'stop '+native+'\n',epoch:page.bindingEpoch}));
          assert.equal((await workspaces.lookup(prepared.id)).nativeBinding.id,native);
          assert.equal((await log()).split('prompt '+native).length,2);
        }
      }
    }
    assert.equal(calls,0);
    console.log(mode,directory.engines.length,'entries, unrelated calls',calls);
  });
}
