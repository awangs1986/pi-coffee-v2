import {expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {coffeeInventory,coffeeModelImages} from '../plugin/runtime/codex/coffee-policy.js';
import {CodexSessionFactory} from '../plugin/runtime/codex/codex-adapter.js';
import {codexTools,fixedTools,projectModelReport} from '../src/host/tool-registry/client.js';
import piExtension from '../plugin/runtime/pi/pi-environment-extension.js';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

const names=['search','target','exec','transfer','status','inspect','run','report','select'];
const tools=Object.fromEntries(names.map(name=>[name,{name}]));
const inventory=(entries:unknown)=>({data:[{name:'coffee_tools',tools:entries}]});
it('requires the complete named inventory including report before enabling Coffee Tools',async()=>{
 expect(codexTools.map(t=>t.name)).toEqual(names);
 expect(fixedTools.map(t=>t.name)).toEqual(['search','call']);
 const request=vi.fn()
   .mockRejectedValueOnce(Error('starting'))
   .mockResolvedValueOnce({data:[]})
   .mockResolvedValueOnce(inventory({search:{}}))
   .mockResolvedValueOnce(inventory({...tools,report:null}))
   .mockResolvedValueOnce(inventory({...tools,call:{}}))
   .mockResolvedValueOnce(inventory({...tools,remote_control:{name:'remote_control'}}))
   .mockResolvedValueOnce({data:[{name:'coffee_tools',tools,toolsError:'pending'}]})
   .mockResolvedValueOnce(inventory(tools));
 expect(await coffeeInventory({request,alive:true},'new')).toBe(true);
 expect(request).toHaveBeenCalledTimes(8);
 for(const [method,params] of request.mock.calls){
  expect(method).toBe('mcpServerStatus/list');
  expect(params).toEqual({threadId:'new',serverName:'coffee_tools',detail:'toolsAndAuthOnly'});
 }
 const incomplete=vi.fn().mockResolvedValue(inventory({search:{}}));
 expect(await coffeeInventory({request:incomplete,alive:true},'resumed',20)).toBe(false);
});

it('publishes fresh model capability on native thread creation, model change and resume without a prompt',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-client-'));
 const updates:{ready:boolean;images:boolean}[]=[];
 const factory=new CodexSessionFactory({
  cwd:root,codexHome:join(root,'native'),model:'gpt-fake',cliPath:process.execPath,
  commandArgs:[resolve('test/fixtures/fake-codex-app-server.mjs')],
  coffeeTools:async()=>({url:'http://127.0.0.1:1/coffee-tools',token:'test',updateClient:value=>updates.push(value)}),
 });
 try{
  const session=await factory.create({sessionId:'work'});
  expect(updates.at(-1)).toEqual({ready:true,images:true});
  await session.setModel('codex','gpt-fake-mini');
  expect(updates.at(-1)).toEqual({ready:true,images:false});
  await session.stop();
  const count=updates.length;
  const resumed=await factory.create({sessionId:'work'});
  expect(updates.slice(count)).toEqual([{ready:false,images:false},{ready:true,images:false}]);
  expect((await resumed.getState()).messageCount).toBe(0);
  await resumed.stop();
 }finally{await factory.close();await rm(root,{recursive:true,force:true});}
});

it('rechecks only timed-out Codex metadata once and never guesses image support',async()=>{
 const timeout=Error('Codex metadata request timed out: model/list');
 const request=vi.fn().mockRejectedValueOnce(timeout)
  .mockResolvedValueOnce({data:[{model:'vision',inputModalities:['text','image']}]});
 expect(await coffeeModelImages({request},'vision')).toBe(true);
 expect(request.mock.calls.map(([method])=>method)).toEqual(['model/list','model/list']);
 request.mockReset().mockRejectedValue(timeout);
 expect(await coffeeModelImages({request},'vision')).toBe(false);
 expect(request).toHaveBeenCalledTimes(2);
 request.mockReset().mockRejectedValue(Error('Preparation cancelled'));
 expect(await coffeeModelImages({request},'vision')).toBe(false);
 expect(request).toHaveBeenCalledTimes(1);
});

it('does not infer visual credentials from the model name, a stale frame, or a non-image payload',async()=>{
 const request=vi.fn().mockResolvedValue({data:[{model:'known',inputModalities:['image','text']}]});
 expect(await coffeeModelImages({request},'unknown')).toBe(false);
 expect(await coffeeModelImages({request},'known')).toBe(true);
 request.mockRejectedValueOnce(Error('unavailable'));
 expect(await coffeeModelImages({request},'known')).toBe(false);
 const report={status:'observed',view:'usable',image:{mimeType:'image/png',data:'PRIVATE'},frame:'PRIVATE',
  controls:[{id:'named'}],visual:{canWatch:true,clickable:true},guidance:{actions:['click','waitChange']}};
 expect(projectModelReport(report,true)).toEqual(report);
 for(const safe of [projectModelReport(report,false),projectModelReport({...report,image:undefined},true)]){
  expect(safe).toMatchObject({status:'observed',view:'usable',controls:[{id:'named'}],imageDelivered:false,visual:{canWatch:false,clickable:false}});
  expect(safe).not.toHaveProperty('frame');
  expect(safe).not.toHaveProperty('guidance');
  expect(JSON.stringify(safe)).not.toContain('PRIVATE');
 }
});

it('Pi drops incomplete tools, verifies reactivation and refuses a stale call without its paired search',async()=>{
 vi.stubEnv('PI_COFFEE_INITIAL_MODE','work');
 vi.stubEnv('COFFEE_TOOLS_URL','http://127.0.0.1:1/coffee-tools');
 vi.stubEnv('COFFEE_TOOLS_TOKEN','test');
 let active=['read'],dropSearch=true;
 const hooks=new Map<string,Function[]>();
 const api={
  registerCommand(){},registerTool(){},
  getActiveTools:()=>active,setActiveTools:(names:string[])=>{active=names.filter(name=>!dropSearch||name!=='coffee_tools_search');},
  on(name:string,fn:Function){hooks.set(name,[...hooks.get(name)??[],fn]);},
 } as unknown as ExtensionAPI;
 try{
  await piExtension(api);
  const restore=async()=>{for(const fn of hooks.get('session_start')??[])await fn({},{});};
  await restore();
  expect(active).toEqual(['read']);
  dropSearch=false;
  await restore();
  expect(active).toEqual(['read','coffee_tools_search','coffee_tools_call']);
  active=['read','coffee_tools_call'];
  expect(await hooks.get('tool_call')![0]({toolName:'coffee_tools_call'},{})).toEqual({block:true,reason:'coffee_client_incomplete'});
 }finally{vi.unstubAllEnvs();}
});
