import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {codexTools,registryEndpoint,requestTool} from './client.js';

// JSON-RPC sequence numbers may restart when the MCP bridge reconnects.
const clientInstance=randomUUID();
const endpoint=registryEndpoint();
if(!endpoint)throw Error('Missing scoped Coffee Tools endpoint');
const pending=new Map<string|number,AbortController>();
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('close',()=>{for(const request of pending.values())request.abort();});
input.on('line',line=>{
 let frame;
 try{frame=JSON.parse(line);}catch{return;}
 const {id,method,params}=frame??{};
 if(method==='notifications/cancelled'){pending.get(params?.requestId)?.abort();return;}
 if(typeof id!=='string'&&typeof id!=='number')return;
 const send=(body:object)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...body})+'\n');
 if(method==='initialize')return send({result:{protocolVersion:params?.protocolVersion??'2025-06-18',capabilities:{tools:{}},instructions:'Search for test environments and remote GUI capabilities, then use the matching tool with the returned handle and arguments. Check the outcome before continuing.',serverInfo:{name:'coffee_tools',version:'1.0.0'}}});
 if(method==='ping')return send({result:{}});
 if(method==='tools/list')return send({result:{tools:codexTools}});
 if(method!=='tools/call'||!codexTools.some(t=>t.name===params?.name)||pending.has(id))return send({error:{code:-32601,message:'Unavailable method'}});
 const controller=new AbortController();
 pending.set(id,controller);
 void requestTool(endpoint,params.name,params.arguments,controller.signal,id,undefined,undefined,clientInstance).then(result=>send({result}))
  .catch(()=>send({result:{isError:true,content:[{type:'text',text:'Coffee tools unavailable. Do not replay input.'}]}}))
  .finally(()=>pending.delete(id));
});
