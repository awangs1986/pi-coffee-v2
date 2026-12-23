import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {Type} from 'typebox';
import {PEER_DESCRIPTION,PEER_TOOL,parsePeerInput} from '../shared/conversation-relay.js';

export const parameters = Type.Object({
  action:Type.Union(['list','context','send','start','stop','delivery'].map(value => Type.Literal(value))),
  target:Type.Optional(Type.String({description:'Partner conversation ID'})),
  query:Type.Optional(Type.String({description:'Filter partner conversations by title or ID'})),
  cursor:Type.Optional(Type.String({description:"olderCursor from the previous context page"})),
  text:Type.Optional(Type.String({description:'Instruction for a send or start'})),
  requestId:Type.Optional(Type.String({description:'Unique per instruction, required for send, start and delivery. Reuse on retry.'})),
},{additionalProperties:false});

export async function callPeer(args:unknown, signal?:AbortSignal) {
  const input = parsePeerInput(args);
  if (!input) throw Error('Invalid conversation request. Send and start require a stable requestId.');
  const url = process.env.PI_COFFEE_PEER_URL, token = process.env.PI_COFFEE_PEER_TOKEN;
  if (!url || !token) throw Error('No conversation partner configured');
  const timeout = AbortSignal.timeout(120000);
  const response = await fetch(url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify(input),signal:signal ? AbortSignal.any([timeout,signal]) : timeout});
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Conversation operation failed');
  return result;
}

async function stdio() {
  const lines = createInterface({input:process.stdin});
  for await (const line of lines) {
    let message;
    try {message = JSON.parse(line);} catch {continue;}
    if (message?.id === undefined) continue;
    const frame = {jsonrpc:'2.0',id:message.id};
    try {
      let result;
      switch (message.method) {
        case 'initialize':
          result = {protocolVersion:message.params?.protocolVersion ?? '2024-11-05',capabilities:{tools:{}},serverInfo:{name:'pi-coffee-peer',version:'1'}};break;
        case 'ping': result = {};break;
        case 'tools/list': result = {tools:[{name:PEER_TOOL,description:PEER_DESCRIPTION,inputSchema:parameters}]};break;
        case 'tools/call':
          if (message.params?.name !== PEER_TOOL) throw Error('Unknown tool');
          result = {content:[{type:'text',text:JSON.stringify(await callPeer(message.params.arguments))}]};break;
        default: process.stdout.write(JSON.stringify({...frame,error:{code:-32601,message:'Unknown method'}})+'\n');continue;
      }
      process.stdout.write(JSON.stringify({...frame,result})+'\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({...frame,result:{isError:true,content:[{type:'text',text:error instanceof Error ? error.message : 'Request failed'}]}})+'\n');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = !process.argv[2] || process.argv[2] === '--help'
    ? Promise.resolve(console.log(JSON.stringify({description:PEER_DESCRIPTION,parameters})))
    : process.argv[2] === '--mcp' ? stdio() :
    Promise.resolve().then(() => callPeer(JSON.parse(process.argv[2] ?? '{}'))).then(value => console.log(JSON.stringify(value)));
  run.catch(error => {console.error(error.message);process.exitCode=1;});
}
