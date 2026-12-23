import {expect,it} from 'vitest';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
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
 expect(await call({toolName:'read'},{})).toBeUndefined();
 const clean=hooks.get('before_provider_request')![0];
 const keep={type:'function',name:'read'};
 const result=await clean({payload:{tools:[keep,{type:'computer_use_preview'},{type:'function',function:{name:'coffee_desktop_inspect'}}]}},{});
 expect(result.tools).toEqual([keep]);
 const google=await clean({payload:{tools:[{computerUse:{}},{functionDeclarations:[{name:'read'},{name:'browser_click'}]}]}},{});
 expect(google.tools).toEqual([{functionDeclarations:[{name:'read'}]}]);
});

it('quarantines an inherited GUI MCP server under a custom name, preserving unrelated tools on new and resumed threads',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-gui-servers-'));
 const home=join(root,'codex');await mkdir(home);
 const factory=new CodexSessionFactory({cwd:root,cliPath:process.execPath,
  commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],codexHome:home,env:{FAKE_GUI_MCP:'yes'}});
 try{
  const session=await factory.create({sessionId:'gui'});
  await session.stop();
  const again=await factory.create({sessionId:'gui'});
  await again.stop();
 }finally{await factory.close();await rm(root,{recursive:true,force:true});}
});
