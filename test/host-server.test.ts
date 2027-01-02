import {MaintenanceGate} from "../src/shared/maintenance.js";
import { Workspaces } from "../src/host/workspaces.js";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { TransferServer } from "../src/host/transfer.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HistoryEntry, ImageInput } from "../src/shared/protocol.js";
import { decodeServerFrame, encodeFrame, type ServerFrame } from "../src/shared/protocol.js";
import { HostSession } from "../src/host/session.js";
import { HostServer } from "../src/host/server.js";
import { RpcPiSessionFactory, type PiSession, type PiSessionFactory } from "../src/host/pi-adapter.js";

const exec=promisify(execFile);
async function workspaceConversation(root:string,name:string) {
  const source=join(root,`${name}-source`),remote=join(root,`${name}.git`);await mkdir(source);
  await exec("git",["-c","user.name=Test","-c","user.email=test@localhost","init","-b","main"],{cwd:source});await writeFile(join(source,"README.md"),"base\n");
  await exec("git",["-c","user.name=Test","-c","user.email=test@localhost","add","."],{cwd:source});await exec("git",["-c","user.name=Test","-c","user.email=test@localhost","commit","-m","base"],{cwd:source});await exec("git",["clone","--bare",source,remote],{cwd:root});
  const workspaces=new Workspaces(join(root,`${name}-workspaces`),{ownerId:"vm-test"});const project=await workspaces.registerProject(name,remote);const conversation=await workspaces.createConversation(project.id);return {workspaces,project,conversation};
}

class FakePiSession implements PiSession {
  private readonly listeners = new Set<(event: unknown) => void>();
  private state = { isStreaming: false, messageCount: 0, sessionName: undefined as string | undefined };
  readonly history: HistoryEntry[] = [];
  /** When set, prompt() stops after the first delta so the message stays in flight. */
  holdAfterDelta = false;

  /** Simulates a turn driven by another process (terminal): state says streaming, no events arrive. */
  externallyBusy = false;

  background={known:true,active:0};
  async backgroundState(){return this.background;}


  /** Optional Agent side effect, e.g. editing the checkout during the turn. */
  onPrompt?: (text: string) => Promise<void>;

  inputFacts?:unknown;
  async promptWithContext(text:string,images:ImageInput[]|undefined,facts:unknown){
    this.inputFacts=facts;
    await this.prompt(text,images);
  }
  async prompt(text: string, _images?: ImageInput[]): Promise<void> {
    await this.onPrompt?.(text);
    this.state = { ...this.state, isStreaming: true };
    this.emit({ type: "agent_start" });
    this.history.push({ kind: "user", id: `u${this.history.length}`, text });
    this.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `echo: ${text}` },
    });
    if (this.holdAfterDelta) return;
    this.finish(text);
  }

  finish(text: string): void {
    this.history.push({ kind: "assistant", id: `a${this.history.length}`, text: `echo: ${text}` });
    this.emit({ type: "message_end", message: { role: "assistant" } });
    this.state = { ...this.state, isStreaming: false, messageCount: this.state.messageCount + 2 };
    this.emit({ type: "agent_settled" });
  }

  async getHistory() {
    return { entries: [...this.history], leafId: this.history.at(-1)?.id ?? null };
  }

  readonly queued: Array<{ mode: string; text: string }> = [];
  async steer(text: string): Promise<void> {
    this.queued.push({ mode: "steer", text });
    this.emit({ type: "queue_update", steering: [text], followUp: [] });
  }
  async followUp(text: string): Promise<void> {
    this.queued.push({ mode: "follow_up", text });
    this.emit({ type: "queue_update", steering: [], followUp: [text] });
  }
  name?: string;
  async rename(name: string): Promise<void> { this.name = name; this.state = { ...this.state, sessionName: name }; }
  model = { provider: "fake", id: "fake-mini" };
  thinking = "medium";
  async getModels() {
    return { models: [{ provider: "fake", id: "fake-mini" }, { provider: "fake", id: "fake-large" }], current: this.model, thinkingLevel: this.thinking, thinkingLevels: ["off", "low", "medium", "high"] };
  }
  async setModel(provider: string, id: string): Promise<void> { this.model = { provider, id }; }
  async setThinkingLevel(level: string): Promise<void> { this.thinking = level; }
  async getCommands() { return [{ name: "harness", description: "Switch harness mode", source: "extension" as const }]; }
  async getExtensions() { return [{ name: "harness/extension.js", kind: "extension" as const, path: "/opt/x/harness/extension.js", origin: "configured", commands: [{ name: "harness", description: "Switch harness mode" }] }]; }
  async getStats() {
    return { userMessages: 1, assistantMessages: 1, toolCalls: 0, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001, contextUsage: { tokens: 15, contextWindow: 1000, percent: 1.5 } };
  }
  compacted = 0;
  async compact(): Promise<void> { this.compacted += 1; }

  /** Simulates an extension dialog: emits the request, resolves on respondUi. */
  readonly uiAnswers: unknown[] = [];
  askUser(id: string, type="extension_ui_request", title="Proceed?"): void {
    this.emit({ type, id, method: "confirm", title, message: "fake extension asks" });
  }
  async respondUi(response: unknown): Promise<void> {
    this.uiAnswers.push(response);
    this.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "echo: asked" } });
    this.finish("asked");
  }

  async abort(): Promise<void> {
    this.state = { ...this.state, isStreaming: false };
    this.emit({ type: "agent_settled" });
  }

  async getState() {
    return this.externallyBusy ? { ...this.state, isStreaming: true } : this.state;
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stopped = false;
  startedTwice = false;

  async stop(): Promise<void> {
    this.stopped = true;
  }

  private emit(event: unknown): void {
    for (const listener of this.listeners) listener(event);
  }
}

class FakeFactory implements PiSessionFactory {
  readonly sessions = new Map<string, FakePiSession>();
  /** Conversations "on disk" that no live session has been created for yet. */
  readonly stored: Array<{ id: string; preview: string }> = [];

  async create(options: { sessionId: string }): Promise<PiSession> {
    const existing = this.sessions.get(options.sessionId);
    if (existing) {
      existing.startedTwice = true;
      existing.stopped = false;
      return existing;
    }
    const session = new FakePiSession();
    this.sessions.set(options.sessionId, session);
    return session;
  }

  async list() {
    const now = new Date().toISOString();
    return [
      ...this.stored.map((item) => ({ id: item.id, createdAt: now, updatedAt: now, messageCount: 2, preview: item.preview })),
      // Like Pi, a conversation gets a file only once it has a message.
      ...[...this.sessions.entries()]
        .filter(([id, session]) => !this.stored.some((item) => item.id === id) && session.history.length > 0)
        .map(([id, session]) => ({
          id,
          ...(session.name === undefined ? {} : { name: session.name }),
          createdAt: now,
          updatedAt: now,
          messageCount: session.history.length,
          preview: session.history.find((entry) => entry.kind === "user")?.text ?? "",
        })),
    ];
  }

  readonly deleted: string[] = [];
  async delete(sessionId: string): Promise<boolean> {
    this.deleted.push(sessionId);
    const known = this.sessions.delete(sessionId);
    const index = this.stored.findIndex((item) => item.id === sessionId);
    if (index >= 0) this.stored.splice(index, 1);
    return known || index >= 0;
  }
}

let server: HostServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/**
 * Ordered frame reader. `sessions` broadcasts can arrive at any moment, so
 * `next()` skips them and `nextSessions()` waits for one explicitly.
 */
class FrameQueue {
  private readonly frames: ServerFrame[] = [];
  private readonly sessionFrames: ServerFrame[] = [];
  private readonly waiters: Array<(frame: ServerFrame) => void> = [];
  private readonly sessionWaiters: Array<(frame: ServerFrame) => void> = [];

  constructor(private readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const frame = decodeServerFrame(data as Buffer);
      if (frame.type === "sessions") {
        const waiter = this.sessionWaiters.shift();
        if (waiter) waiter(frame);
        else this.sessionFrames.push(frame);
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.frames.push(frame);
    });
  }

  next(): Promise<ServerFrame> {
    const frame = this.frames.shift();
    if (frame) return Promise.resolve(frame);
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        const index = this.waiters.indexOf(resolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(error);
      };
      this.socket.once("error", onError);
      this.waiters.push((nextFrame) => {
        this.socket.off("error", onError);
        resolve(nextFrame);
      });
    });
  }

  discardSessions():void { this.sessionFrames.length=0; }

  async nextSessions(predicate:(frame:Extract<ServerFrame,{type:"sessions"}>)=>boolean=()=>true): Promise<Extract<ServerFrame, { type: "sessions" }>> {
    // A prior unsolicited broadcast is not the fresh state the caller requested.
    for (;;) {
      const frame = this.sessionFrames.shift() ?? await new Promise<ServerFrame>((resolve) => this.sessionWaiters.push(resolve));
      if(frame.type==='sessions'&&predicate(frame))return frame;
    }
  }}

async function connect(port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/host`);
  await once(socket, "open");
  return socket;
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Host WebSocket seam", () => {
  it('guides native Work prompts to the bound Gitea checkout and authorized origin',async()=>{
    const root=mkdtempSync(join(tmpdir(),'coffee-gitea-links-'));
    const {workspaces,project,conversation}=await workspaceConversation(root,'demo');
    const statePath=join(workspaces.root,'.coffee','state.json');
    const state=JSON.parse(await readFile(statePath,'utf8'));
    Object.assign(state.projects.find((p:{id:string})=>p.id===project.id),{
      forge:'gitea',repoUrl:'http://gitea.test:3000/owner/demo.git',
    });
    await writeFile(statePath,JSON.stringify(state));
    const work=new Workspaces(workspaces.root,{ownerId:'vm-test'});
    const chat=await work.createChatConversation('link-chat');
    const factory=new FakeFactory();
    server=new HostServer({port:0,host:'127.0.0.1',factory,workspaces:work});
    await server.start();
    const sockets:WebSocket[]=[];
    const send=async(id:string,text:string)=>{
      const ws=await connect(server!.address().port);sockets.push(ws);
      const frames=new FrameQueue(ws);
      ws.send(encodeFrame({v:1,type:'open',sessionId:id}));
      await frames.next();await frames.next();
      ws.send(encodeFrame({v:1,type:'prompt',requestId:'read-project-file',text}));
      await expect.poll(()=>factory.sessions.get(id)?.history.find(row=>row.kind==='user')?.text).toBeTruthy();
      return factory.sessions.get(id)!.history.find(row=>row.kind==='user')!.text;
    };
    try{
      const input=[
        'Read http://gitea.test/owner/demo/src/branch/main/README.md',
        'Compare http://gitea.test/owner/demo/src/branch/feature/README.md',
        'Other: http://gitea.test/owner/other/src/branch/main/README.md',
        'Explicit port: http://gitea.test:4000/owner/demo/src/branch/main/README.md',
        'Private path: http://gitea.test/owner/demo/src/branch/main/.git/config',
      ].join('\n');
      const delivered=await send(conversation.id,input);
      expect(delivered).toBe(input);
      const facts=factory.sessions.get(conversation.id)!.inputFacts;
      expect(facts).toEqual({kind:'links',links:[
        {url:'http://gitea.test:3000/owner/demo/src/branch/main/README.md',checkoutPath:'./README.md'},
        {url:'http://gitea.test:3000/owner/demo/src/branch/feature/README.md'}
      ]});
      expect(JSON.stringify(facts)).not.toMatch(/\.git\/config|other|:4000/);
      expect(await send(chat.id,input)).toBe(input);
    }finally{for(const ws of sockets)ws.close();await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("advertises the external protocol version on its health endpoint", async () => {
    server = new HostServer({ port: 0, host: "127.0.0.1", factory: new FakeFactory() });
    await server.start();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    expect(await response.json()).toMatchObject({ ok: true, role: "host", protocolVersion: 1, capabilities:{ownerEnvironment:true} });
  });

  it("keeps a Pi session alive across browser disconnect and hands a new browser the durable history", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, eventBufferSize: 32 });
    await server.start();
    const port = server.address().port;

    const first = await connect(port);
    const firstFrames = new FrameQueue(first);
    first.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await firstFrames.next();
    expect(opened.type).toBe("opened");
    if (opened.type !== "opened") throw new Error("expected opened");
    // A brand-new session has an empty history; the frame is still sent so the
    // browser can always reset its view from the Host's truth.
    expect(await firstFrames.next()).toMatchObject({ type: "history", sessionId: opened.sessionId, entries: [], truncated: false });

    first.send(encodeFrame({ v: 1, type: "prompt", requestId: "r1", text: "hello" }));
    expect(await firstFrames.next()).toMatchObject({ type: "ack", operation: "prompt", requestId: "r1" });
    expect(await firstFrames.next()).toMatchObject({ type: "event", event: { type: "agent_start" } });
    expect(await firstFrames.next()).toMatchObject({
      type: "event",
      event: { type: "message_update", assistantMessageEvent: { delta: "echo: hello" } },
    });
    expect(await firstFrames.next()).toMatchObject({ type: "event", event: { type: "message_end" } });
    const settled = await firstFrames.next();
    expect(settled).toMatchObject({ type: "event", event: { type: "agent_settled" } });
    first.close();
    await once(first, "close");

    // A browser that has never seen this session (no cursor) gets the whole
    // completed conversation from the durable store and no replayed deltas:
    // nothing is in flight, so there is nothing to catch up on.
    const second = await connect(port);
    const secondFrames = new FrameQueue(second);
    second.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    expect(await secondFrames.next()).toMatchObject({ type: "opened", sessionId: opened.sessionId });
    const history = await secondFrames.next();
    expect(history).toMatchObject({
      type: "history",
      entries: [
        { kind: "user", text: "hello" },
        { kind: "assistant", text: "echo: hello" },
      ],
    });
    second.send(encodeFrame({ v: 1, type: "ping", nonce: "after-history" }));
    expect(await secondFrames.next()).toMatchObject({ type: "pong", nonce: "after-history" });
    second.close();
  });

  it("replays only the in-flight tail after the history when a message is still streaming", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, eventBufferSize: 32 });
    await server.start();
    const port = server.address().port;

    const first = await connect(port);
    const firstFrames = new FrameQueue(first);
    first.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await firstFrames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await firstFrames.next(); // history
    const pi = factory.sessions.get(opened.sessionId)!;

    // First turn completes; second turn is held mid-stream.
    first.send(encodeFrame({ v: 1, type: "prompt", requestId: "r1", text: "one" }));
    for (let i = 0; i < 5; i++) await firstFrames.next(); // ack, agent_start, delta, message_end, settled
    pi.holdAfterDelta = true;
    first.send(encodeFrame({ v: 1, type: "prompt", requestId: "r2", text: "two" }));
    await firstFrames.next(); // ack
    const start = await firstFrames.next();
    const delta = await firstFrames.next();
    expect(start).toMatchObject({ type: "event", event: { type: "agent_start" } });
    expect(delta).toMatchObject({ type: "event", event: { assistantMessageEvent: { delta: "echo: two" } } });
    first.close();
    await once(first, "close");

    const second = await connect(port);
    const secondFrames = new FrameQueue(second);
    second.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    expect(await secondFrames.next()).toMatchObject({ type: "opened", state: { isStreaming: true } });
    const history = await secondFrames.next();
    expect(history).toMatchObject({ type: "history" });
    if (history.type !== "history") throw new Error("expected history");
    // Completed turn is in the history; the in-flight second turn is not yet.
    expect(history.entries.map((entry) => entry.text)).toEqual(["one", "echo: one", "two"]);
    // Replay covers exactly the in-flight events: agent_start and the delta,
    // never the first turn's deltas that the history already contains.
    const replay1 = await secondFrames.next();
    const replay2 = await secondFrames.next();
    expect(replay1).toMatchObject({ type: "event", event: { type: "agent_start" } });
    expect(replay2).toMatchObject({ type: "event", event: { assistantMessageEvent: { delta: "echo: two" } } });
    if (start.type === "event" && replay1.type === "event") expect(replay1.cursor).toBe(start.cursor);

    pi.finish("two");
    expect(await secondFrames.next()).toMatchObject({ type: "event", event: { type: "message_end" } });
    expect(await secondFrames.next()).toMatchObject({ type: "event", event: { type: "agent_settled" } });
    second.close();
  });

  it('resumes a retained live view only within the same Host event stream and unfinished message',async()=>{
    const factory=new FakeFactory();
    server=new HostServer({port:0,host:'127.0.0.1',factory,eventBufferSize:32});
    await server.start();
    const port=server.address().port;
    const first=await connect(port), frames=new FrameQueue(first);
    first.send(encodeFrame({v:1,type:'open'}));
    const opened=await frames.next();
    if(opened.type!=='opened')throw Error('Expected opened');
    expect(opened.eventEpoch).toEqual(expect.any(String));
    await frames.next();
    const pi=factory.sessions.get(opened.sessionId)!;
    pi.holdAfterDelta=true;
    first.send(encodeFrame({v:1,type:'prompt',requestId:'once',text:'go'}));
    await frames.next();
    const start=await frames.next();
    if(start.type!=='event')throw Error('Expected start');
    first.close();await once(first,'close');
    const reopen=async(eventEpoch:string,after:number)=>{
      const socket=await connect(port), stream=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:'open',sessionId:opened.sessionId,resume:{eventEpoch,after}}));
      const attachment=await stream.next(),history=await stream.next();
      expect(attachment.type).toBe('opened');expect(history.type).toBe('history');
      return {socket,stream,attachment,history};
    };
    const valid=await reopen(opened.eventEpoch!,start.cursor);
    expect(valid.attachment).toMatchObject({resumedAfter:start.cursor});
    expect(await valid.stream.next()).toMatchObject({type:'event',event:{assistantMessageEvent:{delta:'echo: go'}}});
    valid.socket.close();
    for(const [epoch,cursor] of [['stale-stream',start.cursor],[opened.eventEpoch!,900]] as const){
      const stale=await reopen(epoch,cursor);
      expect(stale.attachment).not.toHaveProperty('resumedAfter');
      expect(await stale.stream.next()).toMatchObject({type:'event',event:{type:'agent_start'}});
      stale.socket.close();
    }
    for(let index=0;index<34;index++)await pi.followUp('buffer event');
    const expired=await reopen(opened.eventEpoch!,start.cursor);
    expect(expired.attachment).not.toHaveProperty('resumedAfter');
    expect(expired.history).toMatchObject({entries:[{text:'go'}]});
    expect(await expired.stream.next()).toMatchObject({type:'resync_required'});
    expired.socket.close();
    pi.finish('go');
    const settled=await reopen(opened.eventEpoch!,start.cursor);
    expect(settled.attachment).not.toHaveProperty('resumedAfter');
    expect(settled.history).toMatchObject({entries:[{text:'go'},{text:'echo: go'}]});
    expect(pi.startedTwice).toBe(false);
    settled.socket.close();
  });

  it("resolves capabilities before taking the reconnect history and replay snapshot", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const first = await connect(server.address().port), initial = new FrameQueue(first);
    first.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await initial.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await initial.next();
    const pi = factory.sessions.get(opened.sessionId)!;
    pi.holdAfterDelta = true;
    first.close(); await once(first, "close");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let resolving = false;
    Object.assign(factory, { capabilities: async () => { resolving = true; await gate; return {}; } });
    const second = await connect(server.address().port), frames = new FrameQueue(second);
    second.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    await waitFor(() => resolving);
    await pi.prompt("during capability lookup");
    release();
    expect(await frames.next()).toMatchObject({ type: "opened", state: { isStreaming: true } });
    expect(await frames.next()).toMatchObject({ type: "history", entries: [{ text: "during capability lookup" }] });
    expect(await frames.next()).toMatchObject({ type: "event", event: { type: "agent_start" } });
    expect(await frames.next()).toMatchObject({ type: "event", event: { assistantMessageEvent: { delta: "echo: during capability lookup" } } });
    second.close();
  });

  it("sends the in-flight replay before slow transfer preparation can admit newer live events", async () => {
    const factory = new FakeFactory();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let block = false, preparing = false;
    const transfer = {
      issueToken: () => "test-token", publicUrl: () => "http://127.0.0.1:53317",
      inbox: async () => { if (block) { preparing = true; await gate; } return "/test-inbox"; },
      limits: { maxFileBytes: 1024, maxBatchBytes: 1024 },
    } as unknown as TransferServer;
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, transfer });
    await server.start();
    const first = await connect(server.address().port), initial = new FrameQueue(first);
    first.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await initial.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await initial.next(); await initial.next();
    const pi = factory.sessions.get(opened.sessionId)!;
    pi.holdAfterDelta = true;
    await pi.prompt("in flight");
    first.close(); await once(first, "close");
    block = true;
    const second = await connect(server.address().port), frames = new FrameQueue(second);
    second.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    await waitFor(() => preparing);
    pi.finish("in flight");
    release();
    expect(await frames.next()).toMatchObject({ type: "opened" });
    expect(await frames.next()).toMatchObject({ type: "history" });
    const events: ServerFrame[] = [];
    while (events.length < 4) {
      const frame = await frames.next();
      if (frame.type === "event") events.push(frame);
    }
    expect(events.map(frame => frame.type === "event" ? frame.cursor : -1)).toEqual([1, 2, 3, 4]);
    second.close();
  });

  it.each([
    { label: "skill arguments", suffix: "\n\n帮我梳理这个项目。\n先看目录", expected: "帮我梳理这个项目。 先看目录" },
    { label: "skill only", suffix: "\n", expected: "/skill:story" },
    { label: "renamed skill task", suffix: "\n", expected: "/skill:story", name: "项目说明" },
  ])("uses readable first-user text for $label in durable session titles", async ({ suffix, expected, name }) => {
    const root = mkdtempSync(join(tmpdir(), "coffee-title-"));
    const id = "11111111-2222-4333-8444-555555555555";
    const path = join(root, `2026-10-01T00-00-00-000Z_${id}.jsonl`);
    const text = `<skill name="story" location="/private/skills/story/SKILL.md">\nReferences are relative to /private/skills/story.\n${"Internal instructions. ".repeat(100)}\n</skill>${suffix}`;
    const original = [
      { type: "session", version: 3, id, timestamp: "2026-10-01T00:00:00Z", cwd: root },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-10-01T00:00:01Z", message: { role: "user", content: [{ type: "text", text }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(path, original + (name ? JSON.stringify({ type: "session_info", id: "n1", parentId: "m1", timestamp: "2026-10-01T00:00:02Z", name }) + "\n" : ""));
    const before = await readFile(path, "utf8");
    const factory = new RpcPiSessionFactory({ sessionDir: root });
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);
    try {
      socket.send(encodeFrame({ v: 1, type: "list_sessions" }));
      const listed = await frames.nextSessions();
      expect(listed.sessions).toMatchObject([{ id, preview: expected, running: false }]);
      expect(JSON.stringify(listed)).not.toContain("/private/");
      expect(listed.sessions[0].name).toBe(name);
      expect(await readFile(path, "utf8")).toBe(before);
    } finally {
      socket.close();
      await server.close(); server = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["status", "changes"])("coalesces overlapping workspace %s reads and releases failed reads", async (action) => {
    const root = mkdtempSync(join(tmpdir(), "coffee-read-sharing-"));
    const { workspaces, conversation } = await workspaceConversation(root, "shared");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const method = action === "status" ? "syncStatus" : "changes";
    const original = workspaces[method].bind(workspaces);
    const reading = vi.spyOn(workspaces, method).mockImplementation(async () => { await gate; throw new Error("Temporary remote failure"); });
    server = new HostServer({ port: 0, host: "127.0.0.1", token: "shared-read", factory: new FakeFactory(), workspaces });
    await server.start();
    const post = () => fetch(`http://127.0.0.1:${server!.address().port}/api/workspace`, {
      method: "POST", headers: { authorization: "Bearer shared-read", "content-type": "application/json" },
      body: JSON.stringify({ action, id: conversation.id }),
    });
    const requests = Array.from({ length: 6 }, () => post());
    try {
      await expect.poll(() => reading.mock.calls.length).toBeGreaterThan(0);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(reading).toHaveBeenCalledTimes(1);
      release();
      for (const response of await Promise.all(requests)) { expect(response.status).toBe(409); await response.text(); }
      reading.mockImplementation((id: string) => original(id));
      const retry = await post(); expect(retry.status).toBe(200); await retry.text();
      expect(reading).toHaveBeenCalledTimes(2);
    } finally {
      release(); await Promise.all(requests); await server.close(); server = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drains an abandoned workspace HTTP operation before shutdown releases its lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "coffee-shutdown-"));
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const workspaces = new Workspaces(join(root, "projects"), { forge: {
      async repository() { entered(); await gate; throw new Error("Fixture lookup failed"); },
      async createPullRequest() { throw new Error("Unused"); },
    } });
    server = new HostServer({ port: 0, host: "127.0.0.1", token: "drain-test", factory: new FakeFactory(), workspaces });
    await server.start();
    const controller = new AbortController();
    const request = fetch(`http://127.0.0.1:${server.address().port}/api/workspace`, {
      method: "POST", headers: { authorization: "Bearer drain-test", "content-type": "application/json" },
      body: JSON.stringify({ action: "gitea_project", repository: "owner/repo" }), signal: controller.signal,
    }).catch(() => undefined);
    try {
      await started;
      expect(await readdir(join(root, "projects/.coffee/locks"))).toHaveLength(1);
      controller.abort(); await request;
      const closing = server.close();
      const result = await Promise.race([closing.then(() => "closed"), new Promise(resolve => setTimeout(() => resolve("waiting"), 100))]);
      expect(result).toBe("waiting");
      release(); await closing; server = undefined;
      expect((await readdir(join(root, "projects/.coffee/locks"))).every(name=>name.endsWith(".lease"))).toBe(true);
      // A restarted owner can mutate the same workspace without operator unlock.
      await expect(new Workspaces(join(root, "projects")).displaySidebar(false)).resolves.toBeDefined();
    } finally {
      release(); controller.abort(); await request;
      await server?.close(); server = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists durable and live sessions before any session is opened", async () => {
    const factory = new FakeFactory();
    factory.stored.push({ id: "stored-1", preview: "an older conversation" });
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);

    socket.send(encodeFrame({ v: 1, type: "list_sessions" }));
    const listed = await frames.nextSessions();
    expect(listed).toMatchObject({ type: "sessions", sessions: [{ id: "stored-1", preview: "an older conversation", running: false }] });

    // Opening a stored session resumes it through the factory by id.
    socket.send(encodeFrame({ v: 1, type: "open", sessionId: "stored-1" }));
    expect(await frames.next()).toMatchObject({ type: "opened", sessionId: "stored-1" });
    expect(await frames.next()).toMatchObject({ type: "history", sessionId: "stored-1" });
    expect(factory.sessions.has("stored-1")).toBe(true);
    socket.close();
  });

  it.each([false, true])("shares overlapping sidebar reads and retries after completion (failure=%s)", async (failFirst) => {
    const factory = new FakeFactory();
    factory.stored.push({ id: "stored-1", preview: "before" });
    const read = factory.list.bind(factory);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const listing = vi.spyOn(factory, "list").mockImplementation(async () => {
      await pending;
      if (failFirst) throw new Error("Temporary listing failure");
      return read();
    });
    server = new HostServer({ port: 0, host: "127.0.0.1", token: "sidebar-test", factory });
    await server.start();
    const sockets = await Promise.all([0, 1, 2, 3, 4, 5].map(async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${server!.address().port}/host`, { headers: { authorization: "Bearer sidebar-test" } });
      await once(socket, "open");
      return socket;
    }));
    const frames = sockets.map(socket => new FrameQueue(socket));
    try {
      for (const socket of sockets) socket.send(encodeFrame({ v: 1, type: "list_sessions" }));
      await expect.poll(() => listing.mock.calls.length).toBeGreaterThan(0);
      await Promise.all(sockets.map(async socket => { const pong = once(socket, "pong"); socket.ping(); await pong; }));
      expect(listing).toHaveBeenCalledTimes(1);
      release();
      for (const queue of frames) {
        if (failFirst) expect(await queue.next()).toMatchObject({ type: "error", code: "list_unavailable" });
        else expect(await queue.nextSessions()).toMatchObject({ sessions: [{ id: "stored-1", preview: "before" }] });
      }
      listing.mockImplementation(read);
      factory.stored[0].preview = "after";
      sockets[0].send(encodeFrame({ v: 1, type: "list_sessions" }));
      expect(await frames[0].nextSessions()).toMatchObject({ sessions: [{ id: "stored-1", preview: "after" }] });
      expect(listing).toHaveBeenCalledTimes(2);
    } finally {
      release();
      for (const socket of sockets) socket.close();
    }
  });

  it("flags conversations that need the user: a pending dialog, or a run that finished with nobody watching (P0)", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const port = server.address().port;
    const socket = await connect(port);
    const frames = new FrameQueue(socket);
    socket.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await frames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await frames.next(); // history
    const pi = factory.sessions.get(opened.sessionId)!;

    // A dialog is waiting for an answer: the list says so while the browser is attached.
    pi.holdAfterDelta = true;
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p1", text: "ask me" }));
    for (let i = 0; i < 3; i++) await frames.next(); // ack, agent_start, delta
    pi.askUser("ui-1");
    await frames.next();
    socket.send(encodeFrame({ v: 1, type: "list_sessions" }));
    let listed = await frames.nextSessions();
    expect(listed.sessions.find((s) => s.id === opened.sessionId)).toMatchObject({ running: true, attention: "waiting" });

    // The browser leaves; the run finishes unattended -> "finished" until someone opens it again.
    socket.close();
    await once(socket, "close");
    pi.finish("ask me");
    const other = await connect(port);
    const otherFrames = new FrameQueue(other);
    other.send(encodeFrame({ v: 1, type: "list_sessions" }));
    listed = await otherFrames.nextSessions();
    expect(listed.sessions.find((s) => s.id === opened.sessionId)).toMatchObject({ running: false, attention: "finished" });

    // Opening the conversation clears the flag.
    other.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    await otherFrames.next(); // opened
    await otherFrames.next(); // history
    other.send(encodeFrame({ v: 1, type: "list_sessions" }));
    listed = await otherFrames.nextSessions();
    expect(listed.sessions.find((s) => s.id === opened.sessionId)?.attention).toBeUndefined();

    // A run that finishes while a browser is attached is not "finished" for the list (the browser saw it).
    other.send(encodeFrame({ v: 1, type: "prompt", requestId: "p2", text: "again" }));
    pi.holdAfterDelta = false;
    for (let i = 0; i < 5; i++) await otherFrames.next(); // ack, agent_start, delta, message_end, settled
    other.send(encodeFrame({ v: 1, type: "list_sessions" }));
    listed = await otherFrames.nextSessions();
    expect(listed.sessions.find((s) => s.id === opened.sessionId)?.attention).toBeUndefined();
    other.close();
  });

  it('labels the successful history reread with the completion that finished during native loading',async()=>{
    const root=mkdtempSync(join(tmpdir(),'coffee-completion-read-race-'));
    const workspaces=new Workspaces(join(root,'projects')),task=await workspaces.createChatConversation('read-race'),factory=new FakeFactory();
    const pi=await factory.create({sessionId:task.id}) as FakePiSession;
    let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),reading=new Promise<void>(resolve=>{entered=resolve;});
    const original=pi.getHistory.bind(pi),spy=vi.spyOn(pi,'getHistory').mockImplementationOnce(async()=>{const old=await original();entered();await gate;return old;});
    server=new HostServer({port:0,host:'127.0.0.1',factory,workspaces});let socket:WebSocket|undefined;
    try{
      await server.start();socket=await connect(server.address().port);const frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:'open',sessionId:task.id}));await reading;
      pi.finish('completed-during-read');release();
      const opened=await frames.next();expect(opened.type).toBe('opened');
      const history=await frames.next();expect(history.type).toBe('history');
      if(history.type!=='history')throw Error('Expected history');
      const completed=(await workspaces.runStatuses()).get(task.id)!;
      expect(completed).toMatchObject({runStatus:'settled',completionId:expect.any(String)});
      expect(history.completionId).toBe(completed.completionId);
      expect(history.entries).toContainEqual(expect.objectContaining({kind:'assistant',text:'echo: completed-during-read'}));
    }finally{release();spy.mockRestore();socket?.close();await server?.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it('retains completed run status through browser reattachment, idle retirement and Host restart',async()=>{
    const root=mkdtempSync(join(tmpdir(),'coffee-completion-'));
    const factory=new FakeFactory();const workspaceRoot=join(root,'projects');
    const ws=new Workspaces(workspaceRoot);const c=await ws.createChatConversation('completion');
    const start=async(workspaces:Workspaces)=>{server=new HostServer({port:0,host:'127.0.0.1',factory,workspaces,idleTimeoutMs:25});await server.start();};
    let socket:WebSocket|undefined;
    try {
      await start(ws);socket=await connect(server!.address().port);let frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:'open',sessionId:c.id}));await frames.next();await frames.next();
      socket.send(encodeFrame({v:1,type:'prompt',requestId:'complete-1',text:'synthetic completion'}));
      for(let i=0;i<5;i++)await frames.next();
      socket.send(encodeFrame({v:1,type:'list_sessions'}));
      const completed=(await frames.nextSessions(frame=>frame.sessions.some(s=>s.id===c.id&&s.runStatus==='settled'))).sessions.find(s=>s.id===c.id)!;
      expect(completed).toMatchObject({runStatus:'settled',running:false,completionId:expect.any(String),completedAt:expect.any(String)});
      const completionId=completed.completionId;
      socket.close();await once(socket,'close');
      await waitFor(()=>factory.sessions.get(c.id)!.stopped);
      socket=await connect(server!.address().port);frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:'list_sessions'}));
      expect((await frames.nextSessions(frame=>frame.sessions.some(s=>s.id===c.id&&s.runStatus==='settled'))).sessions.find(s=>s.id===c.id)).toMatchObject({runStatus:'settled',running:false,completionId});
      socket.send(encodeFrame({v:1,type:'open',sessionId:c.id}));await frames.next();await frames.next();
      frames.discardSessions();
      socket.send(encodeFrame({v:1,type:'list_sessions'}));
      expect((await frames.nextSessions(frame=>frame.sessions.some(s=>s.id===c.id&&s.runStatus==='settled'))).sessions.find(s=>s.id===c.id)).toMatchObject({runStatus:'settled'});
      socket.close();await once(socket,'close');await server!.close();
      await start(new Workspaces(workspaceRoot));socket=await connect(server!.address().port);frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:'list_sessions'}));
      expect((await frames.nextSessions(frame=>frame.sessions.some(s=>s.id===c.id&&s.runStatus==='settled'))).sessions.find(s=>s.id===c.id)).toMatchObject({runStatus:'settled',running:false,completionId});
    }finally{socket?.close();await server?.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("watches a turn that another process is driving and settles the browser once it ends (P3 take-over)", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, externalPollMs: 20 });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);
    // Pre-create the session "busy elsewhere": its state says streaming although nothing was prompted here.
    const pi = await factory.create({ sessionId: "cli-thread" }) as FakePiSession;
    pi.externallyBusy = true;
    socket.send(encodeFrame({ v: 1, type: "open", sessionId: "cli-thread" }));
    expect(await frames.next()).toMatchObject({ type: "opened", state: { isStreaming: true } });
    await frames.next(); // history
    // A prompt is refused while the terminal owns the turn.
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p1", text: "me too" }));
    expect(await frames.next()).toMatchObject({ type: "error", code: "busy" });
    // The terminal finishes; the Host notices without any event from the adapter and tells the browser.
    pi.externallyBusy = false;
    expect(await frames.next()).toMatchObject({ type: "event", event: { type: "agent_settled" } });
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p2", text: "now mine" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "prompt" });
    socket.close();
  });

  it("retires a session when the browser leaves before history finishes loading", async () => {
    const factory=new FakeFactory();
    let release!:()=>void,started!:()=>void;
    const entered=new Promise<void>(resolve=>{started=resolve;});
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const original=FakePiSession.prototype.getHistory;
    const spy=vi.spyOn(FakePiSession.prototype,'getHistory').mockImplementationOnce(async function(this:FakePiSession){started();await gate;return original.call(this);});
    server=new HostServer({port:0,host:'127.0.0.1',factory,idleTimeoutMs:30});
    try {
      await server.start();const socket=await connect(server.address().port);
      socket.send(encodeFrame({v:1,type:'open'}));await entered;
      socket.close();await once(socket,'close');release();
      await new Promise(resolve=>setTimeout(resolve,150));
      expect([...factory.sessions.values()].every(session=>session.stopped)).toBe(true);
    }finally{release();spy.mockRestore();}
  });

  it("renames a live conversation without rereading history", async () => {
    const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open'}));const opened=await frames.next();
    if(opened.type!=='opened')throw Error('Expected opened');await frames.next();
    const session=factory.sessions.get(opened.sessionId)!;
    const spy=vi.spyOn(session,'getHistory').mockRejectedValue(Error('History must not be loaded for rename'));
    try {
      socket.send(encodeFrame({v:1,type:'rename_session',sessionId:opened.sessionId,name:'Saved title',requestId:'rename-fast'}));
      expect(await frames.next()).toMatchObject({type:'ack',operation:'rename_session',requestId:'rename-fast'});
      expect(session.name).toBe('Saved title');expect(spy).not.toHaveBeenCalled();
      const cold=await factory.create({sessionId:'cold-title'});
      const coldHistory=vi.spyOn(cold,'getHistory').mockRejectedValue(Error('Cold rename must not read history'));
      try {
        socket.send(encodeFrame({v:1,type:'rename_session',sessionId:'cold-title',name:'Cold saved',requestId:'rename-cold'}));
        expect(await frames.next()).toMatchObject({type:'ack',operation:'rename_session',requestId:'rename-cold'});
        expect(cold.name).toBe('Cold saved');expect(coldHistory).not.toHaveBeenCalled();
      }finally{coldHistory.mockRestore();}
    }finally{spy.mockRestore();socket.close();}
  });

  it("does not acknowledge a dialog answer rejected by the native adapter", async()=>{
    const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open'}));const opened=await frames.next();
    if(opened.type!=='opened')throw Error('Expected opened');await frames.next();
    const pi=factory.sessions.get(opened.sessionId)!;pi.askUser('answer-failure');await frames.next();
    const spy=vi.spyOn(pi,'respondUi').mockRejectedValue(Error('Native answer failed'));
    try{
      socket.send(encodeFrame({v:1,type:'ui_response',requestId:'answer-failed',id:'answer-failure',confirmed:true}));
      expect(await frames.next()).toMatchObject({type:'error',requestId:'answer-failed',message:'Native answer failed'});
      socket.close();await once(socket,"close");
      const again=await connect(server.address().port),retryFrames=new FrameQueue(again);
      again.send(encodeFrame({v:1,type:"open",sessionId:opened.sessionId}));
      expect(await retryFrames.next()).toMatchObject({type:"opened"});await retryFrames.next();
      expect(await retryFrames.next()).toMatchObject({type:"event",event:{type:"extension_ui_request",id:"answer-failure"}});
      again.close();
    }finally{spy.mockRestore();socket.close();}
  });

  it.each([
    ['get_models','getModels'],['get_commands','getCommands'],
    ['get_stats','getStats'],['get_extensions','getExtensions'],
  ] as const)("delivers a prompt while %s is stalled",async(type,method)=>{
    const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open'}));const opened=await frames.next();await frames.next();
    if(opened.type!=='opened')throw Error('expected opened');
    const pi=factory.sessions.get(opened.sessionId)!;
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
    const original=pi[method].bind(pi);
    const spy=vi.spyOn(pi,method).mockImplementation(async()=>{await gate;return original();});
    try{
      socket.send(encodeFrame({v:1,type}));
      socket.send(encodeFrame({v:1,type:'prompt',requestId:'deliver-now',text:'durable instruction'}));
      const result=await Promise.race([frames.next(),new Promise(resolve=>setTimeout(()=>resolve({type:'blocked'}),300))]);
      expect(result).toMatchObject({type:'ack',operation:'prompt',requestId:'deliver-now'});
      await waitFor(()=>pi.history.some(e=>e.kind==='user'&&e.text==='durable instruction'));
    }finally{release();spy.mockRestore();socket.close();}
  });

  it("delivers a prompt while a read-only sync check waits on remote Git",async()=>{
    const root=mkdtempSync(join(tmpdir(),'pi-coffee-send-lock-'));
    const {workspaces,conversation}=await workspaceConversation(root,'send-lock');
    const marker=join(root,'fetch-started'),release=join(root,'release-fetch'),uploadPack=join(root,'upload-pack');
    await writeFile(uploadPack,`#!/bin/sh\nprintf started > '${marker}'\nwhile [ ! -f '${release}' ]; do sleep 0.01; done\nexec git-upload-pack "$@"\n`,{mode:0o755});
    await exec('git',['config','remote.origin.uploadpack',uploadPack],{cwd:conversation.cwd});
    const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory,workspaces});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open',sessionId:conversation.id}));await frames.next();await frames.next();
    const status=workspaces.syncStatus(conversation.id);
    try{
      await waitFor(()=>existsSync(marker));
      socket.send(encodeFrame({v:1,type:'prompt',requestId:'git-read-independent',text:'send despite slow remote'}));
      const result=await Promise.race([frames.next(),new Promise(resolve=>setTimeout(()=>resolve({type:'blocked'}),2000))]);
      // Assert ordering against the held Git gate, not sub-300ms machine latency.
      expect(existsSync(release)).toBe(false);
      expect(result).toMatchObject({type:'ack',operation:'prompt',requestId:'git-read-independent'});
      await waitFor(()=>factory.sessions.get(conversation.id)!.history.some(e=>e.kind==='user'&&e.text==='send despite slow remote'));
      expect(existsSync(release)).toBe(false);
    }finally{await writeFile(release,'');await status;socket.close();await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("coalesces slow metadata reads, reports their timeout, and recovers after settlement",async()=>{
    const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory,metadataTimeoutMs:30});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open'}));const opened=await frames.next();await frames.next();
    if(opened.type!=='opened')throw Error('expected opened');
    const pi=factory.sessions.get(opened.sessionId)!;
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});const original=pi.getStats.bind(pi);
    const spy=vi.spyOn(pi,'getStats').mockImplementation(async()=>{await gate;return original();});
    try{
      for(let i=0;i<6;i++)socket.send(encodeFrame({v:1,type:'get_stats'}));
      for(let i=0;i<6;i++)expect(await frames.next()).toMatchObject({type:'error',code:'metadata_unavailable',operation:'get_stats'});
      expect(spy).toHaveBeenCalledTimes(1);
      socket.send(encodeFrame({v:1,type:'get_stats'}));expect(await frames.next()).toMatchObject({type:'error',code:'metadata_unavailable'});expect(spy).toHaveBeenCalledTimes(1);
      release();await gate;await new Promise(r=>setTimeout(r,10));spy.mockRestore();
      socket.send(encodeFrame({v:1,type:'get_stats'}));expect(await frames.next()).toMatchObject({type:'stats'});
    }finally{release();spy.mockRestore();socket.close();}
  });

  it("keeps an opened socket responsive while sidebar discovery is stalled",async()=>{
    const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open'}));await frames.next();await frames.next();
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
    const spy=vi.spyOn(factory,'list').mockImplementation(async()=>{await gate;return [];});
    try{
      socket.send(encodeFrame({v:1,type:'list_sessions'}));socket.send(encodeFrame({v:1,type:'ping',nonce:'responsive'}));
      const result=await Promise.race([frames.next(),new Promise(resolve=>setTimeout(()=>resolve({type:'blocked'}),300))]);
      expect(result).toMatchObject({type:'pong',nonce:'responsive'});
    }finally{release();spy.mockRestore();socket.close();}
  });

  it("stops an idle Pi process and resumes the conversation from the store on the next open", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, idleTimeoutMs: 60 });
    await server.start();
    const port = server.address().port;

    const first = await connect(port);
    const firstFrames = new FrameQueue(first);
    first.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await firstFrames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await firstFrames.next();
    first.send(encodeFrame({ v: 1, type: "prompt", requestId: "r1", text: "hello" }));
    for (let i = 0; i < 5; i++) await firstFrames.next();
    const firstPi = factory.sessions.get(opened.sessionId)!;
    first.close();
    await once(first, "close");

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(firstPi.stopped).toBe(true);

    // The store still has the conversation; reopening creates a fresh Pi
    // process for the same id and the browser sees the same history.
    factory.stored.push({ id: opened.sessionId, preview: "hello" });
    const second = await connect(port);
    const secondFrames = new FrameQueue(second);
    second.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    expect(await secondFrames.next()).toMatchObject({ type: "opened", sessionId: opened.sessionId });
    expect(await secondFrames.next()).toMatchObject({ type: "history", sessionId: opened.sessionId });
    expect(factory.sessions.get(opened.sessionId)).toBe(firstPi); // same fake object reused by the factory
    expect(firstPi.startedTwice).toBe(true);
    second.close();
  });

  it.each([{ known: true, active: 1 }, { known: false, active: 0 }])("keeps a disconnected parent alive until background work is known idle: %j", async (background) => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, idleTimeoutMs: 30 });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);
    socket.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await frames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await frames.next();
    const pi = factory.sessions.get(opened.sessionId)!;
    pi.background = background;
    socket.close();
    await once(socket, "close");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pi.stopped).toBe(false);
    pi.background = { known: true, active: 0 };
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pi.stopped).toBe(true);
  });

  it("shows a reserved run on reconnect and delivers a follow-up exactly once before native start", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const first = await connect(server.address().port), frames = new FrameQueue(first);
    first.send(encodeFrame({v:1,type:"open"}));
    const opened = await frames.next();
    if (opened.type !== "opened") throw Error("expected opened");
    await frames.next();
    const pi = factory.sessions.get(opened.sessionId)!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const deliveries: string[] = [];
    pi.onPrompt = async text => { deliveries.push(text); if (text === "first") await held; };
    const second = await connect(server.address().port), observer = new FrameQueue(second);
    try {
      first.send(encodeFrame({v:1,type:"prompt",requestId:"one",text:"first"}));
      await waitFor(() => deliveries.length === 1);
      second.send(encodeFrame({v:1,type:"open",sessionId:opened.sessionId}));
      expect(await observer.next()).toMatchObject({type:"opened",state:{isStreaming:true}});
      await observer.next();
      second.send(encodeFrame({v:1,type:"list_sessions"}));
      expect((await observer.nextSessions()).sessions).toContainEqual(expect.objectContaining({id:opened.sessionId,running:true}));
      second.send(encodeFrame({v:1,type:"prompt",requestId:"two",text:"second",mode:"follow_up"}));
      expect(await observer.next()).toMatchObject({type:"ack",operation:"follow_up",requestId:"two"});
      expect(deliveries).toEqual(["first"]);
      release();
      await waitFor(() => pi.history.filter(item => item.kind === "assistant").length === 2);
      expect(deliveries).toEqual(["first","second"]);
      second.send(encodeFrame({v:1,type:"list_sessions"}));
      await observer.nextSessions(frame => frame.sessions.some(row => row.id === opened.sessionId && !row.running));
    } finally { release(); first.close(); second.close(); }
  });

  it.each(['steer','promote'] as const)('pins %s to the original turn across target preparation',async mode=>{
    const factory=new FakeFactory();
    let enter!:()=>void,resume!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;}),gate=new Promise<void>(resolve=>{resume=resolve;});
    const session=new HostSession({factory,externalPollMs:0,beforeDelivery:async(_id,_text,_request,_images,steer)=>{
      if(steer){enter();await gate;}
    }});
    await session.start();
    const pi=factory.sessions.get(session.id)!;
    try {
      pi.holdAfterDelta=true;
      await pi.prompt('original');
      if(mode==='promote')await session.enqueue('follow_up','only for original',undefined,'insert');
      const sending=mode==='promote'?session.changeQueue({...session.queueFrame.items[0],action:'promote'}):
        session.enqueue('steer','only for original',undefined,'insert');
      await entered;
      pi.finish('original');await pi.prompt('external next');
      resume();
      await expect(sending).rejects.toThrow('轮次');
      expect(pi.queued).toEqual([]);
      expect(pi.history.filter(x=>x.kind==='user').map(x=>x.text)).toEqual(['original','external next']);
      if(mode==='promote')expect(session.queueFrame.items).toMatchObject([{status:'failed',text:'only for original'}]);
    } finally {resume();await session.stop();}
  });

  it("joins a busy run with steer/follow_up and falls back to a plain prompt when idle", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);
    socket.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await frames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await frames.next(); // history
    const pi = factory.sessions.get(opened.sessionId)!;

    socket.send(encodeFrame({v:1,type:'prompt',mode:'steer',requestId:'expired',text:'only in previous turn'}));
    expect(await frames.next()).toMatchObject({type:'error',requestId:'expired'});
    expect(pi.history).toEqual([]);
    // Idle session + follow_up mode: behaves like a normal prompt.
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p1", text: "first", mode: "follow_up" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "prompt", requestId: "p1" });
    for (let i = 0; i < 4; i++) await frames.next();

    // Busy session: the message is queued through Pi, not rejected as busy.
    pi.holdAfterDelta = true;
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p2", text: "second" }));
    for (let i = 0; i < 3; i++) await frames.next(); // ack, agent_start, delta
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p3", text: "also do this", mode: "follow_up" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "follow_up", requestId: "p3" });
    expect(await frames.next()).toMatchObject({ type: "queue_state", items:[{text:"also do this"}] });
    socket.send(encodeFrame({v:1,type:'prompt',mode:'steer',requestId:'stale',text:'do not insert',controlEpoch:'stale'}));
    expect(await frames.next()).toMatchObject({type:'error',requestId:'stale'});
    expect(pi.queued).toEqual([]);
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p4", text: "actually stop", mode: "steer" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "steer", requestId: "p4" });
    expect(pi.queued).toEqual([{ mode: "steer", text: "actually stop" }]);
    // A plain prompt while busy is still refused.
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p5", text: "plain" }));
    await frames.next(); // queue_update from steer
    expect(await frames.next()).toMatchObject({ type: "error", code: "busy", requestId: "p5" });
    pi.finish("second");
    socket.close();
  });

  it("owns manual compaction across reconnect and rejects concurrent mutation", async () => {
    const factory=new FakeFactory();server=new HostServer({port:0,host:"127.0.0.1",factory});await server.start();
    const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:"open"}));const opened=await frames.next();
    if(opened.type!=="opened")throw new Error("expected opened");await frames.next();
    const pi=factory.sessions.get(opened.sessionId)!;
    let finish!:()=>void;
    const held=new Promise<void>(resolve=>{finish=resolve;});
    pi.compact=()=>held;
    let second:WebSocket|undefined,third:WebSocket|undefined;
    try {
      socket.send(encodeFrame({v:1,type:"compact",requestId:"handoff"}));
      const started=await frames.next();
      if(started.type!=="event")throw new Error("expected compaction event");
      expect(started.event).toMatchObject({type:"context_operation",active:true});
      for(const frame of [{type:"compact"},{type:"prompt",text:"new work"},{type:"set_model",provider:"fake",id:"other"},{type:"prompt",mode:"steer",text:"new work"}] as const){
        socket.send(encodeFrame({v:1,...frame,requestId:"concurrent"}));
        expect(await frames.next()).toMatchObject({type:"error",code:"busy",...(frame.type==="prompt"?{runActive:false}:{})});
      }
      expect(pi.queued).toEqual([]);
      expect(pi.history).toEqual([]);
      second=await connect(server.address().port);
      const other=new FrameQueue(second);
      second.send(encodeFrame({v:1,type:"open",sessionId:opened.sessionId,after:started.cursor}));
      expect(await other.next()).toMatchObject({type:"opened",state:{isCompacting:true}});
      expect(await other.next()).toMatchObject({type:"history"});
      socket.close();finish();
      expect(await other.next()).toMatchObject({type:"event",event:{type:"context_operation",active:false,success:true}});
      third=await connect(server.address().port);
      const last=new FrameQueue(third);
      third.send(encodeFrame({v:1,type:"open",sessionId:opened.sessionId}));
      expect(await last.next()).toMatchObject({type:"opened",state:{isCompacting:false}});
    } finally {
      finish();
      socket.close();second?.close();third?.close();
    }
  });

  it("exposes models, thinking, commands, stats and compact through the seam", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);
    socket.send(encodeFrame({ v: 1, type: "get_models" }));
    expect(await frames.next()).toMatchObject({ type: "error", code: "not_open" });
    socket.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await frames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await frames.next();
    const pi = factory.sessions.get(opened.sessionId)!;

    socket.send(encodeFrame({ v: 1, type: "get_models" }));
    expect(await frames.next()).toMatchObject({ type: "models", current: { id: "fake-mini" }, thinkingLevel: "medium", thinkingLevels: ["off", "low", "medium", "high"] });
    socket.send(encodeFrame({ v: 1, type: "set_model", requestId: "m1", provider: "fake", id: "fake-large" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "set_model", requestId: "m1" });
    expect(pi.model).toEqual({ provider: "fake", id: "fake-large" });
    socket.send(encodeFrame({ v: 1, type: "set_thinking", level: "high" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "set_thinking" });
    expect(pi.thinking).toBe("high");
    socket.send(encodeFrame({ v: 1, type: "get_commands" }));
    expect(await frames.next()).toMatchObject({ type: "commands", commands: [{ name: "harness", source: "extension" }] });
    socket.send(encodeFrame({ v: 1, type: "get_extensions" }));
    expect(await frames.next()).toMatchObject({ type: "extensions", sessionId: opened.sessionId, extensions: [{ name: "harness/extension.js", kind: "extension", origin: "configured" }] });
    socket.send(encodeFrame({ v: 1, type: "get_stats" }));
    expect(await frames.next()).toMatchObject({ type: "stats", sessionId: opened.sessionId, stats: { cost: 0.001, contextUsage: { percent: 1.5 } } });
    socket.send(encodeFrame({ v: 1, type: "compact", requestId: "c1" }));
    expect(await frames.next()).toMatchObject({type:"event",event:{type:"context_operation",active:true}});
    expect(await frames.next()).toMatchObject({type:"event",event:{type:"context_operation",active:false,success:true}});
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "compact", requestId: "c1" });
    await waitFor(() => pi.compacted === 1);
    pi.compact = async () => { throw new Error("Local compaction unavailable"); };
    socket.send(encodeFrame({ v: 1, type: "compact", requestId: "c-fail" }));
    expect(await frames.next()).toMatchObject({type:"event",event:{active:true}});
    expect(await frames.next()).toMatchObject({type:"event",event:{active:false,success:false}});
    expect(await frames.next()).toMatchObject({ type: "error", requestId: "c-fail" });
    socket.close();
  });

  it("renames and deletes conversations and pushes the list to every connected browser", async () => {
    const factory = new FakeFactory();
    factory.stored.push({ id: "stored-1", preview: "old one" });
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const port = server.address().port;

    // A second browser that only watches the sidebar.
    const watcher = await connect(port);
    const watcherFrames = new FrameQueue(watcher);
    watcher.send(encodeFrame({ v: 1, type: "list_sessions" }));
    expect((await watcherFrames.nextSessions()).sessions.map((s) => s.id)).toEqual(["stored-1"]);

    const socket = await connect(port);
    const frames = new FrameQueue(socket);
    socket.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await frames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await frames.next();
    // An empty new conversation is not listed yet (Codex behaviour); the
    // watcher learns about it, without asking, once it has content.
    const emptyPush = await watcherFrames.nextSessions();
    expect(emptyPush.sessions.map((s) => s.id)).not.toContain(opened.sessionId);
    socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "p1", text: "hello" }));
    for (let i = 0; i < 5; i++) await frames.next();
    let pushed = await watcherFrames.nextSessions();
    while (!pushed.sessions.some((s) => s.id === opened.sessionId)) pushed = await watcherFrames.nextSessions();
    expect(pushed.sessions.find((s) => s.id === opened.sessionId)?.messageCount).toBe(2);

    socket.send(encodeFrame({ v: 1, type: "rename_session", requestId: "n1", name: "Coffee plan" }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "rename_session", requestId: "n1" });
    expect(factory.sessions.get(opened.sessionId)!.name).toBe("Coffee plan");
    const afterRename = await watcherFrames.nextSessions();
    expect(afterRename.sessions.find((s) => s.id === opened.sessionId)?.name).toBe("Coffee plan");

    // Deleting a stored conversation from the sidebar, before/without opening it.
    watcher.send(encodeFrame({ v: 1, type: "delete_session", requestId: "d1", sessionId: "stored-1" }));
    expect(await watcherFrames.next()).toMatchObject({ type: "ack", operation: "delete_session", requestId: "d1" });
    expect(factory.deleted).toEqual(["stored-1"]);
    expect((await watcherFrames.nextSessions()).sessions.map((s) => s.id)).not.toContain("stored-1");
    watcher.send(encodeFrame({ v: 1, type: "delete_session", requestId: "d2", sessionId: "nope" }));
    expect(await watcherFrames.next()).toMatchObject({ type: "error", code: "unknown_session", requestId: "d2" });

    // Deleting the live conversation stops its Pi process.
    socket.send(encodeFrame({ v: 1, type: "delete_session", requestId: "d3", sessionId: opened.sessionId }));
    expect(await frames.next()).toMatchObject({ type: "ack", operation: "delete_session", requestId: "d3" });
    await waitFor(() => factory.deleted.includes(opened.sessionId));
    socket.close();
    watcher.close();
  });

  it.each(["extension_ui_request","native_request"].flatMap(type=>["none","next","reused","during-acceptance"].map(replacement=>({type,replacement}))))("does not replay an accepted $type answer while the next reply is pending ($replacement)",async({type,replacement})=>{
    const factory=new FakeFactory();server=new HostServer({port:0,host:"127.0.0.1",factory});await server.start();
    const first=await connect(server.address().port),frames=new FrameQueue(first);
    first.send(encodeFrame({v:1,type:"open"}));const opened=await frames.next();if(opened.type!=="opened")throw Error("opened");await frames.next();
    const pi=factory.sessions.get(opened.sessionId)!;pi.holdAfterDelta=true;
    first.send(encodeFrame({v:1,type:"prompt",requestId:"start",text:"synthetic held run"}));for(let n=0;n<3;n++)await frames.next();
    pi.askUser("answered-question",type);expect(await frames.next()).toMatchObject({type:"event",event:{id:"answered-question"}});
    // Native accepts the choice, but its next completed message has not arrived.
    vi.spyOn(pi,"respondUi").mockImplementation(async answer=>{pi.uiAnswers.push(answer);if(replacement==="during-acceptance")pi.askUser("answered-question",type,"Current unanswered question");});
    first.send(encodeFrame({v:1,type:"ui_response",requestId:"answer",id:"answered-question",confirmed:true}));
    if(replacement==="during-acceptance")expect(await frames.next()).toMatchObject({type:"event",event:{title:"Current unanswered question"}});
    expect(await frames.next()).toMatchObject({type:"ack",operation:"ui_response",requestId:"answer"});
    if(replacement!=="none"&&replacement!=="during-acceptance"){pi.askUser(replacement==="reused"?"answered-question":"still-pending",type,"Current unanswered question");await frames.next();}
    first.close();await once(first,"close");
    const second=await connect(server.address().port),replayed=new FrameQueue(second);
    second.send(encodeFrame({v:1,type:"open",sessionId:opened.sessionId}));
    // Unknown UI answers use the ordered control lane; connection pings deliberately
    // bypass that lane and cannot delimit the opening replay.
    second.send(encodeFrame({v:1,type:"ui_response",requestId:"replay-barrier",id:"unknown-barrier",cancelled:true}));const tail:ServerFrame[]=[];
    for(;;){const f=await replayed.next();if(f.type==="error"&&f.requestId==="replay-barrier"){expect(f.code).toBe("unknown_ui_request");break;}tail.push(f);}
    const questions=tail.filter(f=>f.type==="event"&&["extension_ui_request","native_request"].includes(String((f.event as {type?:string}).type)));
    expect(questions.map(f=>f.type==="event"?(f.event as {title:string}).title:null)).toEqual(replacement==="none"?[]:["Current unanswered question"]);
    expect(pi.uiAnswers).toEqual([{id:"answered-question",confirmed:true}]);expect(pi.state.isStreaming).toBe(true);
    second.close();
  });

  it("carries extension dialogs to the browser, re-delivers them to a reconnecting browser, and routes the answer back", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const port = server.address().port;
    const first = await connect(port);
    const firstFrames = new FrameQueue(first);
    first.send(encodeFrame({ v: 1, type: "open" }));
    const opened = await firstFrames.next();
    if (opened.type !== "opened") throw new Error("expected opened");
    await firstFrames.next();
    const pi = factory.sessions.get(opened.sessionId)!;

    // A run starts and the extension asks a question; the browser goes away.
    pi.holdAfterDelta = true;
    first.send(encodeFrame({ v: 1, type: "prompt", requestId: "p1", text: "do something risky" }));
    for (let i = 0; i < 3; i++) await firstFrames.next(); // ack, agent_start, delta
    pi.askUser("ui-1");
    expect(await firstFrames.next()).toMatchObject({ type: "event", event: { type: "extension_ui_request", id: "ui-1", method: "confirm" } });
    // Answering with an id nobody is waiting on is reported, not swallowed.
    first.send(encodeFrame({ v: 1, type: "ui_response", requestId: "x", id: "nope", confirmed: true }));
    expect(await firstFrames.next()).toMatchObject({ type: "error", code: "unknown_ui_request", requestId: "x" });
    first.close();
    await once(first, "close");

    // A fresh browser opens the same Session: history, the in-flight tail,
    // and the still-pending dialog (once, not twice).
    const second = await connect(port);
    const secondFrames = new FrameQueue(second);
    second.send(encodeFrame({ v: 1, type: "open", sessionId: opened.sessionId }));
    expect(await secondFrames.next()).toMatchObject({ type: "opened", state: { isStreaming: true } });
    expect(await secondFrames.next()).toMatchObject({ type: "history" });
    const tail: ServerFrame[] = [];
    for (let i = 0; i < 3; i++) tail.push(await secondFrames.next()); // agent_start, delta, ui request (from replay)
    const requests = tail.filter((f) => f.type === "event" && (f.event as { type?: string }).type === "extension_ui_request");
    expect(requests).toHaveLength(1);

    second.send(encodeFrame({ v: 1, type: "ui_response", requestId: "a1", id: "ui-1", confirmed: true }));
    // The fake synchronously resumes the run during respondUi; acknowledgment follows native acceptance.
    const answered=[];for(let i=0;i<4;i++)answered.push(await secondFrames.next());
    expect(answered).toContainEqual(expect.objectContaining({type:"ack",operation:"ui_response",requestId:"a1"}));
    expect(pi.uiAnswers).toEqual([{ id: "ui-1", confirmed: true }]);
    expect(answered.filter(f=>f.type==='event')).toMatchObject([
      {type:'event',event:{assistantMessageEvent:{delta:'echo: asked'}}},
      {type:'event',event:{type:'message_end'}},{type:'event',event:{type:'agent_settled'}}]);
    // Once settled, the dialog is gone: a second answer is unknown.
    second.send(encodeFrame({ v: 1, type: "ui_response", id: "ui-1", cancelled: true }));
    expect(await secondFrames.next()).toMatchObject({ type: "error", code: "unknown_ui_request" });
    second.close();
  });

  it("tells the browser where to transfer files and relays transfer events on the session stream", async () => {
    const factory = new FakeFactory();
    const workdir = mkdtempSync(join(tmpdir(), "pi-coffee-host-transfer-"));
    const transfer = new TransferServer({ host: "127.0.0.1", port: 0, workdir, advertiseHost: "127.0.0.1", onEvent: (scope, event) => server?.announce(scope, event) });
    await transfer.start();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, transfer });
    await server.start();
    try {
      const socket = await connect(server.address().port);
      const frames = new FrameQueue(socket);
      socket.send(encodeFrame({ v: 1, type: "open" }));
      const opened = await frames.next();
      if (opened.type !== "opened") throw new Error("expected opened");
      await frames.next(); // history
      const info = await frames.next();
      expect(info).toMatchObject({ type: "transfer", sessionId: opened.sessionId, scope: expect.any(String), url: `http://127.0.0.1:${transfer.address().port}`, inbox: `.pi-coffee/inbox/${opened.sessionId}` });
      if (info.type !== "transfer") throw new Error("expected transfer");

      // Upload with the advertised token: the browser talks to the transfer
      // endpoint directly; the Host reports completion on the Session stream.
      const prepared = await fetch(`${info.url}/api/localsend/v2/prepare-upload?scope=${info.scope}&token=${info.token}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: { a: { id: "a", fileName: "brief.md", size: 5 } } }),
      });
      const { sessionId, files } = await prepared.json() as { sessionId: string; files: Record<string, string> };
      const up = await fetch(`${info.url}/api/localsend/v2/upload?sessionId=${sessionId}&fileId=a&token=${files.a}`, { method: "POST", body: "hello" });
      expect(up.status).toBe(200);
      // Progress events may precede completion; both ride the Session stream.
      let event = await frames.next();
      while (event.type === "event" && (event.event as { type?: string }).type === "transfer_progress") event = await frames.next();
      expect(event).toMatchObject({ type: "event", sessionId: opened.sessionId, event: { type: "transfer_complete", fileName: "brief.md", path: `.pi-coffee/inbox/${opened.sessionId}/brief.md`, size: 5 } });
      expect(existsSync(join(workdir, ".pi-coffee", "inbox", opened.sessionId, "brief.md"))).toBe(true);
      socket.close();
    } finally {
      await transfer.close();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("keeps two Browser Users apart inside one Host: own store, own list pushes, own inbox root (ADR-0010)", async () => {
    const shared = new FakeFactory();
    const perUser = new Map<string, FakeFactory>();
    const root = mkdtempSync(join(tmpdir(), "pi-coffee-host-users-"));
    const transfer = new TransferServer({ host: "127.0.0.1", port: 0, workdir: root, advertiseHost: "127.0.0.1", onEvent: (scope, event) => server?.announce(scope, event) });
    await transfer.start();
    const scopes: string[] = [];
    server = new HostServer({
      port: 0, host: "127.0.0.1", factory: shared, transfer,
      scopeForUser: (user) => {
        scopes.push(user);
        let factory = perUser.get(user);
        if (!factory) { factory = new FakeFactory(); perUser.set(user, factory); }
        return { factory, workdir: join(root, user) };
      },
    });
    await server.start();
    const connectAs = async (user?: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server!.address().port}/host`, user === undefined ? undefined : { headers: { "x-pi-coffee-user": user } });
      await once(socket, "open");
      return { socket, frames: new FrameQueue(socket) };
    };
    try {
      const alice = await connectAs("Alice");          // header case is not identity
      const bob = await connectAs("bob");
      const bobAgain = await connectAs("bob");

      alice.socket.send(encodeFrame({ v: 1, type: "open" }));
      const aliceOpened = await alice.frames.next();
      if (aliceOpened.type !== "opened") throw new Error("expected opened");
      await alice.frames.next(); // history
      const aliceTransfer = await alice.frames.next();
      if (aliceTransfer.type !== "transfer") throw new Error("expected transfer");
      alice.socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "a1", text: "alice secret" }));
      let frame = await alice.frames.next();
      while (!(frame.type === "event" && (frame.event as { type?: string }).type === "agent_settled")) frame = await alice.frames.next();

      // Alice's conversation is in Alice's factory only, and the push went to Alice only.
      expect(scopes).toEqual(["alice", "bob"]);
      expect(perUser.get("alice")!.sessions.has(aliceOpened.sessionId)).toBe(true);
      expect(perUser.get("bob")!.sessions.size).toBe(0);
      expect(shared.sessions.size).toBe(0);
      const alicePush = await alice.frames.nextSessions();
      expect(alicePush.sessions.map((item) => item.id)).toEqual([aliceOpened.sessionId]);

      bob.socket.send(encodeFrame({ v: 1, type: "list_sessions" }));
      expect((await bob.frames.nextSessions()).sessions).toEqual([]);
      // Bob cannot delete or attach to Alice's conversation by id.
      bob.socket.send(encodeFrame({ v: 1, type: "delete_session", sessionId: aliceOpened.sessionId }));
      expect(await bob.frames.next()).toMatchObject({ type: "error", code: "unknown_session" });
      expect(perUser.get("alice")!.sessions.has(aliceOpened.sessionId)).toBe(true);

      // Bob's own work reaches Bob's other browser but never Alice.
      bob.socket.send(encodeFrame({ v: 1, type: "open" }));
      const bobOpened = await bob.frames.next();
      if (bobOpened.type !== "opened") throw new Error("expected opened");
      await bob.frames.next(); await bob.frames.next(); // history, transfer
      bob.socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "b1", text: "bob secret" }));
      const bobPush = await bobAgain.frames.nextSessions();
      expect(bobPush.sessions.map((item) => item.id)).toEqual([bobOpened.sessionId]);
      alice.socket.send(encodeFrame({ v: 1, type: "list_sessions" }));
      expect((await alice.frames.nextSessions()).sessions.map((item) => item.id)).toEqual([aliceOpened.sessionId]);

      // Uploads for Alice's Session land under Alice's directory.
      const prepared = await fetch(`${aliceTransfer.url}/api/localsend/v2/prepare-upload?scope=${aliceTransfer.scope}&token=${aliceTransfer.token}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: { a: { id: "a", fileName: "brief.md", size: 5 } } }),
      });
      const { sessionId, files } = await prepared.json() as { sessionId: string; files: Record<string, string> };
      expect((await fetch(`${aliceTransfer.url}/api/localsend/v2/upload?sessionId=${sessionId}&fileId=a&token=${files.a}`, { method: "POST", body: "hello" })).status).toBe(200);
      expect(existsSync(join(root, "alice", ".pi-coffee", "inbox", aliceOpened.sessionId, "brief.md"))).toBe(true);
      expect(existsSync(join(root, ".pi-coffee"))).toBe(false);

      // No identity → the shared (single-user) factory, unchanged behaviour.
      const anon = await connectAs();
      anon.socket.send(encodeFrame({ v: 1, type: "open" }));
      const anonOpened = await anon.frames.next();
      if (anonOpened.type !== "opened") throw new Error("expected opened");
      expect(shared.sessions.has(anonOpened.sessionId)).toBe(true);

      // A name that is not a safe path segment is refused at the upgrade.
      const bad = new WebSocket(`ws://127.0.0.1:${server.address().port}/host`, { headers: { "x-pi-coffee-user": "../etc" } });
      const [error] = await once(bad, "error") as [Error];
      expect(error.message).toContain("400");

      for (const { socket } of [alice, bob, bobAgain, anon]) socket.close();
    } finally {
      await transfer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps file grants and transfer events separate when users open the same session id", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-coffee-host-collision-"));
    const transfer = new TransferServer({ host: "127.0.0.1", port: 0, workdir: root, onEvent: (scope, event) => server?.announce(scope, event) });
    await transfer.start();
    server = new HostServer({
      host: "127.0.0.1", port: 0, factory: new FakeFactory(), transfer, requireUser: true,
      scopeForUser: (user) => ({ factory: new FakeFactory(), workdir: join(root, user) }),
    });
    await server.start();
    try {
      const openAs = async (user: string) => {
        const socket = new WebSocket(`ws://127.0.0.1:${server!.address().port}/host`, { headers: { "x-pi-coffee-user": user } });
        await once(socket, "open");
        const frames = new FrameQueue(socket);
        socket.send(encodeFrame({ v: 1, type: "open", sessionId: "same-session" }));
        expect(await frames.next()).toMatchObject({ type: "opened" });
        await frames.next();
        const grant = await frames.next();
        if (grant.type !== "transfer") throw new Error("expected transfer");
        return { socket, frames, grant };
      };
      const alice = await openAs("alice");
      const bob = await openAs("bob");
      expect(alice.grant.scope).not.toBe(bob.grant.scope);
      expect(alice.grant.token).not.toBe(bob.grant.token);
      const base = `http://127.0.0.1:${transfer.address().port}/api/localsend/v2`;
      expect((await fetch(`${base}/prepare-download?scope=${bob.grant.scope}&token=${alice.grant.token}`)).status).toBe(401);
      const prepared = await fetch(`${base}/prepare-upload?scope=${alice.grant.scope}&token=${alice.grant.token}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: { a: { id: "a", fileName: "brief.md", size: 5 } } }),
      });
      const upload = await prepared.json() as { sessionId: string; files: Record<string, string> };
      expect((await fetch(`${base}/upload?sessionId=${upload.sessionId}&fileId=a&token=${upload.files.a}`, { method: "POST", body: "hello" })).status).toBe(200);
      let event = await alice.frames.next();
      while (event.type === "event" && (event.event as { type?: string }).type === "transfer_progress") event = await alice.frames.next();
      expect(event).toMatchObject({ type: "event", event: { type: "transfer_complete", path: ".pi-coffee/inbox/same-session/brief.md" } });
      bob.socket.send(encodeFrame({ v: 1, type: "ping", nonce: "after-upload" }));
      expect(await bob.frames.next()).toMatchObject({ type: "pong", nonce: "after-upload" });
      expect(existsSync(join(root, "alice", ".pi-coffee", "inbox", "same-session", "brief.md"))).toBe(true);
      expect(existsSync(join(root, "bob", ".pi-coffee", "inbox", "same-session", "brief.md"))).toBe(false);
      alice.socket.close();
      bob.socket.close();
    } finally {
      await server.close();
      await transfer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("with requireUser, an identity-less connection is refused at the upgrade", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, requireUser: true, scopeForUser: () => ({ factory }) });
    await server.start();
    const anon = new WebSocket(`ws://127.0.0.1:${server.address().port}/host`);
    const [error] = await once(anon, "error") as [Error];
    expect(error.message).toContain("400");
    const named = new WebSocket(`ws://127.0.0.1:${server.address().port}/host`, { headers: { "x-pi-coffee-user": "alice" } });
    await once(named, "open");
    named.close();
  });

  it("refuses to listen on a non-loopback address without a transport token", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "0.0.0.0", factory });
    await expect(server.start()).rejects.toThrow(/PI_COFFEE_HOST_TOKEN/);
    // Nothing was bound: start() must fail before listen, not after.
    expect(() => server?.address()).toThrow(/not listening/);
    server = undefined;
  });

  it("rejects a Host connection whose bearer token does not match", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory, token: "secret-transport-token" });
    await server.start();
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/host`, {
      headers: { authorization: "Bearer wrong" },
    });
    const [error] = (await once(socket, "error")) as [Error];
    expect(error.message).toMatch(/401/);
  });

  it("requires the open frame before accepting commands", async () => {
    const factory = new FakeFactory();
    server = new HostServer({ port: 0, host: "127.0.0.1", factory });
    await server.start();
    const socket = await connect(server.address().port);
    const frames = new FrameQueue(socket);
    // ping is a connection-level keepalive and is answered before open.
    socket.send(encodeFrame({ v: 1, type: "ping", nonce: "n" }));
    await expect(frames.next()).resolves.toMatchObject({ type: "pong", nonce: "n" });
    socket.send(encodeFrame({ v: 1, type: "get_queue" }));
    await expect(frames.next()).resolves.toMatchObject({ type: "error", code: "not_open" });
    socket.close();
  });

  it("answers connection pings while native open is blocked, without creating a second session",async()=>{
    let release!:()=>void;const gate=new Promise<void>(r=>release=r);let creates=0;
    const factory=new FakeFactory();const create=factory.create.bind(factory);factory.create=async options=>{creates++;await gate;return create(options);};
    server=new HostServer({port:0,factory,idleTimeoutMs:0});await server.start();const socket=await connect(server.address().port),frames=new FrameQueue(socket);
    try{
      socket.send(encodeFrame({v:1,type:'open',sessionId:'slow-open'}));
      socket.send(encodeFrame({v:1,type:'ping',nonce:'during-open'}));
      await expect(frames.next()).resolves.toMatchObject({type:'pong',nonce:'during-open'});
      release();await expect(frames.next()).resolves.toMatchObject({type:'opened'});expect(creates).toBe(1);
    }finally{release();socket.close();}
  });
  it("keeps opening and messaging a task while a native image preview is being imported", async () => {
    const root = mkdtempSync(join(tmpdir(), "coffee-artifact-lifecycle-"));
    const workspaces = new Workspaces(join(root, "projects"), { taskRoot: join(root, "tasks") });
    const task = await workspaces.createChatConversation("task");
    const factory = new FakeFactory();
    const previewStarted = Promise.withResolvers<void>();
    const finishImport = Promise.withResolvers<void>();
    const resolveArtifact = async () => {
      previewStarted.resolve();
      await finishImport.promise;
      return "preview.png";
    };
    await writeFile(join(task.cwd, "preview.png"), "fixture bytes");
    const transfer = new TransferServer({ host: "127.0.0.1", port: 0, advertiseHost: "127.0.0.1", workdir: root });
    await transfer.start();
    server = new HostServer({ port: 0, token: "fixture", factory: Object.assign(factory, { resolveArtifact }), workspaces, transfer });
    await server.start();
    const address = `127.0.0.1:${server.address().port}`;
    const headers = { authorization: "Bearer fixture", "x-pi-coffee-user": "alice", "content-type": "application/json" };
    const post = (action: string) => fetch(`http://${address}/api/workspace`, {
      method: "POST", headers, body: JSON.stringify({ action, id: task.id }),
    });
    const openSocket = async () => {
      const socket = new WebSocket(`ws://${address}/host`, { headers });
      const frames = new FrameQueue(socket);
      await once(socket, "open");
      socket.send(encodeFrame({ v: 1, type: "open", sessionId: task.id }));
      return { socket, frames };
    };
    const first = await openSocket();
    let second: Awaited<ReturnType<typeof openSocket>> | undefined;
    let preview: Promise<Response> | undefined;
    try {
      expect(await first.frames.next()).toMatchObject({ type: "opened", sessionId: task.id });
      while ((await first.frames.next()).type !== "transfer") { /* drain initial history */ }
      const grant = await (await post("files")).json();
      preview = fetch(grant.url + "/api/localsend/v2/preview?" + new URLSearchParams({
        scope: grant.scope, token: grant.token, path: "/native/generated_images/thread/preview.png",
      }));
      await previewStarted.promise;
      expect((await post("archive")).status).toBe(409);
      second = await openSocket();
      const reopened = await second.frames.next();
      first.socket.send(encodeFrame({ v: 1, type: "get_models", requestId: "models" }));
      const models = await first.frames.next();
      first.socket.send(encodeFrame({ v: 1, type: "prompt", requestId: "prompt-once", text: "Keep working" }));
      const results = [reopened, models, await first.frames.next()];
      expect(results, JSON.stringify(results)).toMatchObject([
        { type: "opened", sessionId: task.id },
        { type: "models", requestId: "models" },
        { type: "ack", operation: "prompt", requestId: "prompt-once" },
      ]);
      await waitFor(() => factory.sessions.get(task.id)?.history.length === 2);
      expect(factory.sessions.get(task.id)?.history.filter(entry => entry.kind === "user")).toHaveLength(1);
      first.socket.send(encodeFrame({ v: 1, type: "compact", mode: "handoff", acceptDrift: true, requestId: "handoff" }));
      let handoff: ServerFrame;
      do { handoff = await first.frames.next(); } while (!("requestId" in handoff && handoff.requestId === "handoff"));
      expect(handoff).toMatchObject({ type: "error", message: "Task lifecycle operation in progress" });
      finishImport.resolve();
      const response = await preview;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("fixture bytes");
    } finally {
      finishImport.resolve();
      await preview?.then(response => response.body?.cancel()).catch(() => {});
      first.socket.close();
      second?.socket.close();
      await server.close();
      server = undefined;
      await transfer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("archives without stopping children and refuses deletion until all writers are quiescent",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-lifecycle-"));
    const factory=new FakeFactory();const {workspaces:ws,conversation}=await workspaceConversation(root,"safe");
    const pi=await factory.create({sessionId:conversation.id}) as FakePiSession;
    pi.background={known:true,active:1};
    server=new HostServer({port:0,token:"lifecycle",factory,workspaces:ws});await server.start();
    const post=(action:string,extra={})=>fetch(`http://127.0.0.1:${server!.address().port}/api/workspace`,{method:"POST",headers:{authorization:"Bearer lifecycle","content-type":"application/json"},body:JSON.stringify({action,id:conversation.id,...extra})});
    try {
      expect((await post("archive")).status).toBe(200);expect(pi.stopped).toBe(false);
      expect((await post("delete",{confirmation:conversation.id})).status).toBe(409);
      const review=await post("changes");expect(review.status).toBe(200);expect((await review.json() as {sessionId:string}).sessionId).toBe(conversation.id);expect(pi.stopped).toBe(false);
      expect((await post("status")).status).toBe(200);
      pi.background={known:false,active:0};expect((await post("delete",{confirmation:conversation.id})).status).toBe(409);expect(pi.stopped).toBe(false);
      pi.background={known:true,active:0};expect((await ws.lookup(conversation.id))?.archived).toBe(true);
      const deletion=await post("delete",{confirmation:conversation.id});expect(deletion.status,await deletion.clone().text()).toBe(200);
      expect(await ws.lookup(conversation.id)).toBeUndefined();
    }finally{await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("serves only the latest turn's edits through the workspace API, recorded before the Agent received the prompt",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-turn-http-"));
    const factory=new FakeFactory();const {workspaces:ws,conversation}=await workspaceConversation(root,"turn");
    await writeFile(join(conversation.cwd,"README.md"),"base\nbefore the turn\n");
    const pi=await factory.create({sessionId:conversation.id}) as FakePiSession;
    pi.onPrompt=async()=>{await writeFile(join(conversation.cwd,"agent.txt"),"written by the agent\n");};
    server=new HostServer({port:0,host:"127.0.0.1",token:"turn",factory,workspaces:ws});await server.start();
    const port=server.address().port;
    const post=(extra={})=>fetch(`http://127.0.0.1:${port}/api/workspace`,{method:"POST",headers:{authorization:"Bearer turn","content-type":"application/json"},body:JSON.stringify({action:"changes",id:conversation.id,...extra})});
    try {
      const none=await post({scope:"turn"});expect(none.status).toBe(409);expect((await none.json() as {error:string}).error).toContain("No turn recorded yet");
      const socket=new WebSocket(`ws://127.0.0.1:${port}/host`,{headers:{authorization:"Bearer turn"}});await once(socket,"open");const frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      expect(await frames.next()).toMatchObject({type:"opened",sessionId:conversation.id});
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"turn-1",text:"edit"}));
      await waitFor(()=>pi.history.some(entry=>entry.kind==="assistant"));
      const turn=await post({scope:"turn"});expect(turn.status).toBe(200);
      const body=await turn.json() as {scope:string;files:unknown[];patch:string;startedAt:string};
      expect(body.scope).toBe("turn");expect(body.startedAt).toBeTruthy();
      expect(body.files).toEqual([{path:"agent.txt",status:"A",additions:1,deletions:0}]);
      expect(body.patch).toContain("+written by the agent");expect(body.patch).not.toContain("before the turn");
      const branch=await (await post()).json() as {scope:string;files:Array<{path:string}>};
      expect(branch.scope).toBe("branch");expect(branch.files.map(file=>file.path)).toEqual(["agent.txt","README.md"]);
      socket.close();
    }finally{await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("starts a queued turn with its own Diff baseline after the browser disconnects",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-queued-turn-http-"));
    const factory=new FakeFactory();const {workspaces,conversation}=await workspaceConversation(root,"queued-turn");
    const pi=await factory.create({sessionId:conversation.id}) as FakePiSession;
    pi.holdAfterDelta=true;
    pi.onPrompt=async text=>{await writeFile(join(conversation.cwd,text+".txt"),text+" edit\n");};
    server=new HostServer({port:0,host:"127.0.0.1",token:"queued-turn",factory,workspaces});await server.start();
    const port=server.address().port;
    const changes=(scope:string)=>fetch(`http://127.0.0.1:${port}/api/workspace`,{method:"POST",headers:{authorization:"Bearer queued-turn","content-type":"application/json"},body:JSON.stringify({action:"changes",id:conversation.id,scope})});
    const socket=new WebSocket(`ws://127.0.0.1:${port}/host`,{headers:{authorization:"Bearer queued-turn"}});
    try{
      await once(socket,"open");const frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      expect(await frames.next()).toMatchObject({type:"opened",sessionId:conversation.id});
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"first",text:"first"}));
      await waitFor(()=>pi.history.some(entry=>entry.kind==="user"&&entry.text==="first"));
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"second",mode:"follow_up",text:"second"}));
      for(;;){const frame=await frames.next();if(frame.type==="queue_state"&&frame.items.some(item=>item.text==="second"))break;}
      socket.close();await once(socket,"close");
      pi.finish("first");
      await waitFor(()=>pi.history.some(entry=>entry.kind==="user"&&entry.text==="second"));
      const response=await changes("turn");expect(response.status).toBe(200);
      const turn=await response.json() as {running:boolean;files:Array<{path:string}>;patch:string};
      expect(turn.running).toBe(true);
      expect(turn.files.map(file=>file.path)).toEqual(["second.txt"]);
      expect(turn.patch).toContain("+second edit");expect(turn.patch).not.toContain("first edit");
      const branch=await (await changes("branch")).json() as {files:Array<{path:string}>};
      expect(branch.files.map(file=>file.path)).toEqual(["first.txt","second.txt"]);
    }finally{socket.close();await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("pauses a failed queued turn without leaving its Diff marked running or replaying it",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-failed-queued-turn-"));
    const factory=new FakeFactory();const {workspaces,conversation}=await workspaceConversation(root,"failed-queued-turn");
    const pi=await factory.create({sessionId:conversation.id}) as FakePiSession;
    pi.holdAfterDelta=true;
    let rejected=0;
    pi.onPrompt=async text=>{
      if(text==="second"){rejected++;throw new Error("Native delivery failed");}
      await writeFile(join(conversation.cwd,"first.txt"),"first edit\n");
    };
    server=new HostServer({port:0,host:"127.0.0.1",token:"failed-turn",factory,workspaces});await server.start();
    const port=server.address().port;
    const socket=new WebSocket(`ws://127.0.0.1:${port}/host`,{headers:{authorization:"Bearer failed-turn"}});
    try{
      await once(socket,"open");const frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      expect(await frames.next()).toMatchObject({type:"opened",sessionId:conversation.id});
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"first",text:"first"}));
      await waitFor(()=>pi.history.some(entry=>entry.kind==="user"&&entry.text==="first"));
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"second",mode:"follow_up",text:"second"}));
      for(;;){const frame=await frames.next();if(frame.type==="queue_state"&&frame.items.some(item=>item.text==="second"))break;}
      pi.finish("first");
      for(;;){const frame=await frames.next();if(frame.type==="queue_state"&&frame.items[0]?.status==="failed")break;}
      const response=await fetch(`http://127.0.0.1:${port}/api/workspace`,{method:"POST",headers:{authorization:"Bearer failed-turn","content-type":"application/json"},body:JSON.stringify({action:"changes",id:conversation.id,scope:"turn"})});
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({running:false,source:"last",files:[{path:"first.txt"}]});
      // Reopening restores the failed row, without implicitly retrying uncertain delivery.
      socket.close();await once(socket,"close");
      const again=new WebSocket(`ws://127.0.0.1:${port}/host`,{headers:{authorization:"Bearer failed-turn"}});
      try{
        await once(again,"open");const replay=new FrameQueue(again);
        again.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
        for(;;){const frame=await replay.next();if(frame.type==="queue_state"){expect(frame.items).toMatchObject([{text:"second",status:"failed"}]);break;}}
        expect(rejected).toBe(1);
      }finally{again.close();}
    }finally{socket.close();await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it('creates a Chat directory idempotently through HTTP and grants its scoped inbox',async()=>{
    const root=mkdtempSync(join(tmpdir(),'coffee-chat-api-')),factory=new FakeFactory(),workspaces=new Workspaces(join(root,'projects'));
    const transfer=new TransferServer({host:'127.0.0.1',port:0,workdir:root,workspaces});await transfer.start();
    server=new HostServer({port:0,token:'chat-api',factory,workspaces,transfer});await server.start();
    const post=(value:unknown)=>fetch(`http://127.0.0.1:${server!.address().port}/api/workspace`,{method:'POST',headers:{authorization:'Bearer chat-api','content-type':'application/json'},body:JSON.stringify(value)});
    try{
      const request={action:'conversation',id:'chat-api-task',workspaceKind:'chat'};
      const first=await post(request);expect(first.status).toBe(200);const c=await first.json();expect(c).toMatchObject({id:request.id,workspaceKind:'chat',creationState:'ready',cwd:join(root,'chats',request.id)});
      expect(await (await post(request)).json()).toEqual(c);
      const grant=await (await post({action:'files',id:c.id})).json();expect(grant).toMatchObject({scope:c.id,inbox:'inbox'});
      expect((await post({action:'files',id:'unknown'})).status).toBe(409);
      expect(await (await post({action:'status',id:c.id})).json()).toMatchObject({state:'local'});
    }finally{await server.close();server=undefined;await transfer.close();rmSync(root,{recursive:true,force:true});}
  });

  it("routes Checkout status and legacy migration actions through the Host API",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-migration-api-"));const factory=new FakeFactory();const {workspaces:ws,conversation}=await workspaceConversation(root,"migration-api");
    const plan=vi.spyOn(ws,"migrationPlan").mockResolvedValue({required:true,dirty:true,remoteBound:true,legacyCwd:"/legacy",branch:"coffee/legacy",runState:"idle"});
    const migrate=vi.spyOn(ws,"migrateConversation").mockResolvedValue({...conversation,legacyCwd:"/legacy"});
    server=new HostServer({port:0,token:"migration",factory,workspaces:ws});await server.start();
    const post=(action:string)=>fetch(`http://127.0.0.1:${server!.address().port}/api/workspace`,{method:"POST",headers:{authorization:"Bearer migration","content-type":"application/json"},body:JSON.stringify({action,id:conversation.id})});
    try {
      const status=await post("status");expect(status.status).toBe(200);expect(await status.json()).toMatchObject({state:"synced",branch:conversation.branch});
      const preview=await post("migration_plan");expect(preview.status).toBe(200);expect(await preview.json()).toMatchObject({required:true,dirty:true});expect(plan).toHaveBeenCalledWith(conversation.id);
      const migrated=await post("migrate");expect(migrated.status).toBe(200);expect(await migrated.json()).toMatchObject({id:conversation.id,legacyCwd:"/legacy"});expect(migrate).toHaveBeenCalledWith(conversation.id);
    }finally{await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("correlates a rejected RPC prompt over WebSocket and accepts an explicit retry",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-host-rejection-"));
    const {workspaces,conversation}=await workspaceConversation(root,"rejection");
    const factory=new RpcPiSessionFactory({cliPath:resolve("test/fixtures/fake-pi-rpc.mjs"),sessionDir:join(root,"sessions"),cwd:conversation.cwd});
    server=new HostServer({port:0,host:"127.0.0.1",factory,workspaces});await server.start();
    try {
      const socket=await connect(server.address().port),frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      expect(await frames.next()).toMatchObject({type:"opened"});await frames.next();
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"rejected",text:"reject: no provider key"}));
      expect(await frames.next()).toMatchObject({type:"ack",operation:"prompt",requestId:"rejected"});
      expect(await frames.next()).toMatchObject({type:"error",code:"operation_failed",requestId:"rejected",message:"No API key found for the selected model."});
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"retry",text:"retry explicitly"}));
      expect(await frames.next()).toMatchObject({type:"ack",operation:"prompt",requestId:"retry"});
      expect(await frames.next()).toMatchObject({type:"event",event:{type:"agent_start"}});
      expect(await frames.next()).toMatchObject({type:"event",event:{assistantMessageEvent:{delta:"echo: retry explicitly"}}});
      await frames.next();expect(await frames.next()).toMatchObject({type:"event",event:{type:"agent_settled"}});
      socket.close();
    }finally{await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it.each(["steer","follow_up"] as const)("keeps the original RPC run active after a rejected %s command",async(mode)=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-host-queue-rejection-"));
    const {workspaces,conversation}=await workspaceConversation(root,"queue-rejection");
    const factory=new RpcPiSessionFactory({cliPath:resolve("test/fixtures/fake-pi-rpc.mjs"),sessionDir:join(root,"sessions"),cwd:conversation.cwd});
    server=new HostServer({port:0,host:"127.0.0.1",factory,workspaces});await server.start();
    try {
      const socket=await connect(server.address().port),frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      await frames.next();await frames.next();
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"original",text:"ask: Hold the run"}));
      expect(await frames.next()).toMatchObject({type:"ack",requestId:"original"});
      expect(await frames.next()).toMatchObject({type:"event",event:{type:"agent_start"}});await frames.next();
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"queued",mode,text:"/harness work"}));
      // Follow-up admission now requires a valid, durably stored payload.
      // A rejected extension command must produce an error without a false ACK.
      if(mode==="steer")expect(await frames.next()).toMatchObject({type:"ack",operation:mode,requestId:"queued"});
      expect(await frames.next()).toMatchObject({type:"error",code:"operation_failed",requestId:"queued",message:"Extension commands cannot be queued."});
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"parallel",text:"must not replace the active run"}));
      expect(await frames.next()).toMatchObject({type:"error",code:"busy",requestId:"parallel"});
      socket.send(encodeFrame({v:1,type:"abort",requestId:"stop"}));
      expect([await frames.next(),await frames.next()]).toEqual(expect.arrayContaining([
        expect.objectContaining({type:"ack",operation:"abort",requestId:"stop"}),
        expect.objectContaining({type:"event",event:expect.objectContaining({type:"agent_settled"})}),
      ]));
      socket.close();
    }finally{await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  });

  it("persists interruption after a real RPC process dies and reopens without replaying its run",async()=>{
    const root=mkdtempSync(join(tmpdir(),"coffee-host-crash-"));
    const {workspaces,conversation}=await workspaceConversation(root,"demo");
    const factory=new RpcPiSessionFactory({cliPath:resolve("test/fixtures/fake-pi-rpc.mjs"),sessionDir:join(root,"sessions"),cwd:conversation.cwd});
    server=new HostServer({port:0,host:"127.0.0.1",factory,workspaces});await server.start();
    try {
      const socket=await connect(server.address().port),frames=new FrameQueue(socket);
      socket.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      expect(await frames.next()).toMatchObject({type:"opened"});await frames.next();
      socket.send(encodeFrame({v:1,type:"prompt",requestId:"crash",text:"crash: after acceptance"}));
      expect(await frames.next()).toMatchObject({type:"ack"});
      expect(await frames.next()).toMatchObject({type:"event",event:{type:"agent_start"}});
      expect(await frames.next()).toMatchObject({type:"error",code:"pi_interrupted",fatal:true});
      await expect.poll(async()=> (await workspaces.list()).conversations.find(c=>c.id===conversation.id)?.runState).toBe("interrupted");
      expect((await new Workspaces(join(root,"demo-workspaces"),{ownerId:"vm-test"}).lookup(conversation.id))?.runState).toBe("interrupted");
      socket.close();await once(socket,"close");
      const reopened=await connect(server.address().port),next=new FrameQueue(reopened);
      reopened.send(encodeFrame({v:1,type:"open",sessionId:conversation.id}));
      expect(await next.next()).toMatchObject({type:"opened",state:{isStreaming:false}});
      expect(await next.next()).toMatchObject({type:"history"});
      reopened.send(encodeFrame({v:1,type:"prompt",requestId:"explicit",text:"retry explicitly"}));
      expect(await next.next()).toMatchObject({type:"ack",requestId:"explicit"});
      for(let i=0;i<4;i++)await next.next();
      await expect.poll(async()=> (await workspaces.lookup(conversation.id))?.runState).toBe("idle");
      reopened.close();
    }finally{await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
  },10_000);

});

it("Skill reload retains running/background sessions and restarts only a verified idle Agent",async()=>{
 const root=mkdtempSync(join(tmpdir(),"coffee-skill-reload-"));const factory=new FakeFactory();const ws=new Workspaces(join(root,'projects'),{chatRoot:join(root,'chats')});const task=await ws.createChatConversation();
 const pi=await factory.create({sessionId:task.id}) as FakePiSession;
 server=new HostServer({port:0,token:'skills',factory,workspaces:ws,skills:{home:join(root,'home')}});await server.start();
 const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/host`,{headers:{authorization:'Bearer skills'}});await once(socket,'open');const frames=new FrameQueue(socket);
 socket.send(encodeFrame({v:1,type:'open',sessionId:task.id}));await frames.next();
 const reload=()=>fetch(`http://127.0.0.1:${server!.address().port}/api/skills`,{method:'POST',headers:{authorization:'Bearer skills','content-type':'application/json'},body:JSON.stringify({action:'reload',engine:'pi',scope:'user',conversationId:task.id})});
 try{
  pi.background={known:true,active:1};expect((await reload()).status).toBe(409);expect(pi.stopped).toBe(false);
  pi.background={known:false,active:0};expect((await reload()).status).toBe(409);expect(pi.stopped).toBe(false);
  pi.background={known:true,active:0};pi.holdAfterDelta=true;socket.send(encodeFrame({v:1,type:'prompt',requestId:'skill-reload-hold',text:'hold'}));await waitFor(()=>pi.history.length>0);
  expect((await reload()).status).toBe(409);expect(pi.stopped).toBe(false);
  pi.finish('done');expect((await reload()).status).toBe(200);expect(pi.stopped).toBe(true);expect(await ws.lookup(task.id)).toBeDefined();expect(pi.history.length).toBeGreaterThan(0);
 }finally{socket.close();await server.close();server=undefined;rmSync(root,{recursive:true,force:true});}
});

it('exports display history via the Agent seam without replacing native recovery, including detached turns',async()=>{
 const {readFile}=await import('node:fs/promises');const root=mkdtempSync(join(tmpdir(),'coffee-history-export-'));
 try{
  const workspaces=new Workspaces(join(root,'registry'),{taskRoot:join(root,'coffee/coffeedev/projects')});await workspaces.createChatConversation('export-task');
  const factory=new FakeFactory();server=new HostServer({port:0,token:'history-export',factory,workspaces});await server.start();
  const socket=new WebSocket(`ws://127.0.0.1:${server.address().port}/host`,{headers:{authorization:'Bearer history-export'}});const frames=new FrameQueue(socket);await once(socket,'open');
  socket.send(encodeFrame({v:1,type:'open',sessionId:'export-task'}));
  let frame=await frames.next();while(frame.type!=='history')frame=await frames.next();
  const path=join(root,'coffee/coffeedev/projects/export-task/history/conversation.json');
  await expect.poll(async()=>JSON.parse(await readFile(path,'utf8')).entries).toEqual([]);
  socket.close();await once(socket,'close');
  await factory.sessions.get('export-task')!.prompt('export without a browser');
  await expect.poll(async()=>JSON.parse(await readFile(path,'utf8')).entries.length).toBe(2);
  const saved=JSON.parse(await readFile(path,'utf8'));expect(saved).toMatchObject({schemaVersion:1,role:'display-export-only',engine:'pi',conversationId:'export-task'});
  expect(saved.entries[1].text).toBe('echo: export without a browser');
  await server.close();server=undefined;
  expect(factory.sessions.get('export-task')!.history).toHaveLength(2);
 }finally{await server?.close();server=undefined;rmSync(root,{recursive:true,force:true});}
});

it('manages individual pending instructions over WS and preserves images, ordering and reconnect state',async()=>{
 const factory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory});await server.start();
 const socket=await connect(server.address().port),frames=new FrameQueue(socket);
 const next=async(type:string)=>{for(let i=0;i<30;i++){const frame=await frames.next();if(frame.type===type)return frame as any;}throw Error('Missing '+type);};
 socket.send(encodeFrame({v:1,type:'open'}));const opened=await next('opened');await next('history');
 const pi=factory.sessions.get(opened.sessionId)!;pi.holdAfterDelta=true;const prompt=vi.spyOn(pi,'prompt'),steer=vi.spyOn(pi,'steer');
 socket.send(encodeFrame({v:1,type:'prompt',requestId:'run',text:'working'}));await next('ack');await next('event');
 const images:ImageInput[]=[{type:'image',mimeType:'image/png',data:'aGVsbG8='}];
 socket.send(encodeFrame({v:1,type:'prompt',requestId:'q1',mode:'follow_up',text:'first',images}));await next('ack');let state=await next('queue_state');const first=state.items[0];
 socket.send(encodeFrame({v:1,type:'prompt',requestId:'q2',mode:'follow_up',text:'second'}));await next('ack');state=await next('queue_state');const second=state.items[1];
 expect(prompt.mock.calls).toHaveLength(1);expect(pi.queued).toEqual([]);
 socket.send(encodeFrame({v:1,type:'queue_action',requestId:'edit',id:first.id,revision:1,action:'edit',text:'edited first'}));state=await next('queue_state');await next('ack');
 expect(state.items[0]).toMatchObject({text:'edited first',revision:2,imageCount:1});
 socket.send(encodeFrame({v:1,type:'queue_action',requestId:'stale',id:first.id,revision:1,action:'cancel'}));expect(await next('error')).toMatchObject({requestId:'stale'});
 socket.send(encodeFrame({v:1,type:'queue_action',requestId:'cancel',id:second.id,revision:1,action:'cancel'}));await next('ack');
 const other=await connect(server.address().port),otherFrames=new FrameQueue(other);other.send(encodeFrame({v:1,type:'open'}));await otherFrames.next();await otherFrames.next();
 other.send(encodeFrame({v:1,type:'queue_action',requestId:'foreign',id:first.id,revision:2,action:'promote'}));
 let denied=await otherFrames.next();if(denied.type==='queue_state')denied=await otherFrames.next();expect(denied).toMatchObject({type:'error',requestId:'foreign'});other.close();
 socket.close();await once(socket,'close');
 const again=await connect(server.address().port),replay=new FrameQueue(again);again.send(encodeFrame({v:1,type:'open',sessionId:opened.sessionId}));
 let restored:any;for(let i=0;i<30;i++){const f=await replay.next();if(f.type==='queue_state'){restored=f;break;}}
 expect(restored.items).toMatchObject([{id:first.id,text:'edited first',revision:2}]);
 again.send(encodeFrame({v:1,type:'queue_action',requestId:'promote',id:first.id,revision:2,action:'promote'}));
 await expect.poll(()=>steer.mock.calls.length).toBe(1);expect(steer.mock.calls[0]).toEqual(['edited first',images]);
 pi.finish('working');await new Promise(r=>setTimeout(r,30));expect(prompt.mock.calls).toHaveLength(1);
 again.close();
});

it('rejects clear-context during native work and restores the source on binding commit failure',async()=>{
 const root=mkdtempSync(join(tmpdir(),'coffee-clear-guards-'));let host:HostServer|undefined;
 try{
  const workspaces=new Workspaces(join(root,'work'));const task=await workspaces.createChatConversation();
  const original=new FakePiSession();original.history.push({kind:'user',id:'old',text:'retained question'});
  let preparations=0,rollbacks=0,createCount=0,failCommit=false;
  const factory:PiSessionFactory={create:async()=>{createCount++;return original;},list:async()=>[],delete:async()=>false,prepareContextReset:async()=>{preparations++;return {session:new FakePiSession(),commit:async()=>{if(failCommit)throw new Error('fixture persistence failure');},rollback:async()=>{rollbacks++;}};}};
  host=new HostServer({port:0,token:'fixture',factory,workspaces});await host.start();
  const reset=()=>fetch(`http://127.0.0.1:${host!.address().port}/api/workspace`,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify({action:'clear_chat_context',id:task.id,expectedNativeId:task.id,operationId:'00000000-0000-0000-0000-000000000001'})});
  original.background={known:false,active:0};expect((await reset()).status).toBe(409);expect(preparations).toBe(0);
  original.externallyBusy=true;original.background={known:true,active:0};expect((await reset()).status).toBe(409);expect(preparations).toBe(0);
  original.externallyBusy=false;original.background={known:true,active:1};expect((await reset()).status).toBe(409);expect(preparations).toBe(0);
  original.background={known:true,active:0};failCommit=true;expect((await reset()).status).toBe(409);expect(preparations).toBe(1);expect(rollbacks).toBe(1);expect(createCount).toBe(2);
  expect((await workspaces.lookup(task.id))?.nativeBinding).toBeUndefined();expect(original.history).toContainEqual({kind:'user',id:'old',text:'retained question'});
 }finally{await host?.close();rmSync(root,{recursive:true,force:true});}
});

it('recovers accepted queued input after Host replacement without automatically sending it',async()=>{
 const root=mkdtempSync(join(tmpdir(),'coffee-host-queue-recovery-'));
 const workspaces=new Workspaces(join(root,'workspaces'),{ownerId:'queue-owner'});
 const task=await workspaces.createChatConversation();
 const firstFactory=new FakeFactory();let socket:WebSocket|undefined;
 try{
  server=new HostServer({port:0,host:'127.0.0.1',factory:firstFactory,workspaces});await server.start();
  socket=await connect(server.address().port);let frames=new FrameQueue(socket);
  const next=async(type:string)=>{for(;;){const frame=await frames.next();if(frame.type===type)return frame as any;}};
  socket.send(encodeFrame({v:1,type:'open',sessionId:task.id}));await next('opened');await next('history');
  firstFactory.sessions.get(task.id)!.holdAfterDelta=true;
  socket.send(encodeFrame({v:1,type:'prompt',requestId:'active-run',text:'working'}));await next('ack');await next('event');
  socket.send(encodeFrame({v:1,type:'prompt',requestId:'durable-input',mode:'follow_up',text:'recover this instruction',images:[{type:'image',mimeType:'image/png',data:'aGVsbG8='}]}));await next('ack');const saved=await next('queue_state');
  socket.close();await once(socket,'close');await server.close();
  const secondFactory=new FakeFactory();server=new HostServer({port:0,host:'127.0.0.1',factory:secondFactory,workspaces});await server.start();
  socket=await connect(server.address().port);frames=new FrameQueue(socket);
  socket.send(encodeFrame({v:1,type:'open',sessionId:task.id}));await next('opened');await next('history');const recovered=await next('queue_state');
  expect(recovered.items).toMatchObject([{id:saved.items[0].id,text:'recover this instruction',status:'failed',imageCount:1}]);
  expect(secondFactory.sessions.get(task.id)!.history).toEqual([]);
  socket.send(encodeFrame({v:1,type:'queue_action',requestId:'cancel-recovered',action:'cancel',id:recovered.items[0].id,revision:recovered.items[0].revision}));await next('ack');
 }finally{socket?.terminate();await server?.close();server=undefined;rmSync(root,{recursive:true,force:true});}
},15000);

it('lets paired Agents address one another without a browser grant or a second execution on retry',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-peer-'));
  const alice = new Workspaces(join(root,'alice')), bob = new Workspaces(join(root,'bob'));
  const left = await alice.createChatConversation('left','pi'), right = await bob.createChatConversation('right','codex');
  const source = new FakeFactory(), destination = new FakeFactory();
  Object.assign(destination,{capabilities:async()=>({followUp:true,stop:true})});
  source.stored.push({id:left.id,preview:'Source title'});
  destination.stored.push({id:right.id,preview:'Build release'});
  const host = new HostServer({port:0,token:'fixture',factory:source,workspaces:alice,
    collaborationScopes:'default,gitea-2',scopeForUser:user=>{
      if(user !== 'gitea-2') throw Error('Unexpected scope');
      return {workspaces:bob,factory:destination};
    }});
  let socket:WebSocket|undefined;
  await host.start();
  try {
    const a = host.peerEnvironment(undefined,left), b = host.peerEnvironment('gitea-2',right);
    expect(host.peerEnvironment('gitea-3',right)).toEqual({});
    const post = (env:Record<string,string>,body:object) => fetch(env.PI_COFFEE_PEER_URL,{method:'POST',
      headers:{authorization:'Bearer '+env.PI_COFFEE_PEER_TOKEN,'content-type':'application/json'},body:JSON.stringify(body)});
    const dir = await post(a,{action:'list',query:'release'});
    expect(await dir.json()).toMatchObject({conversations:[{id:'right',title:'Build release'}]});
    expect((await (await post(b,{action:'list'})).json()).conversations[0].id).toBe('left');
    expect((await post({...a,PI_COFFEE_PEER_TOKEN:'invalid'},{action:'list'})).status).toBe(403);
    expect((await post(a,{action:'list',scope:'gitea-3'})).status).toBe(400);
    expect((await post(a,{action:'context',target:'left'})).status).toBe(403);
    expect(source.sessions.size+destination.sessions.size).toBe(0);
    const cli = join(process.cwd(),'dist/src/host/peer-tool.js');
    const fromCli = await exec(process.execPath,[cli,JSON.stringify({action:'list',query:'Build'})],{env:{...process.env,...a}});
    expect(JSON.parse(fromCli.stdout).conversations[0].id).toBe('right');

    const mcpRequests = [
      {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}},
      {jsonrpc:'2.0',id:2,method:'tools/list'},
      {jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'peer_conversation',arguments:{action:'list',query:'Build'}}},
    ];
    const mcp = await new Promise<string>((resolve,reject)=>{
      const child = execFile(process.execPath,[cli,'--mcp'],{env:{...process.env,...a}},(error,stdout)=>{
        if (error) reject(error); else resolve(stdout);
      });
      child.stdin!.end(mcpRequests.map(row=>JSON.stringify(row)).join('\n')+'\n');
    });
    const replies = mcp.trim().split('\n').map(line=>JSON.parse(line));
    expect(replies[1].result.tools[0].name).toBe('peer_conversation');
    expect(JSON.parse(replies[2].result.content[0].text).conversations[0].id).toBe(right.id);

    expect((await post(a,{action:'start',target:'right',requestId:'idle'})).status).toBe(409);
    socket = new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer fixture'}});
    await once(socket,'open');
    const frames = new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open',sessionId:left.id}));
    while ((await frames.next()).type !== 'history') { /* wait for the opened source */ }
    const local = source.sessions.get(left.id)!;
    local.holdAfterDelta = true;
    socket.send(encodeFrame({v:1,type:'prompt',requestId:'local-user-turn',text:'Coordinate the build'}));
    await expect.poll(()=>local.history.length).toBe(1);
    await destination.create({sessionId:right.id});
    const target = destination.sessions.get(right.id)!;
    target.holdAfterDelta = true;
    Object.assign(target,{getHistoryBinding:()=>'fixture',getHistoryPage:async()=>({...await target.getHistory(),olderCursor:null})});
    const start = {action:'start',target:'right',text:'Build once',requestId:'build-1'};
    const first = await post(a,start);
    expect(first.status,await first.text()).toBe(200);
    await expect.poll(()=>target.history.length).toBe(1);
    expect((await post(a,start)).status).toBe(200);
    expect((await post(a,{...start,text:'Changed'})).status).toBe(409);
    expect((await post(a,{...start,requestId:'new-start'})).status).toBe(409);
    expect((await post(b,{action:'send',target:'left',requestId:'loop',text:'continue'})).status).toBe(409);
    target.history.push({kind:'tool',id:'private-tool',name:'fixture',args:{},result:'excluded'});
    const context = await (await post(a,{action:'context',target:'right'})).json();
    expect(context.entries).toEqual([{kind:'user',text:expect.stringContaining('Build once')}]);
    const send = {action:'send',target:'right',text:'Run follow-up',requestId:'follow-1'};
    expect((await post(a,send)).status).toBe(200);
    expect((await post(a,send)).status).toBe(200);
    expect(await (await post(a,{action:'delivery',target:'right',requestId:'follow-1'})).json()).toMatchObject({status:'queued'});
    expect(await (await post(a,{action:'stop',target:'right'})).json()).toEqual({stopped:true});
    await expect.poll(()=>target.history.filter(row=>row.kind==='user' && row.text.includes('Run follow-up')).length).toBe(1);
    local.finish('Coordinate the build');
    await expect.poll(async()=>(await post(a,{action:'stop',target:'right'})).status).toBe(409);
    await bob.setNativeBinding(right.id,{state:'bound',id:'old-native'});
    await bob.rebindCodexThread(right.id,'old-native','new-native');
    expect((await post(b,{action:'list'})).status).toBe(403);
    expect((await post(host.peerEnvironment('gitea-2',(await bob.lookup(right.id))!),{action:'list'})).status).toBe(200);
    await alice.archive(left.id,true);
    expect((await post(a,{action:'list'})).status).toBe(403);
  } finally {socket?.terminate();await host.close();await rm(root,{recursive:true,force:true});}
},20000);

it('fences direct Host HTTP and an already opened Host socket without acknowledging a prompt',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-host-gate-'));
  const maintenanceFile=join(root,'maintenance.json');
  const operator=new MaintenanceGate(maintenanceFile),now=Date.now();
  const operation={operationId:'roll-2',observedAt:now,deadline:now+60000,scope:'host' as const};
  operator.publish({...operation,phase:'ready',generation:1});
  const factory=new FakeFactory();
  server=new HostServer({port:0,host:'127.0.0.1',factory,token:'test',maintenanceFile});
  await server.start();
  const address='127.0.0.1:'+server.address().port,headers={authorization:'Bearer test'};
  const socket=new WebSocket('ws://'+address+'/host',{headers});
  try{
    await once(socket,'open');
    const queue=new FrameQueue(socket);
    socket.send(encodeFrame({v:1,type:'open'}));
    expect((await queue.next()).type).toBe('opened');
    expect((await queue.next()).type).toBe('history');
    operator.publish({...operation,phase:'stopping',generation:2});
    socket.send(encodeFrame({v:1,type:'prompt',text:'held',requestId:'r1'}));
    expect(await queue.next()).toMatchObject({type:'error',code:'host_maintenance',requestId:'r1'});
    const write=await fetch('http://'+address+'/api/workspace',{method:'POST',headers,body:'{}'});
    expect(write.status).toBe(503);
    expect(await write.json()).toMatchObject({error:'host_maintenance'});
    expect((await fetch('http://'+address+'/healthz')).status).toBe(200);
    expect([...factory.sessions.values()].map(session=>session.history)).toEqual([[]]);
  }finally{
    socket.terminate();
    await server.close();server=undefined;
    await rm(root,{recursive:true,force:true});
  }
});

it('reconciles a detached approval by its original operation without sending the answer again',async()=>{
  const factory=new FakeFactory();
  server=new HostServer({port:0,host:'127.0.0.1',factory,token:'test'});
  await server.start();
  const address='127.0.0.1:'+server.address().port,headers={authorization:'Bearer test'};
  const socket=new WebSocket('ws://'+address+'/host',{headers});
  await once(socket,'open');
  const queue=new FrameQueue(socket);
  socket.send(encodeFrame({v:1,type:'open'}));
  const opened=await queue.next();
  if(opened.type!=='opened')throw Error('Session unavailable');
  await queue.next();
  const pi=factory.sessions.get(opened.sessionId)!;
  pi.holdAfterDelta=true;
  socket.send(encodeFrame({v:1,type:'prompt',requestId:'start',text:'synthetic approval'}));
  for(let n=0;n<3;n++)await queue.next();
  pi.askUser('confirm-1');
  const question=await queue.next();
  if(question.type!=='event')throw Error('Missing question');
  socket.send(encodeFrame({v:1,type:'ui_response',requestId:'reply-1',id:'confirm-1',
    controlEpoch:question.controlEpoch,dialogCursor:question.cursor,confirmed:true}));
  await waitFor(()=>pi.uiAnswers.length===1);
  socket.close();await once(socket,'close');
  const get=(id:string,requestId:string)=>fetch('http://'+address+'/api/conversations/'+id+
    '/control-receipt?requestId='+requestId,{headers}).then(r=>r.json());
  for(let i=0;i<2;i++){
    const receipt=await get(opened.sessionId,'reply-1');
    expect(receipt).toMatchObject({conversationId:opened.sessionId,requestId:'reply-1',
      operation:'ui_response',state:'confirmed',controlEpoch:question.controlEpoch,dialogCursor:question.cursor});
    expect(receipt).not.toHaveProperty('answer');
  }
  expect(await get('another-task','reply-1')).toMatchObject({state:'unknown'});
  expect(await get(opened.sessionId,'another-reply')).toMatchObject({state:'unknown'});
  expect(pi.uiAnswers).toEqual([{id:'confirm-1',confirmed:true}]);
});
