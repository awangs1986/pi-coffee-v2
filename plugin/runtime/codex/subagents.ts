import { subagentThinkingLevel, type SubagentDetail } from '../../../src/shared/protocol.js';
import type { Obj } from './rpc.js';

type Child = {
  row?: SubagentDetail;
  name?: string;
  model?: string;
  thinkingLevel?: string;
  source?: 'requested' | 'resolved' | 'current';
  turn?: string;
  previousTurn?: string;
  retired?: boolean;
};
type Fields = Pick<SubagentDetail, 'name' | 'model' | 'thinkingLevel' | 'tokens' | 'startedAt' | 'endedAt'>;
const limit = 64;
const model = (v: unknown) => typeof v === 'string' && v.length <= 128 &&
  /^[a-z0-9][a-z0-9._:+@-]*(?:\/[a-z0-9][a-z0-9._:+@-]*)?$/i.test(v) ? v : undefined;
const nickname = (v: unknown) => typeof v === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,63}$/u.test(v) ? v : undefined;
const ms = (value: unknown, unit = 1) => typeof value === 'number' && value > 0 &&
  Number.isSafeInteger(value * unit) && value * unit <= Date.now() + 60_000 ? value * unit : undefined;

// Spawn reports a request, activity reports the resolved launch, and child
// settings can supersede both. Late launch records must not undo a reroute.
function configure(child: Child, source: NonNullable<Child['source']>, fields: Fields) {
  if (source === 'requested' && child.source) return;
  if (source === 'resolved' && child.source === 'current') return;
  if (source !== 'current' && !fields.model && !fields.thinkingLevel) return;
  if (source === 'current' || fields.thinkingLevel || (fields.model && fields.model !== child.model))
    child.thinkingLevel = fields.thinkingLevel;
  if (fields.model) child.model = fields.model;
  child.source = source;
}

/** Whitelist scalar metadata before routing notices between thread subscribers.
 * Never forward child messages, tool payloads, paths or turn histories. */
export function childNotice(method: string, params: Obj) {
  const turn = params.turn as Obj | undefined;
  const thread = params.thread as Obj | undefined;
  const turnId = turn?.id ?? params.turnId;
  const status = ((params.status ?? thread?.status) as Obj | undefined)?.type ?? turn?.status;
  let fields: Fields = {};
  switch (method) {
    case 'thread/started':
      if (params.threadId !== undefined && thread?.id !== params.threadId) return;
      fields = { name: nickname(thread?.agentNickname), model: model(thread?.model),
        thinkingLevel: subagentThinkingLevel(thread?.reasoningEffort) };
      break;
    case 'turn/started':
    case 'turn/completed':
      fields = { startedAt: ms(turn?.startedAt, 1000), endedAt: ms(turn?.completedAt, 1000) };
      // Start/end seconds are rounded. Prefer the native duration when available.
      if (method === 'turn/completed' && fields.startedAt && typeof turn?.durationMs === 'number' &&
          Number.isSafeInteger(turn.durationMs) && turn.durationMs >= 0)
        fields.endedAt = ms(fields.startedAt + turn.durationMs) ?? fields.endedAt;
      break;
    case 'thread/status/changed':
    case 'thread/closed':
      break;
    case 'model/rerouted':
      fields.model = model(params.toModel);
      break;
    case 'thread/settings/updated': {
      const settings = params.threadSettings as Obj | undefined;
      if (!settings || typeof settings !== 'object') return;
      fields = { model: model(settings.model), thinkingLevel: subagentThinkingLevel(settings.effort) };
      break;
    }
    case 'thread/tokenUsage/updated': {
      const total = (params.tokenUsage as Obj | undefined)?.total as Obj | undefined;
      const n = total?.totalTokens;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return;
      fields.tokens = n;
      break;
    }
    default: return;
  }
  return { status: typeof status === 'string' ? status : undefined,
    parent: typeof thread?.parentThreadId === 'string' ? thread.parentThreadId : undefined,
    turnId: typeof turnId === 'string' ? turnId : undefined, fields };
}

/** One live parent binding. Never replay persisted tool items as current activity. */
export class CodexSubagents {
  private readonly children = new Map<string, Child>();
  private readonly seen = new Set<string>();
  private turn?: string;
  private abortedTurn?: string;
  private sequence = 0;
  private snapshot: SubagentDetail[] = [];
  count = 0;

  constructor(private readonly changed: (count: number, details: SubagentDetail[]) => void) {}

  get details() { return this.snapshot.map(row => ({ ...row })); }

  reset() {
    this.children.clear();
    this.seen.clear();
    this.abortedTurn = undefined;
    this.turn = undefined;
    this.publish();
  }

  private publish() {
    const live: SubagentDetail[] = [], done: SubagentDetail[] = [];
    const finished: string[] = [], inactive: string[] = [];
    let count = 0;
    for (const [id, { row }] of this.children) {
      if (row?.status === 'running') {
        count++;
        if (live.length < limit) live.push(row);
      } else if (row) {
        finished.push(id);
        done.push(row);
      } else inactive.push(id);
    }
    // Terminal transitions move to the end of the map. Trim only inactive
    // entries, so the safety count remains exact even when details are capped.
    for (const ids of [inactive, finished]) for (const id of ids.slice(0, -limit)) this.children.delete(id);
    const next = live.concat(done.reverse().slice(0, limit - live.length));
    if (count === this.count && JSON.stringify(next) === JSON.stringify(this.snapshot)) return;
    this.snapshot = next.map(row => ({ ...row }));
    this.count = count;
    this.changed(count, this.details);
  }

  private register(id: string) {
    let child = this.children.get(id);
    if (!child) this.children.set(id, child = {});
    return child;
  }

  private start(child: Child, at?: number) {
    if (child.row?.status !== 'running') {
      child.row = { id: 'codex-' + ++this.sequence, status: 'running', startedAt: at ?? Date.now() };
      child.previousTurn = child.turn ?? child.previousTurn;
      child.turn = undefined;
    }
    if (child.model) child.row.model = child.model;
    if (child.thinkingLevel) child.row.thinkingLevel = child.thinkingLevel;
    else delete child.row.thinkingLevel;
    if (child.name) child.row.name = child.name;
  }

  private finish(id: string, status: 'completed' | 'failed' | 'stopped', at?: number) {
    const child = this.children.get(id);
    if (!child?.row || child.row.status !== 'running') return;
    child.row.status = status;
    child.row.endedAt = Math.max(child.row.startedAt ?? 0, at ?? Date.now());
    this.children.delete(id);
    this.children.set(id, child);
  }

  parent(method: string, params: Obj, parentId: string) {
    if (params.threadId !== parentId) return;
    const turn = params.turn as Obj | undefined;
    if (method === 'turn/started' && typeof turn?.id === 'string' && turn.id !== this.turn) {
      this.turn = turn.id;
      this.seen.clear();
      for (const child of this.children.values()) {
        if (child.row?.status !== 'running') child.row = undefined;
      }
      this.publish();
    }
    if (method === 'turn/completed' && turn && (!this.turn || this.turn === turn.id)) {
      if (turn.status === 'failed' || turn.status === 'interrupted') {
        for (const [id, child] of [...this.children]) {
          child.retired = true;
          this.finish(id, 'stopped');
        }
        if (typeof turn.id === 'string') this.abortedTurn = turn.id;
        this.publish();
      }
      this.turn = undefined;
    }
    if (method !== 'item/completed') return;
    if (params.turnId && (params.turnId === this.abortedTurn || (this.turn && params.turnId !== this.turn))) return;
    const item = params.item as Obj | undefined;
    if (!item || typeof item.id !== 'string' || this.seen.has(item.id)) return;
    if (item.type === 'subAgentActivity') {
      const id = item.agentThreadId;
      if (typeof id !== 'string' || !id || id === parentId) return;
      if (item.kind === 'started') {
        const child = this.register(id);
        if (child.retired) return;
        // agentPath is a logical name such as /root/review, never a local path.
        if (typeof item.agentPath === 'string' && /^\/root(?:\/[\p{L}\p{N}_-]{1,64}){1,16}$/u.test(item.agentPath))
          child.name = nickname(item.agentPath.split('/').at(-1)) ?? child.name;
        configure(child, 'resolved', {model: model(item.model), thinkingLevel: subagentThinkingLevel(item.reasoningEffort)});
        this.start(child, ms(item.startedAtMs));
      } else if (item.kind === 'completed' || item.kind === 'interrupted') {
        this.finish(id, item.kind === 'completed' ? 'completed' : 'stopped', ms(item.completedAtMs ?? params.completedAtMs));
      } else return;
    } else if (item.type === 'collabAgentToolCall' && item.senderThreadId === parentId) {
      if (item.status !== 'completed') return;
      for (const [id, state] of Object.entries((item.agentsStates ?? {}) as Obj)) {
        if (!id || id === parentId) continue;
        const status = (state as Obj | null)?.status;
        if (status === 'running' || status === 'pendingInit') {
          const child = this.register(id);
          if (child.retired) continue;
          if (item.tool === 'spawnAgent' && (!Array.isArray(item.receiverThreadIds) || item.receiverThreadIds.includes(id)))
            configure(child, 'requested', {model: model(item.model), thinkingLevel: subagentThinkingLevel(item.reasoningEffort)});
          if (status === 'running') this.start(child);
        } else if (status === 'completed' || status === 'errored') {
          this.finish(id, status === 'errored' ? 'failed' : 'completed');
        } else if (status === 'interrupted' || status === 'shutdown' || status === 'notFound') {
          this.finish(id, 'stopped');
        }
      }
      if (item.tool === 'closeAgent' && Array.isArray(item.receiverThreadIds)) {
        for (const id of item.receiverThreadIds) if (typeof id === 'string') {
          const child = this.children.get(id);
          if (child) child.retired = true;
          this.finish(id, 'stopped');
        }
      }
    } else return;
    this.seen.add(item.id);
    this.publish();
  }

  child(id: string, method: string, status: unknown, parentMatches: boolean, turnId: unknown, fields: Fields = {}) {
    if (!id || (method === 'thread/started' ? !parentMatches : !this.children.has(id))) return;
    const child = this.register(id);
    // Closing a thread retires its control state, but its last accounting
    // notification can arrive afterwards. Require the exact child turn.
    if (child.retired && !(method === 'thread/tokenUsage/updated' && child.turn && child.turn === turnId)) return;
    if (turnId && child.previousTurn === turnId) return;
    if (turnId && child.turn && child.turn !== turnId && method !== 'turn/started') return;
    if (method === 'thread/closed') {
      child.retired = true;
      this.finish(id, 'stopped');
    } else if (method === 'turn/started') {
      if (child.turn && child.turn === turnId) return;
      if (child.turn) child.previousTurn = child.turn;
      this.start(child, fields.startedAt);
      if (typeof turnId === 'string') child.turn = turnId;
      if (fields.startedAt) child.row!.startedAt = fields.startedAt;
    } else if (method === 'turn/completed') {
      if (typeof turnId === 'string') child.turn ??= turnId;
      if (fields.startedAt && child.row) child.row.startedAt = fields.startedAt;
      const outcome = status === 'failed' ? 'failed' : status === 'interrupted' ? 'stopped' : 'completed';
      // An idle state can race the more precise turn result.
      if (child.row?.status === 'completed') {
        child.row.status = outcome;
        if (fields.endedAt) child.row.endedAt = Math.max(child.row.startedAt ?? 0, fields.endedAt);
      } else this.finish(id, outcome, fields.endedAt);
    } else if (method === 'thread/status/changed' || method === 'thread/started') {
      if (fields.name) child.name ??= fields.name;
      if (method === 'thread/started') configure(child, 'resolved', fields);
      if (status === 'active' || method === 'thread/started' && child.row?.status === 'running') this.start(child);
      else if (method === 'thread/status/changed' && (status === 'idle' || status === 'systemError' || status === 'notLoaded'))
        this.finish(id, status === 'systemError' ? 'failed' : status === 'idle' ? 'completed' : 'stopped');
    } else if (method === 'thread/tokenUsage/updated' && child.row && fields.tokens !== undefined) {
      // totalTokens is a cumulative snapshot for this thread. Do not add
      // "last", cached input, reasoning tokens or the parent thread's usage.
      if (typeof turnId !== 'string' || !turnId) return;
      child.turn ??= turnId;
      child.row.tokens = Math.max(child.row.tokens ?? 0, fields.tokens);
    } else if (method === 'thread/settings/updated' || (method === 'model/rerouted' && fields.model)) {
      configure(child, 'current', fields);
      if (child.row?.status === 'running') this.start(child);
    } else return;
    this.publish();
  }
}
