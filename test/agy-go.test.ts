import {randomUUID} from 'node:crypto';
import {testGoKey} from './fixtures/agy/go.js';
import {expect, it} from 'vitest';
import {createAgySimulation, type GoTarget} from './fixtures/agy/simulation.js';
import {loopbackGo, reply} from './fixtures/agy/loopback.js';

async function ask(target: GoTarget, text: string) {
  const simulator = await createAgySimulation(target);
  try {
    const task = await simulator.workspaces.createChatConversation('model-test', 'antigravity');
    const session = await simulator.factory.create({sessionId:task.id});
    const deltas: string[] = [];
    try {
      const settled = new Promise<string>(resolve => session.onEvent((frame:any) => {
        if (frame.type === 'message_delta') deltas.push(frame.delta);
        if (frame.type === 'run_completed') resolve(frame.status);
        if (frame.type === 'run_interrupted') resolve('interrupted');
      }));
      await session.prompt(text);
      return {status:await settled, deltas, events:await simulator.evidence()};
    } finally { await session.stop(); }
  } finally { await simulator.close(); }
}

it('routes a single ACP turn through the Go API and streams the requested model with attributable usage', async () => {
  const upstream = await loopbackGo();
  try {
    const turn = await ask(upstream.target, 'synthetic request');
    expect(turn.status).toBe('completed');
    expect(turn.deltas).toEqual(['synthetic ', 'reply']);
    expect(upstream.requests).toEqual([{
      path:'/inference/go/openai/v1/chat/completions', authenticated:false,
      route:expect.stringMatching(/^[0-9a-f-]{36}$/),
      body:{model:'deepseek-v4.1-flash', messages:[{role:'user', content:'synthetic request'}],
        stream:true, stream_options:{include_usage:true}, max_tokens:512},
    }]);
    expect(turn.events.filter(event => event.method === 'model/result')).toEqual([{
      method:'model/result', mode:'loopback', provider:'opencode-go', requested:'deepseek-v4.1-flash',
      returned:'deepseek-v4.1-flash', binding:expect.any(String), inputTokens:3, outputTokens:2,
      deltas:2, outcome:'stop',
    }]);
    expect(JSON.stringify(turn.events)).not.toContain('synthetic');
    expect(JSON.stringify(turn.events)).not.toContain(upstream.requests[0].route);
  } finally { await upstream.close(); }
});

// Separate explicit opt-in. The ordinary suite never reads a Go credential.
it.skipIf(process.env.PI_COFFEE_AGY_ONLINE !== 'A02')('obtains real OpenCode Go deltas for a fresh synthetic nonce', async () => {
  const nonce = randomUUID();
  const turn = await ask({mode:'online', requests:1, credential:testGoKey}, 'Reply with exactly this token: ' + nonce);
  const receipts = turn.events.filter(event => event.method === 'model/result');
  console.info(JSON.stringify(receipts));
  expect(receipts).toMatchObject([{mode:'online', provider:'opencode-go', requested:'deepseek-v4.1-flash',
    returned:'deepseek-v4.1-flash', outcome:'stop', inputTokens:expect.any(Number), outputTokens:expect.any(Number)}]);
  expect(turn.status).toBe('completed');
  expect(turn.deltas.length).toBeGreaterThan(0);
  expect(turn.deltas.join('').includes(nonce)).toBe(true);
}, 45000);

it.each([[401, 'access_denied'], [403, 'access_denied'], [429, 'rate_limited']] as const)(
  'reports HTTP %i explicitly and never retries or copies provider diagnostics', async (status, outcome) => {
    const upstream = await loopbackGo(res => res.writeHead(status).end('private fixture diagnostics'));
    try {
      const turn = await ask(upstream.target, 'synthetic request');
      expect(turn.status).toBe('interrupted');
      expect(turn.deltas).toEqual([]);
      expect(upstream.requests).toHaveLength(1);
      expect(turn.events.filter(event => event.method === 'model/result')).toMatchObject([{outcome}]);
      expect(JSON.stringify(turn.events)).not.toContain('private fixture diagnostics');
    } finally { await upstream.close(); }
  });

it('rejects a mismatched wire model before displaying a delta', async () => {
  const upstream = await loopbackGo(res => reply(res, ['do not display'], 'other-model'));
  try {
    const turn = await ask(upstream.target, 'synthetic request');
    expect(turn.status).toBe('interrupted');
    expect(turn.deltas).toEqual([]);
    expect(upstream.requests).toHaveLength(1);
  } finally { await upstream.close(); }
});

it('fails closed without the dedicated online credential', async () => {
  const turn = await ask({mode:'online', requests:1, credential:() => undefined}, 'synthetic request');
  expect(turn.status).toBe('interrupted');
  expect(turn.events.filter(event => event.method === 'model/result')).toMatchObject([
    {mode:'online', outcome:'credential_unavailable'},
  ]);
});
