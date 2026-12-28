import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {expect, it} from 'vitest';
import {WebSocket} from 'ws';
import {HostSessionRegistry} from '../src/host/session.js';
import {HostServer} from '../src/host/server.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {CodexSessionFactory} from '../src/host/codex-adapter.js';

const headers = {authorization: 'Bearer synthetic', 'x-pi-coffee-user': 'alice'};
async function connect(base: string, ownerEpoch?: string, after?: number) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/host', {headers});
  const frames: any[] = [];
  ws.on('message', bytes => frames.push(JSON.parse(String(bytes))));
  const send = (frame: object) => ws.send(JSON.stringify({v: 1, ...frame}));
  const next = async (predicate: (frame: any) => boolean) => {
    await expect.poll(() => frames.find(predicate), {timeout: 5000}).toBeDefined();
    return frames.find(predicate);
  };
  await once(ws, 'open');
  send({type: 'open', sessionId: 'task', nativeProtocol: 1, ownerEpoch, after});
  return {ws, frames, send, next};
}

it.each(['pi', 'codex'] as const)('reattaches %s control to the same live native question and rejects stale owners', async engine => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-reattach-'));
  const cli = join(root, 'codex');
  const codexHome = join(root, 'codex-home');
  await mkdir(codexHome);
  await writeFile(cli, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-codex-app-server.mjs')}" "$@"\n`, {mode: 0o700});
  const factory = engine === 'pi'
    ? new RpcPiSessionFactory({cliPath: resolve('test/fixtures/fake-pi-rpc.mjs'), sessionDir: join(root, 'pi'), cwd: root})
    : new CodexSessionFactory({cliPath: cli, codexHome, cwd: root});
  const host = new HostServer({port: 0, token: 'synthetic', requireUser: true, factory,
    scopeForUser: () => ({factory}), conversationIndexRoot: join(root, 'index')});
  const sockets: WebSocket[] = [];
  try {
    await host.start();
    const base = 'http://127.0.0.1:' + host.address().port;
    const open = async (epoch?: string, after?: number) => {
      const connection = await connect(base, epoch, after);
      sockets.push(connection.ws);
      return connection;
    };
    const observe = (user = 'alice') => fetch(base + '/api/conversations/task/execution', {
      headers: {...headers, 'x-pi-coffee-user': user},
    });
    const first = await open();
    const opened = await first.next(f => f.type === 'opened');
    first.send({type: 'prompt', requestId: 'one', text: engine === 'pi' ? 'ask: continue' : 'ask structured'});
    const question = await first.next(f => ['extension_ui_request', 'native_request'].includes(f.event?.type));
    first.ws.close();
    await once(first.ws, 'close');

    const response = await observe();
    expect(response.status).toBe(200);
    const execution = await response.json();
    expect(execution).toMatchObject({
      ownerEpoch: expect.any(String), workerInstance: expect.any(String), state: 'connected',
      engine, requestId: 'one', nativeId: engine === 'pi' ? 'fake-session' : expect.any(String),
    });
    expect(opened.ownerEpoch).toBe(execution.ownerEpoch);
    expect((await observe('bob')).status).toBe(404);
    expect(execution.cursor).toBeGreaterThanOrEqual(question.cursor);
    const stale = await open('wrong-owner');
    expect(await stale.next(f => ['opened', 'error'].includes(f.type))).toMatchObject({type: 'error'});

    const second = await open(execution.ownerEpoch, question.cursor);
    expect(await second.next(f => f.type === 'opened')).toMatchObject({ownerEpoch: execution.ownerEpoch});
    expect((await second.next(f => f.event?.id === question.event.id)).cursor).toBe(question.cursor);
    expect(second.frames.some(f => f.event?.type === 'agent_start')).toBe(false);
    second.send({type: 'ui_response', id: question.event.id, requestId: 'stale', ownerEpoch: 'wrong-owner', value: 'Blue'});
    expect(await second.next(f => f.requestId === 'stale')).toMatchObject({type: 'error'});
    second.send({type: 'ui_response', id: question.event.id, requestId: 'answer', ownerEpoch: execution.ownerEpoch,
      ...(engine === 'pi' ? {confirmed: true} : {value: 'Blue'})});
    await second.next(f => f.event?.type === 'agent_settled');
    expect(await (await observe()).json()).toMatchObject({
      ownerEpoch: execution.ownerEpoch, workerInstance: execution.workerInstance, nativeId: execution.nativeId,
    });
    if (engine === 'codex') {
      const store = JSON.parse(await readFile(join(codexHome, 'fake-threads.json'), 'utf8'));
      expect(store[execution.nativeId].turns).toHaveLength(1);
    }
  } finally {
    for (const ws of sockets) ws.terminate();
    await host.close();
    await rm(root, {recursive: true, force: true});
  }
}, 20000);

it('freezes a task with unconfirmed supervision even for an old client without an owner token', async () => {
  let state: 'unknown' | 'connected' = 'connected';
  let delivered = 0, opened = 0;
  const factory = {
    create: async () => {
      opened++;
      return {
        getState: async () => ({isStreaming: false, messageCount: 0}),
        getHistory: async () => ({entries: [], leafId: null}),
        executionIdentity: () => ({engine: 'pi', nativeId: 'native-a', state}),
        onEvent: () => () => {},
        prompt: async () => { delivered++; },
        stop: async () => {},
      };
    },
    list: async () => [],
    delete: async () => false,
  };
  const host = new HostServer({port: 0, token: 'synthetic', factory: factory as any});
  await host.start();
  const base = 'http://127.0.0.1:' + host.address().port;
  const first = await connect(base);
  try {
    const owner = await first.next(f => f.type === 'opened');
    state = 'unknown';
    const status = await fetch(base + '/api/conversations/task/execution', {headers});
    expect(await status.json()).toMatchObject({state: 'unknown', ownerEpoch: owner.ownerEpoch});
    first.send({type: 'prompt', requestId: 'blocked', text: 'do not deliver'});
    expect(await first.next(f => f.requestId === 'blocked')).toMatchObject({type: 'error'});
    const another = await connect(base);
    try {
      expect(await another.next(f => ['opened', 'error'].includes(f.type))).toMatchObject({type: 'error'});
    } finally { another.ws.terminate(); }
    expect({delivered, opened}).toEqual({delivered: 0, opened: 1});
  } finally {
    first.ws.terminate();
    await host.close();
  }
});

it('keeps ownership during slow native retirement after the last controller detaches', async () => {
  let count = 0;
  const retiring = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const factory = {
    create: async () => {
      count++;
      return {
        getState: async () => ({isStreaming: false, messageCount: 1}),
        executionIdentity: () => ({engine: 'codex', nativeId: 'thread', state: 'connected'}),
        onEvent: () => () => {},
        backgroundState: async () => ({known: true, active: 0}),
        stop: async () => { retiring.resolve(); await release.promise; },
      };
    },
  };
  const registry = new HostSessionRegistry({factory: factory as any, idleTimeoutMs: 10});
  try {
    const original = await registry.connect('task');
    const sink = {send() {}};
    original.attach(sink);
    original.detach(sink);
    await retiring.promise;
    await expect(registry.connect('task')).rejects.toThrow('supervision unknown');
    expect(count).toBe(1);
    release.resolve();
    await expect.poll(() => registry.get('task')).toBeUndefined();
    const reopened = await registry.connect('task');
    expect(reopened).not.toBe(original);
    expect(count).toBe(2);
  } finally {
    release.resolve();
    await registry.close();
  }
});
