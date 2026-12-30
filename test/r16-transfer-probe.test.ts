import {execFile} from 'node:child_process';
import {createHash, randomUUID, X509Certificate} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {request} from 'node:https';
import {tmpdir} from 'node:os';
import {join, win32} from 'node:path';
import {PassThrough} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import {expect, it, onTestFinished} from 'vitest';
import {authorize, retireTurn} from '../src/host/desktop-authority.js';
import type {DesktopBinding} from '../src/host/desktop-provider.js';
import {TransferServer, type LocalSendEvent, type LocalSendTarget} from '../src/host/transfer.js';
import {createTransferProbe, type TransferAttempt} from '../scripts/acceptance/r16-transfer-probe.js';

async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// A valid single-entry, stored ZIP with no executable content. Size matches
// the published 288282a release record. Neither package nor GUI is installed.
async function archive(root: string, size: number) {
  const source = join(root, 'synthetic.zip');
  await promisify(execFile)('python3', ['-I', '-c', `
import sys, zipfile
entry = zipfile.ZipInfo("synthetic.bin")
with zipfile.ZipFile(sys.argv[1], "x") as z, z.open(entry, "w") as out:
    left = int(sys.argv[2]) - 98 - 2 * len(entry.filename)
    while left:
        n = min(1048576, left)
        out.write(b"x" * n)
        left -= n
`, source, String(size)]);
  return {source, size, sha256: await sha256(source)};
}

type Fault = 'reconnect' | 'revoke' | 'replace' | 'abort' | 'lost' | 'unavailable' | 'broken' | 'unknown' | 'corrupt' | 'install';
async function fixture(size = 4096, fault?: Fault) {
  const root = await mkdtemp(join(tmpdir(), 'coffee-r16-probe-'));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  const receiver = join(root, 'receiver');
  await mkdir(receiver);
  const artifact = await archive(root, size);
  const events: LocalSendEvent[] = [], attempts: TransferAttempt[] = [];
  const cert = await readFile('test/fixtures/tls/test-cert.pem');
  const key = await readFile('test/fixtures/tls/test-key.pem');
  const server = new TransferServer({host: '127.0.0.1', port: 0, workdir: root, tls: {cert, key},
    onLocalSend: row => { events.push(row); }});
  await server.start();
  onTestFinished(() => server.close());
  const stop = new AbortController();
  const binding: DesktopBinding = {scope: 'owner', task: 'work', generation: 'gen', engine: 'pi', runtimeId: 'host',
    turn: 'turn', target: {purpose: 'testing', alias: 'target', revision: 'saved-1'},
    signal: stop.signal, current: async () => !stop.signal.aborted};
  authorize(binding, {runnerRoot: root, grantId: 'grant', mode: 'view', current: binding.current, stopped() {}});
  const file = (path: string) => join(receiver, win32.basename(path));
  // Simulate only the Windows receiver on the other side of the SSH callback.
  // The Host listener and byte stream are real. Use a fresh private grant.
  const calls: string[] = [];
  const direct: LocalSendTarget['execute'] = async ({input, signal}) => {
    calls.push('localSend');
    if (fault === 'revoke') retireTurn(binding);
    if (fault === 'replace') Object.assign(binding.target, {revision: 'saved-2'});
    if (fault === 'abort') stop.abort();
    if (fault === 'revoke' || fault === 'replace' || fault === 'abort') throw Error('revoked');
    if (fault === 'unavailable' || fault === 'broken' || fault === 'corrupt') return {code: 127, stdout: ''};
    const p = JSON.parse(input.toString());
    const pin = 'sha256//' + createHash('sha256').update(new X509Certificate(cert).publicKey
      .export({type: 'spki', format: 'der'})).digest('base64');
    if (p.pin !== pin || !p.send || !p.url.startsWith(server.publicUrl() + '/')) throw Error('untrusted');
    const call = (method: string, grant: string) => new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request(p.url, {method, ca: cert, signal, headers: {authorization: 'Bearer ' + grant}}, resolve);
      req.on('error', reject);
      req.end();
    });
    const body = await call('GET', p.ticket);
    if (body.statusCode !== 200) throw Error('refused');
    const path = file(p.remote);
    await pipeline(body, createWriteStream(path, {flags: 'wx'}), {signal});
    if ((await stat(path)).size !== p.bytes || await sha256(path) !== p.sha256) throw Error('checksum');
    if (fault === 'lost' || fault === 'unknown') throw Error('lost receipt');
    const ack = await call('POST', String(body.headers['x-coffee-receipt']));
    ack.resume();
    return {code: ack.statusCode === 204 ? 0 : 1, stdout: ''};
  };
  const cache = file('cache.zip');
  const host = await createTransferProbe({binding, artifact, stageRoot: 'C:/Temp', server, direct,
    scp: async ({source, destination}) => {
      calls.push('scp');
      if (fault === 'broken' || fault === 'corrupt') throw Error('scp_failed');
      await copyFile(source, file(destination));
    },
    // Only synthetic request names cross this controlled transport.
    execute: async (command, input) => {
      const [method, destination] = command.split(' ');
      calls.push(method);
      const path = destination ? file(destination) : cache;
      if (method === 'stream') await writeFile(path, fault === 'corrupt' ? 'corrupt' : input!);
      if (method === 'verify' && fault === 'unknown') throw Error('unconfirmed');
      if (method === 'install') {
        await copyFile(path, cache);
        if (fault === 'install') throw Error('lost installation reply');
      }
      const hash = await sha256(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return 'missing';
      });
      return {code: 0, stdout: hash};
    },
    launch: async () => {
      calls.push('launch');
      const wire = new PassThrough();
      return Object.assign(wire, {stdin: wire, stdout: wire, kill: () => { calls.push('stop'); wire.destroy(); }});
    },
    display: {
      allowReconnect: true,
      probe: async () => { calls.push('display'); return {state: fault === 'reconnect' ? 'disconnected' : 'active'}; },
      start: async () => {
        calls.push('reconnect');
        return {active: () => true, close: async () => { calls.push('returned'); }};
      }
    },
    onAttempt: event => { attempts.push(event); }});
  return {host, artifact, file, events, attempts, stop, calls, binding};
}

it('adapts the public R16 localSend callback to one real scoped 62,929,579-byte transfer', async () => {
  const f = await fixture(62929579);
  const cold = await observe(f);
  const warm = await observe(f);
  expect((await stat(f.file('cache.zip'))).size).toBe(62929579);
  expect(await sha256(f.file('cache.zip'))).toBe(f.artifact.sha256);
  expect(f.attempts).toEqual([{method: 'localSend', state: 'verified', size: 62929579, sha256: f.artifact.sha256}]);
  expect(warm).toMatchObject({cached: true, bytes: 0});
  expect(f.events).toEqual([{operationId: expect.any(String), direction: 'send', via: 'localsend',
    state: 'staged', bytes: 62929579, sha256: f.artifact.sha256}]);
  console.info('R16 synthetic contract', {cold, warm, attempts: f.attempts, calls: f.calls, receipt: f.events[0]});
}, 30000);

// Controlled Provider peer, using only the public managed-options callbacks.
// Staging, verification, publication and launch are separate observations.
async function observe({host, artifact}: Awaited<ReturnType<typeof fixture>>) {
  const {transfer, context, signal, execute, extensions, launch, current} = host;
  const channel = {context, signal};
  const guard = async () => {
    if (signal.aborted || !await current(context)) throw Error('binding_changed');
  };
  await guard();
  const cached = (await execute('cache', undefined, channel)).stdout === artifact.sha256;
  let ready: string | undefined;
  if (!cached) {
    for (const method of ['localSend', 'scp', 'stream'] as const) {
      await guard();
      const destination = 'C:/Temp/' + randomUUID() + '.part';
      const request = {...channel, ...artifact, destination};
      try {
        if (method === 'stream') await execute('stream ' + destination, await readFile(artifact.source), channel);
        else await transfer[method](request);
      } catch { /* A failed callback still needs an independent, same-file check. */ }
      await guard();
      const verified = (await execute('verify ' + destination, undefined, channel)).stdout === artifact.sha256;
      transfer.onAttempt({method, state: verified ? 'verified' : 'failed', size: artifact.size, sha256: artifact.sha256});
      if (verified) { ready = destination; break; }
    }
    if (!ready) throw Error('no_verified_copy');
    await guard();
    await execute('install ' + ready, undefined, channel);
  }
  await guard();
  const display = await extensions.display.probe(channel);
  const lease = display.state === 'disconnected' && extensions.display.allowReconnect
    ? await extensions.display.start?.({...channel, client: 'sample', newLogin: false}) : undefined;
  try {
    if (display.state !== 'active' && !lease?.active()) throw Error('display_unavailable');
    const connection = await launch('handshake', channel);
    connection.kill?.();
    return {cached, display: display.state, bytes: cached ? 0 : artifact.size};
  } finally { await lease?.close(); }
}

it('keeps display and stop callbacks on the managed branch and reuses the independently verified cache', async () => {
  const f = await fixture();
  expect(await observe(f)).toEqual({cached: false, display: 'active', bytes: f.artifact.size});
  expect(f.calls).toEqual(['cache', 'localSend', 'verify', 'install', 'display', 'launch', 'stop']);
  expect(f.attempts).toEqual([{method: 'localSend', state: 'verified', size: f.artifact.size, sha256: f.artifact.sha256}]);
  f.calls.length = f.attempts.length = 0;
  expect(await observe(f)).toEqual({cached: true, display: 'active', bytes: 0});
  expect(f.calls).toEqual(['cache', 'display', 'launch', 'stop']);
  expect(f.events).toHaveLength(1);
  expect(f.attempts).toEqual([]);
  expect(f.host.transfer.timeoutMs * 2).toBeLessThan(340000);
});

it.each([
  ['unavailable', ['localSend', 'scp']],
  ['broken', ['localSend', 'scp', 'stream']],
  ['lost', ['localSend']]
] as const)('checks the original stage before deciding whether to switch (%s)', async (fault, order) => {
  const f = await fixture(4096, fault);
  expect(await observe(f)).toMatchObject({cached: false, bytes: 4096});
  expect(f.calls).toEqual(['cache', ...order.flatMap(method => [method, 'verify']), 'install', 'display', 'launch', 'stop']);
  expect(f.attempts.map(({method, state}) => [method, state])).toEqual(
    order.map((method, index) => [method, index + 1 === order.length ? 'verified' : 'failed']));
  // No Host acknowledgement in any of these cases. Only "lost" had bytes
  // already present at the receiver for the same-file check.
  expect(f.events).toEqual([]);
});

it.each([
  ['unknown', 'unconfirmed', ['cache', 'localSend', 'verify']],
  ['corrupt', 'no_verified_copy', ['cache', 'localSend', 'verify', 'scp', 'verify', 'stream', 'verify']],
  ['install', 'lost installation reply', ['cache', 'localSend', 'verify', 'install']]
] as const)('does not repeat installation or launch after %s', async (fault, message, calls) => {
  const f = await fixture(4096, fault);
  await expect(observe(f)).rejects.toThrow(message);
  expect(f.calls).toEqual(calls);
});

it.each(['revoke', 'replace', 'abort'] as const)('cuts off fallback and late dispatch after %s', async fault => {
  const f = await fixture(4096, fault);
  await expect(observe(f)).rejects.toThrow('binding_changed');
  const {transfer, signal, context, execute, launch} = f.host;
  expect(signal.aborted).toBe(true);
  const old = {signal: new AbortController().signal, context};
  await expect(transfer.scp({...old, ...f.artifact, destination: 'C:/Temp/fallback.part'})).rejects.toThrow();
  await expect(execute('stream', undefined, old)).rejects.toThrow();
  await expect(launch('late', old)).rejects.toThrow();
  expect(f.events).toEqual([]);
  expect(f.calls).toEqual(['cache', 'localSend']);
});

it('refuses other owners, forks, expired settings and changed package references before transport', async () => {
  const f = await fixture();
  const {context, signal, transfer} = f.host;
  const request = {context, signal, ...f.artifact, destination: 'C:/Temp/staged.part'};
  const secret = 'SYNTHETIC_PRIVATE_' + randomUUID();
  for (const changed of [
    {scope: 'other'}, {task: 'other'}, {task: 'fork'}, {generation: 'expired'}, {mode: 'control' as const},
    {target: {...context.target, revision: 'changed'}}, {target: {...context.target, domain: 'sshme'}}
  ]) {
    await expect(transfer.localSend({...request, context: {...context, ...changed}})).rejects.toThrow('binding_changed');
  }
  for (const changed of [
    {source: secret}, {size: 1}, {sha256: '0'.repeat(64)}, {destination: 'C:/Temp/../elsewhere'},
    {destination: 'C:/Temp/file:ads'}, {destination: 'C:/Temp/..'}, {signal: AbortSignal.abort()}
  ]) await expect(transfer.scp({...request, ...changed})).rejects.toThrow();
  transfer.onAttempt({method: 'stream', state: 'verified', size: 1, sha256: secret});
  transfer.onAttempt({method: secret, state: 'failed', size: f.artifact.size,
    sha256: f.artifact.sha256} as TransferAttempt);
  expect(f.calls).toEqual([]);
  expect(f.attempts).toEqual([]);
  expect(JSON.stringify([f.attempts, f.events])).not.toContain(secret);
});


it('preserves authorized display recovery and returns its lease independently of channel stop', async () => {
  const f = await fixture(4096, 'reconnect');
  await observe(f);
  expect(f.calls.slice(-5)).toEqual(['display', 'reconnect', 'launch', 'stop', 'returned']);
  expect(f.events).toHaveLength(1);
});
