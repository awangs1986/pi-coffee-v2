import {fork} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {lstat, readFile, realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {releaseVersion} from '../shared/release.js';
import {hostProtocol, type HostOperation} from './business.js';

export interface BusinessArtifact {
  directory: string;
  commit: string;
  manifestSha256: string;
  digest: string;
}
export interface BusinessLease {
  digest: string;
  admit(operation: HostOperation): Promise<void>;
  revalidate?(): Promise<void>;
  release(): void;
}

const entry = 'dist/src/host/business.js';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function snapshot({directory, commit, manifestSha256, digest}: BusinessArtifact) {
  const root = resolve(directory);
  if (!/^[a-f0-9]{40}$/.test(commit) || await realpath(root) !== root) throw Error('Invalid Host package');
  const file = async (name: string, limit: number) => {
    const path = resolve(root, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > limit || await realpath(path) !== path) throw Error('Invalid Host file');
    return readFile(path);
  };
  const bytes = await file('release.json', 64 * 1024 * 1024);
  if (sha256(bytes) !== manifestSha256) throw Error('Host manifest mismatch');
  const manifest = JSON.parse(bytes.toString());
  if (manifest.formatVersion !== 1 || manifest.role !== 'host' || manifest.sourceCommit !== commit ||
      releaseVersion(manifest.version) === 'unknown') throw Error('Invalid Host identity');
  const source = await file(entry, 1024 * 1024);
  const hash = sha256(source);
  if (manifest.runtime?.['src/host/business.js'] !== hash || sha256(JSON.stringify([[entry, hash]])) !== digest)
    throw Error('Host business digest mismatch');
  return {source: source.toString(), hash, version: manifest.version as string};
}

type Pending = {resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout};

class BusinessProcess {
  private readonly child = fork(new URL(import.meta.url.endsWith('.ts') ? './business-worker.ts' : './business-worker.js', import.meta.url), [], {
    cwd: '/', env: {}, execArgv: ['--experimental-vm-modules'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  readonly pid = this.child.pid;
  private readonly nonce = randomUUID();
  private readonly pending = new Map<number, Pending>();
  private sequence = 0;
  private stopped = false;
  readonly exited: Promise<void>;
  historyPageEntries = 40;
  refs = 0;
  admissions = 0;
  draining = false;
  closing = false;

  constructor(readonly digest: string, readonly commit: string, readonly version: string) {
    this.exited = new Promise(resolve => this.child.once('close', () => { this.stop(); resolve(); }));
    this.child.once('error', () => this.stop());
    this.child.once('disconnect', () => this.stop());
    this.child.on('message', (message: any) => {
      const request = this.pending.get(message?.id);
      if (!request || message.nonce !== this.nonce) { this.stop(); return; }
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      request.resolve(message.value);
    });
  }

  get alive() { return !this.stopped && this.child.connected && this.child.exitCode === null; }

  private request(body: object) {
    if (!this.alive || this.pending.size >= 128) throw Error('Host business unavailable');
    const id = ++this.sequence;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, {resolve, reject, timer: setTimeout(() => this.stop(), 10000)});
      try { this.child.send({...body, id, nonce: this.nonce}, error => { if (error) this.stop(); }); }
      catch { this.stop(); }
    });
  }

  async start(source: string, hash: string) {
    const hello = await this.request({kind: 'start', source}) as any;
    if (hello?.hash !== hash || hello.pid !== this.pid || hello.hostProtocol !== hostProtocol) throw Error('Host policy handshake failed');
    if (hello.historyPageEntries !== undefined) {
      const count = hello.historyPageEntries;
      if (!Number.isSafeInteger(count) || count < 1 || count > 40) throw Error('Invalid history page size');
      this.historyPageEntries = count;
    }
    for (const engine of ['pi', 'codex']) {
      await this.admit({kind: 'create', engine, workspace: 'chat', imageCount: 0});
      await this.admit({kind: 'prompt', engine, workspace: 'project', imageCount: 0});
    }
  }

  async admit(operation: HostOperation) {
    if (!operation || Object.keys(operation).sort().join(',')!=='engine,imageCount,kind,workspace' ||
        !['create','prompt'].includes(operation.kind)||!['chat','project'].includes(operation.workspace)||
        typeof operation.engine!=='string'||!/^[a-z][a-z0-9-]{0,49}$/.test(operation.engine)||
        !Number.isInteger(operation.imageCount)||operation.imageCount<0||operation.imageCount>8)
      throw Error('Invalid Host admission');
    if (Buffer.byteLength(JSON.stringify(operation)) > 1024) throw Error('Oversized Host operation');
    if (await this.request({kind: 'decide', operation}) !== true) throw Error('Operation refused by Host business');
  }

  stop() {
    if (!this.stopped) {
      this.stopped = true;
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(Error('Host business unavailable'));
      }
      this.pending.clear();
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    }
    return this.exited;
  }
}

/** Operator-side supervisor. Only pinned package selections enter prepare.
 * HTTP/WS handlers can lease the current policy but cannot change it. */
export class HostBusinessController {
  private active?: BusinessProcess;
  private readonly instances = new Set<BusinessProcess>();
  private closed = false;
  private exited = 0;
  private retired = 0;
  private lastRetired?: {digest:string; pid:number; commit:string; version:string};

  constructor(private readonly capacity = 4) {
    if (!Number.isSafeInteger(capacity) || capacity < 2) throw Error('Invalid Host capacity');
  }

  private collect(worker: BusinessProcess) {
    if (!worker.draining || worker.closing || worker.refs || worker.admissions || !worker.alive) return;
    worker.closing = true;
    void worker.stop();
  }

  async prepare(artifact: BusinessArtifact) {
    const input = {...artifact};
    const {source, hash, version} = await snapshot(input);
    if (this.closed) throw Error('Host controller closed');
    // Reserve in the same synchronous step as the fork. Every process
    // occupies a slot until close, including staged and retiring workers.
    if (this.instances.size >= this.capacity) throw Error('Host capacity exhausted');
    const candidate = new BusinessProcess(input.digest, input.commit, version);
    this.instances.add(candidate);
    void candidate.exited.then(() => {
      this.instances.delete(candidate);
      if (candidate.pid === undefined) return;
      this.exited++;
      // Failed preparations, explicit shutdown and unexpected exits are not
      // evidence that a previously active version drained successfully.
      if (candidate.closing) {
        this.retired++;
        this.lastRetired = {pid:candidate.pid, digest:candidate.digest, commit:candidate.commit, version:candidate.version};
      }
    });
    try { await candidate.start(source, hash); }
    catch (error) { await candidate.stop(); throw error; }
    let used = false;
    const assertReady = (expected: string | null) => {
      if (this.closed || used || !candidate.alive || (this.active?.digest ?? null) !== expected)
        throw Error('Stale or unavailable Host business');
    };
    return Object.freeze({
      digest: input.digest, assertReady,
      activate: (expected: string | null) => {
        assertReady(expected);
        used = true;
        const previous = this.active;
        this.active = candidate;
        if (previous) { previous.draining = true; this.collect(previous); }
      },
      discard: async () => {
        if (used) throw Error('Cannot discard an activated Host business');
        used = true;
        await candidate.stop();
      },
    });
  }

  get historyPageEntries() { return this.active?.historyPageEntries ?? 40; }

  acquire(): BusinessLease {
    const worker = this.active;
    if (this.closed || !worker?.alive) throw Error('Host business unavailable');
    worker.refs++;
    let released = false;
    return {
      digest: worker.digest,
      admit: operation => {
        if (released) throw Error('Host business lease ended');
        // An IPC call submitted before release remains an independent
        // reference until its reply (or failure) reaches the manager.
        worker.admissions++;
        return worker.admit(operation).finally(() => {
          worker.admissions--;
          this.collect(worker);
        });
      },
      release: () => {
        if (released) return;
        released = true;
        worker.refs--;
        this.collect(worker);
      },
    };
  }

  observe() {
    const current = this.active;
    return {activeDigest: current?.digest ?? null, activePid: current?.pid, commit: current?.commit,
      version: current?.version, ready: current?.alive ?? false,
      capacity: this.capacity, instances: this.instances.size, exited: this.exited, retired: this.retired,
      lastRetired: this.lastRetired && {...this.lastRetired},
      draining: [...this.instances].filter(w => w.draining).map(w => ({
        digest:w.digest, pid:w.pid, refs:w.refs, admissions:w.admissions, closing:w.closing, version:w.version, commit:w.commit,
      }))};
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.instances].map(worker => worker.stop()));
    this.instances.clear();
  }
}
