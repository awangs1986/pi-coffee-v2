import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeWriterCustody} from '../src/host/native-custody.js';
import {afterEach, expect, it} from 'vitest';
import {confirmHostHandoff,confirmPersonalSource} from '../scripts/lib/host-handoff.mjs';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'coffee-host-owner-'));
  cleanup.push(() => rm(root, {recursive: true, force: true}));
  return root;
}

async function launch(home: string, environment: NodeJS.ProcessEnv = {}, role = 'host', args: string[] = [],
  confirm?: (challenge: {pid:number; instance:string; deadline:number; challenge:string}) => Promise<boolean>) {
  const child = spawn(process.execPath, ['dist/src/main.js', role, ...args], {
    env: {
      PATH: process.env.PATH, HOME: home, PI_OFFLINE: '1',
      PI_COFFEE_WORKDIR: join(home, 'work'), PI_COFFEE_SESSION_DIR: join(home, 'sessions'),
      PI_COFFEE_AGENT_DIR: join(home, 'pi'), PI_COFFEE_TMP_ROOT: join(home, 'tmp'),
      PI_COFFEE_HOST_BIND: '127.0.0.1', PI_COFFEE_HOST_PORT: '0',
      PI_COFFEE_HOST_TOKEN: 'fixture', PI_COFFEE_TRANSFER_BIND: 'off', PI_COFFEE_EXTENSIONS: 'off',
      PI_COFFEE_WEB_PORT: '0', PI_COFFEE_ALLOW_UNAUTHENTICATED: '1',
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe', confirm ? 'pipe' : 'ignore'],
  });
  const verifier = args.includes('--requalify-personal-fd=3') ? confirmPersonalSource : confirmHostHandoff;
  const handoff = confirm && verifier(child, confirm).catch(() => ({status:'refused'}));
  let output = '';
  child.stdout.on('data', chunk => output += chunk);
  child.stderr.on('data', chunk => output += chunk);
  const closed = once(child, 'close');
  const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    await closed;
  };
  cleanup.push(stop);
  const port = () => output.match(/Host ws:\/\/127\.0\.0\.1:(\d+)\/host/)?.[1];
  await expect.poll(() => Boolean(port() || child.exitCode !== null), {timeout: 15000}).toBe(true);
  return {port: port(), stop, code: child.exitCode, handoff:await handoff, get output() { return output; }};
}

function timings(instance: {output: string}) {
  return instance.output.split('\n').filter(line => line.includes('"event":"service_timing"') && line.endsWith('}'))
    .map(line => JSON.parse(line));
}

it('times the first authorized workspace read separately from Host listen and health', async () => {
  const home = await fixture();
  const host = await launch(home);
  expect(host.port, host.output).toBeDefined();
  const base = `http://127.0.0.1:${host.port}`;
  expect((await fetch(base + '/healthz')).status).toBe(200);
  expect((await fetch(base + '/api/workspace')).status).toBe(401);
  expect(timings(host).at(-1)).toMatchObject({role:'host', stage:'listen', status:'completed',
    unknown:expect.arrayContaining(['businessReady', 'handoff'])});
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + '/api/workspace', {headers:{authorization:'Bearer fixture'}});
    expect(response.status).toBe(200);
    await response.json();
  }
  await host.stop();
  const rows = timings(host);
  expect(new Set(rows.map(row => row.instance)).size).toBe(1);
  expect(rows.filter(row => row.status === 'completed').map(row => row.stage))
    .toEqual(['leases', 'startupReceipts', 'firstCheck', 'listen', 'businessReady', 'taskWait', 'shutdownReceipts', 'close']);
  for (const row of rows.filter(row => row.status === 'completed')) {
    expect(row.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(row.sinceStartMs).toBeGreaterThanOrEqual(row.elapsedMs);
  }
  expect(JSON.stringify(rows)).not.toContain(home);
  expect(JSON.stringify(rows)).not.toContain('fixture');
}, 25000);

it('observes Web business readiness only when the gateway has served a Host workspace', async () => {
  const home = await fixture();
  const pair = await launch(home, {PI_COFFEE_WEB_BIND:'127.0.0.1'}, 'all');
  const webAddress = () => pair.output.match(/Web (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
  await expect.poll(webAddress).toBeDefined();
  expect((await fetch(webAddress() + '/healthz')).status).toBe(200);
  expect(timings(pair).some(row => row.stage === 'businessReady')).toBe(false);
  const response = await fetch(webAddress() + '/api/workspace');
  expect(response.status).toBe(200);
  expect((await response.json()).conversations).toEqual([]);
  await pair.stop();
  const ready = timings(pair).filter(row => row.stage === 'businessReady');
  expect(ready.map(row => row.role)).toEqual(['host','web']);
  expect(ready[0].instance).not.toBe(ready[1].instance);
}, 25000);

it('refuses another full Host through a project alias before startup can reconcile live tasks', async () => {
  const root = await fixture();
  const owner = await launch(root);
  expect(owner.port, owner.output).toBeDefined();
  const projects = join(root, 'work', 'projects');
  const registry = join(projects, '.coffee', 'state.json');
  const active = JSON.stringify({
    version: 2, projects: [], conversations: [
      {id: 'answer', engine: 'pi', runState: 'running', acceptedRequestIds: ['pending']},
      {id: 'prepare', engine: 'codex', creationState: 'creating'},
      {id: 'fork', engine: 'pi', fork: {status: 'preparing'}},
      {id: 'switch', engine: 'codex', takeover: {status: 'preparing'}, nativeBinding: {nativeId: 'old'}},
    ],
  });
  await writeFile(registry, active);
  const alias = join(root, 'alias');
  await symlink(projects, alias, 'dir');
  const candidate = await launch(join(root, 'candidate'), {PI_COFFEE_PROJECT_ROOT: alias}, 'all');
  expect(await readFile(registry, 'utf8')).toBe(active);
  expect(candidate.port).toBeUndefined();
  expect(candidate.code).toBe(1);
  expect(candidate.output).toContain('Host data already owned');
  expect((await fetch(`http://127.0.0.1:${owner.port}/healthz`)).status).toBe(200);
}, 35000);

it('blocks an unguarded legacy registry and a crashed generation until distinct external handoffs', async () => {
  const root = await fixture();
  const registry = join(root, 'work/projects/.coffee');
  await mkdir(registry, {recursive: true, mode: 0o700});
  const previous = JSON.stringify({version: 2, projects: [], conversations: [{id: 'active', runState: 'running'}]});
  await writeFile(join(registry, 'state.json'), previous);

  const legacy = await launch(root);
  expect(legacy.port).toBeUndefined();
  expect(legacy.output).toContain('Host handoff required');
  expect(timings(legacy).at(-1)).toMatchObject({stage:'firstCheck', status:'failed',
    unknown:expect.arrayContaining(['listen','businessReady','handoff'])});
  expect(await readFile(join(registry, 'state.json'), 'utf8')).toBe(previous);
  const handoff = (output: string) => {
    const challenge = output.match(/Host handoff required: ([0-9a-f]{64})/)?.[1];
    expect(challenge).toBeDefined();
    return ['--confirm-stopped-host-group-scheduler-and-writers', challenge!];
  };
  const first = await launch(root, {}, 'host', handoff(legacy.output));
  expect(first.port, first.output).toBeDefined();
  expect(timings(first)).toContainEqual(expect.objectContaining({stage:'handoff', status:'completed'}));
  expect(JSON.stringify(timings(first))).not.toContain(handoff(legacy.output)[1]);
  await first.stop('SIGKILL');
  const stale = await launch(root, {}, 'host', handoff(legacy.output));
  expect(stale.port).toBeUndefined();
  expect(handoff(stale.output)).not.toEqual(handoff(legacy.output));
  const reclaimed = await launch(root, {}, 'host', handoff(stale.output));
  expect(reclaimed.port, reclaimed.output).toBeDefined();
  await reclaimed.stop();
  const normal = await launch(root);
  expect(normal.port, normal.output).toBeDefined();
}, 85000);

it('refuses incomplete native launch evidence before personal backup rewrites its inventory', async () => {
  const root = await fixture();
  const backup = join(root, 'backup');
  const runtime = join(backup, 'personal');
  const custody = new NativeWriterCustody(join(runtime, 'writers'), {lock: join(runtime, 'writers.lock')});
  await custody.prepare({executable: process.execPath, args: ['-e', '']});
  const inventory = join(runtime, 'inventory-token');
  await writeFile(inventory, 'previous', {mode: 0o600});
  const candidate = await launch(root, {PI_COFFEE_BACKUP_ROOT: backup, PI_COFFEE_PERSONAL_BACKUP: '1'});
  expect(candidate.port).toBeUndefined();
  expect(candidate.output).toContain('Host native writers unresolved');
  expect(timings(candidate)).toContainEqual(expect.objectContaining({
    stage:'startupWriters', status:'failed', counts:expect.objectContaining({found:1, checked:0, files:2}),
  }));
  expect(await readFile(inventory, 'utf8')).toBe('previous');
  expect((await custody.state()).state).toBe('unknown');
}, 20000);

it('keeps checking mutable history and refuses a missing previously closed writer even after a new launch', async () => {
  const home = await fixture(), backup = join(home, 'backup'), runtime = join(backup, 'personal');
  const env = {PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1'};
  const custody = new NativeWriterCustody(join(runtime,'writers'), {lock:join(runtime,'writers.lock')});
  const finish = async () => {
    const launch = await custody.prepare({executable:'/bin/true'});
    const child = spawn(process.execPath,[launch.cliPath],{env:{PATH:process.env.PATH,...launch.env}});
    expect((await once(child,'close'))[0]).toBe(0);
    return launch.env.PI_COFFEE_CUSTODY_DIR;
  };
  const first = await finish();
  const host = await launch(home,env);
  expect(host.port, host.output).toBeDefined();
  await host.stop();
  expect(timings(host).find(row => row.stage === 'shutdownWriters' && row.status === 'completed').counts)
    .toMatchObject({checked:1, sealed:0, files:2});
  await finish();
  await rm(first, {recursive:true});
  const lost = await launch(home,env);
  expect(lost.port).toBeUndefined();
  expect(lost.output).toContain('Host native writers unresolved');
}, 45000);

// Optional isolated fixture prepared by the test operator. Two synthetic
// closed launches in the immutable layer, no live launches or owner receipts.
it.skipIf(!process.env.PI_COFFEE_SYNTHETIC_HISTORY)('checks the immutable view against the full scan before skipping historical files', async () => {
  const home = await fixture();
  const backup = process.env.PI_COFFEE_SYNTHETIC_HISTORY!;
  expect(await readFile(join(backup,'.synthetic-history'),'utf8')).toBe('isolated-custody-fixture-v1\n');
  const host = await launch(home,{PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1'});
  expect(host.port,host.output).toBeDefined();
  await host.stop();
  const rows = timings(host).filter(row => row.status === 'completed');
  expect(rows.find(row => row.stage === 'startupWriters').counts).toMatchObject({compared:2, checked:2, files:4});
  expect(rows.find(row => row.stage === 'shutdownWriters').counts).toMatchObject({sealed:2, checked:0, files:0});
  const runtime = join(backup,'personal');
  const oldReader = new NativeWriterCustody(join(runtime,'writers'),{lock:join(runtime,'writers.lock')});
  expect(await oldReader.state()).toEqual({state:'quiescent'});
}, 45000);

it('requires a bound personal handoff for a historical warning and never clears backup protection', async () => {
  const home = await fixture();
  const backup = join(home,'backup'), runtime = join(backup,'personal');
  const marker = join(backup,'unmanaged-writer-seen');
  const warning = 'Uncoordinated native writer; reconcile before capture.\n';
  const lock = join(runtime,'writers.lock');
  const env = {PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1'};
  await mkdir(runtime,{recursive:true,mode:0o700});
  const custody = new NativeWriterCustody(join(runtime,'writers'),{lock});
  const command = await custody.prepare({executable:'/bin/true'});
  const writer = spawn(process.execPath,[command.cliPath],{env:{PATH:process.env.PATH,...command.env}});
  await once(writer,'close');
  expect(await custody.state()).toEqual({state:'quiescent'});
  await writeFile(marker,warning,{mode:0o600});
  async function challenge(args:string[] = []) {
    const view = await launch(home,env,'host',args);
    expect(view.port).toBeUndefined();
    expect(view.output).toContain('Host handoff required');
    return ['--confirm-stopped-host-group-scheduler-and-writers',view.output.match(/Host handoff required: ([0-9a-f]{64})/)![1]];
  }
  const first = await challenge();
  await writeFile(marker,warning);
  const next = await challenge(first);
  expect(next).not.toEqual(first);
  const {acquireFileLease} = await import('../src/host/linux-file-lease.js');
  const held = acquireFileLease(lock,'shared');
  expect(held).toBeDefined();
  try {
    const denied = await launch(home,env,'host',next);
    expect(denied.port).toBeUndefined();
    expect(denied.output).toContain('Host native writers unresolved');
  } finally {held?.release();}
  const accepted = await launch(home,env,'host',next);
  expect(accepted.port,accepted.output).toBeDefined();
  await accepted.stop();
  for (const stage of ['startupWriters', 'shutdownWriters']) {
    const scan = timings(accepted).find(row => row.stage === stage && row.status === 'completed');
    expect(scan.counts).toMatchObject({found:1, checked:1, files:2, upTo1KiB:2, upTo8KiB:0, above8KiB:0});
    expect(scan.counts.bytes).toBeGreaterThan(0);
  }
  const clean = await launch(home,env);
  expect(clean.port,clean.output).toBeDefined();
  await clean.stop();
  expect(await readFile(marker,'utf8')).toBe(warning);
  const {PersonalBackup} = await import('../src/host/personal-backup.js');
  expect((await (await PersonalBackup.open(backup)).sourceProof()).known).toBe(false);
  await custody.prepare({executable:'/bin/true'});
  const incomplete = await launch(home,env,'host',next);
  expect(incomplete.port).toBeUndefined();
  expect(incomplete.output).toContain('Host native writers unresolved');
}, 90000);

it('accepts one private handoff under the live writer lock and rejects a changed warning without publishing', async () => {
  const home = await fixture(), backup = join(home,'backup'), runtime = join(backup,'personal');
  const lock = join(runtime,'writers.lock'), marker = join(backup,'unmanaged-writer-seen');
  const warning = 'Uncoordinated native writer; reconcile before capture.\n';
  const env = {PI_COFFEE_BACKUP_ROOT:backup, PI_COFFEE_PERSONAL_BACKUP:'1', PI_COFFEE_BACKUP_ADMIN:'fixtureadmin'};
  const custody = new NativeWriterCustody(join(runtime,'writers'), {lock});
  const prepared = await custody.prepare({executable:'/bin/true'});
  const writer = spawn(process.execPath,[prepared.cliPath],{env:{PATH:process.env.PATH,...prepared.env}});
  await once(writer,'close');
  await writeFile(marker,warning,{mode:0o600});
  const args = ['--handoff-fd=3'];
  const denied = await launch(home,env,'host',args,async () => false);
  expect(denied.port).toBeUndefined();
  expect(denied.handoff.status).toBe('refused');
  const expired = await launch(home,{...env, PI_COFFEE_HANDOFF_TIMEOUT_MS:'250'},'host',args,async () => {
    await new Promise(resolve => setTimeout(resolve,500));
    return true;
  });
  expect(expired.port).toBeUndefined();
  expect(expired.handoff.status).toBe('refused');
  const changed = await launch(home,env,'host',args,async () => { await writeFile(marker,warning); return true; });
  expect(changed.port).toBeUndefined();
  expect(changed.handoff.status).toBe('refused');
  const newRisk = await launch(home,env,'host',args,async () => {
    // A later unmanaged writer keeps the original warning file intact.
    await writeFile(join(runtime,'unmanaged-revision.json'),
      JSON.stringify({id:'00000000-0000-4000-8000-000000000001'}),{mode:0o600});
    return true;
  });
  expect(newRisk.port).toBeUndefined();
  expect(newRisk.handoff.status).toBe('refused');
  const {acquireFileLease} = await import('../src/host/linux-file-lease.js');
  let challenge = '', instance = '', held = false;
  const accepted = await launch(home,env,'host',args,async request => {
    challenge = request.challenge;
    instance = request.instance;
    const conflicting = acquireFileLease(lock,'shared');
    held = !conflicting;
    conflicting?.release();
    return held;
  });
  expect(held).toBe(true);
  expect(accepted.port,accepted.output).toBeDefined();
  expect(accepted.handoff.status).toBe('confirmed');
  expect(accepted.output).not.toContain(challenge);
  expect(timings(accepted).filter(row => row.stage === 'startupWriters' && row.status === 'completed'))
    .toEqual([expect.objectContaining({instance, counts:expect.objectContaining({checked:1})})]);
  await accepted.stop();
  const normal = await launch(home,env,'host',args,async () => false);
  expect(normal.handoff.status).toBe('not_required');
  expect(normal.port,normal.output).toBeDefined();
  const source = async (port:string|undefined) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/backup`,{
      headers:{authorization:'Bearer fixture','x-pi-coffee-actor':'fixtureadmin'},
    });
    expect(response.status).toBe(200);
    return (await response.json()).nativeSource;
  };
  expect(await source(normal.port)).toMatchObject({known:false,reason:'unmanaged_writer'});
  await normal.stop();
  const renewed = await launch(home,env,'host',['--requalify-personal-fd=3'],async () => true);
  expect(renewed.port,renewed.output).toBeDefined();
  expect(renewed.handoff.status).toBe('confirmed');
  expect(await source(renewed.port)).toMatchObject({known:true,requalifiedAt:expect.any(Number)});
  expect(await readFile(marker,'utf8')).toBe(warning);
},95000);
