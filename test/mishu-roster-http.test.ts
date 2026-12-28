import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';

function request(host: HostServer, body: unknown, user?: string) {
  return fetch('http://127.0.0.1:' + host.address().port + '/api/mishu', {
    method: 'POST', headers: {authorization: 'Bearer fixture', 'content-type': 'application/json', ...(user ? {'x-pi-coffee-user': user} : {})},
    body: JSON.stringify(body),
  });
}

it('binds /setup-mishu to its existing conversation once and reopens that roster from another conversation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const workspaces = new Workspaces(join(root, 'projects'));
  const host = new HostServer({
    token: 'fixture', port: 0, workspaces, mishuEnabled: true,
    factory: {list: async () => [], delete: async () => false,
      create: async () => {throw Error('unexpected native start');}},
  });
  try {
    for (const id of ['original', 'a', 'b']) await workspaces.createChatConversation(id);
    await host.start();
    const open = async (fromId?: string) => (await request(host, {action: 'openRoster', fromId})).json();
    const initial = await open('original');
    expect(initial.candidates.map((t: any) => t.id).sort()).toEqual(['a', 'b']);
    expect((await open()).secretaryId).toBeUndefined();
    const commit = {action: 'commitRoster', fromId: 'original', expectedRevision: 0,
      operationId: 'attach', rosterToken: initial.rosterToken, selectedIds: ['a']};
    expect((await request(host, {...commit, fromId: 'b'})).status).toBe(409);
    const first = await (await request(host, commit)).json();
    expect(first).toMatchObject({secretaryId: 'original', selectedIds: ['a'], revision: 1});
    expect(await (await request(host, commit)).json()).toEqual(first);
    const reopened = await open('b');
    expect(reopened).toMatchObject({secretaryId: 'original', selectedIds: ['a']});
    const edit = {...commit, fromId: 'b', operationId: 'edit', expectedRevision: 1,
      rosterToken: reopened.rosterToken, selectedIds: ['b']};
    expect((await request(host, edit)).status).toBe(200);
    expect(await open()).toMatchObject({secretaryId: 'original', revision: 2, selectedIds: ['b'],
      candidates: [{id: 'b', state: 2}, {id: 'a', state: 1}]});
    expect((await workspaces.list()).conversations).toHaveLength(3);
  } finally {
    await host.close();
    await rm(root, {force: true, recursive: true});
  }
});

it('serializes two claims on the last slot and offers exactly ten old and ten recent conversations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const workspaces = new Workspaces(join(root, 'projects'));
  const ids = Array.from({length: 21}, (_, i) => 'task-' + i);
  const listed = ids.map((id, i) => ({id, name: id, messageCount: 1, preview: '',
    createdAt: new Date(0).toISOString(), updatedAt: new Date(i * 1000).toISOString()}));
  const host = new HostServer({port: 0, token: 'fixture', workspaces, mishuEnabled: true,
    factory: {list: async () => listed, delete: async () => false,
      create: async () => {throw Error('No runtime should start');}}});
  try {
    for (const id of ids.slice(0, 9)) await workspaces.createChatConversation(id);
    await host.start();
    const open = async (fromId?: string) => (await request(host, {action: 'openRoster', fromId})).json();
    const save = (s: any, operationId: string, selectedIds: string[], fromId?: string) => request(host,
      {action: 'commitRoster', operationId, expectedRevision:s.revision, rosterToken:s.rosterToken, selectedIds, fromId});
    const nine = ids.slice(0,9);
    expect((await save(await open(), 'start', nine)).status).toBe(200);
    for (const id of ids.slice(9,11)) await workspaces.createChatConversation(id);
    const [menu, command] = await Promise.all([open(), open('task-0')]);
    const saves = await Promise.all([save(menu,'last-one',[...nine,'task-9']),
      save(command,'last-two',[...nine,'task-10'],'task-0')]);
    expect(saves.map(res => res.status).sort()).toEqual([200,409]);
    const ten = (await saves.find(res => res.ok)!.json()).selectedIds;
    expect(ten).toHaveLength(10);
    for (const id of ids.slice(11)) await workspaces.createChatConversation(id);
    const full = await open();
    expect(full.candidates.map((row: any) => row.id)).toEqual([...ten, ...ids.slice(11).reverse()]);
    expect((await save(full,'overflow',[...ten,'task-20'])).status).toBe(409);
    expect((await open()).selectedIds).toEqual(ten);
    const swap = [...ten.slice(1),'task-20'];
    expect((await save(full,'swap',swap)).status).toBe(200);
    const after = await open('task-20');
    expect(after.selectedIds).toEqual(swap);
    expect(after.candidates).toHaveLength(19);
  } finally {
    await host.close();
    await rm(root, {force:true, recursive:true});
  }
}, 30000);

it('reports an explicitly disabled Host without recovering the old secretary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const host = new HostServer({
    token: 'fixture', port: 0, workspaces: new Workspaces(join(root, 'projects')), mishuEnabled: false,
    factory: {list: async () => [], create: async () => {throw Error('unexpected native start');}},
  });
  try {
    await host.start();
    const response = await request(host, {action: 'capabilities'});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({schemaVersion: 1, enabled: false, reason: 'disabled'});
    expect((await request(host, {action: 'openRoster'})).status).toBe(503);
  } finally {
    await host.close();
    await rm(root, {force: true, recursive: true});
  }
});

it('lists only the ten most recent conversations without a secretary or any target runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const workspaces = new Workspaces(join(root, 'projects'));
  const listed = Array.from({length: 12}, (_, i) => {
    const updatedAt = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
    return {id: 'task-' + i, name: 'Task ' + i, createdAt: updatedAt, updatedAt, messageCount: 2, preview: ''};
  });
  let starts = 0, reads = 0;
  const host = new HostServer({
    token: 'fixture', port: 0, workspaces, mishuEnabled: true,
    factory: {
      list: async () => listed, delete: async () => false,
      create: async () => {starts++; throw Error('unexpected native start');},
      readHistory: async () => {reads++; throw Error('unexpected history read');},
    },
  });
  try {
    for (const task of listed.slice().reverse()) await workspaces.createChatConversation(task.id);
    await host.start();
    const response = await request(host, {action: 'openRoster'});
    expect(response.status, await response.clone().text()).toBe(200);
    const roster = await response.json();
    expect(roster).toMatchObject({schemaVersion: 1, revision: 0, selectedIds: []});
    expect(roster.secretaryId).toBeUndefined();
    expect(roster.candidates.map((t: any) => t.id)).toEqual([
      'task-11', 'task-10', 'task-9', 'task-8', 'task-7', 'task-6', 'task-5', 'task-4', 'task-3', 'task-2',
    ]);
    expect(roster.candidates[0]).toEqual({id: 'task-11', title: 'Task 11', engine: 'pi', state: 1, lastActivityAt: '2026-01-12T00:00:00.000Z'});
    expect((await workspaces.list()).conversations).toHaveLength(12);
    expect({starts, reads}).toEqual({starts: 0, reads: 0});
  } finally {
    await host.close();
    await rm(root, {force: true, recursive: true});
  }
});

it('keeps one account-bound secretary and durable confirmation receipt after duplicate confirmation and restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const factory = {
    list: async () => [], delete: async () => false,
    create: async () => {throw Error('confirmation must not start a native runtime');},
  };
  function server() {
    const workspaces = new Workspaces(join(root, 'alice', 'projects'));
    const other = new Workspaces(join(root, 'bob', 'projects'));
    return {workspaces, host: new HostServer({port: 0, token: 'fixture', requireUser: true,
      mishuEnabled: true, factory, scopeForUser: user => ({factory, workspaces: user === 'alice' ? workspaces : other})})};
  }
  let {workspaces, host} = server();
  const call = (body: unknown, user = 'alice') => request(host, body, user);
  const commit = {action: 'commitRoster', expectedRevision: 0, operationId: 'first-save', selectedIds: ['target-a']};
  try {
    await workspaces.createChatConversation('target-a');
    await workspaces.createChatConversation('target-b');
    await host.start();
    const {rosterToken} = await (await call({action: 'openRoster'})).json();
    Object.assign(commit, {rosterToken});
    const [first, second] = await Promise.all([call(commit), call(commit)]);
    expect(first.status, await first.clone().text()).toBe(200);
    const saved = await first.json(), id = saved.secretaryId;
    expect(saved).toMatchObject({revision: 1, secretaryId: expect.any(String), selectedIds: ['target-a']});
    expect(saved.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({id: 'target-a', state: 2}), expect.objectContaining({id: 'target-b', state: 1}),
    ]));
    expect(await second.json()).toEqual(saved);
    expect((await workspaces.list()).conversations).toHaveLength(3);
    expect(await workspaces.lookup(id)).toMatchObject({workspaceKind: 'chat', engine: 'pi', creationState: 'ready'});
    expect((await call({...commit, selectedIds: ['target-b']})).status).toBe(409);
    expect((await call({...commit, operationId: 'other-save'})).status).toBe(409);
    expect((await call(commit, 'bob')).status).toBe(409);
    expect((await call({...commit, user: 'alice', operationId: 'spoof'}, 'bob')).status).toBe(409);
    expect(await (await call({action: 'openRoster'}, 'bob')).json()).toMatchObject({selectedIds: [], candidates: []});
    await host.close();
    ({workspaces, host} = server());
    await host.start();
    const recovered = await call({action: 'openRoster', operationId: 'first-save'});
    expect(await recovered.json()).toMatchObject({secretaryId: id, selectedIds: ['target-a'], committedRevision: 1});
    const headers = {authorization: 'Bearer fixture', 'x-pi-coffee-user': 'alice'};
    const directory = await fetch('http://127.0.0.1:' + host.address().port + '/api/engines/directory', {headers});
    expect(await directory.json()).toMatchObject({mishuEnabled: true, mishuRosterVersion: 1, mishuSecretaryId: id});
    expect(await (await call(commit)).json()).toMatchObject({revision: 1, selectedIds: ['target-a'], secretaryId: id});
    expect((await workspaces.list()).conversations).toHaveLength(3);
    const current = await (await call({action: 'openRoster'})).json();
    expect((await call({...commit, operationId: 'clear', expectedRevision: 1, rosterToken: current.rosterToken, selectedIds: []})).status).toBe(200);
    expect(await (await call(commit)).json()).toMatchObject({revision: 2, selectedIds: []});
  } finally {
    await host.close();
    await rm(root, {force: true, recursive: true});
  }
});

it('answers one named target through a real Pi Chat on the selected model without starting the target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const {WebSocket} = await import('ws');
  const {once} = await import('node:events');
  const app = await setupRosterPi(root);
  const {host, targetId, otherId, requests, starts, reads} = app;
  const frames: any[] = [];
  let socket: import('ws').WebSocket | undefined;
  const waitFor = async (matches: (f: any) => boolean) => {
    await expect.poll(() => {
      const error = frames.find(f => f.type === 'error' || f.event?.type === 'extension_error');
      return error ? error.message ?? error.event?.type : frames.some(matches);
    }, {timeout: 20000}).toBe(true);
  };
  try {
    const {rosterToken} = await (await request(host, {action: 'openRoster'})).json();
    const saved = await request(host, {action: 'commitRoster', rosterToken, operationId: 'enable', expectedRevision: 0, selectedIds: [targetId]});
    expect(saved.status, await saved.clone().text()).toBe(200);
    const {secretaryId} = await saved.json();
    expect(await host.mishuRuntime(undefined, otherId)).toEqual({extensions: [], env: {}});
    expect(await host.mishuRuntime(undefined, targetId)).toEqual({extensions: [], env: {}});
    expect(reads).toEqual([]);
    socket = new WebSocket('ws://127.0.0.1:' + host.address().port + '/host', {headers: {authorization: 'Bearer fixture'}});
    socket.on('message', raw => frames.push(JSON.parse(String(raw))));
    await once(socket, 'open');
    const send = (frame: object) => socket!.send(JSON.stringify({v: 1, ...frame}));
    send({type: 'open', sessionId: secretaryId, nativeProtocol: 1});
    await waitFor(f => f.type === 'opened');
    send({type: 'set_model', requestId: 'change', provider: 'fixture', id: 'fixture-large'});
    await waitFor(f => f.type === 'ack' && f.operation === 'set_model');
    send({type: 'prompt', requestId: 'single', text: '海港进展如何？'});
    await waitFor(f => f.event?.type === 'agent_settled');
    expect(requests.map(req => req.model)).toEqual(['fixture-large']);
    expect(reads.filter(id => id !== secretaryId)).toEqual([targetId]);
    expect(starts).toEqual([secretaryId]);
    expect(JSON.stringify(requests)).toContain('已通过 17 项检查');
    expect(JSON.stringify(requests)).not.toContain('PI_COFFEE_MISHU_TOKEN');
    expect(JSON.stringify(requests)).not.toContain(otherId);
    expect(requests[0].tools.some((tool: any) => tool.function?.name === 'mishu')).toBe(true);
    expect(JSON.stringify(frames)).toContain('海港已通过 17 项检查，等待验收。');
  } finally {
    socket?.close();
    await app.close();
    await cleanRosterTemp(root);
  }
}, 70000);

it('requires a fresh menu confirmation when a native binding changes before save', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const workspaces = new Workspaces(join(root, 'projects'));
  const host = new HostServer({port: 0, token: 'fixture', workspaces, mishuEnabled: true,
    factory: {list: async () => [], create: async () => {throw Error('unexpected native start');}, delete: async () => false}});
  try {
    const target = await workspaces.createChatConversation('target', 'codex');
    await workspaces.setNativeBinding(target.id, {state: 'bound', id: 'before'});
    await host.start();
    const open = async () => (await request(host, {action: 'openRoster'})).json();
    const before = await open();
    await workspaces.rebindCodexThread(target.id, 'before', 'after');
    const commit = {action: 'commitRoster', operationId: 'choose-a', expectedRevision: before.revision, selectedIds: [target.id]};
    expect((await request(host, {...commit, rosterToken: before.rosterToken})).status).toBe(409);
    expect((await request(host, commit)).status).toBe(409);
    expect((await workspaces.list()).conversations).toHaveLength(1);
    const after = await open();
    expect(after.rosterToken).not.toBe(before.rosterToken);
    expect((await request(host, {...commit, operationId: 'fresh', rosterToken: after.rosterToken})).status).toBe(200);
  } finally {
    await host.close();
    await rm(root, {force: true, recursive: true});
  }
});

it('resumes an interrupted first Chat once and never reuses its reservation after archival', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {rename, writeFile} = await import('node:fs/promises');
  const server = () => {
    const workspaces = new Workspaces(join(root, 'projects'));
    const host = new HostServer({port: 0, token: 'fixture', workspaces, mishuEnabled: true,
      factory: {list: async () => [], create: async () => {throw Error('unexpected native start');}, delete: async () => false}});
    return {workspaces, host};
  };
  let {workspaces, host} = server();
  const submit = async (operationId: string) => {
    const {revision, rosterToken} = await (await request(host, {action: 'openRoster'})).json();
    return request(host, {action: 'commitRoster', operationId, expectedRevision: revision, rosterToken, selectedIds: ['target']});
  };
  try {
    await workspaces.createChatConversation('target');
    await host.start();
    // Interrupt the actual workspace allocation after target enumeration.
    const chats = join(root, 'chats'), backup = join(root, 'chats-retained');
    await rename(chats, backup);
    await writeFile(chats, 'temporarily unavailable', {flag: 'wx'});
    expect((await submit('attempt')).status).toBe(409);
    const incomplete = (await workspaces.list()).conversations.find(t => t.id !== 'target');
    expect(incomplete?.creationState).toBe('failed');
    await host.close();
    await rename(chats, join(root, 'interruption'));
    await rename(backup, chats);
    ({workspaces, host} = server());
    await host.start();
    const saved = await (await submit('retry-after-reopen')).json();
    expect(saved.secretaryId).toBe(incomplete!.id);
    expect((await workspaces.list()).conversations).toHaveLength(2);
    const archive = await fetch('http://127.0.0.1:' + host.address().port + '/api/workspace', {
      method: 'POST', headers: {authorization: 'Bearer fixture', 'content-type': 'application/json'},
      body: JSON.stringify({action: 'archive', id: saved.secretaryId}),
    });
    expect(archive.status, await archive.clone().text()).toBe(200);
    const fresh = await submit('new-secretary');
    expect(fresh.status, await fresh.clone().text()).toBe(200);
    expect((await fresh.json()).secretaryId).not.toBe(saved.secretaryId);
    expect((await workspaces.lookup(saved.secretaryId))?.archived).toBe(true);
  } finally {
    await host.close();
    await rm(root, {force: true, recursive: true});
  }
});
