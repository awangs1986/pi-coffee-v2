import {randomUUID, randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {ToolRegistry, refused, type Active} from '../../../src/host/tool-registry/registry.js';
import type {Workspaces} from '../../../src/host/workspaces.js';
import {json, readJson} from '../../../src/shared/http.js';

// No real device adapter, credentials, transport, or default runner exist in
// this fixture. The registry owns discovery, handle/schema checks and dispatch.
export class SyntheticTarget {
  generation = randomUUID();
  target = 'synthetic';
  revoked = false;
  fail = false;
  private readonly grantedGeneration = this.generation;
  private readonly grantedTarget = this.target;
  private consumed = false;
  expiresAt = Date.now() + 120000;
  readonly receipts: {operationId:string; nonce:string; purpose:string; target:string}[] = [];
  constructor(readonly owner:string, readonly task:string, readonly purpose:'testing'|'sshme') {}

  async open(scope:string, workspaces:Workspaces, id:string) {
    const task = await workspaces.lookup(id);
    if (scope !== this.owner || id !== this.task || task?.workspaceKind !== 'project'
        || task.engine !== 'antigravity') return;
    const {grantedGeneration:generation, grantedTarget:target, purpose} = this;
    const token = randomBytes(32).toString('base64url');
    const stop = new AbortController();
    const denied = () => this.revoked || this.consumed ? 'revoked' : this.expiresAt <= Date.now() ? 'expired' :
      this.generation !== generation || this.target !== target || this.purpose !== purpose ? 'binding_changed' : undefined;
    const registry = new ToolRegistry('work', {
      'fixture.read':async () => ({
        invoke:async (_args, signal, operationId) => {
          if (signal.aborted || denied()) return refused(denied() ?? 'cancelled');
          if (purpose === 'sshme') this.consumed = true;
          if (this.fail) return {status:'error', reason:'synthetic_failure', dispatch:'not_sent'};
          const receipt = {operationId, nonce:randomUUID(), purpose, target};
          this.receipts.push(receipt);
          return {...receipt, status:'observed'};
        },
      }),
    });
    if (!registry.register({
      name:'fixture.read', version:1, providerId:'synthetic', entrypointId:'fixture.read',
      description:'Read the current random verification value for this isolated Work task.',
      tags:['verification'], aliases:['nonce'], effect:'read', priority:1, scopes:['work'], timeoutMs:3000,
      inputSchema:{type:'object', properties:{}, additionalProperties:false},
    })) throw Error('Synthetic tool registration failed');

    let selected:{handle:string; active:Active}|undefined;
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/mcp' || req.headers.authorization !== 'Bearer ' + token) {
        json(res, 403, {}); return;
      }
      try {
        const frame = await readJson(req, 4096);
        const send = (result:unknown) => json(res, 200, {jsonrpc:'2.0', id:frame.id, result});
        if (frame.method === 'initialize') return send({protocolVersion:'2025-06-18',
          capabilities:{tools:{}}, serverInfo:{name:'coffee_tools', version:'1.0'}});
        if (frame.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
        const nativeId = frame.params?._meta?.sessionId;
        const current = async () => {
          const now = await workspaces.lookup(id);
          return !stop.signal.aborted && !denied() && now?.workspaceKind === 'project' && now.cwd === task.cwd
            && !now.archived && !now.cleanupStarted && !now.workspaceRemoved && now.engine === 'antigravity'
            && now.nativeBinding?.state === 'bound' && !!nativeId && now.nativeBinding.id === nativeId;
        };
        if (frame.method === 'tools/list') {
          selected = undefined;
          if (denied()) return send({tools:[]});
          const active:Active = {turn:randomUUID(), target:JSON.stringify([scope,id,generation,purpose,target]),
            mode:'observe', current};
          const match = registry.search({query:'fixture.read'}, active).matches[0];
          if (!match) return send({tools:[]});
          selected = {handle:match.handle, active};
          return send({tools:[{name:'coffee_read_nonce', description:match.description,
            inputSchema:match.inputSchema, _meta:{handle:match.handle}}]});
        }
        if (frame.method !== 'tools/call') { json(res, 400, {}); return; }
        const report = (value:Record<string,unknown>) => send({isError:value.status !== 'observed',
          content:[{type:'text', text:JSON.stringify(value)}]});
        const ticket = selected;
        selected = undefined; // Consume before awaiting. No automatic retry.
        if (!ticket || frame.params?.name !== 'coffee_read_nonce' || frame.params?._meta?.handle !== ticket.handle) {
          return report(refused('stale_handle'));
        }
        if (denied() || !await current()) return report(refused(denied() ?? 'binding_changed'));
        return report(await registry.call({handle:ticket.handle, arguments:frame.params.arguments}, ticket.active, stop.signal));
      } catch { json(res, 400, {}); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('MCP unavailable');
    return {url:'http://127.0.0.1:' + address.port + '/mcp', token, dispose() {
      stop.abort(); server.closeAllConnections(); server.close(); void registry.close();
    }};
  }
}
