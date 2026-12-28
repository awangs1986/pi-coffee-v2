import {mkdir, mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {discoverAgents} from '../../../src/host/agent-registry.js';
import {NativeAgentFactory} from '../../../src/host/native/agent-factory.js';
import {RpcPiSessionFactory} from '../../../src/host/pi-adapter.js';
import {Workspaces} from '../../../src/host/workspaces.js';
import {BackupCoordinator} from '../../../src/host/backup.js';
import type {AgentSession} from '../../../src/host/agent-adapter.js';
import {startGoClient, type GoTarget, type WireRequest} from './go.js';
export type {GoTarget};

// A test-only directory label. All readiness decisions, bindings and native
// sessions still come from NativeAgentFactory and the installed ACP adapter.
class SimulationFactory extends NativeAgentFactory {
  private retired?: Promise<void>;
  private readonly nativeSessions = new Set<AgentSession>();
  private readonly opening = new Set<Promise<AgentSession>>();
  constructor(options: ConstructorParameters<typeof NativeAgentFactory>[0], private label:string) {
    super(options);
  }
  override engineDirectory() {
    if (this.retired) return [];
    return super.engineDirectory().map(row => ({...row, name:this.label}));
  }
  override async engineAvailability(...args: Parameters<NativeAgentFactory['engineAvailability']>) {
    if (this.retired) return {id:args[0], name:this.label, available:false, status:'unavailable' as const};
    const row = await super.engineAvailability(...args);
    return row.id === 'antigravity' ? {...row, name:this.label} : row;
  }
  override async create(input: {sessionId:string}) {
    if (this.retired) throw Error('AGY simulation closed');
    const pending = super.create(input);
    this.opening.add(pending);
    try {
      const session = await pending;
      this.nativeSessions.add(session);
      const stop = session.stop.bind(session);
      session.stop = async () => { await stop(); this.nativeSessions.delete(session); };
      if (this.retired) throw Error('AGY simulation closed');
      return session;
    } finally { this.opening.delete(pending); }
  }
  override close() {
    return this.retired ??= (async () => {
      await Promise.allSettled(this.opening);
      await Promise.all([...this.nativeSessions].map(session => session.stop()));
      await super.close();
    })();
  }
}

type Scenario = 'protocol' | 'version-mismatch' | 'protocol-mismatch' | 'signed-out';

export async function createAgySimulation(target: Scenario | GoTarget = 'protocol', options:{workbench?:boolean; scope?:string} = {}) {
  const scenario = typeof target === 'string' ? target : target.mode;
  await discoverAgents(['antigravity']);
  const root = await mkdtemp(join(await realpath(tmpdir()), 'coffee-agy-'));
  const home = join(root, 'home');
  await mkdir(home, {mode:0o700});
  const backup = new BackupCoordinator({root:join(root, 'backup')});
  const wire:WireRequest[] = [];
  const shutdown = typeof target === 'string' ? undefined : await startGoClient(home, target, wire);
  // Both --version and acp use a clean environment, including on Work opens.
  // Never inherit a developer's Google, Git, Node or provider configuration.
  const command = {
    command:'/usr/bin/env',
    args:['-i', 'HOME=' + home, 'TMPDIR=' + home, 'AGY_SIMULATION=' + scenario,
      ...(options.workbench && typeof target !== 'string' && !target.tools && scenario === 'loopback' ? ['AGY_INSPECT_WORKSPACE=1'] : []),
      ...(typeof target !== 'string' && target.mode === 'loopback' && target.rejectHigh ? ['AGY_REJECT_HIGH=1'] : []),
      ...(typeof target !== 'string' && target.mode === 'loopback' && target.approval ? ['AGY_APPROVE_INSPECTION=1'] : []),
      process.execPath, join(import.meta.dirname, 'simulator.mjs')],
  };
  async function runtime() {
    const workspaces = new Workspaces(join(root, 'projects'));
    await workspaces.list(); // The adapter launches the probe with this directory as cwd.
    const factory = new SimulationFactory({
      agentIds:['antigravity'], workspaces, antigravity:command,
      antigravityTools:async id => typeof target === 'string' || !options.scope ? undefined :
        target.tools?.open(options.scope, workspaces, id),
      pi:new RpcPiSessionFactory({cwd:root, agentDir:join(root, 'unused-pi'), sessionDir:join(root, 'unused-sessions')}),
      instructions:async id => {
        if (!options.workbench || !id) return;
        const task = await workspaces.lookup(id);
        if (task?.workspaceKind === 'project') return 'Synthetic Work checkout ' + task.id;
      },
    }, 'AGY 模拟 · OpenCode Go / DeepSeek V4.1 Flash' +
      (scenario === 'online' ? '（在线）' : scenario === 'loopback' ? '（回环）' : '（仅协议）'));
    return {workspaces, factory};
  }
  let current = await runtime();
  let closing:Promise<void>|undefined;
  return {
    root, command, backup, wire,
    get workspaces() { return current.workspaces; },
    get factory() { return current.factory; },
    async restart() {
      if (closing) throw Error('AGY simulation closed');
      await current.factory.close();
      current = await runtime(); // Keep the same request budget and private native state.
    },
    async evidence() {
      const data = await readFile(join(home, 'events.ndjson'), 'utf8');
      return data.trim().split('\n').map(line => JSON.parse(line));
    },
    close() {
      return closing ??= (async () => {
        await current.factory.close();
        await shutdown?.();
        await rm(root, {recursive:true, force:true});
      })();
    },
  };
}
