// Acceptance only. Structural additions from the public 288282a declaration,
// independent of the older installed Provider. No runtime registration.
import {randomUUID} from 'node:crypto';
import {dirname, win32} from 'node:path';
import {resolveAuthorizedWindowsTurn} from '../../src/host/desktop-authority.js';
import type {DesktopBinding} from '../../src/host/desktop-provider.js';
import type {Binding, ChannelRequest, Connection, DisplayPolicy} from '../../src/host/desktop-r16-contract.js';
import type {LocalSendTarget, TransferServer} from '../../src/host/transfer.js';

type Artifact = {source: string; size: number; sha256: string};
export type TransferRequest = ChannelRequest & Artifact & {destination: string};
export type TransferAttempt = Pick<Artifact, 'size' | 'sha256'> & {
  method: 'localSend' | 'scp' | 'stream' | 'chunks';
  state: 'unavailable' | 'failed' | 'verified';
};
type Probe = {
  binding: DesktopBinding;
  artifact: Artifact;
  stageRoot: string;
  server: TransferServer;
  direct: LocalSendTarget['execute'];
  execute(command: string, input: Uint8Array | undefined, request: ChannelRequest): Promise<{code: number; stdout: string}>;
  launch(command: string, request: ChannelRequest): Promise<Connection>;
  display: DisplayPolicy;
  scp(request: TransferRequest): Promise<void>;
  onAttempt(event: TransferAttempt): void;
};

export async function createTransferProbe(probe: Probe) {
  const {binding, artifact, stageRoot, server, direct} = probe;
  const grant = await resolveAuthorizedWindowsTurn(binding);
  if (!grant) throw Error('binding_changed');
  const {scope, task, generation, turn, target: {purpose, revision}} = binding;
  const {grantId, mode} = grant;
  const context: Binding = {scope, task, generation, target: {domain: purpose, revision}, mode};
  const revoked = new AbortController();
  const signal = AbortSignal.any([binding.signal, revoked.signal]);
  const current = async (ctx: Binding) => {
    if (signal.aborted || ctx.scope !== scope || ctx.task !== task || ctx.generation !== generation ||
        ctx.mode !== mode || ctx.target.domain !== purpose || ctx.target.revision !== revision) return false;
    if (await resolveAuthorizedWindowsTurn(binding).catch(() => undefined) !== grant ||
        grant.grantId !== grantId || grant.mode !== mode || binding.scope !== scope || binding.task !== task ||
        binding.turn !== turn || binding.generation !== generation || binding.target.purpose !== purpose ||
        binding.target.revision !== revision) revoked.abort();
    return !signal.aborted;
  };
  const checked = async (request: ChannelRequest) => {
    const stop = AbortSignal.any([signal, request.signal]);
    if (!await current(request.context) || stop.aborted) throw Error('binding_changed');
    return {context, signal: stop};
  };
  const execute: Probe['execute'] = async (cmd, input, request) => probe.execute(cmd, input, await checked(request));
  const launch: Probe['launch'] = async (cmd, request) => probe.launch(cmd, await checked(request));
  const display: DisplayPolicy = {...probe.display,
    probe: async request => probe.display.probe(await checked(request))};
  const start = probe.display.start;
  if (start) display.start = async request => start({...request, ...await checked(request)});
  const files = server.bind({scope, task, target: purpose, revision, windows: true,
    current: () => current(context), execute: direct});
  const {source, size, sha256} = artifact;
  const operationId = randomUUID();
  const copy = async (request: TransferRequest) => {
    const {destination} = request;
    if (request.source !== source || request.size !== size || request.sha256 !== sha256 ||
        !/^[a-z]:[\\/]/i.test(destination) || win32.dirname(destination) !== stageRoot ||
        !/^[a-z0-9_-][a-z0-9_.-]*[a-z0-9]$/i.test(win32.basename(destination))) throw Error('binding_changed');
    return {source, destination, size, sha256, ...await checked(request)};
  };
  // The controlled Provider decides if and when to switch. Never retry from
  // inside either callback. Each receives its own temporary destination.
  const localSend = async (request: TransferRequest) => {
    const file = await copy(request);
    let result = await files.send({operationId, local: source, remote: file.destination, bytes: size, sha256,
      signal: file.signal});
    if (result.state === 'unknown') result = await files.status(operationId);
    if (result.state !== 'staged') throw Error('transfer_incomplete');
  };
  const scp = async (request: TransferRequest) => {
    const file = await copy(request);
    try { await probe.scp(file); }
    catch { throw Error('transfer_incomplete'); }
  };
  const onAttempt = (event: TransferAttempt) => {
    if (signal.aborted || event.size !== size || event.sha256 !== sha256 ||
        !['localSend', 'scp', 'stream', 'chunks'].includes(event.method) ||
        !['unavailable', 'failed', 'verified'].includes(event.state)) return;
    try { probe.onAttempt({method: event.method, state: event.state, size, sha256}); }
    catch { /* Observers cannot force a second upload. */ }
  };
  // Reserve time for verification, binary fallback, display and handshake
  // within the 340-second outer observation limit.
  return {context, assets: dirname(source), current, signal, extensions: {display}, execute, launch,
    transfer: {localSend, scp, onAttempt, timeoutMs: 60000}};
}
