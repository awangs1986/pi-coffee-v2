import {childNotice} from './subagents.js';
import {closeNativeChild,watchNativeWrapper} from '../../../src/host/native/close-child.js';
import {NativeLaunchError,spawnFailure} from '../../../src/host/native-launch.js';
import {preparationExecution,preparationBudget} from '../../../src/host/preparation-execution.js';
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { JsonValue } from "../../../src/shared/protocol.js";

/** JSON-RPC 2.0 over stdio as `codex app-server` speaks it: one object per line, no `jsonrpc` field. */

export type Json = JsonValue;
export type Obj = { [key: string]: Json };

export interface RpcError { code?: number; message: string }
export class UnsupportedRpcMethod extends Error {}

/** A server-initiated request we owe an answer to (approvals). */
export interface PendingServerRequest {
  id: Json;
  method: string;
  params: Obj;
}


export interface ThreadSubscriber {
  children?: import('./subagents.js').CodexSubagents;
  notification: (method: string, params: Obj) => void;
  /** Return true when handled; unhandled server requests are declined generically. */
  request: (request: PendingServerRequest) => boolean;
  exit: () => void;
}

export interface CodexAppServerOptions {
  cliPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** One `codex app-server` child; requests are multiplexed by id, events routed by threadId. */
export class CodexAppServer {
  private readonly options: CodexAppServerOptions;
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: Json) => void; meter?:{bytes:number}; reject: (error: Error) => void; timer?:ReturnType<typeof setTimeout>; detach?:()=>void }>();
  private readonly subscribers = new Map<string, Set<ThreadSubscriber>>();
  private readonly globalListeners = new Set<(method: string, params: Obj) => void>();
  private exited = false;
  private exitReason?: NativeLaunchError;

  constructor(options: CodexAppServerOptions) {
    this.options = options;
  }

  get alive(): boolean {
    return this.child !== undefined && !this.exited;
  }

  get pid(): number|undefined {
    return this.alive ? this.child?.pid : undefined;
  }

  async start(clientName: string, clientVersion: string): Promise<void> {
    try { await mkdir(this.options.cwd, { recursive: true }); }
    catch { throw new NativeLaunchError('codex','native_workspace_unavailable'); }
    let child:ChildProcessWithoutNullStreams;
    try { child = spawn(this.options.cliPath, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    }); } catch(error) { throw spawnFailure('codex',error); }
    this.child = child;
    watchNativeWrapper(child,Boolean(this.options.env.PI_COFFEE_CUSTODY_DIR));
    const exit = new Promise<never>((_, reject) => {
      child.once("error", (error) => { const reason=spawnFailure('codex',error);this.onExit(reason);reject(reason); });
      child.once("exit", (code) => {
        const reason = new NativeLaunchError('codex','native_process_exited',code??undefined);
        this.onExit(reason);
        reject(reason);
      });
    });
    exit.catch(() => undefined);
    // On descriptor exhaustion Node can fail before it creates stdio.
    // Listen for the original spawn error before touching the streams.
    if(!child.stdin||!child.stdout||!child.stderr)return exit;
    child.stdin.on("error", () => this.onExit(new NativeLaunchError('codex','native_input_closed')));
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => this.onLine(line));
    await Promise.race([
      this.request("initialize", { clientInfo: { name: clientName, title: "PI Coffee", version: clientVersion }, capabilities: { experimentalApi: true } },10000),
      exit,
    ]).catch(error=>{
      if(error instanceof NativeLaunchError || preparationExecution.getStore()?.signal.aborted)throw error;
      throw new NativeLaunchError('codex',error instanceof Error&&error.message==='Codex metadata request timed out: initialize'
        ?'native_initialize_timeout':'native_initialize_failed');
    });
    this.notify("initialized", {});
  }

  request(method: string, params: Json, timeoutMs=0, meter?:{bytes:number},reader?:AbortSignal): Promise<Json> {
    const context=preparationExecution.getStore();
    const signal=reader&&context?AbortSignal.any([reader,context.signal]):reader??context?.signal;
    if(context){try{timeoutMs=preparationBudget(timeoutMs||120000);}catch(error){return Promise.reject(error);}}
    const child = this.child;
    if (!child || this.exited) return Promise.reject(this.exitReason??new NativeLaunchError('codex','native_process_exited'));
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      // Abandon this reply only. Never interrupt the model turn or stop a shared app-server.
      const detach=()=>signal?.removeEventListener('abort',abort);
      const abort=()=>{this.pending.delete(id);clearTimeout(timer);detach();reject(signal?.reason??new Error('Preparation cancelled'));};
      const timer=timeoutMs>0?setTimeout(()=>{this.pending.delete(id);detach();reject(new Error(`Codex metadata request timed out: ${method}`));},timeoutMs):undefined;
      this.pending.set(id, { resolve, reject, timer, detach, meter });
      signal?.addEventListener('abort',abort,{once:true});
      if(signal?.aborted){abort();return;}
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error) {
          this.pending.delete(id);clearTimeout(timer);detach();
          reject(this.exitReason??new NativeLaunchError('codex','native_input_closed'));
        }
      });
    });
  }

  notify(method: string, params: Json): void {
    this.child?.stdin.write(`${JSON.stringify({ method, params })}\n`);
  }

  respond(id: Json, result: Json): void {
    this.child?.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  /** Notifications that belong to no thread (account meters, …). */
  subscribeGlobal(listener: (method: string, params: Obj) => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }

  subscribe(threadId: string, subscriber: ThreadSubscriber): () => void {
    let set = this.subscribers.get(threadId);
    if (!set) {
      set = new Set();
      this.subscribers.set(threadId, set);
    }
    set.add(subscriber);
    return () => {
      set!.delete(subscriber);
      if (set!.size === 0) this.subscribers.delete(threadId);
    };
  }

  private closing?:Promise<void>;
  stop(): Promise<void> {
    const child = this.child;
    if (!child)return Promise.resolve();
    return this.closing??=closeNativeChild(child,Boolean(this.options.env.PI_COFFEE_CUSTODY_DIR),3000);
  }

  private onLine(line: string): void {
    let message: Obj;
    try {
      const parsed = JSON.parse(line) as Json;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      message = parsed;
    } catch {
      return; // Codex writes only JSON to stdout; anything else is noise.
    }
    const id = message.id;
    if (typeof message.method === "string") {
      const params = (typeof message.params === "object" && message.params !== null && !Array.isArray(message.params) ? message.params : {}) as Obj;
      if (id === undefined || id === null) {
        this.dispatchNotification(message.method, params);
      } else {
        this.dispatchServerRequest({ id, method: message.method, params });
      }
      return;
    }
    if (typeof id === "number") {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);clearTimeout(waiter.timer);waiter.detach?.();
      if (message.error !== undefined && message.error !== null) {
        const error = message.error as Partial<RpcError>;
        const reason = typeof error.message === "string" ? error.message : "Codex RPC error";
        waiter.reject(error.code === -32601 ? new UnsupportedRpcMethod(reason) : new Error(reason));
      } else {
        // Count only this response. Avoid serializing a potentially large page again.
        if(waiter.meter)waiter.meter.bytes+=Buffer.byteLength(line);
        waiter.resolve(message.result ?? null);
      }
    }
  }

  private dispatchNotification(method: string, params: Obj): void {
    const threadId = typeof params.threadId === "string"
      ? params.threadId
      : typeof (params.thread as Obj | undefined)?.id === "string" ? String((params.thread as Obj).id) : undefined;
    if (threadId === undefined) {
      for (const listener of this.globalListeners) {
        try { listener(method, params); } catch { /* same rule: one bad listener must not break the stream */ }
      }
      return;
    }
    const notice = childNotice(method, params);
    if (notice) {
      for (const [parent, subscribers] of this.subscribers) {
        if (parent === threadId) continue;
        for (const subscriber of subscribers) {
          try { subscriber.children?.child(threadId, method, notice.status, notice.parent === parent, notice.turnId, notice.fields); }
          catch { /* isolate listeners just as for the primary thread */ }
        }
      }
    }
    for (const subscriber of this.subscribers.get(threadId) ?? []) {
      try { subscriber.notification(method, params); } catch { /* one bad listener must not break the stream */ }
    }
  }

  private dispatchServerRequest(request: PendingServerRequest): void {
    const threadId = typeof request.params.threadId === "string" ? request.params.threadId : undefined;
    const handled = [...(threadId === undefined ? [] : this.subscribers.get(threadId) ?? [])].some((subscriber) => {
      try { return subscriber.request(request); } catch { return false; }
    });
    if (handled) return;
    // Nobody can answer: refuse rather than hang Codex.
    const legacy = request.method === "execCommandApproval" || request.method === "applyPatchApproval";
    if (request.method.endsWith("requestApproval") || legacy) {
      this.respond(request.id, { decision: legacy ? "denied" : "decline" });
    } else if (request.method === "item/tool/requestUserInput") {
      this.respond(request.id, { answers: {} });
    } else {
      this.child?.stdin.write(`${JSON.stringify({ id: request.id, error: { code: -32601, message: `PI Coffee cannot answer ${request.method}` } })}\n`);
    }
  }

  private onExit(reason:NativeLaunchError): void {
    if (this.exited) return;
    this.exitReason=reason;
    this.exited = true;
    for (const waiter of this.pending.values()){clearTimeout(waiter.timer);waiter.detach?.();waiter.reject(reason);}
    this.pending.clear();
    for (const set of this.subscribers.values()) for (const subscriber of set) {
      try { subscriber.exit(); } catch { /* ignore */ }
    }
  }
}
