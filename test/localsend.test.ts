import {spawn} from 'node:child_process';
import {request as httpsRequest} from 'node:https';
import {createHash, X509Certificate} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, expect, it} from 'vitest';
import {windowsLauncher} from '../src/host/runner-ssh.js';
import {TransferServer, type LocalSendTarget, type LocalSendEvent} from '../src/host/transfer.js';

// The SSH boundary is replaced by an isolated command receiver. The actual
// target command, TLS handshake and streams use the listening TransferServer.
const execute: LocalSendTarget['execute'] = ({command, input, signal}) => new Promise((resolve, reject) => {
  const child = spawn('sh', ['-c', command], {signal});
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  child.once('error', reject);
  child.once('close', code => resolve({code: code ?? 1, stdout}));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});

let events: LocalSendEvent[];
let root: string, host: string, receiver: string, server: TransferServer;
const target = {
  scope: 'account', task: 'work', target: 'linux', revision: 'v1',
  current: async () => true, execute
};
const content = (data: Buffer) => ({bytes: data.length, sha256: createHash('sha256').update(data).digest('hex')});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'coffee-localsend-'));
  host = join(root, 'host');
  receiver = join(root, 'target');
  await Promise.all([mkdir(host), mkdir(receiver)]);
  const cert = await readFile('test/fixtures/tls/test-cert.pem');
  const key = await readFile('test/fixtures/tls/test-key.pem');
  events = [];
  server = new TransferServer({host: '127.0.0.1', port: 0, workdir: host, tls: {cert, key},
    onLocalSend: event => { events.push(event); }});

  await server.start();
});

afterEach(async () => {
  await server?.close();
  if (root) await rm(root, {recursive: true, force: true});
});

it('sends a single file above the desktop offer limit to the selected target and reports staging only', async () => {
  const data = Buffer.alloc(5 * 1024 * 1024, 0x3f);
  const local = join(host, 'build.zip'), remote = join(receiver, 'build.part');
  await writeFile(local, data);
  const files = server.bind(target);
  const receipt = await files.send({operationId: 'upload-1', local, remote, ...content(data)});
  expect(receipt).toEqual({operationId: 'upload-1', state: 'staged', via: 'localsend', ...content(data)});
  expect(await readdir(receiver)).toEqual(['build.part']);
  expect((await readFile(remote)).equals(data)).toBe(true);
  expect(server.offerDesktopPackage(data, () => true)).toBeUndefined();
});

it('receives different target bytes into a new Host staging file without granting folder access', async () => {
  const data = Buffer.from('remote result 🐈');
  const local = join(host, 'result.part'), remote = join(receiver, 'result.txt');
  await writeFile(remote, data);
  const receipt = await server.bind(target).receive({operationId: 'get-1', local, remote, ...content(data)});
  expect(receipt).toEqual({operationId: 'get-1', state: 'staged', via: 'localsend', ...content(data)});
  expect(await readFile(local)).toEqual(data);
  expect(await readdir(host)).toEqual(['result.part']);
});

it.each(['send', 'receive'] as const)('reconciles %s by the original operation after losing its SSH reply without another write', async direction => {
  const local = join(host, 'same'), remote = join(receiver, 'same');
  const data = Buffer.from(direction);
  const file = {operationId: 'lost', local, remote, ...content(data)};
  await writeFile(direction === 'send' ? local : remote, data);
  let dispatches = 0;
  const files = server.bind({...target, execute: async request => {
    dispatches++;
    await execute(request);
    throw Error('connection dropped');
  }});
  await files[direction](file);
  const receipt = await server.bind(target).status('lost');
  expect(receipt).toEqual({operationId: 'lost', state: 'staged', via: 'localsend', ...content(data)});
  expect(await files[direction](file)).toEqual(receipt);
  expect(await files[direction]({...file, ...content(Buffer.from('changed'))})).toMatchObject({state: 'unknown'});
  expect(await files.status('other')).toMatchObject({state: 'unknown'});
  expect(dispatches).toBe(1);
  expect(events).toEqual([{...receipt, direction}]);
});

it('binds the operation and status to one account, task, target and revision, including after revocation', async () => {
  const data = Buffer.from('private'), local = join(host, 'test'), remote = join(receiver, 'test');
  await writeFile(local, data);
  const file = {local, remote, operationId: 'private', ...content(data)};
  let active = true, attempts = 0;
  const old = server.bind({...target, current: async () => active, execute: request => {
    attempts++;
    return execute(request);
  }});
  expect(await old.send(file)).toMatchObject({state: 'staged'});
  for (const changed of [{scope: 'other'}, {task: 'fork'}, {task: 'other'}, {target: 'other'}, {revision: 'rotated'}]) {
    const files = server.bind({...target, ...changed, execute: async () => {
      attempts++;
      throw Error('unexpected');
    }});
    for (const receipt of [await files.send(file), await files.receive(file), await files.status(file.operationId)]) {
      expect(receipt).toMatchObject({state: 'unknown', bytes: 0});
      expect(receipt.sha256).toBeUndefined();
    }
  }
  active = false;
  expect(await old.status(file.operationId)).toMatchObject({state: 'unknown'});
  for (const direction of ['send', 'receive'] as const)
    expect(await old[direction]({...file, operationId: direction})).toMatchObject({state: 'not_sent'});
  expect(attempts).toBe(1);
  const shared = server.bind({...target, task: 'other'});
  expect(await shared.receive({...file, operationId: 'new', local: join(host, 'mine')})).toMatchObject({state: 'staged'});
  server.revokeAll();
  expect(await shared.status('new')).toMatchObject({state: 'unknown'});
  expect(await shared.send({...file, operationId: 'old-binding'})).toMatchObject({state: 'not_sent'});
});

it('does not issue a grant for an unsafe or changed object, or disclose private transport errors', async () => {
  const data = Buffer.from('known');
  const local = join(host, 'a'), remote = join(receiver, 'b');
  const secret = 'SYNTH_PRIVATE_PASSWORD';
  await writeFile(local, data);
  await writeFile(join(host, 'id_ed25519'), data);
  let attempts = 0;
  const files = server.bind({...target, execute: async () => {
    attempts++;
    throw Error(secret);
  }});
  for (const [index, bad] of [
    {local: join(host, 'id_ed25519')}, {remote: join(receiver, '.env')},
    {remote: '../escape'}, {local: host}, {sha256: '0'.repeat(64)}, {bytes: -1}, {bytes: 1.5},
  ].entries()) {
    expect(await files.send({operationId: 'bad-' + index, local, remote, ...content(data), ...bad}))
      .toMatchObject({state: 'not_sent'});
  }
  expect(attempts).toBe(0);
  const answer = await files.send({operationId: 'private', local, remote, ...content(data)});
  expect(attempts).toBe(1);
  expect(JSON.stringify([answer, await files.status('private')])).not.toContain(secret);
  expect(await readdir(receiver)).toEqual([]);
});

it.each(['cancel', 'revoke'] as const)('stops an admitted transfer on %s without publishing or exposing a late result', async reason => {
  const data = Buffer.from('test');
  const local = join(host, 'result'), remote = join(receiver, 'send');
  await writeFile(remote, data);
  const controller = new AbortController();
  let active = true, stopped = false, busy = false;
  const files = server.bind({...target, current: async () => active, execute: async request => {
    busy = server.maintenanceWrites();
    if (reason === 'cancel') controller.abort();
    else active = false;
    if (!request.signal.aborted) await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 1200);
      request.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true});
    });
    stopped = request.signal.aborted;
    throw Error('lost');
  }});
  const result = await files.receive({operationId: 'stop', local, remote, ...content(data), signal: controller.signal});
  expect(stopped).toBe(true);
  expect(busy).toBe(true);
  expect(server.maintenanceWrites()).toBe(false);
  expect(result.state).not.toBe('staged');
  expect(await readdir(host)).toEqual([]);
});

it.each(['send', 'receive'] as const)('stages a Windows %s over a pinned, single-use grant on the same listener', async direction => {
  // Simulate the Windows receiver at its SSH stdin and HTTPS interfaces. No
  // PowerShell execution or device behaviour is asserted on the Linux runner.
  const cert = await readFile('test/fixtures/tls/test-cert.pem');
  const key = new X509Certificate(cert).publicKey.export({type: 'spki', format: 'der'});
  const pin = 'sha256//' + createHash('sha256').update(key).digest('base64');
  const local = join(host, 'package'), remote = 'C:/Temp/test stage.bin';
  const data = Buffer.from('Windows ' + direction);
  if (direction === 'send') await writeFile(local, data);
  const browserToken = server.issueToken('browser');
  let command = '', correctPin = false, privateInput = false, payload: Buffer | undefined;
  const statuses: number[] = [];
  const files = server.bind({...target, windows: true, execute: async request => {
    command = request.command;
    const input = JSON.parse(request.input.toString());
    correctPin = input.pin === pin && input.url === server.publicUrl() + '/api/localsend/v2/file';
    privateInput = !command.includes(input.ticket) && !command.includes(remote) &&
      input.remote === remote && !request.input.includes(browserToken);
    const call = (method: string, token: string, body?: Buffer) => new Promise<string>((resolve, reject) => {
      const req = httpsRequest(input.url, {method, ca: cert, headers: {
        authorization: 'Bearer ' + token, 'content-length': body?.length ?? 0,
      }}, res => {
        statuses.push(res.statusCode!);
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode === 200) payload = Buffer.concat(chunks);
          resolve(String(res.headers['x-coffee-receipt']));
        });
      });
      req.on('error', reject);
      req.end(body);
    });
    await call('GET', browserToken);
    await call(input.send ? 'POST' : 'GET', input.ticket);
    if (input.send) {
      const ack = await call('GET', input.ticket);
      await call('POST', ack);
    } else {
      await call('POST', input.ticket, data);
      payload = await readFile(local);
    }
    await call(input.send ? 'GET' : 'POST', input.ticket);
    return {code: 0, stdout: ''};
  }});
  const result = await files[direction]({operationId: 'windows', local, remote, ...content(data)});
  expect(result.state).toBe('staged');
  expect(payload).toEqual(data);
  expect(statuses).toEqual(direction === 'send' ? [404, 404, 200, 204, 404] : [404, 404, 204, 404]);
  expect(correctPin && privateInput).toBe(true);
  expect(command).toContain('--pinnedpubkey');
  expect(windowsLauncher(command).length).toBeLessThan(7600);
});

it('allows fallback only for unissued or unused grants, keeping missing proof unknown', async () => {
  const data = Buffer.from('do not overwrite');
  const local = join(host, 'file'), remote = join(receiver, 'file');
  await writeFile(local, data);
  await writeFile(remote, data);
  const file = {local, remote, ...content(data)};
  const unavailable = server.bind({...target, windows: true, execute: async () => ({code: 127, stdout: ''})});
  expect(await unavailable.send({...file, operationId: 'no-curl', remote: 'C:/Temp/file'})).toMatchObject({state: 'not_sent'});
  const files = server.bind(target);
  expect(await files.send({...file, operationId: 'exists'})).toMatchObject({state: 'not_sent'});
  expect(await files.receive({...file, operationId: 'exists-here'})).toMatchObject({state: 'not_sent'});
  expect(await readFile(remote)).toEqual(data);
  expect(await readFile(local)).toEqual(data);
  expect(await files.status('no-proof')).toMatchObject({state: 'unknown'});
  let dispatched = false;
  await server.close();
  server = new TransferServer({host: '127.0.0.1', port: 0, workdir: host});
  await server.start();
  const plain = server.bind({...target, execute: async () => {
    dispatched = true;
    throw Error('should not dispatch');
  }});
  expect(await plain.send({...file, operationId: 'no-tls'})).toMatchObject({state: 'not_sent'});
  expect(dispatched).toBe(false);
});
