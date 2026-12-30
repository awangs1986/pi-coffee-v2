import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {RunnerManager} from '../src/host/runners.js';
import {TransferServer, type LocalSendEvent} from '../src/host/transfer.js';
import type {ManagedProvider} from '../src/host/desktop-authority.js';
import {CoffeeTools} from '../src/host/tool-registry/service.js';

// The only SSH executable visible to this fixture runs the received script
// in a separate test HOME. It does not open an SSH connection or load profiles.
const ssh = `#!/usr/bin/python3 -I
import os, pathlib, shlex, subprocess, sys
home = os.path.dirname(os.path.abspath(sys.argv[0]))
command = shlex.split(sys.argv[-1])
assert sys.argv[-2] == "192.0.2.18" and command[:2] == ["sh", "-lc"]
root = pathlib.Path(home)
with (root / "commands").open("a") as log:
    print("dispatch", file=log)
proc = subprocess.run(["/bin/sh", "-c", command[2]], env={"PATH": "/usr/bin:/bin", "HOME": home}, stdout=subprocess.PIPE)
result = next(root.glob(".pi-coffee-*/published"), None)
if (root / "drop").exists() and result:
    if (root / "drop").read_text() == "replace":
        replacement = result.with_suffix(".replacement")
        replacement.write_bytes(result.read_bytes())
        replacement.replace(result)
    (root / "drop").unlink()
    (root / "dropped").write_text(str(result.stat().st_ino))
    sys.exit(255)
sys.stdout.buffer.write(proc.stdout)
sys.exit(proc.returncode)
`;

async function fixture({fallback = false, stop = false, provider = undefined as ManagedProvider|undefined} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coffee-file-work-'));
  const workspace = join(root, 'work'), receiver = join(root, 'target');
  await Promise.all([mkdir(workspace), mkdir(receiver)]);
  await writeFile(join(receiver, 'ssh'), ssh, {mode: 0o700});
  if (fallback) await writeFile(join(receiver, 'scp'), `#!/usr/bin/python3 -I
import pathlib, shutil, sys
root = pathlib.Path(sys.argv[0]).parent
def local(path):
    return path.removeprefix("worker@192.0.2.18:")
shutil.copyfile(local(sys.argv[-2]), local(sys.argv[-1]))
with (root / "copies").open("a") as log:
    print("copied", file=log)
`, {mode: 0o700});
  const manager = new RunnerManager(join(root, 'testing'));
  const sshme = new RunnerManager(join(root, 'personal'), 'sshme');
  const projectIdentity = 'ac'.repeat(32);
  const store = sshme.forConversation('work').connections;
  const runner = {id: 'test', name: 'test', username: 'worker', host: '192.0.2.18',
    platform: 'linux' as const, port: 22, workdir: ''};
  const {rows: [saved]} = await store.save(await store.snapshot(projectIdentity), [{runner}], () => true);
  const events: LocalSendEvent[] = [];
  const cert = await readFile('test/fixtures/tls/test-cert.pem');
  const key = await readFile('test/fixtures/tls/test-key.pem');
  const tools = new CoffeeTools(provider);
  const transfer = new TransferServer({workdir: workspace, host: '127.0.0.1', port: 0,
    tls: fallback ? undefined : {cert, key}, onLocalSend: event => {
      events.push(event);
      if (stop) tools.end('account', 'work');
    }});
  await transfer.start();
  const api = createServer((req, res) => { void tools.handle(req, res); });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  vi.stubEnv('PATH', receiver);
  const url = 'http://127.0.0.1:' + (api.address() as any).port + '/coffee-tools';
  const endpoint = tools.open(url, {scope: 'account', task: 'work', generation: '1', engine: 'pi',
    workspace, manager, sshme, projectIdentity, transfer, current: async () => true});
  const request = async (tool: string, args: object, callId?: string) => {
    const reply = await fetch(url, {method: 'POST', headers: {authorization: 'Bearer ' + endpoint.token},
      body: JSON.stringify({tool, args, callId})});
    return reply.json() as Promise<any>;
  };
  const begin = async (requestId = 'files') => {
    await tools.begin('account', 'work', 'copy', requestId);
    const {matches} = await request('search', {query: 'runner.transfer', target: saved.target, intent: 'test'});
    const handle = matches[0].handle;
    return (direction: 'upload'|'download', local: string, remote: string, callId?: string) =>
      request('call', {handle, arguments: {direction, local, remote}}, callId);
  };
  return {events, workspace, receiver, manager, runner, store, projectIdentity, tools, transfer, begin, request, saved, async close() {
    vi.unstubAllEnvs();
    await tools.close();
    api.closeAllConnections();
    api.close();
    await transfer.close();
    await rm(root, {recursive: true, force: true});
  }};
}

it('publishes a Work upload through the selected Runner and the shared LocalSend listener without SCP', async () => {
  const f = await fixture();
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'file.txt'), 'selected build');
    const result = await call('upload', 'file.txt', 'out/file.txt');
    expect(result).toMatchObject({status: 'verified', stage: 'published', bytes: 14});
    expect(f.events).toEqual([{direction: 'send', via: 'localsend', state: 'staged', operationId: result.operationId,
      bytes: result.bytes, sha256: result.sha256}]);
    expect(await readFile(result.remotePath, 'utf8')).toBe('selected build');
    expect(await readdir(dirname(result.remotePath))).toEqual(['file.txt']);
  } finally { await f.close(); }
});

it('returns a different file through the same listener and preserves existing workspace files', async () => {
  const f = await fixture();
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'sample'), 'host');
    const sent = await call('upload', 'sample', 'source');
    await writeFile(join(dirname(sent.remotePath), 'result'), 'from target');
    const result = await call('download', 'output', 'result');
    expect(result).toMatchObject({status: 'verified', stage: 'published', bytes: 11});
    expect(f.events[1]).toEqual({direction: 'receive', via: 'localsend', state: 'staged', operationId: result.operationId,
      bytes: result.bytes, sha256: result.sha256});
    expect(await readFile(join(f.workspace, 'output'), 'utf8')).toBe('from target');
    expect(await call('download', 'sample', 'result')).toMatchObject({reason: 'already_exists'});
    expect(await readFile(join(f.workspace, 'sample'), 'utf8')).toBe('host');
    expect(f.events).toHaveLength(2);
  } finally { await f.close(); }
});

it('reconciles an upload that lost its publication reply without publishing a second time', async () => {
  const f = await fixture();
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'sample'), 'once');
    await writeFile(join(f.receiver, 'drop'), '');
    const upload = () => call('upload', 'sample', 'published', 'de'.repeat(32));
    const result = await upload();
    expect(result).toMatchObject({status: 'verified', stage: 'published', reconciled: true});
    const inode = Number(await readFile(join(f.receiver, 'dropped'), 'utf8'));
    expect((await stat(result.remotePath)).ino).toBe(inode);
    expect(await readFile(result.remotePath, 'utf8')).toBe('once');
    const before = await readFile(join(f.receiver, 'commands'), 'utf8');
    expect(await upload()).toMatchObject({operationId: result.operationId, replay: true, status: 'verified'});
    expect(await readFile(join(f.receiver, 'commands'), 'utf8')).toBe(before);
    expect(f.events).toHaveLength(1);
  } finally { await f.close(); }
});

it('does not accept an identical replacement at the same path as the lost publication', async () => {
  const f = await fixture();
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'sample'), 'once');
    await writeFile(join(f.receiver, 'drop'), 'replace');
    const upload = () => call('upload', 'sample', 'published', 'ee'.repeat(32));
    const result = await upload();
    expect(result).toMatchObject({dispatch: 'unknown', canReplay: false});
    const before = await readFile(join(f.receiver, 'commands'), 'utf8');
    expect(await upload()).toMatchObject({operationId: result.operationId, replay: true, status: 'effect_unknown'});
    expect(await readFile(join(f.receiver, 'commands'), 'utf8')).toBe(before);
    expect(f.events).toHaveLength(1);
  } finally { await f.close(); }
});

it.each([false, true])('denies private file names before dispatch on either channel (fallback %s)', async fallback => {
  const f = await fixture({fallback});
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'id_ed25519'), 'SYNTHETIC_LOGIN_MARKER');
    expect(await call('upload', 'id_ed25519', 'innocent.txt')).toMatchObject({reason: 'invalid_path'});
    expect(await call('download', 'output', 'auth.json')).toMatchObject({reason: 'invalid_path'});
    expect(await readdir(f.receiver)).not.toContain('commands');
    expect(f.events).toEqual([]);
  } finally { await f.close(); }
});

it('preserves managed SCP for both directions when secure direct transfer is unavailable', async () => {
  const f = await fixture({fallback: true});
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'input'), 'via scp');
    const sent = await call('upload', 'input', 'fallback');
    expect(sent).toMatchObject({status: 'verified', stage: 'published'});
    expect(await call('download', 'output', 'fallback')).toMatchObject({status: 'verified', stage: 'published'});
    expect(await readFile(join(f.workspace, 'output'), 'utf8')).toBe('via scp');
    expect(await readFile(join(f.receiver, 'copies'), 'utf8')).toBe('copied\ncopied\n');
    expect(f.events).toEqual([]);
  } finally { await f.close(); }
});

it('stops after staging when Work ends before publication', async () => {
  const f = await fixture({stop: true});
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'input'), 'cancel');
    expect((await call('upload', 'input', 'final')).status).not.toBe('verified');
    expect(f.events).toHaveLength(1);
    const dir = (await readdir(f.receiver)).find(name => name.startsWith('.pi-coffee-'));
    expect(await readdir(join(f.receiver, dir!))).not.toContain('final');
  } finally { await f.close(); }
});

it('does not use a stale Work file handle after the saved login is rotated', async () => {
  const f = await fixture();
  try {
    const call = await f.begin();
    await writeFile(join(f.workspace, 'file'), 'before');
    await f.store.save(await f.store.snapshot(f.projectIdentity),
      [{runner: f.runner, password: 'SYNTHETIC_LOGIN_MARKER'}], () => true);
    for (const direction of ['upload', 'download'] as const) {
      const reply = await call(direction, 'file', 'other');
      expect(reply).toMatchObject({dispatch: 'not_sent'});
      expect(JSON.stringify(reply)).not.toMatch(/SYNTHETIC_LOGIN_MARKER|\.password/);
    }
    expect(f.events).toEqual([]);
    expect(await readdir(f.receiver)).not.toContain('commands');
  } finally { await f.close(); }
});

it.each(['off','legacy','damaged','exit'])('keeps ordinary SSH and direct Work files available with desktop %s', async mode => {
  const opened: string[] = [];
  const provider: ManagedProvider = {
    id: 'desktop-runner', version: '0.13.2', savedWindows: mode !== 'legacy',
    capabilities: [{name: 'desktop.inspect', description: 'Read', effect: 'observe',
      inputSchema: {type: 'object', properties: {window: {type: 'string'}}, additionalProperties: mode === 'damaged'}}],
    async open(b) {
      opened.push(b.target.purpose);
      throw Error('device worker exited: PRIVATE');
    }
  };
  const f = await fixture({provider: mode === 'off' ? undefined : provider});
  try {
    await f.store.add(f.projectIdentity, {host: 'office.invalid', username: 'worker', name: 'Office', port: 22,
      platform: 'windows', keyOnly: true}, () => true);
    const [, {target}] = (await f.store.snapshot(f.projectIdentity)).rows;
    const transfer = await f.begin();
    const desktop = await f.request('search', {query: 'desktop.inspect', target});
    expect(opened).toEqual([]);
    if (mode === 'exit') {
      const reply = await f.request('call', {handle: desktop.matches[0].handle, arguments: {window: 'Document'}});
      expect(reply).toMatchObject({purpose: 'saved', dispatch: 'not_sent', status: 'refused'});
      expect(JSON.stringify(reply)).not.toContain('PRIVATE');
      expect(opened).toEqual(['saved']);
    } else {
      expect(desktop).toMatchObject({matches: [], reason: mode === 'legacy' ? 'provider_unsupported_target' : 'provider_unavailable'});
    }
    const found = await f.request('search', {query: 'runner.exec', target: f.saved.target, intent: 'test'});
    const result = await f.request('call', {handle: found.matches[0].handle, arguments: {environment: 'posix', command: 'printf healthy'}});
    expect(result).toMatchObject({status: 'verified', stdout: 'healthy'});
    await writeFile(join(f.workspace, 'file.txt'), 'unrelated');
    const sent = await transfer('upload', 'file.txt', 'after');
    expect(sent).toMatchObject({stage: 'published', status: 'verified'});
    expect(await readFile(sent.remotePath, 'utf8')).toBe('unrelated');
    expect(f.events).toHaveLength(1);
  } finally { await f.close(); }
});
