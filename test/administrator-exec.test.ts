import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect,it,vi} from 'vitest';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {HostSession} from '../src/host/session.js';
import {localProvider} from './fixtures/v2-provider.mjs';

const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
const runner=fileURLToPath(new URL('../src/host/administrator-test-run.py',import.meta.url));
const quote=(s:string)=>"'"+s.replaceAll("'","'\\''")+"'";

// The model fixture only reads system/developer input. It never receives a
// directory from HostSession internals, a command-line override or user text.
function coordinates(request:any){
  const blocks=[request.instructions,...(request.input??request.messages)
    .filter((m:any)=>['system','developer'].includes(m.role)).map((m:any)=>m.content)];
  const system=blocks.flat().map(part=>typeof part==='string'?part:part?.text).join('\n');
  const notice=system.match(/<pi_coffee_input>([\s\S]*?)<\/pi_coffee_input>/)?.[1];
  if(!notice)return;
  const facts=JSON.parse(notice);
  if(facts.owner==='pi-coffee'&&facts.scope==='next-input-only')return facts.administratorTest;
}

for(const engine of ['pi','codex'] as const)it.skipIf(process.platform!=='linux'||engine==='codex'&&!cli)(
  engine+' runs one isolated Host health probe through its native shell and revokes the live directory at settlement',async()=>{
    const box=await realpath(await mkdtemp(join(tmpdir(),'coffee-native-probe-')));
    const cwd=join(box,'workspace'),marker='health-'+randomUUID(),message='验证临时测试进程的工作目录';
    const calls:unknown[]=[],results:string[]=[];
    let root:string|undefined,tool:string|undefined,problem:string|undefined,liveDuringResult=false;
    const server=createServer(localProvider(calls,(request:any)=>{
      const messages=request.input??request.messages;
      const last=messages.findLast((m:any)=>m.type==='function_call_output'||['user','tool'].includes(m.role));
      if(last?.type==='function_call_output'||last?.role==='tool'){
        results.push(JSON.stringify(last.output??last.content));
        liveDuringResult=!!root&&existsSync(join(root,'.live'));
        return;
      }
      if(calls.length!==1||last?.role!=='user'||last.content?.[0]?.text!==message){
        problem='Unexpected model input or duplicate invocation';return;
      }
      const info=coordinates(request);
      if(!info||info.runner!==runner||typeof info.root!=='string'||dirname(info.root)!==box||
         !/^coffee-test-[a-f0-9]{64}$/.test(basename(info.root))||info.expiresAt<=Date.now()){
        problem='Missing or invalid private coordinates';return;
      }
      root=info.root;
      const prefix='python3 -I '+quote(info.runner)+' '+quote(info.root);
      const program='from pathlib import Path; p=Path("'+marker+'"); p.open("x").write(str(Path.cwd())); print(p.name)';
      const command=prefix+' check && '+prefix+' run python3 -I -c '+quote(program);
      const inventory=JSON.stringify([request.tools,messages.filter((m:any)=>m.type==='additional_tools'||m.role==='developer')]);
      if(engine==='pi'&&request.tools?.some((t:any)=>t.function?.name==='bash'))
        return {name:tool='bash',args:{command}};
      if(engine==='codex'&&inventory.includes('exec_command'))
        return {name:tool='exec_command',args:{cmd:command,login:false,yield_time_ms:10000}};
      if(engine==='codex'&&inventory.includes('shell_command'))
        return {name:tool='shell_command',args:{command,login:false}};
      problem='Native shell unavailable';
    }));
    // Only the disposable fixture root is eligible for cleanup, even on failure.
    vi.stubEnv('TMPDIR',box);
    try{
      await mkdir(cwd);
      server.listen(0,'127.0.0.1');await once(server,'listening');
      const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1';
      const env:Record<string,string>={HOME:box,USERPROFILE:box,CODEX_SQLITE_HOME:box,
        PI_OFFLINE:'1',PI_COFFEE_INITIAL_MODE:'work'};
      for(const key of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(key))env[key]='';
      await writeFile(join(box,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:url,api:'openai-completions',
        apiKey:'synthetic',models:[{id:'fixture',name:'fixture',reasoning:false,input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
      await writeFile(join(box,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
        '[model_providers.fixture]','name="fixture"','base_url="'+url+'"','wire_api="responses"',
        'requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
      const factory=engine==='codex'?
        new CodexSessionFactory({cliPath:cli,cwd,codexHome:box,model:'gpt-6-luna',env,
          sandbox:'danger-full-access',approvalPolicy:'never',mappingFile:join(box,'mapping.json')}):
        new RpcPiSessionFactory({cwd,agentDir:box,sessionDir:join(box,'sessions'),model:'fixture',provider:'fixture',
          args:['--offline','--no-skills','--no-extensions'],env});
      let settled=false;
      const session=new HostSession({id:randomUUID(),factory,externalPollMs:0,
        onEvent:(_id,event:any)=>{if(event.type==='agent_settled')settled=true;}});
      try{
        await session.start();
        const id=randomUUID(),auth=new AbortController();
        await session.preparePrompt(id,false,undefined,0,undefined,'web',undefined,
          {actor:'fixture-admin',scope:'fixture-scope',signal:auth.signal});
        await session.prompt(id,message);
        await expect.poll(()=>settled,{timeout:20_000}).toBe(true);
        expect(problem).toBeUndefined();
        expect(tool).toBeDefined();
        expect(calls).toHaveLength(2);
        expect(results).toHaveLength(1);
        expect(results[0]).toContain('active');
        expect(results[0]).toContain(marker);
        expect(liveDuringResult).toBe(true);
        expect(await readFile(join(root!,'work',marker),'utf8')).toBe(join(root!,'work'));
        expect(existsSync(join(cwd,marker))).toBe(false);
        expect(existsSync(join(root!,'.live'))).toBe(false);
        expect(session.singleUseTurn).toBe(false);
      }finally{await session.stop();if(factory instanceof CodexSessionFactory)await factory.close();}
    }finally{
      vi.unstubAllEnvs();
      server.closeAllConnections();server.close();
      await rm(box,{recursive:true,force:true});
    }
  },40_000);
