import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {expect,it} from 'vitest';
import {openTestDirectory,testCodexRuntime} from '../src/host/administrator-test.js';
import {localProvider} from './fixtures/v2-provider.mjs';

const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
// Exercise the installed binary with a loopback provider only. The fixture
// changes the endpoint at exec, never the production launcher's environment.
it.skipIf(!cli||process.platform!=='linux').each(['apikey','chatgpt'])('uses native codex exec with synthetic %s login, no PI session and a fresh directory',async mode=>{
  const source=await mkdtemp(join(tmpdir(),'synthetic-login-'));
  const shim=join(source,'test-provider');
  const claims={exp:Math.floor(Date.now()/1000)+600,'https://api.openai.com/auth':{chatgpt_account_id:'fixture'}};
  const access='fixture.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.synthetic';
  const key=mode==='apikey'?'fixture-key':access;
  const inputs:any[]=[];
  const handle=localProvider([],body=>{inputs.push(body);});
  let authenticated=false;
  const server=createServer((req,res)=>{
    if(req.method==='POST')authenticated=req.headers.authorization==='Bearer '+key;
    void handle(req,res);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1';
  const settings=['model_provider="fixture"','check_for_update_on_startup=false','model_providers.fixture.name="fixture"',
    'model_providers.fixture.base_url="'+url+'"','model_providers.fixture.wire_api="responses"',
    'model_providers.fixture.requires_openai_auth=true','model_providers.fixture.request_max_retries=0',
    'model_providers.fixture.stream_max_retries=0'].flatMap(arg=>['-c',arg]);
  const login=JSON.stringify(mode==='apikey'?{auth_mode:mode,OPENAI_API_KEY:key}:
    {auth_mode:mode,tokens:{access_token:access,account_id:'fixture',id_token:'never-inherit',refresh_token:'never-inherit'}});
  await writeFile(join(source,'auth.json'),login,{mode:0o600});
  await writeFile(join(source,'config.toml'),'developer_instructions="never-inherit-test-guidance"\n');
  await writeFile(shim,'#!/usr/bin/python3\nimport os,sys\ncli='+JSON.stringify(cli)+'\nos.execv(cli,[cli,*sys.argv[1:-1],*'+JSON.stringify(settings)+',sys.argv[-1]])\n',{mode:0o700});
  const task=openTestDirectory(process.pid,Date.now()+20000,testCodexRuntime(shim,source));
  const {runner,root}=task.context;
  try{
    const message='clean CLI test';
    const {stdout}=await promisify(execFile)('python3',['-I',runner,root,'codex','--model','gpt-6-luna',message],
      {timeout:18000,env:{PATH:'/usr/bin:/bin',HOME:source,PI_COFFEE_INITIAL_MODE:'work',COFFEE_TOOLS_URL:'never-inherit-this-endpoint'}});
    expect(stdout).toContain('V2-34 codex');
    expect(authenticated).toBe(true);
    expect(inputs).toHaveLength(1);
    const wire=JSON.stringify(inputs[0]);
    expect(wire).toContain(message);
    expect(wire).not.toContain(access);
    expect(wire).not.toMatch(/PI Coffee|pi_coffee_input|never-inherit|coffee_tools|fixture-key/);
    expect(await readFile(join(source,'auth.json'),'utf8')).toBe(login);
  }finally{
    task.close();server.closeAllConnections();server.close();
    await rm(root,{recursive:true,force:true});await rm(source,{recursive:true,force:true});
  }
},30000);
