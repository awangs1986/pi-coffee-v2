import {posixCommand, windowsCommand} from './localsend-command.js';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link, lstat, open, realpath, unlink} from 'node:fs/promises';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {basename, dirname, join, resolve, win32} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {deliveryFingerprint} from './answer-deliveries.js';

/** Host-only. The same selected SSH route checks current() again before spawn.
 * input is private SSH stdin. Never log it or interpolate it into command. */
export interface LocalSendTarget {
  scope: string;
  task: string;
  generation?: string;
  purpose?: string;
  target: string;
  revision: string;
  windows?: boolean;
  current(): Promise<boolean>;
  execute(request: {command: string; input: Buffer; signal: AbortSignal}): Promise<{code: number; stdout: string}>;
}

/** Canonical absolute paths approved by the caller. The destination names a
 * fresh staging file. Publication remains with the owner of the operation. */
export interface LocalSendFile {
  operationId: string;
  local: string;
  remote: string;
  bytes: number;
  sha256: string;
  signal?: AbortSignal;
}

export interface LocalSendReceipt {
  operationId: string;
  via: 'localsend';
  state: 'staged' | 'not_sent' | 'unknown';
  bytes: number;
  sha256?: string;
}

export type LocalSendEvent = LocalSendReceipt & {direction: 'send' | 'receive'};

type Offer = {
  target: LocalSendTarget; file: LocalSendFile; signal: AbortSignal;
  send: boolean; version?: string; acknowledge: string; staged(): void;
};
type Entry = {owner: string; object: string; result: LocalSendReceipt; until: number};
const digest = (...items: unknown[]) => createHash('sha256').update(JSON.stringify(items)).digest('hex');
const owner = (t: LocalSendTarget) => digest(t.scope, t.task, t.generation, t.purpose, t.target, t.revision, !!t.windows);
const unknown = (operationId: string): LocalSendReceipt => ({operationId, via: 'localsend', state: 'unknown', bytes: 0});
type Endpoint = {url: string; fingerprint: string; pin: string; limit: number};

export class LocalSendTransfers {
  private stop = new AbortController();
  private active = 0;
  get busy() { return this.active !== 0; }
  private readonly offers = new Map<string, Offer>();
  // Transport evidence only. Retain no paths, grants or live SSH callbacks
  // once the transfer ends. The caller owns the durable publication receipt.
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly endpoint: () => Endpoint | undefined,
    private readonly privateFile: (name: string) => boolean,
    private readonly onStaged?: (event: LocalSendEvent) => void
  ) {}

  revokeAll() {
    this.stop.abort();
    this.stop = new AbortController();
    this.offers.clear();
    this.entries.clear();
  }

  bind(target: LocalSendTarget) {
    const epoch = this.stop.signal, current = target.current;
    const selected = {...target, current: async () => !epoch.aborted && await current() && !epoch.aborted};
    return {
      send: (file: LocalSendFile) => this.transfer(selected, {...file}, true),
      receive: (file: LocalSendFile) => this.transfer(selected, {...file}, false),
      status: async (operationId: string): Promise<LocalSendReceipt> => {
        const row = this.entries.get(operationId);
        if (row?.owner === owner(selected) && row.until > Date.now() && await selected.current().catch(() => false))
          return {...row.result};
        return unknown(operationId);
      }
    };
  }

  private safePath(path: string, windows = false) {
    if (/[\x00-\x1f\x7f]/.test(path)) return false;
    if (!windows) return resolve(path) === path && !!basename(path) && !this.privateFile(basename(path));
    const normalized = path.replaceAll('/', '\\');
    return /^[A-Za-z]:\\/.test(normalized) && win32.normalize(normalized) === normalized &&
      normalized.slice(3).split('\\').every(part => part && !/[<>:"|?*]|[. ]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) &&
      !this.privateFile(win32.basename(normalized));
  }

  private async transfer(target: LocalSendTarget, file: LocalSendFile, send: boolean): Promise<LocalSendReceipt> {
    const {operationId, remote, bytes, sha256} = file;
    const refused: LocalSendReceipt = {...unknown(operationId), state: 'not_sent'};
    const ticket = randomBytes(32).toString('hex');
    const lease = new AbortController();
    const signal = AbortSignal.any([this.stop.signal, lease.signal, AbortSignal.timeout(120000), ...(file.signal ? [file.signal] : [])]);
    const acknowledge = randomBytes(32).toString('hex');
    const row: Entry = {owner: owner(target), object: digest(send, file.local, remote, bytes, sha256),
      result: unknown(operationId), until: Date.now() + 86400000};
    try {
      const endpoint = this.endpoint();
      if (!endpoint || !await target.current() || signal.aborted)
        return this.entries.has(operationId) ? unknown(operationId) : refused;
      const prior = this.entries.get(operationId);
      if (prior) return prior.until > Date.now() && prior.owner === row.owner && prior.object === row.object ? {...prior.result} : unknown(operationId);
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > endpoint.limit || !/^[a-f0-9]{64}$/.test(sha256) ||
          !/^[A-Za-z0-9_.:-]{1,128}$/.test(operationId) || ![target.scope, target.task, target.target, target.revision].every(Boolean) ||
          !this.safePath(file.local) || !this.safePath(remote, target.windows)) return refused;
      if (this.entries.size >= 4096) {
        for (const [id, entry] of this.entries) if (entry.until <= Date.now()) this.entries.delete(id);
        if (this.entries.size >= 4096) return refused;
      }
      const {hostname: host, port, pathname: path} = new URL(endpoint.url);
      const input = Buffer.from(JSON.stringify({host, port: Number(port || 443), path, fingerprint: endpoint.fingerprint,
        pin: endpoint.pin, url: endpoint.url,
        ticket, send, remote, bytes, sha256}));
      const staged = () => {
        row.result = {...row.result, state: 'staged', bytes, sha256};
        try { this.onStaged?.({...row.result, direction: send ? 'send' : 'receive'}); }
        catch { /* Observers cannot change transport results. */ }
      };
      if (this.active >= 16) return refused;
      this.entries.set(operationId, row);
      this.active++;
      try {
        const version = await inspect(file, send, signal);
        if (!await target.current() || signal.aborted || !this.endpoint()) throw Error();
        const offer = {target, file, signal, send, version, acknowledge, staged};
        this.offers.set(ticket, offer);
        let checking = false;
        const watch = setInterval(async () => {
          if (checking || signal.aborted) return;
          checking = true;
          try { if (!await target.current()) lease.abort(); }
          catch { lease.abort(); }
          finally { checking = false; }
        }, 250);
        try {
          const result = await target.execute({command: target.windows ? windowsCommand : posixCommand, input, signal});
          // A nonzero exit before the first accepted request (for example a
          // missing receiver) cannot have staged a file through this grant.
          if (result.code !== 0 && this.offers.delete(ticket)) row.result = refused;
        } catch { /* A lost SSH reply does not erase an independent receipt. */ }
        finally { clearInterval(watch); }
        if (signal.aborted || !await target.current().catch(() => false)) return unknown(operationId);
        return {...row.result};
      } finally {
        lease.abort();
        this.offers.delete(ticket);
        this.offers.delete(acknowledge);
        this.active--;
      }
    } catch {
      const prior = this.entries.get(operationId);
      if (prior && prior !== row) return unknown(operationId);
      if (prior === row) this.entries.delete(operationId);
      return refused;
    }
  }

  async serve(request: IncomingMessage, response: ServerResponse) {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '')?.[1];
    const offer = token && this.offers.get(token);
    if (!offer || request.method !== (offer.send && token !== offer.acknowledge ? 'GET' : 'POST')) { response.writeHead(404).end(); return; }
    this.offers.delete(token);
    const {target, file, signal} = offer;
    const stop = () => { request.destroy(); response.destroy(); };
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, {once: true});
    this.active++;
    try {
      if (token === offer.acknowledge || !offer.send) {
        if (!offer.send) await receive(request, offer);
        else if (!await target.current() || signal.aborted) throw Error();
        offer.staged();
        response.writeHead(204).end();
        return;
      }
      const source = await open(file.local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await source.stat();
        if (!offer.version || deliveryFingerprint(info) !== offer.version ||
            await realpath('/proc/self/fd/' + source.fd) !== file.local ||
            !await target.current() || signal.aborted) throw Error();
        this.offers.set(offer.acknowledge, offer);
        response.writeHead(200, {'content-length': file.bytes, 'cache-control': 'no-store',
          'x-coffee-receipt': offer.acknowledge});
        await pipeline(source.createReadStream({autoClose: false}), response, {signal});
      } finally { await source.close(); }
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(404).end();
    } finally {
      signal.removeEventListener('abort', stop);
      this.active--;
    }
  }
}


async function inspect(file: LocalSendFile, send: boolean, signal: AbortSignal) {
  if (!send) {
    if (await realpath(dirname(file.local)) !== dirname(file.local)) throw Error();
    try { await lstat(file.local); throw Error(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return;
  }
  const source = await open(file.local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await source.stat(), version = deliveryFingerprint(info);
    if (!version || info.size !== file.bytes || await realpath('/proc/self/fd/' + source.fd) !== file.local) throw Error();
    const hash = createHash('sha256');
    for await (const chunk of source.createReadStream({autoClose: false, signal, end: file.bytes})) hash.update(chunk);
    if (hash.digest('hex') !== file.sha256 || deliveryFingerprint(await source.stat()) !== version) throw Error();
    return version;
  } finally { await source.close(); }
}

// Keep a descriptor to the admitted directory across upload and publication.
async function receive(request: IncomingMessage, {file, target, signal}: Offer) {
  if (request.headers['content-length'] !== String(file.bytes) || !await target.current() || signal.aborted) throw Error();
  const parent = dirname(file.local);
  const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const root = '/proc/self/fd/' + directory.fd;
  const temporary = join(root, '.coffee-' + randomUUID());
  try {
    if (await realpath(root) !== parent) throw Error();
    const output = await open(temporary, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      let count = 0;
      try {
        for await (const chunk of request) {
          count += chunk.length;
          if (count > file.bytes || signal.aborted) throw Error();
          hash.update(chunk);
          await output.writeFile(chunk);
        }
      } finally { await output.close(); }
      if (count !== file.bytes || hash.digest('hex') !== file.sha256 || await realpath(root) !== parent ||
          !await target.current() || signal.aborted) throw Error();
      await link(temporary, join(root, basename(file.local)));
    } finally { await unlink(temporary).catch(() => {}); }
  } finally { await directory.close(); }
}
