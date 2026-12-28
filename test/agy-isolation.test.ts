import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it} from 'vitest';
import {releaseAgentIds} from '../plugin/agents/builtins.js';
import {discoverAgents} from '../src/host/agent-registry.js';
import {NativeAgentFactory} from '../src/host/native/agent-factory.js';
import {RpcPiSessionFactory} from '../src/host/pi-adapter.js';
import {Workspaces} from '../src/host/workspaces.js';
import {BackupCoordinator} from '../src/host/backup.js';
import {HostServer} from '../src/host/server.js';
import {WebServer} from '../src/web/server.js';
import {createAgySimulation} from './fixtures/agy/simulation.js';
import {loopbackGo} from './fixtures/agy/loopback.js';

it('shuts down simulation without changing the release roster, tasks, writer status or restorable inventory', async () => {
  const control = await mkdtemp(join(tmpdir(), 'coffee-release-control-'));
  const upstream = await loopbackGo();
  const sim = await createAgySimulation(upstream.target);
  await discoverAgents(releaseAgentIds);
  const workspaces = new Workspaces(join(control, 'projects'));
  const backup = new BackupCoordinator({root:join(control, 'backup')});
  const ordinary = await workspaces.createChatConversation('same-task', 'pi');
  await workspaces.createChatConversation('codex-task', 'codex');
  const sentinel = join(ordinary.cwd, 'synthetic.txt');
  await writeFile(sentinel, 'preserved', {flag:'wx'});
  let unmanaged = 0;
  const factory = new NativeAgentFactory({
    agentIds:releaseAgentIds, workspaces, pi:new RpcPiSessionFactory({cwd:control,
      agentDir:join(control, 'agent'), sessionDir:join(control, 'sessions')}),
    beforeUnmanagedNative:async () => { unmanaged++; },
  });
  const host = new HostServer({host:'127.0.0.1', port:0, token:'fixture', factory, workspaces,
    backup:{coordinator:backup}});
  await host.start();
  const web = new WebServer({host:'127.0.0.1', port:0, hostToken:'fixture', agentIds:releaseAgentIds,
    hostUrl:'ws://127.0.0.1:' + host.address().port + '/host'});
  try {
    await web.start();
    const base = 'http://127.0.0.1:' + web.address().port + '/api/';
    const read = async (path:string) => {
      const response = await fetch(base + path);
      expect(response.status).toBe(200);
      return response.json();
    };
    const before = await read('workspace');
    const inventory = await read('backup');
    expect(inventory.tasks.map((row:any) => row.engine).sort()).toEqual(['codex','pi']);
    expect(inventory.excludedEngines).toContain('antigravity');
    const task = await sim.workspaces.createChatConversation(ordinary.id, 'antigravity');
    const session = await sim.factory.create({sessionId:task.id});
    expect(task.cwd.startsWith(sim.root + '/')).toBe(true);
    expect((await sim.workspaces.lookup(task.id))?.nativeBinding?.state).toBe('bound');
    expect(await sim.backup.capture('synthetic', task.id, 'antigravity')).toMatchObject({
      coverage:'excluded', checkpointId:null, state:'unprotected',
    });
    expect(await sim.backup.sealedCheckpoint('synthetic', task.id)).toBeUndefined();
    expect((await read('engines/directory')).engines.map((e:any) => e.id)).toEqual(['pi', 'codex']);
    await sim.close();
    expect(sim.factory.engineDirectory()).toEqual([]);
    await expect(sim.factory.create({sessionId:task.id})).rejects.toThrow(/closed/);
    await expect(session.prompt('cannot dispatch')).rejects.toThrow();
    await expect(readdir(sim.root)).rejects.toMatchObject({code:'ENOENT'});
    const directory = await read('engines/directory');
    expect(directory.engines.map((e:any) => e.id)).toEqual(['pi', 'codex']);
    expect(directory.chatEngines).toEqual(['pi','codex']);
    expect((await fetch(base + 'engines/antigravity')).status).toBe(404);
    expect(await read('workspace')).toEqual(before);
    expect((await read('backup')).tasks).toEqual(inventory.tasks);
    expect(await readFile(sentinel, 'utf8')).toBe('preserved');
    expect(unmanaged).toBe(0);
    expect(upstream.requests).toHaveLength(0);
  } finally {
    await sim.close(); await upstream.close();
    await web.close(); await host.close();
    await rm(control, {recursive:true, force:true});
  }
}, 20000);

// Optional after staging a synthetic release in the authorized test checkout.
// Read the public role manifests and independently enumerate actual payloads.
it.runIf(process.env.PI_COFFEE_AGY_STAGED === '1')('excludes simulator files and credential hooks from every staged role', async () => {
  const {artifacts} = await import('../scripts/lib/artifacts.mjs');
  const root = join(process.cwd(), '.coffee-verification', 'agy-staged');
  for (const role of ['host', 'web', 'browser']) {
    const directory = join(root, role);
    const manifest = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
    expect(manifest.role).toBe(role);
    for (const folder of role === 'browser' ? ['public'] : ['public', 'dist']) {
      const files = await artifacts(join(directory, folder));
      expect(Object.keys(files).length).toBeGreaterThan(0);
      expect({...files}).toEqual(folder === 'public' ? manifest.assets : manifest.runtime);
      for (const file of Object.keys(files)) {
        expect(file).not.toMatch(/(^|\/)test\/fixtures\/agy\/|agy-simulator|agy-workbench/);
        if (/\.[cm]?js$/.test(file)) {
          const body = await readFile(join(directory, folder, file), 'utf8');
          expect(/PI_COFFEE_AGY_TEST_GO_KEY|pi-coffee-agy-simulator|AGY_SIMULATION/.test(body)).toBe(false);
        }
      }
    }
  }
}, 30000);
