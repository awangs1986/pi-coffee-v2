import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createServer, type ServerResponse} from 'node:http';

type Request = {path:string; route:string; authenticated:boolean; body:any};
export function requestNonce(res:ServerResponse, model:string, name = 'coffee_read_nonce') {
  const call = {index:0, id:randomUUID(), type:'function', function:{name, arguments:'{'}};
  res.writeHead(200, {'content-type':'text/event-stream'});
  for (const part of [call, {index:0, function:{arguments:'}'}}]) {
    res.write('data: ' + JSON.stringify({model, choices:[{delta:{tool_calls:[part]}}]}) + '\n\n');
  }
  res.write('data: ' + JSON.stringify({model, choices:[{delta:{}, finish_reason:'tool_calls'}]}) + '\n\n');
  res.end('data: ' + JSON.stringify({model, choices:[], usage:{prompt_tokens:5, completion_tokens:4}}) +
    '\n\ndata: [DONE]\n\n');
}
export function reply(res:ServerResponse, pieces = ['synthetic ', 'reply'], model = 'deepseek-v4.1-flash') {
  res.writeHead(200, {'content-type':'text/event-stream'});
  const send = (choices:unknown[], usage?:unknown) =>
    res.write('data: ' + JSON.stringify({model, choices, usage}) + '\n\n');
  for (const content of pieces) send([{delta:{content}}]);
  send([{delta:{}, finish_reason:'stop'}]);
  send([], {prompt_tokens:3, completion_tokens:2});
  res.end('data: [DONE]\n\n');
}

// Synthetic messages only. Never retain request headers or bearer values.
export async function loopbackGo(answer:(res:ServerResponse, request:Request) => void = res => reply(res)) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const data of req.setEncoding('utf8')) raw += data;
    const request = {path:req.url!, route:String(req.headers['x-opencode-session']),
      authenticated:!!req.headers.authorization, body:JSON.parse(raw)};
    requests.push(request);
    answer(res, request);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Unexpected loopback address');
  return {
    target:{mode:'loopback' as const, port:address.port}, requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
