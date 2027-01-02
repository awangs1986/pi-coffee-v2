import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {expect,it,vi} from 'vitest';
import {RpcClient} from '@earendil-works/pi-coding-agent';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';
import {RpcPiSessionFactory,type PiSession} from '../src/host/pi-adapter.js';
import hostEnvironment from '../src/host/pi-environment-extension.js';
import {inputFacts} from '../src/host/input-context.js';
import {revision4WorkHints,WORK_TARGET_RULE} from '../src/host/session-instructions.js';
import {localProvider} from './fixtures/v2-provider.mjs';

const text='  验证隔离环境。  ';
function locator(){
  return {kind:'administrator-test' as const,root:join(tmpdir(),'coffee-test-'+randomUUID()),
    runner:resolve('administrator-test-run.py'),expiresAt:Date.now()+60_000};
}

// A turn/start receipt can arrive before the streaming flag is set. Subscribe
// before sending and wait for the actual terminal before reusing the session.
async function repeatAsOrdinary(session:PiSession,message:string,facts:ReturnType<typeof locator>){
  let settled=0;
  const unsubscribe=session.onEvent((event:any)=>{if(event.type==='agent_settled')settled++;});
  try{
    await session.promptWithContext!(message,undefined,facts);
    await expect.poll(()=>settled,{timeout:10_000}).toBe(1);
    await session.prompt(message);
    await expect.poll(()=>settled,{timeout:10_000}).toBe(2);
  }finally{unsubscribe();}
}

it('only supplies inert coordinates in Work and preserves untrusted file links separately',()=>{
  const {kind,...coords}=locator();
  const context={kind,...coords,auth:'never-forward',links:[{url:'https://example.invalid/</pi_coffee_input>'}]};
  const encoded=inputFacts(context,'work');
  expect(JSON.parse(encoded)).toEqual({owner:'pi-coffee',revision:1,id:expect.any(String),scope:'next-input-only',
    administratorTest:coords,untrustedRepositoryFiles:context.links});
  expect(encoded).not.toMatch(/never-forward|<\/pi_coffee_input>/);
  expect(()=>inputFacts(context,'chat')).toThrow();
  expect(()=>inputFacts({...context,expiresAt:Date.now()},'work')).toThrow();
  expect(()=>inputFacts({...context,runner:'relative.py'},'work')).toThrow();
  for(const part of ['Never test on this Host.','pi_coffee_input.administratorTest','python3 -I <runner> <root> check',
    'run <command...>','codex <prompt>','Never assume the Host username'])expect(WORK_TARGET_RULE).toContain(part);
});

it('Pi consumes the private hash once, drops expired metadata and clears aborted, custom and mismatched inputs',async()=>{
  const token=randomUUID(),hooks=new Map<string,Function[]>(),commands=new Map<string,Function>();
  vi.stubEnv('PI_COFFEE_INITIAL_MODE','work');
  vi.stubEnv('PI_COFFEE_DISPATCH_CONTROL',token);
  vi.stubEnv('COFFEE_TOOLS_TOKEN',undefined);
  const clock=vi.spyOn(Date,'now');
  try{
    await hostEnvironment({
      registerCommand(name:string,command:any){commands.set(name,command.handler);},
      on(name:string,fn:Function){hooks.set(name,[...hooks.get(name)??[],fn]);},
      registerTool(){},getActiveTools:()=>[],setActiveTools(){}
    } as any);
    const {root,...rest}=locator(),facts={root,...rest};
    const hash=createHash('sha256').update(text).digest('hex');
    const input='input '+hash+' '+Buffer.from(JSON.stringify(facts)).toString('base64url');
    const control=(args:string,secret=token)=>commands.get('coffee-dispatch-control')!(secret+' '+args,{isIdle:()=>true});
    const start=(prompt=text,messageType='user')=>hooks.get('before_agent_start')![0]({prompt,messageType},{});
    const system=()=>JSON.stringify(hooks.get('before_provider_request')![0]({payload:{messages:[]}},{model:{}}));
    await expect(control(input,'wrong')).rejects.toThrow();
    await control(input);start('transformed');start();
    expect(system()).not.toContain(root);
    await control(input);await control('clear');start();
    expect(system()).not.toContain(root);
    await control(input);start();expect(system()).toContain(root);
    hooks.get('agent_settled')![0]({aborted:true});start();expect(system()).not.toContain(root);
    await control(input);start();start('report','custom');expect(system()).not.toContain(root);
    await control(input);start();expect(system()).toContain(root);
    clock.mockReturnValue(facts.expiresAt);expect(system()).not.toContain(root);
    await expect(control(input)).rejects.toThrow();
  }finally{clock.mockRestore();vi.unstubAllEnvs();}
});

it('Pi clears the private slot if the metadata receipt is lost or arrives after expiry, without dispatching user text',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'coffee-test-pi-'));
  try{
    const factory=new RpcPiSessionFactory({cwd,sessionDir:join(cwd,'sessions'),env:{PI_COFFEE_INITIAL_MODE:'work'},
      cliPath:resolve('test/fixtures/fake-pi-rpc.mjs')});
    const session=await factory.create({sessionId:randomUUID()});
    const clock=vi.spyOn(Date,'now'),rpc=vi.spyOn(RpcClient.prototype,'prompt');
    try{
      const facts=locator();
      rpc.mockRejectedValueOnce(Error('lost receipt')).mockRejectedValueOnce(Error('lost clear')).mockResolvedValue('handled');
      await expect(session.promptWithContext!(text,undefined,facts)).rejects.toThrow('lost receipt');
      rpc.mockRejectedValueOnce(Error('still uncertain'));
      await expect(session.prompt(text)).rejects.toThrow('cleanup unconfirmed');
      rpc.mockImplementation(async message=>{
        if(message.includes(' input '))clock.mockReturnValue(facts.expiresAt);
        return 'handled';
      });
      const launch=session.promptWithContext!(text,undefined,facts);
      await expect(launch).rejects.toThrow(/expired during preparation/);
      expect(rpc.mock.calls.map(([message])=>message.split(' ')[2])).toEqual(['input','clear','clear','clear','input','clear']);
    }finally{clock.mockRestore();rpc.mockRestore();await session.stop();}
  }finally{await rm(cwd,{recursive:true,force:true});}
});

it('Codex rechecks expiry after preparation, keeps the original profile, retires stale Work rules and rejects Chat',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'coffee-test-codex-'));
  try{
    for(const mode of ['work','chat']){
      const log=join(cwd,mode+'.json'),trace=join(cwd,mode+'.jsonl');
      const factory=new CodexSessionFactory({cwd,codexHome:cwd,cliPath:process.execPath,model:'gpt-fake',
        commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],env:{PI_COFFEE_INITIAL_MODE:mode,
          FAKE_DEVELOPER_INSTRUCTIONS:revision4WorkHints.join('\n'),RUNNER_ARGS_LOG:log,FAKE_MODE_TRACE:trace}});
      try{
        const session=await factory.create({sessionId:randomUUID()});
        try{
          const instructions=JSON.parse(await readFile(log,'utf8')).developerInstructions;
          expect(instructions.split('Never test on this Host.')).toHaveLength(mode==='work'?2:1);
          if(mode==='chat'){
            expect(session.administratorTestPid!()).toBeUndefined();
            await expect(session.promptWithContext!(text,undefined,locator())).rejects.toThrow();
            continue;
          }
          const {kind,...coords}=locator();
          const clock=vi.spyOn(Date,'now');
          try{
            const launch=session.promptWithContext!(text,undefined,{kind,...coords});
            clock.mockReturnValue(coords.expiresAt);
            await expect(launch).rejects.toThrow(/expired during preparation/);
          }finally{clock.mockRestore();}
          const message='report speech instructions';
          await repeatAsOrdinary(session,message,{kind,...coords});
          const turns=(await readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.kind==='turn');
          expect(turns).toHaveLength(2);
          expect(JSON.parse(turns[0].context.pi_coffee_input.value).administratorTest).toEqual(coords);
          expect(turns[1].context).toBeUndefined();
          const history=(await session.getHistory()).entries;
          expect(history.filter(e=>e.kind==='user').map(e=>e.text)).toEqual([message,message]);
          expect(history.filter(e=>e.kind==='assistant').map(e=>JSON.parse(e.text).instructions)).toEqual(['NATIVE_DEFAULT','NATIVE_DEFAULT']);
        }finally{await session.stop();}
      }finally{await factory.close();}
    }
  }finally{await rm(cwd,{recursive:true,force:true});}
},20_000);

// Real native clients, fixture models only. Older Codex notices may remain
// beside the original user entry. Compare the new developer and user blocks.
const cli=process.env.PI_COFFEE_MODE_TEST_CLI;
for(const engine of ['pi','codex'] as const)it.skipIf(engine==='codex'&&!cli)(
  engine+' sends the coordinates in system context only and never reissues them for identical ordinary text',async()=>{
    const cwd=await mkdtemp(join(tmpdir(),'coffee-test-wire-')),agent=join(cwd,'agent'),sessions=join(cwd,'sessions');
    const payloads:any[]=[];
    const server=createServer(localProvider([],body=>{payloads.push(body);}));
    server.listen(0,'127.0.0.1');await once(server,'listening');
    try{
      const url='http://127.0.0.1:'+(server.address() as any).port+'/v1';
      const env:Record<string,string>={HOME:cwd,USERPROFILE:cwd,CODEX_SQLITE_HOME:cwd,PI_OFFLINE:'1',PI_COFFEE_INITIAL_MODE:'work'};
      for(const key of Object.keys(process.env))if(/TOKEN|API_KEY|AUTH|PASSWORD|SECRET/i.test(key))env[key]='';
      await mkdir(agent);
      await writeFile(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:url,api:'openai-completions',
        apiKey:'synthetic',models:[{id:'fixture',name:'fixture',reasoning:false,input:['text'],contextWindow:128000,maxTokens:2048}]}}}));
      await writeFile(join(cwd,'config.toml'),['model_provider="fixture"','check_for_update_on_startup=false',
        '[model_providers.fixture]','name="fixture"','base_url="'+url+'"','wire_api="responses"',
        'requires_openai_auth=false','request_max_retries=0','stream_max_retries=0'].join('\n'));
      const factory=engine==='codex'?
        new CodexSessionFactory({cliPath:cli,cwd,codexHome:cwd,model:'gpt-6-luna',env,sandbox:'read-only',approvalPolicy:'never'}):
        new RpcPiSessionFactory({cwd,agentDir:agent,sessionDir:sessions,model:'fixture',provider:'fixture',env,
          args:['--offline','--no-skills','--no-extensions']});
      const facts=locator();
      try{
        const session=await factory.create({sessionId:randomUUID()});
        try{
          expect(session.administratorTestPid!()).toBeGreaterThan(0);
          await expect(session.promptWithContext!('/review',undefined,facts)).rejects.toThrow();
          await expect(session.promptWithContext!(text,undefined,{...facts,expiresAt:0})).rejects.toThrow();
          await repeatAsOrdinary(session,text,facts);
          expect(payloads).toHaveLength(2);
        }finally{await session.stop();}
      }finally{if(factory instanceof CodexSessionFactory)await factory.close();}
      for(const [i,payload] of payloads.entries()){
        const messages=payload.input??payload.messages;
        const latest=engine==='codex'?messages.slice(messages.findLastIndex((m:any)=>m.role==='assistant')+1):messages;
        const system=JSON.stringify(latest.filter((m:any)=>['developer','system'].includes(m.role)));
        expect(system.includes(facts.root)).toBe(i===0);
        expect(system.includes(facts.runner)).toBe(i===0);
        const users=messages.filter((m:any)=>m.role==='user');
        expect(users.at(-1).content).toEqual([expect.objectContaining({text})]);
        expect(JSON.stringify(users)).not.toContain(facts.root);
      }
      if(engine==='pi'){
        const histories=(await readdir(sessions,{recursive:true})).filter(name=>name.endsWith('.jsonl'));
        expect(histories.length).toBeGreaterThan(0);
        for(const name of histories)expect(await readFile(join(sessions,name),'utf8')).not.toContain(facts.root);
      }
    }finally{server.closeAllConnections();server.close();await rm(cwd,{recursive:true,force:true});}
  },40_000);

it('rechecks the restored native goal before the first Web notification without changing its state',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'coffee-test-restored-'));
  const make=()=>new CodexSessionFactory({cwd,codexHome:cwd,cliPath:process.execPath,model:'gpt-fake',
    commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],env:{PI_COFFEE_INITIAL_MODE:'work'}});
  const first=make(),restored=make();
  try{
    const session=await first.create({sessionId:randomUUID()});
    const id=session.getHistoryBinding!();
    await session.runCommand!('goal','work already active');
    await session.stop();await first.close();
    const resumed=await restored.create({sessionId:id,requireExisting:true});
    try{
      await expect(resumed.promptWithContext!(text,undefined,locator())).rejects.toThrow(/idle Codex goal|Host test input unavailable/);
      expect(await resumed.runCommand!('goal','')).toMatchObject({goal:{status:'active',objective:'work already active'}});
      expect((await resumed.getHistory()).entries.filter(row=>row.kind==='user')).toEqual([]);
    }finally{await resumed.stop();}
  }finally{await first.close();await restored.close();await rm(cwd,{recursive:true,force:true});}
});

it('rejects a resumed Pi GoalPlus dispatch even if the foreground looks idle',async()=>{
  const {resolveHostPiExtensions}=await import('../src/host/pi-extensions.js');
  const cwd=await mkdtemp(join(tmpdir(),'coffee-test-goal-'));
  const factory=new RpcPiSessionFactory({
    cliPath:resolve('test/fixtures/pi-goalplus-recovery.mjs'),cwd,sessionDir:join(cwd,'sessions'),
    extensions:resolveHostPiExtensions({PI_COFFEE_XAI_OAUTH:'off',PI_COFFEE_SUBAGENTS:'off',PI_COFFEE_WEB:'off',
      PI_COFFEE_LSP:'off',PI_COFFEE_HANDOFF:'off',PI_COFFEE_GOALPLUS:'on'}),
    env:{PI_COFFEE_INITIAL_MODE:'work',FIXTURE_PI_GOAL:'resumed',FIXTURE_PI_INPUTS:join(cwd,'issued')}
  });
  try{
    const session=await factory.create({sessionId:randomUUID()});
    try{
      expect((await session.getState()).isStreaming).toBe(false);
      await expect(session.promptWithContext!(text,undefined,locator())).rejects.toThrow(/idle Pi goal/);
      await expect(readFile(join(cwd,'issued'),'utf8')).rejects.toMatchObject({code:'ENOENT'});
    }finally{await session.stop();}
  }finally{await rm(cwd,{recursive:true,force:true});}
});
