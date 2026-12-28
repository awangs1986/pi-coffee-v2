import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {copyFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {expect, it, vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';

// Isolate package discovery without touching the runner's installation.
// The Host still loads a real ESM package and decides compatibility.
const discovery = vi.hoisted(() => ({from: undefined as string | undefined}));
vi.mock('node:module', async original => {
  const node = await original<typeof import('node:module')>();
  return {...node, createRequire: (file: string | URL) => node.createRequire(discovery.from ?? file)};
});

const required = ['handoffPrompt', 'surveyContactPlan', 'surveyNotice', 'inquirySupplement',
  'isSupervisionRequest', 'wechatReplyNotice', 'wechatProgressReply', 'queuedActionRefusal'];
const candidates = [['with the complete core', ''], ...required.map(name => ['missing ' + name, name])];
it.each(candidates)('checks a same-version candidate %s and preserves ordinary Chat', async (_label, missing) => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  let host: HostServer | undefined;
  try {
    const installed = dirname(createRequire(import.meta.url).resolve('pi-coffee-mishu/package.json'));
    const candidate = join(root, 'node_modules', 'pi-coffee-mishu');
    await mkdir(join(candidate, 'dist'), {recursive:true});
    await mkdir(join(candidate, 'src'));
    for (const file of ['package.json', 'src/coffee.ts'])
      await copyFile(join(installed, file), join(candidate, file));
    const entry = pathToFileURL(join(installed, 'dist/core.js')).href;
    const mask = missing ? 'export const ' + missing + ' = undefined;' : '';
    await writeFile(join(candidate, 'dist/core.js'), 'export * from ' + JSON.stringify(entry) + ';' + mask);
    discovery.from = join(root, 'host.js');
    const workspaces = new Workspaces(join(root, 'projects'));
    host = new HostServer({port:0, token:'fixture', workspaces, mishuEnabled:true,
      factory:{list:async()=>[], create:async()=>{throw Error('unexpected Agent start');}}});
    discovery.from = undefined;
    await host.start();
    const base = 'http://127.0.0.1:' + host.address().port;
    const headers = {authorization:'Bearer fixture', 'content-type':'application/json'};
    const request = (action:string) => fetch(base + '/api/mishu', {
      method:'POST', headers, body:JSON.stringify({action}),
    });
    expect(await (await request('capabilities')).json()).toEqual(missing
      ? {schemaVersion:1, enabled:false, reason:'incompatible'} : {schemaVersion:1, enabled:true});
    expect((await request('openRoster')).status).toBe(missing ? 503 : 200);
    const directory = await fetch(base + '/api/engines/directory', {headers});
    expect(directory.status).toBe(200);
    expect(await directory.json()).toMatchObject({mishuEnabled:!missing});
    expect(await host.mishuRuntime(undefined, 'ordinary')).toEqual({extensions:[], env:{}});
  } finally {
    discovery.from = undefined;
    await host?.close();
    await cleanRosterTemp(root);
  }
});
