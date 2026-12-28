import {randomUUID} from 'node:crypto';

export async function connectMcp(servers, sessionId) {
  if (!servers.length) return;
  const [server] = servers;
  const authorization = server?.headers?.[0]?.value;
  if (servers.length !== 1 || server?.type !== 'http' || server.name !== 'coffee_tools' ||
      !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(server.url) ||
      !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(authorization)) throw Error('Invalid MCP endpoint');
  async function rpc(method, params, signal) {
    const id = method.startsWith('notifications/') ? undefined : randomUUID();
    const timeout = AbortSignal.timeout(5000);
    const response = await fetch(server.url, {
      method:'POST', redirect:'error', signal:signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers:{authorization, 'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0', method, id, params}),
    });
    if (!response.ok) throw Error('No MCP result');
    if (!id) return;
    const frame = await response.json();
    if (frame.jsonrpc !== '2.0' || frame.id !== id || !frame.result) throw Error('Unmatched MCP result');
    return frame.result;
  }
  await rpc('initialize', {protocolVersion:'2025-06-18', clientInfo:{name:'agy-simulation', version:'1.0'}, capabilities:{}});
  await rpc('notifications/initialized', {});
  return async signal => {
    const {tools} = await rpc('tools/list', {_meta:{sessionId}}, signal);
    const entry = tools.find(value => value.name === 'coffee_read_nonce');
    if (!entry) return;
    const {name, description, inputSchema:parameters} = entry;
    return {
      schema:{type:'function', function:{name, description, parameters}},
      async invoke(args) {
        const packet = await rpc('tools/call', {name, arguments:args, _meta:{sessionId, handle:entry._meta.handle}}, signal);
        return JSON.parse(packet.content[0].text);
      },
    };
  };
}
