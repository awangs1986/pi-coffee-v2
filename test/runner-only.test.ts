import {expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';

it('refuses an effective native desktop override before sending any input, even without Runner',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-no-native-'));
 const home=join(root,'codex');await mkdir(home);
 const factory=new CodexSessionFactory({cwd:root,cliPath:process.execPath,
  commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],codexHome:home,env:{FAKE_FORCE_NATIVE_GUI:'yes'}});
 try{
  await expect(factory.create({sessionId:'desk'})).rejects.toThrow('desktop_policy_unverified');
 }finally{await factory.close();await rm(root,{recursive:true,force:true});}
});

import hostEnvironment from '../src/host/pi-environment-extension.js';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
it('Pi drops native tools on load and dynamic changes, denies calls and filters each provider payload',async()=>{
 const hooks=new Map<string,Function[]>();
 let tools=['read','coffee_desktop_run','computer_use_preview','mcp__playwright__browser_click'];
 const api={
  registerTool(){},registerCommand(){},
  getActiveTools:()=>tools,setActiveTools:(values:string[])=>{tools=values;},
  on(name:string,fn:Function){hooks.set(name,[...hooks.get(name)??[],fn]);}
 } as unknown as ExtensionAPI;
 await hostEnvironment(api);
 for(const fn of hooks.get('session_start')??[])await fn({},{});
 expect(tools).toEqual(['read']);
 tools.push('desktop.run');
 for(const fn of hooks.get('before_agent_start')??[])await fn({systemPrompt:'',prompt:'hello'},{});
 expect(tools).toEqual(['read']);
 const call=hooks.get('tool_call')![0];
 expect(await call({toolName:'computer_use'},{})).toMatchObject({block:true});
 expect(await call({toolName:'remoteControl'},{})).toMatchObject({block:true});
 expect(await call({toolName:'read'},{})).toBeUndefined();
 const clean=hooks.get('before_provider_request')![0];
 const keep={type:'function',name:'read'};
 const result=await clean({payload:{tools:[keep,{type:'computer_use_preview'},{type:'function',function:{name:'coffee_desktop_inspect'}}]}},{});
 expect(result.tools).toEqual([keep]);
 const google=await clean({payload:{tools:[{computerUse:{}},{functionDeclarations:[{name:'read'},{name:'browser_click'}]}]}},{});
 expect(google.tools).toEqual([{functionDeclarations:[{name:'read'}]}]);
 const nested=await clean({payload:{config:{tools:[{functionDeclarations:[{name:'read'},{name:'computer_use'}]}]},
  toolConfig:{tools:[{toolSpec:{name:'remote_control'}},{toolSpec:{name:'read'}}]}}},{});
 expect(nested.config.tools).toEqual([{functionDeclarations:[{name:'read'}]}]);
 expect(nested.toolConfig.tools).toEqual([{toolSpec:{name:'read'}}]);
});

it('Pi rejects stale managed Work capabilities inherited by ordinary Chat',async()=>{
 vi.stubEnv('PI_COFFEE_INITIAL_MODE','chat');
 vi.stubEnv('COFFEE_TOOLS_URL','http://127.0.0.1:1/coffee-tools');
 vi.stubEnv('COFFEE_TOOLS_TOKEN','fixture');
 vi.stubEnv('PI_COFFEE_PEER_TOKEN',undefined);
 const hooks=new Map<string,Function[]>();
 let tools=['read','coffee_tools_call','coffee_tools_search'];
 try{
  await hostEnvironment({registerCommand(){},registerTool(){},getActiveTools:()=>tools,setActiveTools:(list:string[])=>{tools=list;},
   on(name:string,fn:Function){hooks.set(name,[...hooks.get(name)??[],fn]);}} as unknown as ExtensionAPI);
  for(const hook of hooks.get('session_start')??[])await hook({},{});
  expect(tools).toEqual(['read']);
  expect(await hooks.get('tool_call')![0]({toolName:'coffee_tools_search'},{})).toMatchObject({block:true});
  const safe=await hooks.get('before_provider_request')![0]({payload:{tools:[
   {type:'function',function:{name:'coffee_tools_call'}},{name:'read'}
  ]}},{});
  expect(safe.tools).toEqual([{name:'read'}]);
 }finally{vi.unstubAllEnvs();}
});

it.each(['none','work','chat'])('quarantines inherited GUI servers on new and resumed Codex threads with %s access',async access=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-gui-servers-'));
 const home=join(root,'codex');await mkdir(home);
 const factory=new CodexSessionFactory({cwd:root,cliPath:process.execPath,
  coffeeTools:access==='none'?undefined:async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'fixture',assistanceOnly:access==='chat'}),
  commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],codexHome:home,env:{FAKE_GUI_MCP:'yes'}});
 try{
  const session=await factory.create({sessionId:'gui'});
  await session.stop();
  const again=await factory.create({sessionId:'gui'});
  await again.stop();
  const trace=await readFile(join(home,'gui-checks.log'),'utf8');
  expect(trace.trim().split('\n')).toEqual(['thread/start','thread/resume']);
 }finally{await factory.close();await rm(root,{recursive:true,force:true});}
});
