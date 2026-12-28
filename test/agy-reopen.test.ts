import {readdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createAgySimulation} from './fixtures/agy/simulation.js';
import {expect, it} from 'vitest';
import {open} from './fixtures/v2-work.mjs';
import {loopbackGo, reply} from './fixtures/agy/loopback.js';
import {withWorkbench} from './fixtures/agy/workbench.js';

it('restores confirmed configuration, native history and the same route across a complete Web and Host restart', async () => {
  const upstream = await loopbackGo((res, request) => reply(res, ['saved reply'], request.body.model));
  const id = 'reopen';
  let binding:unknown;
  try {
    await withWorkbench({alice:upstream.target}, async ({alice}) => {
      await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id});
      const client = await open(alice, id);
      client.send({type:'get_models'});
      expect(await client.next((f:any) => f.type === 'models')).toMatchObject({
        models:[{id:'deepseek-v4.1-flash'}, {id:'simulated-alt'}], thinkingLevels:['medium','high'],
      });
      client.send({type:'set_model', provider:'antigravity', id:'simulated-alt', requestId:'model'});
      await client.next((f:any) => f.type === 'ack' && f.requestId === 'model');
      client.send({type:'set_thinking', level:'high', requestId:'effort'});
      await client.next((f:any) => f.type === 'ack' && f.requestId === 'effort');
      client.send({type:'prompt', text:'remember', requestId:'first'});
      await client.next((f:any) => f.event?.type === 'run_completed');
      binding = (await alice.api('workspace')).conversations[0].nativeBinding;
      expect(binding).toMatchObject({state:'bound', id:expect.stringMatching(/^agy-sim-/)});
      client.socket.terminate();
    }, async ({alice}) => {
      const client = await open(alice, id);
      const history = await client.next((f:any) => f.type === 'history');
      expect(history.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({kind:'user', text:'remember'}),
        expect.objectContaining({kind:'assistant', text:'saved reply'}),
        expect.objectContaining({kind:'tool', name:'inspect_workspace'}),
      ]));
      client.send({type:'get_models'});
      expect(await client.next((f:any) => f.type === 'models')).toMatchObject({
        current:{id:'simulated-alt'}, thinkingLevel:'high',
      });
      expect((await alice.api('workspace')).conversations[0].nativeBinding).toEqual(binding);
      const events = await alice.evidence();
      expect(events.filter(e => e.method === 'session/new')).toHaveLength(1);
      expect(events.filter(e => e.method === 'session/load')).toHaveLength(1);
      expect(upstream.requests).toHaveLength(1);
      client.send({type:'prompt', text:'follow up', requestId:'second'});
      await client.next((f:any) => f.event?.type === 'run_completed');
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[1]).toMatchObject({
        route:upstream.requests[0].route, body:{model:'simulated-alt', reasoning_effort:'high', messages:[
          {role:'user', content:'remember'}, {role:'assistant', content:'saved reply'}, {role:'user', content:'follow up'},
        ]},
      });
    });
  } finally { await upstream.close(); }
}, 30000);

it('keeps rejected native settings out of the restored preferences', async () => {
  const upstream = await loopbackGo();
  const id = 'settings-rejected';
  try {
    await withWorkbench({alice:{...upstream.target, rejectHigh:true}}, async ({alice}) => {
      await alice.api('workspace', {action:'conversation', workspaceKind:'chat', engine:'antigravity', id});
      const client = await open(alice, id);
      client.send({type:'set_thinking', level:'high', requestId:'rejected'});
      const failure = await client.next((f:any) => f.type === 'error');
      expect(failure.requestId).toBe('rejected');
    }, async ({alice}) => {
      const client = await open(alice, id);
      client.send({type:'get_models'});
      expect(await client.next((f:any) => f.type === 'models')).toMatchObject({thinkingLevel:'medium'});
      expect((await alice.evidence()).filter(e => e.method === 'session/set_config_option')).toEqual([
        {method:'session/set_config_option', rejected:true},
      ]);
      expect(upstream.requests).toHaveLength(0);
    });
  } finally { await upstream.close(); }
}, 20000);

it('preserves a damaged native binding and neither creates nor prompts on failed load', async () => {
  const upstream = await loopbackGo();
  const sim = await createAgySimulation(upstream.target);
  try {
    const task = await sim.workspaces.createChatConversation('synthetic', 'antigravity');
    const session = await sim.factory.create({sessionId:task.id});
    await session.stop();
    const binding = (await sim.workspaces.lookup(task.id))!.nativeBinding!;
    const home = join(sim.root, 'home');
    const record = (await readdir(home, {recursive:true})).find(path => path.endsWith('/' + binding.id + '.json'));
    expect(record).toBeDefined();
    await rename(join(home, record!), join(sim.root, 'retained-synthetic-record'));
    await writeFile(join(home, record!), '{', {flag:'wx', mode:0o600});
    await sim.restart();
    await expect(sim.factory.create({sessionId:task.id})).rejects.toThrow(/binding was retained/);
    expect((await sim.workspaces.lookup(task.id))?.nativeBinding).toEqual(binding);
    expect((await sim.evidence()).filter(e => e.method === 'session/new')).toHaveLength(1);
    expect(upstream.requests).toHaveLength(0);
  } finally { await sim.close(); await upstream.close(); }
});
