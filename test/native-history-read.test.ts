import { mkdtemp, mkdir, readFile, writeFile, rm, stat, utimes, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcPiSessionFactory } from "../src/host/pi-adapter.js";
import { CodexSessionFactory } from "../src/host/codex-adapter.js";
import { readClaudeHistory } from "../src/host/native/claude.js";
import { NativeAgentFactory } from "../src/host/native/factory.js";
import { sourceHash, unknownHistory } from "../src/host/native/history-source.js";
import type { AgentSessionFactory } from "../src/host/agent-adapter.js";
import { Workspaces } from "../src/host/workspaces.js";
import { HostServer } from "../src/host/server.js";
import { WebServer } from "../src/web/server.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function root() { const value = await mkdtemp(join(tmpdir(), "coffee-readonly-native-")); roots.push(value); return value; }
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const at = "2026-10-03T00:00:00.000Z";
const piRows = (id: string) => [
  { type: "session", version: 3, id, timestamp: at, cwd: "/synthetic" },
  { type: "message", id: "user-1", parentId: null, timestamp: at, message: { role: "user", content: [{ type: "text", text: "question" }] } },
  { type: "message", id: "assistant-1", parentId: "user-1", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "answer-a" }] } },
];

describe("native source audits without runtime ownership", () => {
  it('restores native generated images from canonical Extension records without app-server or base64 delivery',async()=>{
    const home=await root(),cwd=join(home,'work'),id='11111111-2222-4333-8444-555555555555',directory=join(home,'sessions','2026','11','09');await mkdir(directory,{recursive:true});
    const image=join(home,'generated_images',id,'exec-picture.png');
    await writeFile(join(directory,`rollout-2026-11-09T00-00-00-${id}.jsonl`),jsonl([
      {type:'session_meta',payload:{id,cwd}},
      {type:'event_msg',timestamp:at,payload:{type:'item_completed',thread_id:id,turn_id:'image-turn',item:{type:'Extension',id:'image-result',kind:'image_gen.generation',status:'completed',savedPath:image,result:'PRIVATE_BASE64_BODY',failure:null}}},
    ]));
    const factory=new CodexSessionFactory({cwd,codexHome:home,cliPath:'/no-runtime-allowed'});
    const read=await factory.readHistory(id);expect(read.sourceFreshness).toBe('current');expect(factory.serverRunning).toBe(false);
    expect(read.history.entries).toEqual([expect.objectContaining({id:'image-result',kind:'assistant',text:expect.stringContaining(image)})]);expect(JSON.stringify(read)).not.toContain('PRIVATE_BASE64_BODY');
  });
  it("reads Pi with no executable or runtime hooks, detects same-size edits and deletion, and keeps binding stable across restart", async () => {
    const sessionDir = await root(), id = "pi-read-only", path = join(sessionDir, `2026-10-03_${id}.jsonl`);
    const initial = jsonl(piRows(id)); await writeFile(path, initial);
    const instructions = vi.fn(() => { throw new Error("must not request instructions"); });
    const factory = new RpcPiSessionFactory({ sessionDir, cliPath: "/no-runtime-allowed", instructions });
    const first = await factory.readHistory(id), originalStat = await stat(path);
    expect(first).toMatchObject({ sourceFreshness: "current", sourceGeneration: sourceHash(initial), history: { entries: [{ id: "user-1" }, { id: "assistant-1", text: "answer-a" }] } });
    expect(instructions).not.toHaveBeenCalled();
    expect((await new RpcPiSessionFactory({ sessionDir }).readHistory(id)).binding).toBe(first.binding);
    await writeFile(path, initial.replace("answer-a", "answer-b")); await utimes(path, originalStat.atime, originalStat.mtime);
    const edited = await factory.readHistory(id);
    expect(edited.sourceFreshness).toBe("current"); expect(edited.sourceGeneration).not.toBe(first.sourceGeneration); expect(edited.binding).toBe(first.binding);
    expect(edited.history.entries.at(-1)).toMatchObject({ id: "assistant-1", text: "answer-b" });
    await rm(path); expect((await factory.readHistory(id)).sourceFreshness).toBe("unknown");
  });

  it("keeps ordinary Pi append in its epoch but changes binding on a native branch", async () => {
    const sessionDir = await root(), id = "pi-branch", path = join(sessionDir, `2026-10-03_${id}.jsonl`), rows = piRows(id);
    await writeFile(path, jsonl(rows)); const factory = new RpcPiSessionFactory({ sessionDir }), first = await factory.readHistory(id);
    rows.push({ type: "message", id: "user-2", parentId: "assistant-1", timestamp: at, message: { role: "user", content: [{ type: "text", text: "continue" }] } });
    await writeFile(path, jsonl(rows)); expect((await factory.readHistory(id)).binding).toBe(first.binding);
    rows.push({ type: "message", id: "branch-answer", parentId: "user-1", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "new branch" }] } });
    await writeFile(path, jsonl(rows)); const branched = await factory.readHistory(id);
    expect(branched.sourceFreshness).toBe("current"); expect(branched.binding).not.toBe(first.binding);
    expect(branched.history.entries.map(entry => entry.id)).toEqual(["user-1", "branch-answer"]);
    await writeFile(path, jsonl(rows) + '{"type":'); expect((await factory.readHistory(id)).sourceFreshness).toBe("unknown");
  });

  it("preserves full Pi tool output, diff and arguments for separately bounded content reads", async () => {
    const sessionDir = await root(), id = "pi-tool", path = join(sessionDir, `2026-10-03_${id}.jsonl`);
    const output = "x".repeat(45_000), diff = "d".repeat(22_000), argument = "a".repeat(12_000);
    await writeFile(path, jsonl([
      piRows(id)[0],
      { type: "message", id: "call-message", parentId: null, timestamp: at, message: { role: "assistant", content: [{ type: "toolCall", id: "tool-call", name: "edit", arguments: { content: argument } }] } },
      { type: "message", id: "result-message", parentId: "call-message", timestamp: at, message: { role: "toolResult", toolCallId: "tool-call", content: [{ type: "text", text: output }], details: { diff } } },
    ]));
    const result = await new RpcPiSessionFactory({ sessionDir }).readHistory(id);
    expect(result.sourceFreshness).toBe("current");
    expect(result.history.entries).toEqual([{ kind: "tool", id: "tool-call", at, name: "edit", args: { content: argument }, result: output, diff, isError: false }]);
  });

  it("reads Claude's own file and merges split assistant blocks using the live native message ID", async () => {
    const home = await root(), cwd = "/synthetic/work", id = "claude-native", directory = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(directory, { recursive: true }); const path = join(directory, `${id}.jsonl`);
    const rows = [
      { type: "user", uuid: "u-1", sessionId: id, message: { content: "hello" } },
      { type: "assistant", uuid: "a-part1", sessionId: id, message: { id: "msg-native", content: [{ type: "text", text: "part-a" }, { type: "tool_use", id: "call-native", name: "Read", input: { file: "one" } }] } },
      { type: "assistant", uuid: "a-part2", sessionId: id, message: { id: "msg-native", content: [{ type: "text", text: "part-b" }] } },
      { type: "user", uuid: "u-tool", sessionId: id, message: { content: [{ type: "tool_result", tool_use_id: "call-native", content: "result-a" }] } },
    ];
    const command = { command: "/no-runtime-allowed", env: { CLAUDE_CONFIG_DIR: home } };
    await writeFile(path, jsonl(rows)); const initial = await readClaudeHistory(command, cwd, id);
    expect(initial.sourceFreshness).toBe("current"); expect(initial.history.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "msg-native", text: "part-a\npart-b" }), expect.objectContaining({ id: "call-native", result: "result-a" }),
    ]));
    await writeFile(path, jsonl(rows).replace("result-a", "result-b")); const edited = await readClaudeHistory(command, cwd, id);
    expect(edited.sourceGeneration).not.toBe(initial.sourceGeneration); expect(edited.binding).toBe(initial.binding);
    await writeFile(path, jsonl(rows).replaceAll(id, "wrong-session")); expect((await readClaudeHistory(command, cwd, id)).sourceFreshness).toBe("unknown");
    await rm(path); expect((await readClaudeHistory(command, cwd, id)).sourceFreshness).toBe("unknown");
  });

  it("distinguishes Codex environment context from actual input when auditing a Work turn", async () => {
    const home = await root(), cwd = join(home, "work"), id = "11111111-2222-4333-8444-555555555555";
    const directory = join(home, "sessions");
    await mkdir(directory);
    const path = join(directory, `rollout-work-${id}.jsonl`);
    const factory = new CodexSessionFactory({ cwd, codexHome: home, cliPath: "/no-runtime-allowed" });
    const context = `<environment_context>\n<cwd>${cwd}</cwd>\n</environment_context>`;
    const message = (text: string, kind: string) => ({
      type: "response_item", payload: {
        type: "message", role: "user", content: [{ type: "input_text", text }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1", content_item_kinds: [kind] },
      },
    });
    const rows = [
      { type: "session_meta", payload: { id, cwd } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
      message(context, "environments.environment_context"),
      { type: "turn_context", payload: { turn_id: "turn-1", cwd } },
      message("hello", "user.text"),
      { type: "event_msg", payload: { type: "item_completed", thread_id: id, turn_id: "turn-1",
        item: { type: "UserMessage", id: "input", content: [{ type: "Text", text: "hello" }] } } },
      { type: "event_msg", payload: { type: "item_completed", thread_id: id, turn_id: "turn-1",
        item: { type: "AgentMessage", id: "reply", content: [{ type: "Text", text: "answer" }] } } },
    ];
    await writeFile(path, jsonl(rows));
    const read = await factory.readHistory(id);
    expect(read.sourceFreshness).toBe("current");
    expect(read.history.entries.map(({ id, text }) => [id, text])).toEqual([["input", "hello"], ["reply", "answer"]]);
    // Identical markup from a user cannot be discarded. Ambiguous records
    // must still block an assertion of complete native history.
    const mismatched = message(context, "environments.environment_context");
    mismatched.payload.internal_chat_message_metadata_passthrough.turn_id = "other-turn";
    const mixed = message(context, "environments.environment_context");
    mixed.payload.content.push({ type: "input_text", text: "unmatched user text" });
    for (const replacement of [message(context, "user.text"), mismatched, mixed]) {
      await writeFile(path, jsonl(rows.with(2, replacement)));
      expect((await factory.readHistory(id)).sourceFreshness).toBe("unknown");
    }
    await writeFile(path, jsonl(rows.slice(0, 4)));
    expect((await factory.readHistory(id)).sourceFreshness).toBe("unknown");
    expect(factory.serverRunning).toBe(false);
  });

  it("reads canonical Codex rollout IDs without starting app-server and detects complete-source edits", async () => {
    const home = await root(), cwd = join(home, "work"), id = "11111111-2222-4333-8444-555555555555", directory = join(home, "sessions", "2026", "10", "03");
    await mkdir(directory, { recursive: true }); const path = join(directory, `rollout-2026-10-03T00-00-00-${id}.jsonl`);
    const rows = [
      { type: "session_meta", payload: { id, cwd } },
      { type: "event_msg", timestamp: at, payload: { type: "item_completed", thread_id: id, turn_id: "turn-1", item: { type: "UserMessage", id: "user-native", content: [{ type: "text", text: "hello" }] } } },
      { type: "event_msg", timestamp: at, payload: { type: "item_completed", thread_id: id, turn_id: "turn-1", item: { type: "AgentMessage", id: "assistant-native", content: [{ type: "Text", text: "answer-a" }] } } },
      { type: "event_msg", timestamp: at, payload: { type: "item_completed", thread_id: id, turn_id: "turn-1", item: { type: "CommandExecution", id: "tool-native", command: ["cat", "note.txt"], aggregated_output: "output-a", exit_code: 0, status: "completed" } } },
    ];
    await writeFile(path, jsonl(rows)); const factory = new CodexSessionFactory({ cwd, codexHome: home, cliPath: "/no-runtime-allowed" });
    const initial = await factory.readHistory(id);
    expect(initial.sourceFreshness).toBe("current"); expect(factory.serverRunning).toBe(false);
    expect(initial.history.entries.map(entry => entry.id)).toEqual(["user-native", "assistant-native", "tool-native"]);
    await writeFile(path, jsonl(rows).replace("answer-a", "answer-b")); const edited = await factory.readHistory(id);
    expect(edited.sourceFreshness).toBe("current"); expect(edited.sourceGeneration).not.toBe(initial.sourceGeneration); expect(edited.binding).toBe(initial.binding);
    const beforeDelete = await stat(path);
    const withoutAssistant = rows.map((row, index) => index === 2 ? " ".repeat(JSON.stringify(row).length) : JSON.stringify(row)).join("\n") + "\n";
    expect(Buffer.byteLength(withoutAssistant)).toBe(Buffer.byteLength(jsonl(rows)));
    await writeFile(path, withoutAssistant); await utimes(path, beforeDelete.atime, beforeDelete.mtime);
    const deleted = await factory.readHistory(id);
    expect(deleted.sourceFreshness).toBe("current"); expect(deleted.sourceGeneration).not.toBe(initial.sourceGeneration);
    expect(deleted.history.entries.map(entry => entry.id)).toEqual(["user-native", "tool-native"]);
    const otherUser = new CodexSessionFactory({ cwd: join(home, "other-user"), codexHome: home }); expect((await otherUser.readHistory(id)).sourceFreshness).toBe("unknown");
    await writeFile(path, jsonl([rows[0], { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "legacy without durable live ID" }] } }]));
    expect((await factory.readHistory(id)).sourceFreshness).toBe("unknown");
    await rm(path); expect((await factory.readHistory(id)).sourceFreshness).toBe("unknown");
  });

  it("composes takeover history read-only, retaining the segment and never touching runtime or workspace setup", async () => {
    const directory = await root(); await mkdir(join(directory, "takeover"));
    await writeFile(join(directory, "takeover", "switch-id-history.json"), JSON.stringify({ entries: [{ kind: "user", id: "old-user", text: "old question" }], leafId: "old-user" }));
    const task = { id: "task", engine: "pi", cwd: "/missing-workspace", taskRoot: directory, nativeBinding: { state: "bound", id: "native-new" }, takeoverSegments: [{ id: "switch-id", from: "codex", to: "pi", at }] };
    const forbidden = vi.fn(() => { throw new Error("Read route reached execution path"); });
    const nativeRead = vi.fn(async () => ({ ...unknownHistory("pi:native-new"), history: { entries: [{ kind: "assistant" as const, id: "answer", text: "ready\n[TAKEOVER_READY]" }], leafId: "answer" }, sourceFreshness: "current" as const, sourceGeneration: "generation" }));
    const pi = { readHistory: nativeRead, create: forbidden, list: forbidden, delete: forbidden } as AgentSessionFactory;
    const workspaces = { lookup: async () => task, file: forbidden, dataRoot: forbidden, setNativeBinding: forbidden } as unknown as Workspaces;
    const factory = new NativeAgentFactory({ pi, workspaces });
    const history = await factory.readHistory("task");
    expect(history.sourceFreshness).toBe("current"); expect(history.binding).toBe("pi:native-new:switch-id"); expect(nativeRead).toHaveBeenCalledWith("native-new");
    expect(history.history.entries).toEqual(expect.arrayContaining([expect.objectContaining({ id: "switch-id:old-user" }), expect.objectContaining({ id: "answer", text: "ready" })]));
    expect(forbidden).not.toHaveBeenCalled();
    const saved = await readFile(join(directory, "takeover", "switch-id-history.json"), "utf8"); expect(saved).toContain("old question");
  });

  it("rejects an audit when its native binding changes before the result can be published", async () => {
    const task = { engine: "pi", cwd: "/synthetic", nativeBinding: { state: "bound", id: "old" }, takeoverSegments: [{ id: "switch", from: "codex", to: "pi", at }] };
    const pi = { readHistory: async () => { task.nativeBinding.id = "new"; return { ...unknownHistory("pi:old"), sourceFreshness: "current" as const }; } } as AgentSessionFactory;
    const factory = new NativeAgentFactory({ pi, workspaces: { lookup: async () => task } as unknown as Workspaces });
    expect((await factory.readHistory("task")).sourceFreshness).toBe("unknown");
  });
});

it.each(['rebound','deleted'])('rechecks a %s workspace binding record rather than the captured object',async change=>{
 let current:any={engine:'pi',cwd:'/synthetic',nativeBinding:{state:'bound',id:'old'}};
 const pi={readHistory:async()=>{current=change==='deleted'?undefined:{...current,nativeBinding:{state:'bound',id:'new'}};return {...unknownHistory('pi:old'),sourceFreshness:'current' as const};}} as AgentSessionFactory;
 const factory=new NativeAgentFactory({pi,workspaces:{lookup:async()=>structuredClone(current)} as unknown as Workspaces});
 expect((await factory.readHistory('task')).sourceFreshness).toBe('unknown');
});

it.each(['cursor','grok'] as const)('does not start %s merely to audit passive browser history',async engine=>{
 const forbidden=vi.fn(()=>{throw new Error('Passive read cannot start a CLI');});
 const pi={create:forbidden,list:forbidden,delete:forbidden} as unknown as AgentSessionFactory;
 const workspaces={lookup:async()=>({engine,cwd:'/synthetic',nativeBinding:{state:'bound',id:'cursor-native'}}),file:forbidden,dataRoot:forbidden} as unknown as Workspaces;
 const factory=new NativeAgentFactory({pi,workspaces,cursor:{command:'/no-executable-allowed'}});
 expect(await factory.readHistory('task')).toMatchObject({sourceFreshness:'unknown',binding:`${engine}:cursor-native:original`});
 expect(await factory.readRunEvidence('task','missing-run')).toMatchObject({supported:false,freshness:'unknown',state:'uncertain',capabilities:{restartRecovery:'unknown',passiveHistory:'unknown',detachedWriters:'unknown'}});expect(forbidden).not.toHaveBeenCalled();
});

it('reads and lists a restored Pi task under its public task ID while retaining a different native identity',async()=>{
 const directory=await root(),sessionDir=join(directory,'sessions');await mkdir(sessionDir);const workspaces=new Workspaces(join(directory,'projects')),task=await workspaces.createChatConversation('coffee-task','pi'),nativeId='original-native-history';await workspaces.setNativeBinding(task.id,{state:'bound',id:nativeId});
 const rows=piRows(nativeId);rows[0]={...rows[0],cwd:task.cwd};await writeFile(join(sessionDir,'2026-10-03_'+nativeId+'.jsonl'),jsonl(rows));const pi=new RpcPiSessionFactory({sessionDir,cliPath:'/no-runtime-allowed'}),factory=new NativeAgentFactory({pi,workspaces});
 expect(await factory.readHistory(task.id)).toMatchObject({sourceFreshness:'current',history:{entries:[{id:'user-1'},{id:'assistant-1',text:'answer-a'}]}});
 expect((await factory.list()).map(item=>item.id)).toEqual([task.id]);
});
it('refuses to replace restored Pi history with a new empty native session when its file is missing',async()=>{
 const sessionDir=await root(),task={id:'coffee-task',engine:'pi',cwd:sessionDir,nativeBinding:{state:'bound',id:'original-native-history'},recoveryReceipt:{operationId:'restored-task',digest:'a'.repeat(64)}};
 const pi=new RpcPiSessionFactory({sessionDir,cliPath:'/no-runtime-allowed'}),factory=new NativeAgentFactory({pi,workspaces:{lookup:async()=>task} as unknown as Workspaces});
 await expect(factory.create({sessionId:task.id})).rejects.toThrow('Native Pi history is missing; restore its original store before reopening this task');
});

it('deletes only the restored Pi native history selected by its durable binding',async()=>{
 const directory=await root(),sessionDir=join(directory,'sessions');await mkdir(sessionDir);const workspaces=new Workspaces(join(directory,'projects')),task=await workspaces.createChatConversation('coffee-task','pi'),neighbor=await workspaces.createChatConversation('other-task','pi'),nativeId='original-native-history';await workspaces.setNativeBinding(task.id,{state:'bound',id:nativeId});await workspaces.setNativeBinding(neighbor.id,{state:'bound',id:task.id});
 const selected=join(sessionDir,'2026-10-03_'+nativeId+'.jsonl'),other=join(sessionDir,'2026-10-03_'+task.id+'.jsonl');const rows=piRows(nativeId);rows[0]={...rows[0],cwd:task.cwd};await writeFile(selected,jsonl(rows));const otherRows=piRows(task.id);otherRows[0]={...otherRows[0],cwd:neighbor.cwd};const otherBytes=jsonl(otherRows);await writeFile(other,otherBytes);
 const factory=new NativeAgentFactory({pi:new RpcPiSessionFactory({sessionDir,cliPath:'/no-runtime-allowed'}),workspaces});expect(await factory.delete(task.id)).toBe(true);expect(await stat(selected).then(()=>true,()=>false)).toBe(false);expect(await readFile(other,'utf8')).toBe(otherBytes);
});

it.each(['pi','codex'] as const)('pages the same %s native history across restart and temporary source loss',async engine=>{
  const directory=await root();
  const workspaces=new Workspaces(join(directory,'projects'));
  const task=await workspaces.createChatConversation('history-check',engine);
  const id='11111111-2222-4333-8444-555555555555';
  await workspaces.setNativeBinding(task.id,{state:'bound',id});
  const sessionDir=join(directory,'pi-sessions'),codexHome=join(directory,'codex-home');
  const rollout=join(codexHome,'sessions','2026','10','03');
  await mkdir(sessionDir);
  await mkdir(rollout,{recursive:true});
  const attempts=join(directory,'native-launches');
  await writeFile(attempts,'');
  const executable=join(directory,'unexpected-native');
  await writeFile(executable,`#!/usr/bin/env node
    require('node:fs').appendFileSync(${JSON.stringify(attempts)}, 'unexpected launch\\n');
    process.exitCode=1;
  `,{mode:0o700});
  const source=engine==='pi'?join(sessionDir,`2026-10-03_${id}.jsonl`):join(rollout,`rollout-2026-10-03T00-00-00-${id}.jsonl`);
  const expected=Array.from({length:84},(_,n)=>({
    id:'message-'+n,kind:n%2===0?'user':'assistant',
    text:`marker-${n} `+(n===83?'多页正文🌱 '.repeat(4100):'paragraph '.repeat(45)),
  }));
  const rows=engine==='pi'?
    [{type:'session',version:3,id,timestamp:at,cwd:task.cwd},...expected.map((item,n)=>({
      type:'message',id:item.id,parentId:expected[n-1]?.id??null,timestamp:at,
      message:{role:item.kind,content:[{type:'text',text:item.text}]},
    }))]:
    [{type:'session_meta',payload:{id,cwd:task.cwd}},...expected.map((item,n)=>({
      type:'event_msg',timestamp:at,payload:{type:'item_completed',thread_id:id,turn_id:`turn-${Math.floor(n/2)}`,
        item:{type:item.kind==='user'?'UserMessage':'AgentMessage',id:item.id,
          content:[{type:item.kind==='user'?'text':'Text',text:item.text}]}
      },
    }))];
  await writeFile(source,jsonl(rows));
  let host:HostServer|undefined,web:WebServer|undefined;
  async function stop(){
    await web?.close();
    await host?.close();
    web=undefined;
    host=undefined;
  }
  async function start(agentIds?:readonly ('pi'|'codex')[]){
    const store=new Workspaces(workspaces.root);
    const pi=new RpcPiSessionFactory({sessionDir,cliPath:executable});
    const factory=new NativeAgentFactory({workspaces:store,agentIds,pi,codex:{command:executable,env:{CODEX_HOME:codexHome}}});
    host=new HostServer({port:0,token:'fixture',workspaces:store,factory});
    await host.start();
    web=new WebServer({port:0,hostUrl:`ws://127.0.0.1:${host.address().port}/host`,
      hostToken:'fixture',allowUnauthenticated:true,defaultUser:'fixture'});
    await web.start();
    return factory;
  }
  async function read(path:string,args:Record<string,string>={}){
    const response=await fetch(`http://127.0.0.1:${web!.address().port}/api/conversations/${task.id}/${path}?${new URLSearchParams(args)}`);
    expect(response.status,path).toBe(200);
    return response.json();
  }
  async function walk(){
    const latest=await read('page');
    expect(latest.olderCursor).toBeTruthy();
    const entries=[...latest.entries];
    let cursor=latest.olderCursor,count=1;
    while(cursor){
      expect(++count).toBeLessThan(12);
      const page=await read('page',{cursor});
      expect(page.bindingEpoch).toBe(latest.bindingEpoch);
      entries.unshift(...page.entries);
      cursor=page.olderCursor;
    }
    const last=entries.at(-1);
    expect(last.contentTruncated).toBe(true);
    let offset=0,text='';
    while(offset<expected.at(-1)!.text.length){
      const part=await read('content',{bindingEpoch:latest.bindingEpoch,entityId:last.id,
        entityRevision:last.entityRevision,offset:String(offset)});
      expect(part.nextOffset).toBeGreaterThan(offset);
      text+=part.text;
      offset=part.nextOffset;
    }
    expect([...entries.slice(0,-1).map(({id,kind,text})=>({id,kind,text})),{id:last.id,kind:last.kind,text}])
      .toEqual(expected);
    return latest.bindingEpoch;
  }
  try{
    const factory=await start();
    expect((await factory.readHistory(task.id)).history.entries.map(({id,kind,text}:any)=>({id,kind,text}))).toEqual(expected);
    await expect.poll(async()=>(await read('page')).sourceFreshness).toBe('current');
    const epoch=await walk();
    await stop();
    const excluded=await start(engine==='pi'?['codex']:['pi']);
    await expect(excluded.create({sessionId:task.id})).rejects.toThrow('Agent plugin disabled or unavailable');
    expect((await excluded.readHistory(task.id)).sourceFreshness).toBe('unknown');
    await expect.poll(async()=>(await read('meta')).sourceFreshness).toBe('unknown');
    expect(await walk()).toBe(epoch);
    await stop();
    await rename(source,source+'.parked');
    const reopened=await start();
    expect((await reopened.readHistory(task.id)).sourceFreshness).toBe('unknown');
    await expect.poll(async()=>(await read('meta')).sourceFreshness).toBe('unknown');
    expect(await walk()).toBe(epoch);
    await rename(source+'.parked',source);
    await expect.poll(async()=>(await read('page')).sourceFreshness).toBe('current');
    expect(await walk()).toBe(epoch);
    expect(await readFile(attempts,'utf8')).toBe('');
  }finally{await stop();}
},45000);
