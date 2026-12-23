import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { durableFile } from './restore-files.js';
import { RELAY_REQUEST_PREFIX } from '../shared/conversation-relay.js';
import type { Conversation } from './workspaces.js';

interface Receipt {
  digest: string;
  at: number;
  queued: boolean;
  nativeRequestId?: string;
  sourceGeneration?: string;
  targetGeneration?: string;
}

interface RelayState {
  receipts: Record<string, Receipt>;
}

export class RelayError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const relayDenied = () => new RelayError(403, '目标对话未授权或不可用');
const hour = 60 * 60 * 1000;
const day = 24 * hour;
const receiptKey = (source: string, requestId: string) =>
  createHash('sha256').update(JSON.stringify([source, requestId])).digest('hex');

export type RelayDeliveryStatus = 'accepted' | 'queued' | 'running' | 'settled' | 'cancelled' | 'uncertain' | 'missing';
type ObserveDelivery = (nativeRequestId: string) => Promise<RelayDeliveryStatus | undefined>;
interface DeliveryIdentity {
  source: string;
  requestId: string;
  sourceGeneration: string;
  targetGeneration: string;
}

function inGeneration(receipt: Receipt, delivery: DeliveryIdentity) {
  return !receipt.nativeRequestId ||
    receipt.sourceGeneration === delivery.sourceGeneration && receipt.targetGeneration === delivery.targetGeneration;
}

export function relayGeneration(task: Conversation): string {
  return JSON.stringify([task.createdAt, task.recoveryReceipt?.operationId, task.contextReset?.id, task.engine, task.takeover?.id, task.retainedNativeIds?.at(-1)]);
}

export function relayReady(task: Conversation | undefined): task is Conversation {
  return !!task && !task.archived && !task.workspaceRemoved && !task.cleanupStarted &&
    !task.quiesced && (!task.creationState || task.creationState === 'ready') &&
    (!task.fork || task.fork.status === 'completed') && task.forking?.status !== 'preparing' &&
    task.takeover?.status !== 'preparing';
}

export class ConversationRelayStore {
  private readonly path: string;
  constructor(root: string, id: string) {
    const filename = createHash('sha256').update(id).digest('hex') + '.json';
    this.path = join(root, '.coffee', 'conversation-relay', filename);
  }

  async read(): Promise<RelayState> {
    try {
      if ((await stat(this.path)).size > 128 * 1024) throw Error('Relay state exceeds limit');
      const state: RelayState = JSON.parse(await readFile(this.path, 'utf8'));
      if (!state || !state.receipts || typeof state.receipts !== 'object' || Array.isArray(state.receipts)) {
        throw Error('Invalid relay state');
      }
      return {receipts:state.receipts};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { receipts: {} };
      throw error;
    }
  }

  async write(state: RelayState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await durableFile(this.path, JSON.stringify(state));
  }

  async delivery(state: RelayState, delivery: DeliveryIdentity, observe: ObserveDelivery) {
    const {source, requestId} = delivery;
    const receipt = state.receipts[receiptKey(source, requestId)];
    if (!receipt || receipt.at <= Date.now() - day || !inGeneration(receipt, delivery)) {
      return {requestId, status:'missing' as const};
    }
    return this.projectDelivery(receipt, requestId, observe);
  }

  private async projectDelivery(receipt: Receipt, requestId: string, observe: ObserveDelivery) {
    const observed = receipt.nativeRequestId && await observe(receipt.nativeRequestId).catch(() => undefined);
    const status: RelayDeliveryStatus = observed || (receipt.queued ? 'accepted' : 'uncertain');
    return {requestId, status};
  }

  /** Lookup precedes start admission. A retry cannot start a second native request. */
  async deliver(
    state: RelayState, delivery: DeliveryIdentity, message: {action:'send'|'start'; text:string; attributed:string},
    prepare: () => Promise<(nativeRequestId: string) => Promise<void>>,
    observe: ObserveDelivery,
  ) {
    const {source, requestId, sourceGeneration, targetGeneration} = delivery;
    const key = receiptKey(source, requestId);
    const digest = createHash('sha256').update(JSON.stringify([message.action, message.text])).digest('hex');
    const existing = state.receipts[key];
    if (existing) {
      const expected = existing.nativeRequestId ? digest : createHash('sha256').update(message.attributed).digest('hex');
      if (existing.digest !== expected || !inGeneration(existing, delivery)) {
        throw new RelayError(409, '投递内容或对话绑定已变化，请核对原投递');
      }
      const result = await this.projectDelivery(existing, requestId, observe);
      if (result.status === 'uncertain' && !existing.queued) throw new RelayError(409, '上次投递仍未确认，未重复发送');
      return {queued:true, ...result};
    }
    const now = Date.now();
    const recent = Object.entries(state.receipts).filter(([, receipt]) => receipt.at > now - day);
    if (recent.length >= 96 || recent.filter(([, receipt]) => receipt.at > now - hour).length >= 12) {
      throw new RelayError(429, '此对话接收消息过于频繁，请稍后再试');
    }
    // Only preflight can fail before a receipt exists. After reserving the ID,
    // keep the reservation even if the native or disk acknowledgement is lost.
    const enqueue = await prepare();
    const nativeRequestId = RELAY_REQUEST_PREFIX + key;
    const receipt: Receipt = {digest, at:now, queued:false, nativeRequestId, sourceGeneration, targetGeneration};
    state.receipts = Object.fromEntries([...recent, [key, receipt]]);
    await this.write(state);
    try {
      await enqueue(nativeRequestId);
      receipt.queued = true;
      await this.write(state);
    } catch {
      throw new RelayError(409, '投递未确认，请先核对目标队列');
    }
    return {queued:true, requestId, status:'queued' as const};
  }
}

/** Only finished dialogue from the bounded recent page crosses accounts. */
export function relayContext(page: {
  olderCursor?: unknown;
  entries: { kind: string; text?: unknown; status?: string; contentTruncated?: boolean }[];
}) {
  const dialogue = page.entries.filter(entry => (entry.kind === 'user' ||
    entry.kind === 'assistant' && (!entry.status || entry.status === 'completed')) && typeof entry.text === 'string');
  const excerpt = Math.min(3000, Math.floor(12000 / Math.max(1,dialogue.length)));
  let truncated = Boolean(page.olderCursor);
  const entries = dialogue.map(entry => {
    const original = entry.text as string;
    const text = original.slice(-excerpt).replace(/^[\uDC00-\uDFFF]/, '');
    truncated ||= Boolean(entry.contentTruncated) || original.length !== text.length;
    return {kind:entry.kind,text};
  });
  return {entries,truncated};
}
