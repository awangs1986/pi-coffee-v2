import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {glob, mkdtemp, mkdir, rename, writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it} from 'vitest';
import {WebSocket} from 'ws';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import type {HostServer} from '../src/host/server.js';

async function request(host: HostServer, body: object) {
  const response = await fetch('http://127.0.0.1:' + host.address().port + '/api/mishu', {
    method:'POST', headers:{authorization:'Bearer fixture','content-type':'application/json'}, body:JSON.stringify(body),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}

async function connect(host: HostServer, sessionId: string) {
  const socket = new WebSocket('ws://127.0.0.1:' + host.address().port + '/host', {headers:{authorization:'Bearer fixture'}});
  const frames: any[] = [];
  socket.on('message', raw => frames.push(JSON.parse(String(raw))));
  await once(socket, 'open');
  const send = (frame:object) => socket.send(JSON.stringify({v:1,...frame}));
  const wait = async (predicate:(f:any)=>boolean) => {
    await expect.poll(() => frames.some(f => f.type === 'error' || predicate(f)), {timeout:20000}).toBe(true);
    expect(frames.find(f => f.type === 'error')).toBeUndefined();
  };
  send({type:'open', sessionId, nativeProtocol:1});
  return {socket, frames, send, wait};
}

async function open(host: HostServer, sessionId: string) {
  const view = await connect(host,sessionId);
  await view.wait(f => f.type === 'history');
  return view;
}

async function expectUnavailable(host:HostServer, sessionId:string, reason:RegExp) {
  const missing = await connect(host,sessionId);
  try {
    await expect.poll(() => missing.frames.some(f => f.type === 'error' || f.type === 'opened'),{timeout:20000}).toBe(true);
    expect(missing.frames.find(f => f.type === 'error')?.message).toMatch(reason);
    expect(missing.frames.some(f => f.type === 'opened' || f.type === 'history')).toBe(false);
  } finally {missing.socket.close();}
}

it('removing a selected target withdraws an in-flight unsent answer from live and reopened history', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let release!:()=>void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  const app = await setupRosterPi(root, undefined, async () => {await gate; return undefined;});
  try {
    const menu = await request(app.host, {action:'openRoster'});
    const saved = await request(app.host, {action:'commitRoster', operationId:'enable',
      rosterToken:menu.rosterToken, expectedRevision:0, selectedIds:[app.targetId]});
    const view = await open(app.host,saved.secretaryId);
    view.send({type:'prompt',requestId:'pending',text:'海港进展如何？'});
    await expect.poll(() => JSON.stringify(app.requests).includes('已通过 17 项检查'), {timeout:20000}).toBe(true);
    const cleared = await request(app.host, {action:'commitRoster', operationId:'remove',
      rosterToken:saved.rosterToken, expectedRevision:1, selectedIds:[]});
    expect(cleared.selectedIds).toEqual([]);
    release();
    await view.wait(f => f.event?.type === 'agent_settled' || f.event?.type === 'agent_interrupted');
    view.socket.close();
    const again = await open(app.host,saved.secretaryId);
    expect(JSON.stringify(view.frames)).not.toContain('海港已通过 17 项检查');
    expect(JSON.stringify(again.frames)).not.toContain('海港已通过 17 项检查');
    expect(app.starts).not.toContain(app.targetId);
    again.socket.close();
  } finally {release();await app.close();await cleanRosterTemp(root);}
}, 70000);

async function registerWork(root:string) {
  // A previously registered isolated project. No Git service or credentials
  // are needed for this read-only fixture. Project execution must stay idle.
  const id = randomUUID(), cwd = join(root,'projects','checkouts',id);
  const storage = join(root,'projects','.coffee');
  await mkdir(storage,{recursive:true});
  await mkdir(cwd,{recursive:true});
  await writeFile(join(storage,'state.json'),JSON.stringify({version:2,
    projects:[{id:'work',name:'Work',branch:'main',path:''}],
    conversations:[{id,cwd,engine:'pi',workspaceKind:'project',projectId:'work',branch:'fixture',
      archived:false,creationState:'ready',createdAt:new Date().toISOString()}]}), {flag:'wx'});
  return {id,cwd};
}

it('associates an existing Work window with a separate Pi secretary context, retaining original history on reconnect', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {id,cwd} = await registerWork(root);
  const native = SessionManager.create(cwd, join(root,'sessions'), {id});
  native.appendMessage({role:'user',content:'WORK-PRIVATE-PREVIOUS',timestamp:Date.now()});
  native.appendMessage({role:'assistant',content:[{type:'text',text:'PRIVATE-RESPONSE'}],
    api:'openai-completions',provider:'fixture',model:'fixture',stopReason:'stop',timestamp:Date.now(),
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
  let app = await setupRosterPi(root);
  try {
    const menu = await request(app.host, {action:'openRoster', fromId:id});
    const saved = await request(app.host, {action:'commitRoster', fromId:id, operationId:'associate',
      rosterToken:menu.rosterToken, expectedRevision:0, selectedIds:[app.targetId]});
    expect(saved.secretaryId).toBe(id);
    expect((await app.workspaces.list()).conversations).toHaveLength(3);
    expect(app.starts).toEqual([]);
    expect(await app.host.mishuRuntime(undefined,id)).toEqual({extensions:[],env:{}});
    const view = await open(app.host,id);
    expect(JSON.stringify(view.frames)).toContain('WORK-PRIVATE-PREVIOUS');
    view.send({type:'prompt',requestId:'work-question',text:'海港进展如何？'});
    await view.wait(f => f.event?.type === 'agent_settled');
    expect(JSON.stringify(app.requests)).not.toContain('WORK-PRIVATE-PREVIOUS');
    expect(JSON.stringify(app.requests)).toContain('已通过 17 项检查');
    expect(JSON.stringify(view.frames)).toContain('海港已通过 17 项检查，等待验收。');
    expect(await app.workspaces.lookup(id)).toMatchObject({id,cwd,workspaceKind:'project',branch:'fixture'});
    view.socket.close();
    const again = await open(app.host,id);
    const history = JSON.stringify(again.frames.find(f => f.type === 'history'));
    expect(history).toContain('WORK-PRIVATE-PREVIOUS');
    expect(history).toContain('海港已通过 17 项检查，等待验收。');
    again.socket.close();

    // A temporarily unavailable Work store must not let a healthy secretary
    // transcript replace a previously verified composite display.
    const page = async () => {
      const response = await fetch('http://127.0.0.1:' + app.host.address().port + '/api/conversations/' + id + '/page',
        {headers:{authorization:'Bearer fixture'}});
      expect(response.status).toBe(200);
      return response.json();
    };
    const complete = {sourceFreshness:'current',entries:expect.arrayContaining([
      expect.objectContaining({text:'WORK-PRIVATE-PREVIOUS'}),
      expect.objectContaining({text:'海港已通过 17 项检查，等待验收。'}),
    ])};
    await expect.poll(page,{timeout:10000}).toMatchObject(complete);
    const original = native.getSessionFile()!, unavailable = join(root,'offline.jsonl');
    await rename(original, unavailable);
    await expect.poll(page,{timeout:10000}).toMatchObject({...complete,sourceFreshness:'unknown'});
    expect(app.requests).toHaveLength(1);
    await app.close();
    app = await setupRosterPi(root);
    await expectUnavailable(app.host,id,/Original conversation history is unavailable/);
    await rename(unavailable, original);
    await expect.poll(page,{timeout:10000}).toMatchObject(complete);
    const restored = await open(app.host,id);
    expect(restored.frames.find(f => f.type === 'history').entries).toEqual(complete.entries);
    expect(app.requests).toEqual([]);
    restored.socket.close();
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 70000);

it('refuses an empty replacement for a used Pi role after switching brains and restarting', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const launch = () => setupRosterPi(root,undefined,undefined,join(root,'codex'));
  let app = await launch();
  try {
    const menu = await request(app.host,{action:'openRoster'});
    const saved = await request(app.host,{action:'commitRoster',operationId:'enable',
      rosterToken:menu.rosterToken,expectedRevision:0,selectedIds:[app.targetId]});
    const {secretaryId} = saved;
    await open(app.host,secretaryId);
    const codex = await request(app.host,{action:'switchBrain',secretaryId,operationId:'codex',
      expectedRevision:saved.revision,brainToken:saved.brainToken,engine:'codex',provider:'codex',model:'gpt-fake'});
    await open(app.host,secretaryId);
    await request(app.host,{action:'switchBrain',secretaryId,operationId:'pi',
      expectedRevision:codex.revision,brainToken:codex.brainToken,engine:'pi',provider:'fixture',model:'fixture-large'});
    // The selection is durable even if Pi has not written a message yet.
    const {targetId} = app;
    await app.close();
    app = await launch();
    const role = await open(app.host,secretaryId);
    expect(role.frames.find(f => f.type === 'opened')).toMatchObject({engine:'pi',sessionId:secretaryId});
    expect(app.requests).toEqual([]);
    role.send({type:'prompt',requestId:'role-turn',text:targetId+' 进展如何？'});
    await role.wait(f => f.event?.type === 'agent_settled');
    expect(app.requests.map(r => r.model)).toEqual(['fixture-large']);
    role.socket.close();
    await app.close();

    const roles = join(root,'projects','.coffee','mishu','r1','roles');
    const files = await Array.fromAsync(glob('*/sessions/*.jsonl',{cwd:roles}));
    expect(files).toHaveLength(1);
    const original = join(roles,files[0]), offline = join(root,'offline.jsonl');
    await rename(original,offline);
    app = await launch();
    await expectUnavailable(app.host,secretaryId,/Native Pi history is missing/);

    await rename(offline,original);
    const resumed = await open(app.host,secretaryId);
    expect(JSON.stringify(resumed.frames.find(f => f.type === 'history'))).toContain('海港已通过 17 项检查，等待验收。');
    expect(app.requests).toEqual([]);
    resumed.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
}, 90000);

it.each(['pi','codex'])('opens a verified empty %s window as MISHU across a restart before its first turn', async engine => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const work = engine === 'pi' ? await registerWork(root) : undefined;
  if (work) await promisify(execFile)('git',['init','-b','fixture'],{cwd:work.cwd});
  const launch = () => setupRosterPi(root,undefined,undefined,join(root,'codex'));
  let app = await launch();
  try {
    const id = work?.id ?? (await app.workspaces.createChatConversation(randomUUID(),'codex')).id;
    if (work) {
      const source = await open(app.host,id);
      expect(source.frames.find(f => f.type === 'history').entries).toEqual([]);
    }
    const menu = await request(app.host,{action:'openRoster',fromId:id});
    const saved = await request(app.host,{action:'commitRoster',operationId:'associate-empty',fromId:id,
      rosterToken:menu.rosterToken,expectedRevision:0,selectedIds:[app.targetId]});
    expect(saved.secretaryId).toBe(id);
    const view = await open(app.host,id);
    expect(view.frames.find(f => f.type === 'history').entries).toEqual([]);
    expect(app.requests).toEqual([]);
    view.socket.close();
    await app.close();

    app = await launch();
    const again = await open(app.host,id);
    expect(again.frames.find(f => f.type === 'opened')).toMatchObject({engine:'pi',sessionId:id});
    expect(app.requests).toEqual([]);
    again.send({type:'prompt',requestId:'first-turn',text:'早上好'});
    await again.wait(f => f.event?.type === 'agent_settled');
    expect(app.requests).toHaveLength(1);
    expect(await app.workspaces.lookup(id)).toMatchObject({engine,workspaceKind:work ? 'project' : 'chat'});
    again.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
}, 90000);
