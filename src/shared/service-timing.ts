import {randomUUID} from 'node:crypto';
import type {ServerResponse} from 'node:http';

const common = ['listen', 'businessReady', 'close'] as const;
const hostOnly = ['firstCheck', 'handoff', 'leases', 'startupWriters', 'startupReceipts',
  'taskWait', 'shutdownWriters', 'shutdownReceipts'] as const;
type Stage = typeof common[number] | typeof hostOnly[number];

/** Process-local samples only. External job phases and proof of process exit
 * belong to the service manager. No path, account, request or exception data. */
export class ServiceTiming {
  readonly instance = randomUUID();
  private readonly started = performance.now();
  private readonly unknown: Set<Stage>;
  constructor(private readonly role: 'host' | 'web') {
    this.unknown = new Set<Stage>(role === 'host' ? [...common, ...hostOnly] : common);
  }

  private emit(stage: Stage, status: 'running' | 'completed' | 'failed', start: number, counts?: Record<string, number>) {
    const now = performance.now();
    this.unknown.delete(stage);
    console.info(JSON.stringify({event:'service_timing', role:this.role, pid:process.pid, instance:this.instance,
      stage, status, elapsedMs:Math.round(now - start), sinceStartMs:Math.round(now - this.started),
      unknown:[...this.unknown], counts}));
  }

  begin(stage: Stage) {
    const start = performance.now();
    this.emit(stage, 'running', start);
    return (status: 'completed' | 'failed', counts?: Record<string, number>) => this.emit(stage, status, start, counts);
  }

  /** Listen and health by themselves do not establish access to task data.
   * Include time waiting for the first real read. Never issue one for timing. */
  workspaceRead(response: ServerResponse) {
    if (!this.unknown.has('businessReady')) return;
    response.once('finish', () => {
      if (response.statusCode === 200 && this.unknown.has('businessReady')) {
        this.emit('businessReady', 'completed', this.started);
      }
    });
  }
}

export async function timed<T>(timing: ServiceTiming | undefined, stage: Stage, work: () => Promise<T>,
  counts?: Record<string, number>): Promise<T> {
  if (!timing) return work();
  const finish = timing.begin(stage);
  try {
    const result = await work();
    finish('completed', counts);
    return result;
  } catch (error) {
    finish('failed', counts);
    throw error;
  }
}
