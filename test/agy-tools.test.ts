import {randomUUID} from 'node:crypto';
import {expect, it} from 'vitest';
import {open, prepare} from './fixtures/v2-work.mjs';
import {loopbackGo, reply, requestNonce} from './fixtures/agy/loopback.js';
import {withWorkbench, type Account} from './fixtures/agy/workbench.js';
import {SyntheticTarget} from './fixtures/agy/tools.js';

function provider(name = 'coffee_read_nonce') {
  return loopbackGo((res, {body}) => {
    const last = body.messages.at(-1);
    if (last.role === 'tool') return reply(res, [JSON.parse(last.content).nonce]);
    requestNonce(res, body.model, name);
  });
}

const id = 'nonce-work';
async function ask(account:Account, requestId:string) {
  const client = await open(account, id);
  client.send({type:'prompt', requestId, text:'Read the current synthetic verification value.'});
  return client;
}
async function approve(client:Awaited<ReturnType<typeof ask>>, choice = 'allow', before?:() => void) {
  const pending = (await client.next((f:any) => f.event?.type === 'native_request')).event;
  expect(pending.title).toBe('coffee_read_nonce');
  before?.();
  client.send({type:'ui_response', requestId:'permission', id:pending.id, value:choice});
}

it('discovers the task-scoped Coffee tool on new and load, then binds each approved result to its call', async () => {
  const upstream = await provider(), tools = new SyntheticTarget('alice', id, 'testing');
  async function exercise(account:Account, requestId:string) {
    const client = await ask(account, requestId);
    await approve(client);
    expect((await client.next((f:any) => f.event?.type === 'run_completed')).event.status).toBe('completed');
    const outcomes=(await account.evidence()).filter(e=>e.method==='model/result').slice(-2);
    expect(outcomes).toMatchObject([
      {mode:'loopback',outcome:'tool_calls',inputTokens:5,outputTokens:4},
      {mode:'loopback',outcome:'stop',inputTokens:3,outputTokens:2},
    ]);
    const result = tools.receipts.at(-1)!;
    const completion = upstream.requests.at(-1)!.body;
    const request = upstream.requests.at(-2)!.body;
    expect(request.tools).toMatchObject([{type:'function', function:{name:'coffee_read_nonce'}}]);
    expect(JSON.stringify(request)).not.toContain(result.nonce);
    expect(completion.messages.at(-1).tool_call_id).toBe(completion.messages.at(-2).tool_calls[0].id);
    expect(JSON.parse(completion.messages.at(-1).content)).toMatchObject({
      purpose:'testing', target:'synthetic', status:'observed', nonce:result.nonce, operationId:result.operationId,
    });
    expect(client.frames.some((f:any) => f.event?.type === 'message_completed' && f.event.text === result.nonce)).toBe(true);
  }
  try {
    await withWorkbench({alice:{...upstream.target, tools}}, async ({alice}) => {
      await prepare(alice, 'antigravity', id);
      await exercise(alice, 'first');
    }, async ({alice}) => {
      await exercise(alice, 'resumed');
      const methods = (await alice.evidence()).filter(e => e.method === 'coffee/discovered').map(e => e.setup);
      expect(methods).toContain('session/new');
      expect(methods).toContain('session/load');
    });
    expect(tools.receipts).toHaveLength(2);
    expect(upstream.requests).toHaveLength(4);
  } finally { await upstream.close(); }
}, 30000);

it.each(['revoked', 'expired', 'binding_changed', 'deny', 'synthetic_failure'] as const)(
  'blocks a pending SSHME tool on %s without switching targets or replaying the model', async reason => {
    const upstream = await provider();
    const tools = new SyntheticTarget('alice', id, 'sshme');
    try {
      await withWorkbench({alice:{...upstream.target, tools}}, async ({alice}) => {
        await prepare(alice, 'antigravity', id);
        const client = await ask(alice, 'request');
        await approve(client, reason === 'deny' ? 'deny' : 'allow', () => {
          if (reason === 'revoked') tools.revoked = true;
          if (reason === 'expired') tools.expiresAt = 0;
          if (reason === 'binding_changed') tools.generation = randomUUID();
          if (reason === 'synthetic_failure') tools.fail = true;
        });
        const failed = (await client.next((f:any) => f.event?.type === 'tool_update' && f.event.isError)).event;
        expect(JSON.parse(failed.result)).toMatchObject({reason});
        await client.next((f:any) => f.event?.type === 'run_completed');
        expect(tools.receipts).toEqual([]);
        expect(upstream.requests).toHaveLength(1);
      });
    } finally { await upstream.close(); }
  }, 20000);

it.each(['chat','wrong-account','native-gui'] as const)('refuses %s without granting an untrusted capability', async boundary => {
  const upstream = await provider(boundary === 'native-gui' ? 'computer_use' : 'coffee_read_nonce');
  const tools = new SyntheticTarget(boundary === 'wrong-account' ? 'bob' : 'alice', id, 'testing');
  try {
    await withWorkbench({alice:{...upstream.target, tools}}, async ({alice}) => {
      if (boundary === 'chat') await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id});
      else await prepare(alice, 'antigravity', id);
      const client = await ask(alice, 'attempt');
      const rejected = (await client.next((f:any) => f.event?.type === 'tool_update' && f.event.isError)).event;
      expect(JSON.parse(rejected.result)).toMatchObject({reason:'tool_not_allowed'});
      await client.next((f:any) => f.event?.type === 'run_completed');
      if (boundary !== 'native-gui') expect(upstream.requests[0].body.tools).toBeUndefined();
      expect(client.frames.some((f:any) => f.event?.type === 'native_request')).toBe(false);
      expect(tools.receipts).toHaveLength(0);
      expect(upstream.requests).toHaveLength(1);
    });
  } finally { await upstream.close(); }
}, 20000);

it('consumes a confirmed SSHME grant once and never substitutes a testing target on reopen', async () => {
  const upstream = await provider(), tools = new SyntheticTarget('alice', id, 'sshme');
  try {
    await withWorkbench({alice:{...upstream.target, tools}}, async ({alice}) => {
      await prepare(alice, 'antigravity', id);
      const first = await ask(alice, 'permitted');
      await approve(first);
      await first.next((f:any) => f.event?.type === 'run_completed');
      expect(tools.receipts).toMatchObject([{purpose:'sshme', target:'synthetic'}]);
    }, async ({alice}) => {
      const again = await ask(alice, 'expired');
      const refused = (await again.next((f:any) => f.event?.type === 'tool_update' && f.event.isError)).event;
      expect(JSON.parse(refused.result)).toMatchObject({reason:'tool_not_allowed'});
      expect(upstream.requests.at(-1)!.body.tools).toBeUndefined();
      expect(tools.receipts).toHaveLength(1);
    });
  } finally { await upstream.close(); }
}, 30000);
