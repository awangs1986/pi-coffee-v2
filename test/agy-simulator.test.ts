import {NativeProcess} from '../src/host/native/process.js';
import {initializeAcp} from '../plugin/runtime/acp/acp.js';
import {afterEach, expect, it} from 'vitest';
import {createAgySimulation} from './fixtures/agy/simulation.js';

const simulations: Awaited<ReturnType<typeof createAgySimulation>>[] = [];
async function start(scenario?: Parameters<typeof createAgySimulation>[0]) {
  const simulation = await createAgySimulation(scenario);
  simulations.push(simulation);
  return simulation;
}
afterEach(async () => {
  for (const simulation of simulations.splice(0)) await simulation.close();
});

it('identifies the isolated AGY simulator and probes ACP without starting a session or a model turn', async () => {
  const {factory, evidence} = await start();
  const label = 'AGY 模拟 · OpenCode Go / DeepSeek V4.1 Flash（仅协议）';
  expect(factory.engineDirectory()).toMatchObject([{id:'antigravity', name:label, enabled:true}]);
  expect(await factory.engines()).toMatchObject([{
    id:'antigravity', name:label, available:true, status:'ready', version:'1.5.19',
  }]);
  const events = await evidence();
  expect(events.filter(event => event.method === 'upstream/http')).toHaveLength(0);
  expect(events).toEqual([
    {method:'--version'},
    {method:'initialize', implementation:'pi-coffee-agy-simulator', revision:'1.0.0'},
    {method:'session/list', bindings:[]},
  ]);
});

it('lists the native binding created by the adapter in a fresh ACP process and reopens it without a prompt', async () => {
  const {factory, command, workspaces, evidence, root} = await start();
  const task = await workspaces.createChatConversation('synthetic-chat', 'antigravity');
  const session = await factory.create({sessionId:task.id});
  await session.stop();
  const binding = (await workspaces.lookup(task.id))?.nativeBinding;
  expect(binding).toMatchObject({state:'bound', id:expect.stringMatching(/^agy-sim-/)});
  expect(binding?.id).not.toBe(task.id);

  // Factory.list() reads the Host registry. Check the ACP server's own list
  // independently so an empty stub cannot count as a successful listing.
  const reader = new NativeProcess(command, ['acp'], task.cwd, true);
  try {
    expect(await initializeAcp(reader)).toMatchObject({
      agentInfo:{name:'pi-coffee-agy-simulator', version:'1.0.0'}, authMethods:[],
    });
    expect(await reader.call('session/list', {cwd:task.cwd})).toMatchObject({
      sessions:[{sessionId:binding?.id, cwd:task.cwd}],
    });
  } finally { await reader.stop(); }

  const reopened = await factory.create({sessionId:task.id});
  await reopened.stop();
  expect((await workspaces.lookup(task.id))?.nativeBinding).toEqual(binding);
  const events = await evidence();
  const created = events.filter(e => e.method === 'session/new');
  expect(created).toEqual([{method:'session/new', binding:expect.stringMatching(/^[a-f0-9]{16}$/)}]);
  expect(events).toContainEqual({method:'session/list', bindings:[created[0].binding]});
  expect(events).toContainEqual({method:'session/load', binding:created[0].binding});
  expect(events.filter(e => ['session/prompt', 'upstream/http'].includes(e.method))).toHaveLength(0);
  expect(JSON.stringify(events)).not.toContain(binding!.id);
  expect(JSON.stringify(events)).not.toContain(root);
});

it.each([
  ['version-mismatch', 'unsupported', /verified CLI release/, ['--version']],
  ['protocol-mismatch', 'unsupported', /ACP session protocol/, ['--version', 'initialize']],
  ['signed-out', 'login_required', /login required/, ['--version', 'initialize', 'session/list']],
] as const)('distinguishes %s without creating a session or invoking a model', async (scenario, status, reason, methods) => {
  const {factory, evidence} = await start(scenario);
  expect(await factory.engineAvailability('antigravity')).toMatchObject({
    available:false, status, reason:expect.stringMatching(reason),
  });
  expect((await evidence()).map(event => event.method)).toEqual(methods);
});

it('retains a foreign binding on failed load and never creates a replacement', async () => {
  const alice = await start();
  const bob = await start();
  const task = await alice.workspaces.createChatConversation('same-task', 'antigravity');
  const session = await alice.factory.create({sessionId:task.id});
  await session.stop();
  const binding = (await alice.workspaces.lookup(task.id))!.nativeBinding!;
  for (const [scope, id] of [[bob, task.id], [alice, 'another-task']] as const) {
    await scope.workspaces.createChatConversation(id, 'antigravity');
    await scope.workspaces.setNativeBinding(id, binding);
    await expect(scope.factory.create({sessionId:id})).rejects.toThrow(/binding was retained/);
    expect((await scope.workspaces.lookup(id))?.nativeBinding).toEqual(binding);
    expect(await scope.evidence()).toContainEqual({method:'session/load', rejected:true});
  }
  const opened = (await Promise.all([alice.evidence(), bob.evidence()])).flat()
    .filter(event => event.method === 'session/new');
  expect(opened).toHaveLength(1);
});
