/** One Pi session. A tool call can be a queue, a chain, or a parallel group:
 * only structured foreground progress reports tell us how many are running.
 * Never inspect model output, poll a model or infer detached child activity. */
export class PiSubagents {
  private readonly calls = new Map<string, number>();
  count = 0;

  constructor(private readonly changed: (count: number) => void) {}

  private publish() {
    let count = 0;
    for (const n of this.calls.values()) count += n;
    if (count === this.count) return;
    this.count = count;
    this.changed(count);
  }

  reset() {
    this.calls.clear();
    this.publish();
  }

  observe(event: unknown) {
    if (!record(event)) return;
    if (event.type === 'agent_settled' || event.type === 'agent_interrupted') return this.reset();
    const id = event.toolCallId;
    if (event.toolName !== 'subagent' || typeof id !== 'string' || !id) return;
    if (event.type === 'tool_execution_start') {
      if (!this.calls.has(id)) this.calls.set(id, 0);
      return;
    }
    if (!this.calls.has(id)) return;
    if (event.type === 'tool_execution_end') {
      this.calls.delete(id);
    } else if (event.type === 'tool_execution_update') {
      const partial = event.partialResult;
      const progress = record(partial) && record(partial.details) ? partial.details.progress : undefined;
      if (!Array.isArray(progress)) return;
      const active = new Set<number>();
      for (const child of progress) {
        if (!record(child) || typeof child.index !== 'number' || !Number.isSafeInteger(child.index) || child.index < 0) continue;
        if (child.status === 'running') active.add(child.index);
        else active.delete(child.index);
      }
      this.calls.set(id, active.size);
    } else return;
    this.publish();
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
