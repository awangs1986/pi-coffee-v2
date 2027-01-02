import {deviceRecord,readPersonalDevice,refuseReclaim,volumeRecord,type PersonalDevice} from './personal-device.js';
import {reconcileStoppedVolume} from './personal-volume-owner.js';
import {reclaimStoppedPersonal,assertNoPublication} from './personal-reclaim.js';
import {randomUUID} from 'node:crypto';
import {timed, type ServiceTiming} from '../shared/service-timing.js';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {sourceGroupLockIdentity} from './source-group-lock.js';
import {NativeWriterCustody, type NativeScanCounts} from './native-custody.js';
import {saveCustodyIndex,type CustodyBaseline,type CustodyHistory} from './custody-history.js';
import type {HostHandoff} from './host-handoff.js';
import {basename, dirname, join, resolve} from 'node:path';
import {acquireFileLease, type FileLease} from './linux-file-lease.js';
import {durableJson, exists, readJson, sha} from './restore-files.js';

function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Do not create data to lock it. Backup enrollment must still distinguish a
// fresh allocation from a pre-existing store. Resolve aliases of parents too.
function canonicalRoot(path: string) {
  let parent = resolve(path);
  const suffix: string[] = [];
  while (!stat(parent)) {
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
  const canonical = realpathSync(parent);
  if (!lstatSync(canonical).isDirectory()) throw Error('Host data root is not a directory');
  return join(canonical, ...suffix);
}

// Anchor outside the controlled subtrees at the first owner-controlled
// directory, independent of HOME, release, config, port and startup order.
function claims(roots: string[],create=true) {
  const wanted = new Map<string, 'shared' | 'exclusive'>();
  for (const root of roots) {
    const chain: string[] = [];
    for (let current = root; current !== '/'; current = dirname(current)) chain.unshift(current);
    const anchor = chain.find(path => {
      const info = stat(path);
      return info?.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022);
    });
    if (!anchor) throw Error('Host data requires a stable owner-controlled parent');
    const dir = join(anchor, '.pi-coffee-host-ownership');
    if(create)mkdirSync(dir, {recursive: true, mode: 0o700});
    // Shared ancestor claims prevent a nested scoped registry from also being
    // served by another Host as its top-level data root, in either order.
    for (const current of chain.slice(chain.indexOf(anchor))) {
      const file = join(dir, sha(current) + '.lock');
      if (current === root) wanted.set(file, 'exclusive');
      else if (!wanted.has(file)) wanted.set(file, 'shared');
    }
  }
  return wanted;
}

export interface HostWriterRoots {
  backup: string;
  personal: boolean;
  managed?: string;
  ordinary?: string;
  device?:PersonalDevice;
}

// A kernel lease on the Host cannot establish the fate of a native child
// after its parent dies. Use the original supervisor's records, never a PID
// timeout. A pristine ordinary destination has no prior launch to settle.
async function assertNativeStopped(roots: HostWriterRoots, requireReceipts: boolean, counts: NativeScanCounts,
  lock:FileLease|undefined, previous:CustodyBaseline|undefined) {
  const {backup, personal, managed, ordinary} = roots;
  const authority = managed ? join(managed, 'authority') : ordinary;
  const custody = authority
    ? new NativeWriterCustody(join(authority, 'custody'), {lock: join(authority, 'group.lock')})
    : personal
      ? new NativeWriterCustody(join(backup, 'personal/writers'), {lock: join(backup, 'personal/writers.lock'),device:roots.device})
      : new NativeWriterCustody(join(backup, 'native-custody/shared-native-group'));

  if (!requireReceipts && !await exists(custody.root)) return;
  const entries = requireReceipts ? undefined : await readdir(custody.root);
  if (entries?.length === 0) return;
  if (ordinary && entries?.length === 2 && entries.includes('allocation.json') && entries.includes('group-lock.json')) {
    const {schema, used, ...allocation} = await readJson(join(custody.root, 'allocation.json'));
    if (schema === 1 && used === false) {
      custody.assertFreshAllocation(allocation);
      return;
    }
  }
  if (personal && lock) return custody.hostHistory(lock, previous, counts,historicalWarning(roots));
  if ((await custody.state(counts)).state !== 'quiescent') throw Error('Host native writers unresolved');
}

// Personal backup's warning is durable evidence that capture is unsafe. An
// operator may separately confirm stopped writers for the Host handoff. Do
// not remove the warning or turn a Host handoff into a capture authorization.
export function historicalWarning(roots?: HostWriterRoots, oldDev?:number) {
  if (!roots) return;
  const path = join(roots.backup, 'unmanaged-writer-seen');
  const unresolved = () => Error('Host native writers unresolved');
  const revision = join(roots.backup,'personal/unmanaged-revision.json');
  if (!stat(path)) {
    if (roots.personal && (stat(revision) || stat(join(roots.backup,'personal/source-qualification.json')))) throw unresolved();
    return;
  }
  if (!roots.personal || roots.ordinary || roots.managed || realpathSync(path) !== resolve(path)) throw unresolved();
  const info = lstatSync(path,{bigint:true});
  if (!info.isFile() || info.nlink !== 1n || Number(info.uid) !== process.getuid?.()
      || (info.mode & 0o077n) || info.size > 128n) throw unresolved();
  const fd = openSync(path,constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd,{bigint:true});
    if (info.dev !== opened.dev || info.ino !== opened.ino || info.ctimeNs !== opened.ctimeNs) throw unresolved();
    const message = readFileSync(fd,'utf8');
    if (message !== 'Uncoordinated native writer; reconcile before capture.\n') throw unresolved();
    const lock = sourceGroupLockIdentity(join(roots.backup,'personal/writers.lock'));
    if (oldDev !== undefined && Number(info.dev) !== lock.dev) throw unresolved();
    const identity:unknown[]=[path, String(oldDev ?? info.dev), String(info.ino), String(info.ctimeNs), message,
      oldDev === undefined ? lock : {...lock,dev:oldDev,parentDev:oldDev}];
    // Keep the legacy digest when no separate revision exists. A fresh risk
    // still invalidates a pending handoff without replacing the old marker.
    if (stat(revision)) {
      const risk = openSync(revision,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);
      try {
        const opened = fstatSync(risk,{bigint:true}), named = lstatSync(revision,{bigint:true});
        if (!opened.isFile() || opened.size>128n || opened.nlink!==1n || Number(opened.uid)!==process.getuid?.() ||
            opened.mode&0o077n || opened.dev!==named.dev || opened.ino!==named.ino || opened.ctimeNs!==named.ctimeNs) throw unresolved();
        const id = JSON.parse(readFileSync(risk,'utf8')).id;
        if (typeof id!=='string' || !/^[0-9a-f-]{36}$/.test(id)) throw unresolved();
        identity.push(id,String(opened.ino),String(opened.ctimeNs));
      } catch {throw unresolved();} finally {closeSync(risk);}
    }
    return sha(JSON.stringify(identity));
  } finally { closeSync(fd); }
}

async function withStoppedWriters(roots: HostWriterRoots | undefined,
  timing: ServiceTiming | undefined, stage: 'startupWriters' | 'shutdownWriters',
  previous:CustodyBaseline|undefined,
  publish: (warning: string | undefined, history:CustodyHistory|undefined) => Promise<void>,
  beforeInspect?: (warning:string|undefined, lock:FileLease|undefined) => Promise<void>) {
  const warning = historicalWarning(roots);
  const path = roots?.personal ? join(roots.backup,'personal/writers.lock') : undefined;
  const requireReceipts = Boolean(warning || previous || roots?.device);
  const requiresLock = requireReceipts || Boolean(path && stat(path));
  const lock = requiresLock && path && stat(path) ? acquireFileLease(path,'exclusive',false) : undefined;
  if (requiresLock && !lock) throw Error('Host native writers unresolved');
  try {
    const check = () => {
      lock?.assertHeld();
      if (historicalWarning(roots) !== warning) throw Error('Host native writers unresolved');
    };
    if (beforeInspect) {
      check();
      await beforeInspect(warning, lock);
      check();
    }
    let history:CustodyHistory|undefined;
    if (roots) {
      const counts = {found:0, checked:0, sealed:0, compared:0, files:0, bytes:0, upTo1KiB:0, upTo8KiB:0, above8KiB:0};
      history = await timed(timing, stage, () => assertNativeStopped(roots, requireReceipts, counts, lock, previous), counts);
    }
    check();
    await publish(warning, history);
    check();
  } finally { lock?.release(); }
}

export async function reclaimPersonalDevice(roots:string[],writers:HostWriterRoots,volume:string,approval?:string) {
  if(process.platform!=='linux'||!writers.personal||writers.device||writers.managed||writers.ordinary||
      !roots.includes(writers.backup)||canonicalRoot(writers.backup)!==writers.backup)throw refuseReclaim();
  const canonical=roots.map(canonicalRoot);
  return reclaimStoppedPersonal({
    volume,backup:writers.backup,roots:[...new Set(canonical)].sort(),claims:claims(canonical,false),approval,
    warning:oldDev=>historicalWarning(writers,oldDev),
    // Only the original 2.0.6 format can be migrated. The journal also
    // rejects owner receipts with history, seals or a prior device pin.
    assertRoots:()=>{
      if (roots.some((path,i)=>canonicalRoot(path)!==canonical[i]) ||
          stat(join(writers.backup,'personal/unmanaged-revision.json')) ||
          stat(join(writers.backup,'personal/source-qualification.json'))) throw refuseReclaim();
    },
  });
}

export async function reconcilePersonalVolume(roots:string[],writers:HostWriterRoots,automatic?:Pick<HostHandoff,'confirm'|'assertConnected'>){
  if(process.platform!=='linux'||!writers.personal||writers.device||writers.managed||writers.ordinary||
      !roots.includes(writers.backup)||roots.some(path=>canonicalRoot(path)!==path))throw refuseReclaim();
  const canonical=[...new Set(roots)].sort();
  return reconcileStoppedVolume({
    backup:writers.backup,roots:canonical,claims:claims(canonical,false),automatic,
    warning:dev=>historicalWarning(writers,dev),
    assertRoots:()=>{
      if(canonical.some(path=>canonicalRoot(path)!==path))throw refuseReclaim();
    },
  });
}

type Receipt = {schema: 1; personalDevice?:string; personalGeneration?:number; dev: number; ino: number; epoch: string; state: 'active' | 'closed'; personalWarning?: string; history?:CustodyHistory};

/** The process owns every lease through shutdown, including the interval
 * between writing the clean receipt and exit. Never replace/unlink a lock.
 * A receipt cannot grant access: only a successful kernel lock can. */
export async function acquireHostData(roots: string[], registry: string, writers?: HostWriterRoots, confirmation?: string,
  timing?: ServiceTiming, channel?:HostHandoff & {automatic?:boolean}) {
  let finishLeases = timing?.begin('leases');
  const acquired: FileLease[] = [];
  try {
    const canonical = roots.map(canonicalRoot);
    const mapped=Boolean(writers?.personal&&(stat(deviceRecord(writers.backup))||stat(volumeRecord(writers.backup,1))));
    const wanted = claims(canonical,!mapped);
    const project = canonical[roots.indexOf(registry)];
    const registryLease = project && sha(project) + '.lock';
    let priorRegistry = false;
    const owners = new Map<string, Receipt>();
    const previous: (Receipt | null)[] = [];
    const epoch = randomUUID();
    for (const file of [...wanted.keys()].sort()) {
      const lease = acquireFileLease(file, wanted.get(file)!,!mapped);
      if (!lease) throw Error('Host data already owned');
      acquired.push(lease);
      const {dev, ino} = fstatSync(lease.fd);
      const record = file + '.json';
      const present = await exists(record);
      const prior: Receipt | null = present ? await readJson(record) : null;
      if (present && (!prior || prior.schema !== 1 || prior.dev !== dev || prior.ino !== ino ||
          typeof prior.epoch !== 'string' ||
          (prior.history !== undefined && (!prior.history || !/^[0-9a-f]{64}$/.test(prior.history.members) ||
            prior.history.seal !== undefined && !/^[0-9a-f]{64}$/.test(prior.history.seal))) ||
          (prior.personalWarning !== undefined && !/^[0-9a-f]{64}$/.test(prior.personalWarning)) || !['active', 'closed'].includes(prior.state))) {
        throw Error('Host ownership record changed');
      }
      if (lease.mode === 'shared') {
        if (prior?.state === 'active') throw Error('Parent Host requires separate handoff');
        continue;
      }
      if (prior && basename(file) === registryLease) priorRegistry = true;
      previous.push(prior);
      owners.set(record, {schema: 1, dev, ino, epoch, state: 'active'});
    }
    let personalDevice:PersonalDevice|undefined;
    if(channel?.automatic&&previous.some(row=>!row))throw Error('Host crash handoff requires known roots');
    const pinned=previous.find(row=>row?.personalDevice!==undefined)?.personalDevice;
    if(pinned!==undefined){
      if(!writers?.personal || writers.managed || writers.ordinary || previous.some(row=>row?.personalDevice!==pinned))
        throw refuseReclaim();
      const generation=previous[0]?.personalGeneration;
      if(previous.some(row=>row?.personalGeneration!==generation)||
         (generation!==undefined&&(!Number.isSafeInteger(generation)||generation<1||roots.some((path,i)=>path!==canonical[i]))))throw refuseReclaim();
      personalDevice=await readPersonalDevice(writers.backup,pinned,generation,[...wanted.keys()]).catch(()=>{throw refuseReclaim();});
      if(JSON.stringify([...new Set(canonical)].sort())!==JSON.stringify(personalDevice.receipt.roots))throw refuseReclaim();
      for(const receipt of owners.values()){
        receipt.personalDevice=pinned;
        if(generation)receipt.personalGeneration=generation;
      }
      writers={...writers,device:personalDevice};
    }else if(writers?.device||mapped||previous.some(row=>row?.personalGeneration!==undefined)||
      writers?.personal&&await exists(deviceRecord(writers.backup)))throw refuseReclaim();
    const assertHeld = () => {
      acquired.forEach(lease => lease.assertHeld());
      // On a personal Host, the lease can survive detaching the projects
      // directory. Do not let Workspaces.loadState create an empty replacement.
      // Fresh allocations and ordinary-profile restore enrollment are distinct.
      if (writers?.personal && priorRegistry && !stat(project)?.isDirectory()) {
        throw Error('Host project registry unavailable');
      }
      if (roots.some((root, index) => canonicalRoot(root) !== canonical[index])) {
        throw Error('Host data roots changed during ownership');
      }
    };
    assertHeld();
    finishLeases?.('completed', {leases:acquired.length});
    finishLeases = undefined;
    let accepted: string | undefined;
    let acceptedHistory:CustodyHistory|undefined;
    const priorHistory = previous.find(item => item?.history)?.history;
    const consistent = previous.every(item => item?.state === 'closed' && item.epoch === previous[0]?.epoch &&
      item.history?.seal === priorHistory?.seal && item.history?.members === priorHistory?.members);
    const baseline = priorHistory && {members:priorHistory.members, seal:consistent ? priorHistory.seal : undefined,
      otherMembers:previous.flatMap(item=>item?.history ? [item.history.members] : [])};
    const challengeFor = async (warning:string|undefined) => {
      if (!warning && previous.some(prior=>prior?.personalWarning)) throw Error('Host warning evidence missing');
      const legacy = previous.some(prior => !prior) && await exists(join(registry, '.coffee'));
      if (legacy || previous.some(prior => prior?.state === 'active' || prior?.personalWarning !== warning)) {
        return sha(JSON.stringify({roots: [...new Set(canonical)].sort(), previous, warning}));
      }
    };
    let confirmed:string|undefined;
    const verifyWindow = async () => {
      channel?.assertConnected();
      assertHeld();
      let index = 0;
      for (const path of owners.keys()) {
        const original = previous[index++];
        const current = await exists(path) ? await readJson(path) : null;
        if (JSON.stringify(current) !== JSON.stringify(original)) throw Error('Host ownership record changed');
      }
      assertHeld();
    };
    await withStoppedWriters(writers, timing, 'startupWriters', baseline, async (warning, history) => {
      assertHeld();
      if(personalDevice?.receipt.schema===2&&writers){
        // A full historical scan can span minutes. Reconfirm the complete
        // root set and asset before publishing this Host as the only writer.
        await readPersonalDevice(writers.backup,personalDevice.digest,personalDevice.receipt.generation,[...wanted.keys()])
          .catch(()=>{throw refuseReclaim();});
        await verifyWindow();
      }
      const challenge = await challengeFor(warning);
      if (channel) {
        await verifyWindow();
        if (challenge !== confirmed) throw Error('Host handoff evidence changed');
      } else if (challenge && confirmation !== challenge) throw Error('Host handoff required: ' + challenge);
      accepted = warning;
      acceptedHistory = history;
      await timed(timing, 'startupReceipts', async () => {
        if (history && writers) await saveCustodyIndex(writers.backup,history);
        for (const [path, receipt] of owners) await durableJson(path, {...receipt, personalWarning: warning, history});
      }, {owners:owners.size});
    }, channel && (async (warning, lock) => {
      assertHeld();
      const challenge = await challengeFor(warning);
      if (!challenge) return;
      if (!lock || !writers?.personal) throw Error('Private Host handoff requires a physical writer lock; use independent handoff');
      // A managed crash handoff may settle only a complete active generation.
      // New roots, changed alerts or torn receipts still require human review.
      if(channel.automatic){
        if(previous.some(prior=>!prior||prior.state!=='active'||prior.epoch!==previous[0]?.epoch||
           prior.personalWarning!==warning||prior.history?.members!==priorHistory?.members||
           prior.history?.seal!==priorHistory?.seal))throw Error('Host crash handoff requires review');
        await assertNoPublication(writers.backup);
      }
      // Admit only the external retirement proof here. Perform the actual
      // writer scan after it, under the same uninterrupted exclusive lease.
      lock.assertHeld();
      await timed(timing, 'handoff', () => channel.confirm(challenge));
      await verifyWindow();
      lock.assertHeld();
      confirmed = challenge;
    }));
    assertHeld();
    channel?.done();
    return {
      epoch, assertHeld, personalDevice,
      async closed() {
        await withStoppedWriters(writers, timing, 'shutdownWriters', acceptedHistory, async (warning, history) => {
          assertHeld();
          if (warning !== accepted) throw Error('Host native writers unresolved');
          await timed(timing, 'shutdownReceipts', async () => {
            if (history && writers) await saveCustodyIndex(writers.backup,history);
            for (const [path, receipt] of owners)
              await durableJson(path, {...receipt, personalWarning: warning, history, state: 'closed'});
          }, {owners:owners.size});
        });
      },
    };
  } catch (error) {
    channel?.abort();
    for (const lease of acquired.reverse()) lease.release();
    finishLeases?.('failed', {leases:acquired.length});
    throw error;
  }
}
