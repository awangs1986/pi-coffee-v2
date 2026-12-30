import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {expect,vi} from 'vitest';
import piExtension from '../../plugin/runtime/pi/pi-environment-extension.js';

type Endpoint={url:string;token:string};
type Bridge={invoke:(name:string,args:object)=>Promise<any>};

// The only connection in these fixtures is the synthetic loopback Host.
// Exercise the same Pi extension and JSON-RPC entrypoint as a managed Work.
export async function throughWorkTools(engine:'pi'|'codex',endpoint:Endpoint,run:(bridge:Bridge)=>Promise<void>){
 if(engine==='pi'){
  vi.stubEnv('PI_COFFEE_INITIAL_MODE','work');
  vi.stubEnv('COFFEE_TOOLS_URL',endpoint.url);
  vi.stubEnv('COFFEE_TOOLS_TOKEN',endpoint.token);
  vi.stubEnv('PI_COFFEE_PEER_TOKEN',undefined);
  vi.stubEnv('PI_COFFEE_MISHU_TOKEN',undefined);
  const tools=new Map<string,any>(),hooks=new Map<string,Function[]>();
  let active=['read','browser_click','computer_use'],id=0;
  const api={registerCommand(){},registerTool(tool:any){tools.set(tool.name,tool);},
   getActiveTools:()=>active,setActiveTools:(values:string[])=>{active=values;},
   on(name:string,fn:Function){hooks.set(name,[...hooks.get(name)??[],fn]);}} as unknown as ExtensionAPI;
  try{
   await piExtension(api);
   for(const hook of hooks.get('session_start')??[])await hook({},{});
   expect(active).toEqual(['read','coffee_tools_search','coffee_tools_call']);
   expect(tools.get('coffee_tools_search').parameters.properties.origin.enum).toEqual(['testing','sshme']);
   const check=hooks.get('tool_call')![0];
   expect(await check({toolName:'mcp__playwright__browser_click'},{})).toMatchObject({block:true});
   await run({invoke:async(name,args)=>{
    const toolName=name==='search'?'coffee_tools_search':'coffee_tools_call';
    expect(await check({toolName},{})).toBeUndefined();
    const response=await tools.get(toolName).execute('call-'+(++id),args,undefined,undefined,
     {model:{provider:'fixture',id:'text',input:['text']}});
    return {isError:response.details.isError,report:JSON.parse(response.content[0].text)};
   }});
  }finally{vi.unstubAllEnvs();}
  return;
 }
 const child=spawn(process.execPath,[resolve('dist/src/host/tool-registry/mcp.js')],{
  stdio:['pipe','pipe','ignore'],env:{SystemRoot:process.env.SystemRoot,COFFEE_TOOLS_URL:endpoint.url,COFFEE_TOOLS_TOKEN:endpoint.token}});
 const exited=once(child,'close');
 const output=createInterface({input:child.stdout})[Symbol.asyncIterator]();
 let sequence=0;
 async function rpc(method:string,params:object){
  const id=++sequence;
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  const line=await output.next();
  if(line.done)throw Error('Coffee MCP bridge closed before replying');
  const result=JSON.parse(line.value);
  expect(result.id).toBe(id);
  expect(result.error).toBeUndefined();
  return result.result;
 }
 try{
  await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const {tools}=await rpc('tools/list',{});
  expect(tools.map((t:any)=>t.name)).toEqual(['search','target','exec','transfer','status','inspect','run','report','select']);
  expect(tools[0].inputSchema.properties.origin.enum).toEqual(['testing','sshme']);
  expect(JSON.stringify(tools)).not.toContain(endpoint.token);
  await run({invoke:async(name,args)=>{
   const result=await rpc('tools/call',{name,arguments:args});
   return {isError:result.isError,report:JSON.parse(result.content[0].text)};
  }});
 }finally{
  child.stdin.end();
  await exited;
 }
}
