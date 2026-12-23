// Companion to probe-v2-workbench.mjs --check-recovery. Isolated WSL only.
// A clean process loads each compiled plugin configuration. All data are synthetic.
import assert from 'node:assert/strict';
import {cp,mkdtemp,readFile,rename,rm,writeFile,lstat} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {open,until} from '../test/fixtures/v2-work.mjs';

const self=fileURLToPath(import.meta.url);
export async function recover(root,cases,calls){
  const temp=await mkdtemp(resolve('.scratch-release-08-'));
  try{
    for(const sample of cases){
      const {engine,user}=sample;
      const home=join(root,user),backup=home+'-baseline';
      const expected=join(root,engine+'.json');
      await writeFile(expected,JSON.stringify(sample));
      await rename(home,backup);
      const missing=join(temp,engine);
      await cp(resolve('dist'),missing,{
        recursive:true,filter:p=>p!==resolve('dist/plugin/agents',engine)
      });
      for(const phase of ['disabled','removed','restored']){
        // File identity includes the inode. Use the original store for active
        // reattachment, and independent checkpoint copies for the two outages.
        if(phase==='restored')await rename(backup,home);
        else await cp(backup,home,{recursive:true,filter:async p=>!(await lstat(p)).isSocket()});
        const previous=calls.length;
        const dir=phase==='removed'?missing:resolve('dist');
        try{
          const {stdout}=await promisify(execFile)(process.execPath,[self,phase,expected,dir],{
            timeout:65000,env:{PATH:process.env.PATH,HOME:root,PI_OFFLINE:'1',
              PI_COFFEE_TEST_CODEX_ROOT:process.env.PI_COFFEE_TEST_CODEX_ROOT,
              PI_COFFEE_DISABLED_AGENTS:phase==='disabled'?engine:''}
          });
          process.stdout.write(stdout);
        }catch(e){
          console.error(engine,phase,'child output',e.stdout,e.stderr?.slice(-2200));
          throw new Error(engine+' '+phase+' check failed ('+e.code+')');
        }
        assert.equal(calls.length,previous+(phase==='restored'?1:0));
        if(phase==='restored')assert.equal(calls.at(-1).engine,engine);
        console.log(engine,phase,'additional model calls',calls.length-previous);
        await rename(home,home+'-'+phase);
      }
    }
  }finally{await rm(temp,{recursive:true,force:true});}
}

async function check(phase,expected,dist){
  const sample=JSON.parse(await readFile(expected,'utf8'));
  const {engine,user,binding,epoch,id,entries}=sample;
  const baseDir=join(resolve(expected,'..'),user);
  const load=path=>import(pathToFileURL(join(dist,path+'.js')).href);
  const {HostServer}=await load('src/host/server');
  const {WebServer}=await load('src/web/server');
  const {Workspaces}=await load('src/host/workspaces');
  const {NativeAgentFactory}=await load('src/host/native/agent-factory');
  const {RpcPiSessionFactory}=await load('src/host/pi-adapter');
  const {releaseAgentIds}=await load('plugin/agents/builtins');
  const {discoverAgents}=await load('src/host/agent-registry');
  await discoverAgents(releaseAgentIds);
  const store=new Workspaces(join(baseDir,'projects'),{taskRoot:join(baseDir,'tasks')});
  const codex=join(process.env.PI_COFFEE_TEST_CODEX_ROOT,'node_modules','.bin','codex');
  const codexHome=join(baseDir,'codex-config'),env={HOME:codexHome,CODEX_HOME:codexHome,CODEX_SQLITE_HOME:codexHome};
  const pi=new RpcPiSessionFactory({cwd:baseDir,agentDir:join(baseDir,'pi-config'),sessionDir:join(baseDir,'pi-sessions'),
    provider:'fixture',providerOnly:'fixture',allowedModels:['fixture/fixture-small','fixture/fixture-large'],
    model:'fixture-small',args:['--offline','--no-extensions'],cwdForSession:k=>store.cwd(k),envForSession:k=>store.runtimeEnvironment(k)});
  const admissions=[];
  const factory=new NativeAgentFactory({agentIds:releaseAgentIds,workspaces:store,pi,codex:{command:codex,env},
    beforeNativeExecution:async agent=>{admissions.push(agent);assert.equal(phase,'restored');assert.equal(agent,engine);},
    codexSessionOptions:k=>({cliPath:codex,codexHome,env,sandbox:'read-only',approvalPolicy:'never',
      model:'gpt-6.2-sol',reasoningEffort:'medium',mappingFile:join(codexHome,k+'.json'),allowEmptyRecovery:()=>store.canRecoverEmptyCodex(k)})});
  const host=new HostServer({host:'127.0.0.1',port:0,token:'fixture',requireUser:true,factory,scopeForUser:scope=>{
    assert.equal(scope,user);return {workspaces:store,factory,workdir:baseDir};
  }});
  const sockets=[];
  let web;
  try{
    await host.start();
    web=new WebServer({host:'127.0.0.1',port:0,agentIds:releaseAgentIds,hostToken:'fixture',
      hostUrl:'ws://127.0.0.1:'+host.address().port+'/host',allowUnauthenticated:true,defaultUser:user});
    await web.start();
    const base='http://127.0.0.1:'+web.address().port;
    const ctx={base,sockets,headers:{origin:base}};
    const get=async path=>{
      const r=await fetch(base+'/api/'+path);
      assert.equal(r.status,200,path+' '+r.status);
      return r.json();
    };
    const page=()=>get('conversations/'+id+'/page');
    const rows=p=>p.entries.map(({id,kind,text})=>({id,kind,text}));
    const checkTask=async()=>{
      const task=(await get('workspace')).conversations.find(t=>t.id===id);
      assert.equal(task.engine,engine);
      assert.equal(task.nativeBinding.id,binding);
      assert.equal((await store.lookup(id)).nativeBinding.id,binding);
    };
    await checkTask();
    const initial=await page();
    assert.equal(initial.bindingEpoch,epoch);
    assert.deepEqual(rows(initial),entries);
    const catalog=(await get('engines/directory')).engines;
    assert.equal(catalog.find(row=>row.id===engine).enabled,phase==='restored');
    assert.equal(catalog.find(row=>row.id!==engine).enabled,true);
    if(phase!=='restored'){
      await assert.rejects(open(ctx,id),/disabled or unavailable/i);
      assert.equal((await factory.readHistory(id)).sourceFreshness,'unknown');
      const stale=await until(page,p=>p.sourceFreshness==='unknown','unknown projection');
      assert.equal(stale.bindingEpoch,epoch);
      assert.deepEqual(rows(stale),entries);
      assert.deepEqual(admissions,[]);
      console.log(engine,phase,'open refused, unknown, exact original rows and binding, zero execution admissions');
    }else{
      const current=await until(page,p=>p.sourceFreshness==='current','restored projection');
      assert.deepEqual(rows(current),entries);
      const resumed=await open(ctx,id);
      const requestId='append-'+engine,text='One distinct followup for '+engine;
      resumed.send({type:'prompt',requestId,text});
      await resumed.next(f=>f.requestId===requestId&&f.type==='ack');
      const receipt=await until(()=>get('conversations/'+id+'/commands?requestId='+requestId),
        r=>r.commands[0]?.state==='settled','new receipt');
      assert.equal(receipt.commands.length,1);
      const final=await until(page,p=>p.sourceFreshness==='current'&&p.entries.filter(e=>e.kind==='assistant').length===2,'new reply');
      assert.equal(final.bindingEpoch,epoch);
      assert.deepEqual(rows(final).slice(0,entries.length),entries);
      assert.deepEqual(final.entries.filter(e=>e.kind==='user').map(e=>e.text),[entries.find(e=>e.kind==='user').text,text]);
      assert.ok(admissions.length&&admissions.every(a=>a===engine));
      console.log(engine,phase,'same native ID and original rows, one explicit new prompt and one new answer');
    }
    await checkTask();
  }finally{
    for(const socket of sockets)socket.terminate();
    await web?.close();await host.close();
  }
}
if(process.argv[1]===self)await check(...process.argv.slice(2));
