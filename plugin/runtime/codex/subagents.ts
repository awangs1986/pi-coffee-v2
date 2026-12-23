import type { Obj } from './rpc.js';

/** One live parent binding. Never replay persisted tool items as current activity. */
export class CodexSubagents {
  private readonly children = new Map<string, boolean>();
  private readonly seen = new Set<string>();
  private readonly childTurns = new Map<string, string>();
  private turn?: string;
  private abortedTurn?: string;
  count = 0;

  constructor(private readonly changed: (count: number) => void) {}

  reset() {
    this.children.clear();
    this.seen.clear();
    this.childTurns.clear();
    this.abortedTurn = undefined;
    this.turn = undefined;
    this.publish();
  }

  private publish() {
    let count = 0;
    for (const running of this.children.values()) if (running) count++;
    if (count !== this.count) {
      this.count = count;
      this.changed(count);
    }
  }

  parent(method: string, params: Obj, parentId: string) {
    if (params.threadId !== parentId) return;
    const turn = params.turn as Obj | undefined;
    if (method === 'turn/started' && typeof turn?.id === 'string' && turn.id !== this.turn) {
      this.turn = turn.id;
      this.seen.clear();
    }
    if (method === 'turn/completed' && turn && (!this.turn || this.turn === turn.id)) {
      if (turn.status === 'failed' || turn.status === 'interrupted') {
        this.reset();
        if (typeof turn.id === 'string') this.abortedTurn = turn.id;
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
      if (item.kind === 'started') this.children.set(id, true);
      else if (item.kind === 'completed' || item.kind === 'interrupted') this.children.set(id, false);
      else return; // An interaction alone does not imply execution.
    } else if (item.type === 'collabAgentToolCall' && item.senderThreadId === parentId) {
      if (item.status !== 'completed') return;
      for (const [id, state] of Object.entries((item.agentsStates ?? {}) as Obj)) {
        if (id && id !== parentId) this.children.set(id, (state as Obj | null)?.status === 'running');
      }
      if (item.tool === 'closeAgent' && Array.isArray(item.receiverThreadIds)) {
        for (const id of item.receiverThreadIds) if (typeof id === 'string') {
          this.children.delete(id);
          this.childTurns.delete(id);
        }
      }
    } else return;
    this.seen.add(item.id);
    this.publish();
  }

  /** Only thread lifecycle metadata crosses the RPC routing boundary. */
  child(id: string, method: string, status: unknown, parentMatches: boolean, turnId: unknown) {
    if (method === 'thread/started' ? !parentMatches : !this.children.has(id)) return;
    if (method === 'thread/closed') {
      this.children.delete(id);
      this.childTurns.delete(id);
    } else if (method === 'turn/started') {
      if (typeof turnId === 'string') this.childTurns.set(id, turnId);
      this.children.set(id, true);
    } else if (method === 'turn/completed') {
      if (turnId && this.childTurns.has(id) && this.childTurns.get(id) !== turnId) return;
      this.childTurns.delete(id);
      this.children.set(id, false);
    } else if (method === 'thread/status/changed' || method === 'thread/started') this.children.set(id, status === 'active');
    else return;
    this.publish();
  }
}
