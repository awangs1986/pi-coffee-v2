import { compactionNotice } from "../public/context-status.js";
import {HostSessionRegistry} from '../src/host/session.js';
import { HostServer } from '../src/host/server.js';
import { WebSocket } from 'ws';
import { once } from 'node:events';
import { existsSync, mkdirSync, chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexSessionFactory, projectTurns } from "../src/host/codex-adapter.js";
import type { PiSession } from "../src/host/pi-adapter.js";
import { DeliveryCancelledError } from "../src/host/agent-adapter.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));

interface Bench {
  root: string;
  cwd: string;
  codexHome: string;
  cliPath: string;
  factories: CodexSessionFactory[];
  factory(overrides?: { approvalPolicy?: "never" | "on-request"; cwd?: string; mappingFile?: string; model?: string; reasoningEffort?: string }): CodexSessionFactory;
}

function bench(): Bench {
  const root = mkdtempSync(join(tmpdir(), "pi-coffee-codex-"));
  const cliPath = join(root, "codex");
  writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  chmodSync(cliPath, 0o755);
  const cwd = join(root, "work", "alice");
  const codexHome = join(root, "codex-home");
  const factories: CodexSessionFactory[] = [];
  return {
    root, cwd, codexHome, cliPath, factories,
    factory(overrides = {}) {
      const factory = new CodexSessionFactory({ cwd: overrides.cwd ?? cwd, cliPath, codexHome, approvalPolicy: overrides.approvalPolicy ?? "never", mappingFile: overrides.mappingFile, model: overrides.model, reasoningEffort: overrides.reasoningEffort });
      factories.push(factory);
      return factory;
    },
  };
}

type Event = { type: string } & Record<string, unknown>;

function recorder(session: PiSession) {
  const events: Event[] = [];
  const waiters: Array<{ predicate: (event: Event) => boolean; resolve: (event: Event) => void }> = [];
  session.onEvent((raw) => {
    const event = raw as Event;
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  });
  return {
    events,
    until(predicate: (event: Event) => boolean, timeoutMs = 5000): Promise<Event> {
      const hit = events.find(predicate);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting; saw ${events.map((event) => event.type).join(",")}`)), timeoutMs);
        waiters.push({ predicate, resolve: (event) => { clearTimeout(timer); resolve(event); } });
      });
    },
  };
}

const settled = (event: Event) => event.type === "agent_settled";
const text = (events: Event[]) => events
  .filter((event) => event.type === "message_update")
  .map((event) => (event.assistantMessageEvent as { delta: string }).delta)
  .join("");

describe("Codex app-server adapter", () => {
  const benches: Bench[] = [];
  const setup = () => { const b = bench(); benches.push(b); return b; };
  it('records the native turn response after reconnect, before any start notification',async()=>{
    const b=setup(),factory=b.factory(),headers={authorization:'Bearer receipt-fixture'};
    const options={port:0,token:'receipt-fixture',factory,conversationIndexRoot:join(b.root,'index')};
    let host=new HostServer(options);
    await host.start();
    const address=()=> '127.0.0.1:'+host.address().port;
    const sockets:WebSocket[]=[];
    const check=<T>(read:()=>T)=>expect.poll(read,{timeout:3000});
    const setupTimeout=Math.min(15000,Math.max(3000,Number(process.env.PI_COFFEE_TEST_TIMEOUT_MS)||3000));
    const attach=async()=>{
      const ws=new WebSocket('ws://'+address()+'/host',{headers}),frames:any[]=[];
      sockets.push(ws);
      ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
      await once(ws,'open');
      ws.send(JSON.stringify({v:1,type:'open',sessionId:'receipt-task',nativeProtocol:1}));
      // Process launch and history hydration precede the receipt assertion.
      // The acceptance gate and command reads below retain their 3s budget.
      await expect.poll(()=>frames.find(f=>f.type==='history'||f.type==='error'),{
        timeout:setupTimeout,
      }).toMatchObject({type:'history'});
      return {ws,frames};
    };
    const read=async()=>{
      const response=await fetch('http://'+address()+'/api/conversations/receipt-task/commands?requestId=receipt-request',{headers});
      expect(response.status).toBe(200);
      return (await response.json()).commands[0];
    };
    try {
      const first=await attach();
      // The first completed turn establishes the native history used by a reconnect.
      first.ws.send(JSON.stringify({v:1,type:'prompt',requestId:'receipt-seed',text:'seed native history'}));
      // The first prompt also starts the SQLite workers. Complete this
      // fixture setup before timing the reconnect and receipt gates below.
      await expect.poll(()=>first.frames.some(f=>f.event?.type==='agent_settled'),{timeout:setupTimeout}).toBe(true);
      first.ws.send(JSON.stringify({v:1,type:'prompt',requestId:'receipt-request',text:'fixture:receipt-before-start'}));
      await check(()=>first.frames.find(f=>f.type==='ack'&&f.requestId==='receipt-request')).toBeTruthy();
      await check(read).toMatchObject({state:'delivering'});
      expect(await read()).not.toHaveProperty('nativeRunId');
      const closing=once(first.ws,'close');first.ws.close();await closing;
      const second=await attach();
      writeFileSync(join(b.codexHome,'release-receipt-response'),'1');
      await check(()=>second.frames.find(f=>f.type==='native_prompt_accepted')).toMatchObject({sessionId:'receipt-task',requestId:'receipt-request'});
      expect(second.frames.some(f=>f.event?.type==='agent_start')).toBe(false);
      const admitted=await read();
      expect(admitted).toMatchObject({state:'delivering',nativeRunId:expect.stringMatching(/^turn-/),nativeAcceptedAt:expect.any(String)});
      expect(JSON.stringify(admitted)).not.toContain('fixture:receipt-before-start');
      writeFileSync(join(b.codexHome,'release-receipt-turn'),'1');
      await check(read).toMatchObject({state:'settled',nativeRunId:admitted.nativeRunId});
      await host.close();
      host=new HostServer(options);await host.start();
      expect(await read()).toMatchObject({state:'settled',nativeRunId:admitted.nativeRunId,nativeAcceptedAt:admitted.nativeAcceptedAt});
    }finally{for(const ws of sockets)ws.close();await host.close();}
  });

  it('keeps the current turn active across a delayed completion for the previous turn',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'current-turn'}),events=recorder(session);
    await session.prompt('fixture:late-completion');
    await events.until(e=>e.type==='agent_start');
    try {
      // This RPC round trip also fences the preceding native notifications.
      await session.getModels();
      expect((await session.getState()).isStreaming).toBe(true);
      expect(events.events.filter(settled)).toHaveLength(0);
    } finally {writeFileSync(join(b.codexHome,'release-current-turn'),'1');}
    await events.until(settled);
    expect((await session.getState()).isStreaming).toBe(false);
  });
  it('retains a completed native image generation as a deliverable reply without base64',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'image-result'});
    const path=join(b.codexHome,'generated_images','thread-1','exec-image.png');
    const file=join(b.codexHome,'fake-threads.json'),store=JSON.parse(readFileSync(file,'utf8'));
    const thread=Object.values(store)[0] as any;
    thread.turns=[{id:'image-turn',status:'completed',items:[{id:'image-output',type:'imageGeneration',status:'completed',savedPath:path,result:'PRIVATE_BASE64_IMAGE_BODY',failure:null}]}];
    writeFileSync(file,JSON.stringify(store));
    const history=await session.getHistoryPage!();
    expect(history.entries).toEqual([expect.objectContaining({id:'image-output',kind:'assistant',text:expect.stringContaining('![')})]);
    expect(history.entries[0].text).toContain(path);
    expect(JSON.stringify(history)).not.toContain('PRIVATE_BASE64_IMAGE_BODY');
    expect((await session.getHistory()).entries).toEqual(history.entries);
  });
  it('pushes a generated-image result live once with the same durable identity as restored history',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'image-live'}),events=recorder(session);
    await session.prompt('fixture:generate-image');await events.until(settled);
    const output=(await session.getHistoryPage!()).entries.find(entry=>entry.kind==='assistant'&&entry.text?.startsWith('!['))!;
    expect(output).toBeDefined();
    expect(events.events.filter(event=>event.type==='message_end'&&event.id===output.id)).toEqual([expect.objectContaining({text:output.text})]);
    expect(JSON.stringify(events.events)).not.toContain('PRIVATE_BASE64_IMAGE_BODY');
  });
  it('runs explicit goals without a model turn and rejects raw slash commands as prompts',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'goal-test'});
    expect(await session.runCommand!('goal','Finish tests')).toMatchObject({goal:{objective:'Finish tests',status:'active'}});
    expect(await session.runCommand!('goal','pause')).toMatchObject({goal:{status:'paused'}});
    expect(await session.runCommand!('goal','resume')).toMatchObject({goal:{status:'active'}});
    expect(await session.runCommand!('goal','')).toMatchObject({goal:{objective:'Finish tests'}});
    await expect(session.prompt('/goal something')).rejects.toThrow('command');
    await expect(session.prompt('/logout')).rejects.toThrow('command');
    expect((await session.getHistory()).entries).toHaveLength(0);
    expect(await session.runCommand!('goal','clear')).toEqual({goal:null});
  });

  it('publishes scoped native goal changes and restores the current goal without starting a turn',async()=>{
    const b=setup(),factory=b.factory(),session=await factory.create({sessionId:'goal-live'});
    const other=await factory.create({sessionId:'goal-other'}),events=recorder(session),foreign=recorder(other);
    await session.runCommand!('goal','Keep the project tests passing');
    expect(events.events.filter(e=>e.type==='goal_updated').at(-1)).toMatchObject({goal:{objective:'Keep the project tests passing',status:'active'}});
    await session.runCommand!('goal','pause');
    expect(events.events.filter(e=>e.type==='goal_updated').at(-1)).toMatchObject({goal:{status:'paused'}});
    expect(foreign.events.some(e=>e.type==='goal_updated')).toBe(false);
    expect(events.events.some(e=>e.type==='agent_start')).toBe(false);
    await session.stop();
    const reopened=await factory.create({sessionId:'goal-live'}),restored=recorder(reopened);
    await reopened.runCommand!('goal','');
    expect(restored.events.filter(e=>e.type==='goal_updated').at(-1)).toMatchObject({goal:{status:'paused'}});
    await reopened.runCommand!('goal','clear');
    expect(restored.events.filter(e=>e.type==='goal_updated').at(-1)).toMatchObject({goal:null});
    expect(restored.events.some(e=>e.type==='agent_start')).toBe(false);
  });

  it('pushes native goal completion independently of the turn boundary',async()=>{
    const session=await setup().factory().create({sessionId:'goal-native-events'}),events=recorder(session);
    await session.runCommand!('goal','Complete the fixture');
    await session.prompt('fixture:complete-goal');
    const final=await events.until(e=>e.type==='goal_updated'&&(e.goal as any)?.status==='complete');
    expect(final).toMatchObject({goal:{status:'complete',tokensUsed:30,timeUsedSeconds:2}});
    expect(events.events.findIndex(settled)).toBeLessThan(events.events.indexOf(final));
  });

  it('clears the displayed goal if an empty-context setting replaces the native thread',async()=>{
    const session=await setup().factory().create({sessionId:'goal-rebind'}),events=recorder(session);
    await session.runCommand!('goal','An unstarted goal');await session.runCommand!('goal','pause');
    await session.setContextPreset!('maximum');
    expect(events.events.filter(e=>e.type==='goal_updated').at(-1)).toMatchObject({goal:null});
  });

  it('uses native inline review and persists native planning mode across resume',async()=>{
    const b=setup(),factory=b.factory(),session=await factory.create({sessionId:'native-command-test'}),events=recorder(session);
    await session.setModel('codex','gpt-fake-mini');await session.prompt('/review');await events.until(e=>e.type==='agent_settled');
    expect((await session.getHistory()).entries.some(e=>e.kind==='assistant'&&e.text.includes('NATIVE_REVIEW:uncommittedChanges:gpt-fake-mini'))).toBe(true);
    expect(await session.runCommand!('plan','on')).toMatchObject({mode:'plan'});
    await session.stop();const resumed=await b.factory().create({sessionId:'native-command-test'}),after=recorder(resumed);
    expect(await resumed.runCommand!('plan','status')).toMatchObject({mode:'plan'});
    await resumed.prompt('report planning mode');await after.until(e=>e.type==='agent_settled');
    expect((await resumed.getHistory()).entries.some(e=>e.kind==='assistant'&&e.text.includes('mode=plan'))).toBe(true);
    await resumed.runCommand!('plan','off');expect(await resumed.runCommand!('plan','status')).toMatchObject({mode:'default'});
  });

  afterEach(async () => {
    for (const b of benches.splice(0)) {
      for (const factory of b.factories) await factory.close();
      rmSync(b.root, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  it('reads the newest native window without resuming or exporting every old turn',async()=>{
    const b=setup(),first=b.factory();await first.create({sessionId:'recent-page'});await first.close();
    const file=join(b.codexHome,'fake-threads.json'),store=JSON.parse(readFileSync(file,'utf8'));const thread=Object.values(store)[0] as any;
    thread.turns=Array.from({length:120},(_,i)=>({id:'turn-'+i,status:'completed',items:[{id:'m-'+i,type:'agentMessage',text:'answer '+i},{id:'reason-'+i,type:'reasoning',summary:[]},{id:'activity-'+i,type:'subAgentActivity',kind:'status'}]}));writeFileSync(file,JSON.stringify(store));
    writeFileSync(join(b.codexHome,'capture-history-requests'),'');const resumed=await b.factory().create({sessionId:'recent-page'});
    expect(JSON.parse(readFileSync(join(b.codexHome,'resume-request.json'),'utf8')).excludeTurns).toBe(true);
    const recent=await resumed.getHistoryPage!();expect(recent.entries.filter(e=>e.kind==='assistant').map(e=>e.id)).toEqual(['m-115','m-116','m-117','m-118','m-119']);
    const requests=readFileSync(join(b.codexHome,'history-requests.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x));expect(requests).toEqual([expect.objectContaining({limit:5,sortDirection:'desc',itemsView:'full'})]);
    const older=await resumed.getHistoryPage!(recent.olderCursor!);expect(older.entries.filter(e=>e.kind==='assistant').map(e=>e.id)).toEqual(['m-110','m-111','m-112','m-113','m-114']);
    expect((await resumed.getHistory()).entries.filter(e=>e.kind==='assistant')).toHaveLength(120);
  });

  it('detaches an in-flight recent-page reply without losing the next history read or its native binding',async()=>{
    const session=await setup().factory().create({sessionId:'cancel-page'});
    const binding=session.getHistoryBinding!();
    const controller=new AbortController();
    const stale=session.getHistoryPage!(undefined,controller.signal);
    controller.abort(Error('history_page_expired'));
    await expect(stale).rejects.toThrow('history_page_expired');
    expect(await session.getHistoryPage!()).toMatchObject({entries:[],olderCursor:null,coverage:'recent'});
    expect(session.getHistoryBinding!()).toBe(binding);
  });

  it("bounds a silent native model lookup without killing the live conversation",async()=>{
    const b=setup();const factory=b.factory();const session=await factory.create({sessionId:'metadata-timeout'});
    writeFileSync(join(b.codexHome,'fake-hang-model-list'),'');
    vi.useFakeTimers();let failure='';
    const models=session.getModels().catch(error=>{failure=error.message;});
    try{await vi.advanceTimersByTimeAsync(10010);expect(failure).toContain('timed out: model/list');await models;}
    finally{vi.useRealTimers();}
    expect(await session.getState()).toMatchObject({isStreaming:false});
    const events=recorder(session);await session.prompt('still usable');await events.until(settled);
    expect(text(events.events)).toContain('still usable');
  });

  it('does not treat an admitted resumed conversation with missing native turns as fresh empty context',async()=>{
    const b=setup(),first=b.factory();const session=await first.create({sessionId:'admitted-history'});
    const events=recorder(session);await session.prompt('Keep this admitted conversation');await events.until(settled);await first.close();
    // Fault injection at the external native fixture's storage boundary.
    const file=join(b.codexHome,'fake-threads.json'),threads=JSON.parse(readFileSync(file,'utf8'));
    for(const thread of Object.values(threads) as Array<{turns:unknown[]}>)thread.turns=[];
    writeFileSync(file,JSON.stringify(threads));
    const resumed=await b.factory().create({sessionId:'admitted-history'});
    await expect(resumed.getHistory()).rejects.toThrow('is not materialized yet');
    await expect(resumed.setContextPreset!('maximum')).rejects.toThrow('is not materialized yet');
  });

  it("exposes the native model catalog over authenticated WS without creating a thread",async()=>{
    vi.stubEnv('FAKE_ASTRA63_CATALOG','1');
    const b=setup();mkdirSync(b.cwd,{recursive:true});const factory=b.factory();
    const host=new HostServer({port:0,token:'catalog-test',factory});await host.start();
    const ws=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer catalog-test'}});
    try {
      await once(ws,'open');const response=once(ws,'message');
      ws.send(JSON.stringify({v:1,type:'get_model_catalog',engine:'codex',requestId:'draft'}));
      const [raw]=await response;const frame=JSON.parse(raw.toString());
      expect(frame).toMatchObject({type:'model_catalog',engine:'codex',requestId:'draft',models:expect.arrayContaining([expect.objectContaining({provider:'codex',id:'gpt-fake'})])});
      expect(frame.current).toEqual({provider:'codex',id:'gpt-fake-mini'});
      expect(frame.models.find((model:any)=>model.id==='gpt-fake')).toMatchObject({thinkingLevels:['low','medium','high'],defaultThinkingLevel:'medium'});
      expect(frame.models.find((model:any)=>model.id==='gpt-fake-mini')).toMatchObject({thinkingLevels:[]});
      expect(frame.models.some((model:any)=>/^gpt-5\.6(?:-|$)/.test(model.id))).toBe(false);
      expect(frame.models.find((model:any)=>model.id==='gpt-6.3-astra')).toMatchObject({thinkingLevels:['low','medium','high','xhigh','max','ultra','persistent']});
      expect(await factory.list()).toEqual([]);
    }finally{ws.close();await host.close();}
  });

  it('persists Astra 6.3 persistent reasoning through the native adapter',async()=>{
    vi.stubEnv('FAKE_ASTRA63_CATALOG','1');
    const b=setup();mkdirSync(b.cwd,{recursive:true});const factory=b.factory({mappingFile:join(b.root,'bindings.json')});
    const session=await factory.create({sessionId:'astra-persistent'});
    await session.setModel('codex','gpt-6.3-astra');await session.setThinkingLevel('persistent');
    expect(await session.getModels()).toMatchObject({current:{provider:'codex',id:'gpt-6.3-astra'},thinkingLevel:'persistent'});
    await factory.close();
    const resumed=await b.factory({mappingFile:join(b.root,'bindings.json')}).create({sessionId:'astra-persistent'});
    expect(await resumed.getModels()).toMatchObject({current:{id:'gpt-6.3-astra'},thinkingLevel:'persistent'});
  });

  it.each([false, true])("retains the selected Codex model and effort across Host restart (prior turn: %s)", async priorTurn => {
    const b = setup();
    mkdirSync(b.cwd, { recursive: true });
    const options = { model: 'gpt-fake-mini', reasoningEffort: 'low', mappingFile: join(b.root, 'bindings.json') };
    const hosts: HostServer[] = [];
    const sockets: WebSocket[] = [];
    const open = async () => {
      const host = new HostServer({ port: 0, token: 'model-restore', factory: b.factory(options) });
      hosts.push(host); await host.start();
      const socket = new WebSocket(`ws://127.0.0.1:${host.address().port}/host`, { headers: { authorization: 'Bearer model-restore' } });
      sockets.push(socket);
      const frames: any[] = [];
      socket.on('message', raw => frames.push(JSON.parse(String(raw))));
      const send = (frame: object) => socket.send(JSON.stringify({ v: 1, ...frame }));
      const next = async (predicate: (frame: any) => boolean) => {
        await expect.poll(() => frames.find(predicate), { timeout: 3000, message: 'Frame not received' }).toBeTruthy().catch(() => { throw new Error(JSON.stringify(frames)); });
        return frames.splice(frames.findIndex(predicate), 1)[0];
      };
      await once(socket, 'open'); send({ type: 'open', sessionId: 'restore-settings' });
      await next(frame => frame.type === 'opened');
      return { host, socket, frames, send, next };
    };
    try {
      const first = await open();
      first.send({ type: 'set_model', provider: 'codex', id: 'gpt-fake', requestId: 'chosen-model' });
      await first.next(frame => frame.type === 'ack' && frame.requestId === 'chosen-model');
      first.send({ type: 'set_thinking', level: 'high', requestId: 'chosen-effort' });
      await first.next(frame => frame.type === 'ack' && frame.requestId === 'chosen-effort');
      first.send({ type: 'get_models' });
      await first.next(frame => frame.type === 'models' && frame.current?.id === 'gpt-fake' && frame.thinkingLevel === 'high');
      if (priorTurn) {
        first.send({ type: 'prompt', text: 'before restart', requestId: 'before' });
        await first.next(frame => frame.type === 'event' && frame.event.type === 'agent_settled');
      }
      first.socket.close(); await first.host.close(); hosts.splice(hosts.indexOf(first.host), 1);
      const second = await open();
      second.send({ type: 'get_models' });
      expect(await second.next(frame => frame.type === 'models')).toMatchObject({
        current: { provider: 'codex', id: 'gpt-fake' }, thinkingLevel: 'high',
      });
      second.send({ type: 'prompt', text: 'report model settings', requestId: 'after' });
      await second.next(frame => frame.type === 'event' && frame.event.type === 'agent_settled');
      expect(text(second.frames.filter(frame => frame.type === 'event').map(frame => frame.event))).toBe('model=gpt-fake;effort=high');
    } finally {
      sockets.forEach(socket => socket.close());
      await Promise.all(hosts.map(host => host.close()));
    }
  }, 20000);

  it('restores native model settings for existing threads without saved browser choices', async () => {
    const b=setup(),first=b.factory({model:'gpt-fake',reasoningEffort:'high'});
    const session=await first.create({sessionId:'native-settings'}),events=recorder(session);
    await session.prompt('native selection');await events.until(settled);await first.close();
    const resumed=await b.factory({model:'gpt-fake-mini',reasoningEffort:'low'}).create({sessionId:'native-settings'});
    expect(await resumed.getModels()).toMatchObject({current:{id:'gpt-fake'},thinkingLevel:'high'});
  });

  it('keeps independent model choices through a context change and native thread rebind', async () => {
    const b=setup(),first=b.factory({model:'gpt-fake-mini',reasoningEffort:'low'});
    const alice=await first.create({sessionId:'settings-a'}),bob=await first.create({sessionId:'settings-b'});
    await Promise.all([alice.setModel('codex','gpt-fake'),alice.setThinkingLevel('high')]);
    await alice.setContextPreset!('maximum');
    await bob.setModel('codex','gpt-custom-terra');await bob.setThinkingLevel('medium');
    await first.close();
    const again=b.factory({model:'gpt-fake-mini',reasoningEffort:'low'});
    const restoredAlice=await again.create({sessionId:'settings-a'}),restoredBob=await again.create({sessionId:'settings-b'});
    expect(await restoredAlice.getModels()).toMatchObject({current:{id:'gpt-fake'},thinkingLevel:'high',context:{preset:'maximum'}});
    expect(await restoredBob.getModels()).toMatchObject({current:{id:'gpt-custom-terra'},thinkingLevel:'medium',context:{preset:'272k'}});
  });

  it('rejects an unsaved model choice and retains the previously confirmed selection', async () => {
    const b=setup(),directory=join(b.root,'metadata'),factory=b.factory({mappingFile:join(directory,'bindings.json')});
    const session=await factory.create({sessionId:'settings-write-failure'});
    const original=await session.getModels();
    renameSync(directory,directory+'-retained');writeFileSync(directory,'Simulated unavailable metadata directory');
    await expect(session.setModel('codex','gpt-fake-mini')).rejects.toThrow();
    expect((await session.getModels()).current).toEqual(original.current);
    rmSync(directory);renameSync(directory+'-retained',directory);
    await session.setModel('codex','gpt-fake-mini');await factory.close();
    const restored=await b.factory({mappingFile:join(directory,'bindings.json')}).create({sessionId:'settings-write-failure'});
    expect((await restored.getModels()).current?.id).toBe('gpt-fake-mini');
  });

  it.each(['tdd','cat-skills:fresh-agent'])("discovers and invokes enabled native Skill %s through authenticated Host WS",async(name)=>{
    const b=setup();mkdirSync(b.cwd,{recursive:true});mkdirSync(b.codexHome,{recursive:true});
    const skill={name,description:'Tests first',path:join(b.cwd,'.agents/skills/example/SKILL.md'),enabled:true};
    writeFileSync(join(b.codexHome,'fake-skills.json'),JSON.stringify([{cwd:b.cwd,skills:[skill,{...skill,path:join(b.codexHome,'skills/example/SKILL.md')},{...skill,name:'disabled',enabled:false},{...skill,name:'cat-skills:../../secret'}],errors:[]}]));
    const factory=b.factory(),host=new HostServer({port:0,token:'skills-test',factory});await host.start();
    const ws=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer skills-test'}});
    const frames:any[]=[];ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
    const send=(f:object)=>ws.send(JSON.stringify({v:1,...f}));
    try{
      await once(ws,'open');send({type:'get_command_catalog',engine:'codex',requestId:'skills'});
      await expect.poll(()=>frames.find(f=>f.requestId==='skills'||f.type==='error')).toMatchObject({type:'command_catalog',engine:'codex',commands:[{name,invocation:'$'+name,description:'Tests first',source:'skill'}]});
      expect(await factory.list()).toEqual([]);
      send({type:'open',sessionId:'skill-task'});await expect.poll(()=>frames.find(f=>f.type==='opened')).toBeTruthy();
      send({type:'get_commands'});await expect.poll(()=>frames.find(f=>f.type==='commands')).toMatchObject({commands:[{name,invocation:'$'+name,description:'Tests first',source:'skill'}]});
      send({type:'prompt',requestId:'invoke',text:'$'+name+' check this'});
      await expect.poll(()=>{try{return JSON.parse(readFileSync(join(b.codexHome,'fake-input.json'),'utf8'));}catch{return null;}}).toContainEqual({type:'skill',name,path:skill.path});
      await expect.poll(()=>frames.some(f=>f.type==='event'&&f.event?.type==='agent_settled')).toBe(true);
      // The same native connection must force rediscovery after a management change.
      writeFileSync(join(b.codexHome,'fake-skills.json'),JSON.stringify([{cwd:b.cwd,skills:[{...skill,enabled:false}],errors:[]}]));
      frames.length=0;send({type:'get_commands'});await expect.poll(()=>frames.find(f=>f.type==='commands')).toMatchObject({commands:[]});
    }finally{ws.close();await host.close();}
  });

  it("changes context through authenticated Host WS and rejects invalid presets",async()=>{
    const b=setup();mkdirSync(b.cwd,{recursive:true});const factory=b.factory();
    const host=new HostServer({port:0,token:'context-test',factory});await host.start();
    const ws=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer context-test'}});
    const frames:any[]=[];ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
    const send=(frame:object)=>ws.send(JSON.stringify({v:1,...frame}));
    try{
      await once(ws,'open');send({type:'open',sessionId:'context-ws'});
      await expect.poll(()=>frames.find(f=>f.type==='opened'||f.type==='error'),{timeout:10000}).toMatchObject({type:'opened'});
      send({type:'set_context',preset:'maximum',requestId:'maximum'});
      await expect.poll(()=>frames.find(f=>f.type==='ack'&&f.requestId==='maximum')).toMatchObject({operation:'set_context'});
      await expect.poll(()=>frames.find(f=>f.type==='models')).toMatchObject({context:{preset:'maximum'}});
      send({type:'set_context',preset:'invalid',requestId:'invalid'});
      await expect.poll(()=>frames.some(f=>f.type==='error')).toBe(true);
      expect(JSON.parse(readFileSync(join(b.codexHome,'fake-context.json'),'utf8'))).toEqual({model_context_window:500000,model_auto_compact_token_limit:475000,'features.default_mode_request_user_input':true,'features.computer_use':false,'features.browser_use':false,'features.remote_control':false});
    }finally{ws.close();await host.close();}
  },20000);

  it("changes Codex speed through authenticated WS without starting a model turn",async()=>{
    const b=setup();mkdirSync(b.cwd,{recursive:true});const factory=b.factory(),host=new HostServer({port:0,token:'speed-test',factory});await host.start();
    const ws=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer speed-test'}}),frames:any[]=[];
    ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
    const send=(frame:object)=>ws.send(JSON.stringify({v:1,...frame}));
    try{
      await once(ws,'open');send({type:'open',sessionId:'speed-ws'});
      await expect.poll(()=>frames.some(f=>f.type==='opened')).toBe(true);
      send({type:'set_speed',mode:'fast',requestId:'fast'});
      await expect.poll(()=>frames.find(f=>f.type==='models'&&f.requestId==='fast')).toMatchObject({speed:{mode:'fast',fastAvailable:true}});
      expect(frames.some(f=>f.type==='ack'&&f.operation==='set_speed'&&f.requestId==='fast')).toBe(true);
      expect(frames.some(f=>f.event?.type==='agent_start')).toBe(false);
      send({type:'get_models',requestId:'read-confirmed-speed'});
      await expect.poll(()=>frames.find(f=>f.type==='models'&&f.requestId==='read-confirmed-speed')).toMatchObject({speed:{mode:'fast'}});
      send({type:'set_speed',mode:'ultrafast',requestId:'invalid-speed'});
      await expect.poll(()=>frames.some(f=>f.type==='error')).toBe(true);
      // Invalid protocol frames close the socket; they do not admit another request.
      await expect.poll(()=>ws.readyState).toBe(WebSocket.CLOSED);
    }finally{ws.close();await host.close();}
  });

  it("waits for native compaction completion instead of just request acceptance",async()=>{
    const b=setup(),factory=b.factory(),session=await factory.create({sessionId:'compact-test'});
    const events=recorder(session);let finished=false;const pending=session.compact().then(()=>{finished=true;});
    await new Promise(resolve=>setTimeout(resolve,15));expect(finished).toBe(false);
    await pending;const completed=events.events.find(e=>e.type==='compaction_end');expect(completed).toBeDefined();
    expect(compactionNotice(completed).failure).toBe(false);
  });

  it("rejects pending compaction when its native process exits",async()=>{
    const b=setup(),factory=b.factory(),session=await factory.create({sessionId:'compact-exit'});
    const pending=session.compact();const result=expect(pending).rejects.toThrow(/stopped|exited/i);
    await new Promise(resolve=>setTimeout(resolve,10));await factory.close();await result;
  });

  it("applies context presets to native thread config and keeps them across resume",async()=>{
    const b=setup(),factory=b.factory(),session=await factory.create({sessionId:'context-test'});
    expect((await session.getModels()).context?.preset).toBe('272k');
    expect(JSON.parse(readFileSync(join(b.codexHome,'fake-context.json'),'utf8'))).toMatchObject({model_context_window:272000});
    await session.setContextPreset!('maximum');expect((await session.getModels()).context?.preset).toBe('maximum');
    expect(JSON.parse(readFileSync(join(b.codexHome,'fake-context.json'),'utf8'))).toEqual({model_context_window:500000,model_auto_compact_token_limit:475000,'features.default_mode_request_user_input':true,'features.computer_use':false,'features.browser_use':false,'features.remote_control':false});
    expect((await session.getModels()).context?.limit).toBe(500000);
    const events=recorder(session);await session.prompt('fixture');await events.until(settled);await session.stop();await factory.close();
    const resumed=await b.factory().create({sessionId:'context-test'});expect((await resumed.getModels()).context).toMatchObject({preset:'maximum',limit:500000});
    expect(JSON.parse(readFileSync(join(b.codexHome,'fake-context.json'),'utf8'))).toEqual({model_context_window:500000,model_auto_compact_token_limit:475000,'features.default_mode_request_user_input':true,'features.computer_use':false,'features.browser_use':false,'features.remote_control':false});
    await resumed.setContextPreset!('272k');expect(JSON.parse(readFileSync(join(b.codexHome,'fake-context.json'),'utf8'))).toMatchObject({model_context_window:272000});
  });

  it("persists per-thread Fast mode, explicitly restores standard, and rejects unsupported models",async()=>{
    const b=setup(),factory=b.factory(),session=await factory.create({sessionId:'speed-test'});
    expect((await session.getModels()).speed).toEqual({mode:'standard',fastAvailable:true});
    await session.setSpeed!('fast');await session.setThinkingLevel('high');
    const events=recorder(session);await session.prompt('speed fixture');await events.until(settled);
    expect(JSON.parse(readFileSync(join(b.codexHome,'fake-service-tier.json'),'utf8'))).toBe('fast');
    await session.stop();await factory.close();
    const resumed=await b.factory().create({sessionId:'speed-test'});
    expect((await resumed.getModels()).speed?.mode).toBe('fast');
    await expect(resumed.setModel('codex','gpt-fake-mini')).rejects.toThrow('choose 1x');
    expect((await resumed.getModels()).current?.id).toBe('gpt-fake');
    await resumed.setSpeed!('standard');
    const next=recorder(resumed);await resumed.prompt('standard fixture');await next.until(settled);
    expect(JSON.parse(readFileSync(join(b.codexHome,'fake-service-tier.json'),'utf8'))).toBe('default');
    await resumed.setModel('codex','gpt-fake-mini');
    await expect(resumed.setSpeed!('fast')).rejects.toThrow('choose 1x');
    expect((await resumed.getModels()).speed).toEqual({mode:'standard',fastAvailable:false});
  });

  it("creates a thread per PI Coffee session id, lists it under that id, and resumes it from a fresh server", async () => {
    const b = setup();
    const factory = b.factory();
    const session = await factory.create({ sessionId: "s-1" });
    const rec = recorder(session);
    await session.prompt("hello codex");
    await rec.until(settled);
    expect(text(rec.events)).toBe("echo: hello codex");
    expect(rec.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["agent_start", "message_update", "message_end", "agent_settled"]),
    );
    const listing = await factory.list();
    expect(listing).toHaveLength(1);
    expect(listing[0]).toMatchObject({ id: "s-1", preview: "hello codex", messageCount: 1 });
    await session.stop();
    await factory.close();

    // A second factory (new app-server process) sees the same thread and its history.
    const again = b.factory();
    const resumed = await again.create({ sessionId: "s-1" });
    const history = await resumed.getHistory();
    expect(history.entries).toEqual([
      expect.objectContaining({ kind: "user", text: "hello codex" }),
      expect.objectContaining({ kind: "assistant", text: "echo: hello codex" }),
    ]);
    const state = await resumed.getState();
    expect(state.messageCount).toBe(2);
  });

  it("never creates a replacement when a durable task binding points to unavailable native history", async () => {
    const b = setup();
    const factory = b.factory();
    await expect(factory.create({ sessionId: "11111111-1111-4111-8111-111111111111", requireExisting: true })).rejects.toThrow(/Native conversation is unavailable/);
    expect(await factory.list()).toEqual([]);
  });

  it("delivers structured native questions and returns the browser answer to Codex",async()=>{
    const b=setup(),session=await b.factory().create({sessionId:"question-task"});
    const rec=recorder(session);await session.prompt("ask structured");
    const question=await rec.until(event=>event.type==="native_request");
    expect(question).toMatchObject({method:"input",title:"Choose a color"});
    await session.respondUi({id:String(question.id),value:"Blue"});
    await rec.until(settled);
    expect((await session.getHistory()).entries).toEqual(expect.arrayContaining([expect.objectContaining({kind:"assistant",text:"echo: ask structured Blue"})]));
  });

  it.each(['idle','active','missing'])('reconnects only the bound Codex thread if the app-server exits before Host subscribes (%s)',async state=>{
    const b=setup(),bindings:string[]=[];
    const factory=new CodexSessionFactory({cwd:b.cwd,cliPath:b.cliPath,codexHome:b.codexHome,
      env:state==='active'?{FAKE_CODEX_BACKGROUND_FILE:b.cliPath}:state==='missing'?{FAKE_CODEX_EMPTY_NOT_DURABLE:'1'}:{},
      allowEmptyRecovery:async()=>true,
      onBound:async(hostId,threadId)=>{
        expect(hostId).toBe('exit-during-binding');
        bindings.push(threadId);
        const pid=Number(readFileSync(join(b.codexHome,'started-pids'),'utf8').trim());
        expect(pid).toBeGreaterThan(1);
        process.kill(pid,'SIGKILL');
        await expect.poll(()=>factory.serverRunning).toBe(false);
      }});
    b.factories.push(factory);
    const registry=new HostSessionRegistry({factory,idleTimeoutMs:0});
    try{
      const opening=registry.open('exit-during-binding');
      if(state!=='idle'){
        await expect(opening).rejects.toThrow(state==='active'?/exited while opening/:/Native conversation is unavailable/);
        expect(bindings).toHaveLength(1);
        expect(Object.keys(JSON.parse(readFileSync(join(b.codexHome,'fake-threads.json'),'utf8')))).toEqual(bindings);
        expect(readFileSync(join(b.codexHome,'started-pids'),'utf8').trim().split('\n')).toHaveLength(state==='active'?1:2);
        return;
      }
      const {session,history}=await opening;
      expect(bindings).toHaveLength(1);
      expect(session.displayBinding()).toBe(bindings[0]);
      expect(history.entries).toEqual([]);
      expect(readFileSync(join(b.codexHome,'started-pids'),'utf8').trim().split('\n')).toHaveLength(2);
      await session.preparePrompt('first');
      await session.prompt('first','first input');
      await expect.poll(()=>session.isBusy).toBe(false);
      const threads=JSON.parse(readFileSync(join(b.codexHome,'fake-threads.json'),'utf8'));
      expect(Object.keys(threads)).toEqual(bindings);
      expect(threads[bindings[0]].turns).toHaveLength(1);
    }finally{await registry.close();}
  },10000);

  it.each(['running','question'])('loses transport during %s without settling or replaying the prompt',async phase=>{
    const b=setup(),factory=b.factory(),headers={authorization:'Bearer exit-fixture'};
    const host=new HostServer({port:0,token:'exit-fixture',factory,conversationIndexRoot:join(b.root,'index')});
    await host.start();
    const address='127.0.0.1:'+host.address().port,sockets:WebSocket[]=[];
    const check=<T>(read:()=>T)=>expect.poll(read,{timeout:5000});
    async function attach(){
      const ws=new WebSocket('ws://'+address+'/host',{headers}),frames:any[]=[];
      sockets.push(ws);
      ws.on('message',raw=>frames.push(JSON.parse(String(raw))));
      await once(ws,'open');
      const send=(data:object)=>ws.send(JSON.stringify({v:1,...data}));
      send({type:'open',sessionId:'lost-task',nativeProtocol:1});
      await check(()=>frames.find(f=>['history','error'].includes(f.type))).toMatchObject({type:'history'});
      return {ws,frames,send};
    }
    async function receipt(){
      const res=await fetch('http://'+address+'/api/conversations/lost-task/commands?requestId=lost',{headers});
      return (await res.json()).commands[0];
    }
    try{
      const first=await attach();
      first.send({type:'prompt',requestId:'lost',text:'fixture:exit-'+phase});
      await check(()=>first.frames.some(f=>f.event?.type===(phase==='running'?'agent_start':'native_request'))).toBe(true);
      await check(receipt).toMatchObject({state:'running'});
      writeFileSync(join(b.codexHome,'exit-app-server'),'close');
      await check(receipt).toMatchObject({state:'uncertain'});
      expect(first.frames.some(f=>f.event?.type==='agent_settled')).toBe(false);
      first.ws.terminate();
      const next=await attach();
      expect(next.frames.some(f=>f.event?.type==='native_request')).toBe(false);
      next.send({type:'prompt',requestId:'explicit',text:'new request'});
      await check(()=>next.frames.some(f=>f.event?.type==='agent_settled')).toBe(true);
      expect(next.frames.filter(f=>f.event?.type==='agent_start')).toHaveLength(1);
      expect(await receipt()).toMatchObject({state:'uncertain'});
    }finally{
      for(const ws of sockets)ws.terminate();
      await host.close();
    }
  },20000);

  it.each(['ask structured','ask async structured'])('waits for an explicit answer to %s across browser reconnect',async questionPrompt=>{
    const b=setup();mkdirSync(b.cwd,{recursive:true});const factory=b.factory();
    const host=new HostServer({port:0,token:'question-test',factory});await host.start();
    const sockets:WebSocket[]=[];
    const connect=async()=>{
      const socket=new WebSocket(`ws://127.0.0.1:${host.address().port}/host`,{headers:{authorization:'Bearer question-test'}});sockets.push(socket);
      const frames:any[]=[];socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
      const send=(frame:object)=>socket.send(JSON.stringify({v:1,...frame}));
      const next=async(predicate:(frame:any)=>boolean)=>{await expect.poll(()=>frames.find(predicate),{timeout:2000}).toBeTruthy();return frames.find(predicate);};
      await once(socket,'open');send({type:'open',sessionId:'blocking-question'});await next(frame=>frame.type==='opened');
      return {socket,frames,send,next};
    };
    try{
      const first=await connect();first.send({type:'prompt',requestId:'ask',text:questionPrompt});
      const request=(await first.next(frame=>frame.event?.type==='native_request')).event;
      expect(request).toMatchObject({required:true,options:expect.arrayContaining(['Blue'])});
      await new Promise(resolve=>setTimeout(resolve,100));
      expect(first.frames.some(frame=>frame.event?.type==='agent_settled')).toBe(false);
      first.socket.close();const second=await connect();
      expect(await second.next(frame=>frame.event?.id===request.id)).toMatchObject({event:{type:'native_request',id:request.id}});
      second.send({type:'ui_response',requestId:'blank',id:request.id,value:'  '});
      expect(await second.next(frame=>frame.requestId==='blank')).toMatchObject({type:'error'});
      expect(second.frames.some(frame=>frame.event?.type==='agent_settled')).toBe(false);
      second.send({type:'ui_response',requestId:'chosen',id:request.id,value:'Blue'});
      expect(await second.next(frame=>frame.requestId==='chosen')).toMatchObject({type:'ack',operation:'ui_response'});
      await second.next(frame=>frame.event?.type==='agent_settled');
      const history=await (await factory.create({sessionId:'blocking-question'})).getHistory();
      expect(history.entries.some(entry=>entry.kind==='assistant'&&entry.text.includes('Blue'))).toBe(true);
    }finally{sockets.forEach(socket=>socket.close());await host.close();}
  },15000);

  it('surfaces a native failure while pausing an asynchronous question',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'question-failure'}),events=recorder(session);
    await session.prompt('ask async failure');await events.until(settled);
    expect(events.events).toContainEqual(expect.objectContaining({type:'message_end',message:expect.objectContaining({stopReason:'error',errorMessage:'fixture failure during question pause'})}));
    expect((await session.getState()).isStreaming).toBe(false);
  });

  it('cancels a paused asynchronous question without sending a default answer',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'question-cancel'}),events=recorder(session);
    await session.prompt('ask async structured');const question=await events.until(event=>event.type==='native_request');
    await new Promise(resolve=>setTimeout(resolve,50));await session.respondUi({id:String(question.id),cancelled:true});await events.until(settled);
    expect((await session.getHistory()).entries.filter(entry=>entry.kind==='user')).toHaveLength(1);
    expect((await session.getState()).isStreaming).toBe(false);
  });

  it('collects in-flight async questions before accepting answers and waits for every answer',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'question-batch'}),events=recorder(session);
    await session.prompt('ask async batch');const first=await events.until(event=>event.type==='native_request');
    await session.respondUi({id:String(first.id),value:'Blue'});
    const second=await events.until(event=>event.type==='native_request'&&event.id!==first.id);
    expect(events.events.some(settled)).toBe(false);
    await session.respondUi({id:String(second.id),value:'Large'});await events.until(settled);
    const history=await session.getHistory(),reply=history.entries.filter(entry=>entry.kind==='user').at(-1);
    expect(reply?.text).toContain('Blue');expect(reply?.text).toContain('Large');
    expect(history.entries.filter(entry=>entry.kind==='user')).toHaveLength(2);
  });

  it("follows thread/list cursors so old conversations stay in the sidebar", async () => {
    const b = setup();
    const factory = b.factory();
    mkdirSync(b.codexHome, { recursive: true });
    writeFileSync(join(b.codexHome, "rollout-scan-unavailable"), "");
    // Fake pages at the adapter's page size; 3 pages worth of empty threads plus one that spoke.
    const total = 250;
    for (let i = 0; i < total; i += 1) await (await factory.create({ sessionId: `p-${i}` })).stop();
    expect((await factory.list()).length).toBe(total);
  }, 30000);

  it("opens a new conversation before native history exists and reads the first completed turn afterwards", async () => {
    const b = setup();
    const session = await b.factory().create({ sessionId: "new-empty" });
    expect(await session.getHistory()).toEqual({ entries: [], leafId: null });
    const rec = recorder(session);
    await session.prompt("first message");
    await rec.until(settled);
    expect((await session.getHistory()).entries).toEqual([
      expect.objectContaining({ kind: "user", text: "first message" }),
      expect.objectContaining({ kind: "assistant", text: "echo: first message" }),
    ]);
    // Losing the native process must still report a failure, not empty history.
    await b.factories[0].close();
    await expect(session.getHistory()).rejects.toThrow(/not running/);
  });

  it("rejects list() when the app-server is gone instead of pretending the store is empty", async () => {
    const b = setup();
    writeFileSync(b.cliPath, "#!/bin/sh\nexit 3\n");
    const factory = b.factory();
    await expect(factory.list()).rejects.toThrow(/codex app-server/);
  });

  it("stops the native child when a CLI wrapper exits first",async()=>{
    const b=setup();
    writeFileSync(b.cliPath,`#!/bin/sh\nexec 3<&0\n"${process.execPath}" "${fixture}" "$@" <&3 &\nwait\n`);
    const factory=b.factory();await factory.list();
    const pid=Number(readFileSync(join(b.codexHome,'started-pids'),'utf8').trim());
    try {
      await factory.close();
      await new Promise(resolve=>setTimeout(resolve,80));
      let running=false;
      try{running=!readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].startsWith('Z');}catch{}
      expect(running).toBe(false);
    }finally{try{process.kill(pid,'SIGKILL');}catch{}}
  });

  it("bounds metadata waits and reads a bound title without a directory scan",async()=>{
    const b=setup();const factory=new CodexSessionFactory({cwd:b.cwd,cliPath:b.cliPath,codexHome:b.codexHome,metadataTimeoutMs:40,env:{FAKE_CODEX_HANG_LIST:'1'}});b.factories.push(factory);
    const session=await factory.create({sessionId:'direct-metadata'});await session.rename('Direct title');
    const id=Object.keys(JSON.parse(readFileSync(join(b.codexHome,'fake-threads.json'),'utf8')))[0];
    expect(await factory.summaryForCwd(b.cwd,id)).toMatchObject({name:'Direct title',id});
    expect(await factory.summaryForCwd(join(b.root,'other-user'),id)).toBeUndefined();
    await expect(factory.list()).rejects.toThrow('Codex metadata request timed out: thread/list');
    expect(await session.getState()).toMatchObject({sessionName:'Direct title'});
  });

  it("coalesces concurrent sidebar discovery into one process and retires a list-only server", async () => {
    const b=setup();
    const factory=new CodexSessionFactory({cwd:b.cwd,cliPath:b.cliPath,codexHome:b.codexHome,idleTimeoutMs:60});
    b.factories.push(factory);
    try {
      await Promise.all(Array.from({length:12},()=>factory.list()));
      const pids=readFileSync(join(b.codexHome,'started-pids'),'utf8').trim().split('\n');
      expect(pids).toHaveLength(1);
      await new Promise(resolve=>setTimeout(resolve,180));
      expect(factory.serverRunning).toBe(false);
    } finally {
      await factory.close();
      for(const pid of readFileSync(join(b.codexHome,'started-pids'),'utf8').trim().split('\n')) {
        try{process.kill(Number(pid),'SIGTERM');}catch{}
      }
    }
  });

  it("stops the app-server once every session has been closed for the idle period", async () => {
    const b = setup();
    const factory = new CodexSessionFactory({ cwd: b.cwd, cliPath: b.cliPath, codexHome: b.codexHome, idleTimeoutMs: 50 });
    b.factories.push(factory);
    const session = await factory.create({ sessionId: "idle-1" });
    expect(factory.serverRunning).toBe(true);
    await session.stop();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(factory.serverRunning).toBe(false);
    // Next use starts a fresh server transparently.
    expect((await factory.list()).map((entry) => entry.id)).toEqual(["idle-1"]);
    expect(factory.serverRunning).toBe(true);
  });

  it("lists only threads of its own working directory", async () => {
    const b = setup();
    const alice = b.factory();
    const bob = b.factory({ cwd: join(b.root, "work", "bob") });
    const a = await alice.create({ sessionId: "a-1" });
    const bs = await bob.create({ sessionId: "b-1" });
    const recA = recorder(a); const recB = recorder(bs);
    await a.prompt("from alice"); await bs.prompt("from bob");
    await recA.until(settled); await recB.until(settled);
    expect((await alice.list()).map((s) => s.id)).toEqual(["a-1"]);
    expect((await bob.list()).map((s) => s.id)).toEqual(["b-1"]);
  });

  it("refuses another user's native thread id for resume and delete even when it is known", async () => {
    const b = setup();
    const alice = b.factory({ mappingFile: join(b.root, "alice-map.json") });
    const session = await alice.create({ sessionId: "alice-local" });
    const rec = recorder(session);
    await session.prompt("alice history");
    await rec.until(settled);
    await alice.close();
    // A native session discovered without PI Coffee's alias map has its native id.
    const nativeView = b.factory();
    const [listed] = await nativeView.list();
    expect(listed.id).not.toBe("alice-local");
    await nativeView.close();
    const bob = b.factory({ cwd: join(b.root, "work", "bob") });
    expect(await bob.list()).toEqual([]);
    expect(await bob.create({ sessionId: listed.id }).then(() => "resumed", (error: Error) => error.message)).toBe("No such conversation");
    expect(await bob.delete(listed.id)).toBe(false);
    await bob.close();
    const resumed = await b.factory().create({ sessionId: listed.id });
    expect((await resumed.getHistory()).entries).toContainEqual(expect.objectContaining({ kind: "user", text: "alice history" }));
  });

  it("translates command and file-change items into tool events with results", async () => {
    const b = setup();
    const session = await b.factory().create({ sessionId: "s-tools" });
    const rec = recorder(session);
    await session.prompt("run ls -la");
    await rec.until(settled);
    const start = rec.events.find((event) => event.type === "tool_execution_start");
    const end = rec.events.find((event) => event.type === "tool_execution_end");
    expect(start).toMatchObject({ toolName: "bash", args: { command: "ls -la" } });
    expect(end).toMatchObject({ toolName: "bash", isError: false });
    expect(JSON.stringify(end?.result)).toContain("ran: ls -la");
    // Output streamed while the command ran, accumulated per call.
    const updates = rec.events.filter((event) => event.type === "tool_execution_update");
    expect(updates.length).toBe(2);
    expect(updates[1]).toMatchObject({ toolCallId: start?.toolCallId, toolName: "bash" });
    expect(JSON.stringify(updates[1]?.partialResult)).toContain("ran: ls -la");

    const rec2 = recorder(session);
    await session.prompt("edit src/x.ts");
    await rec2.until(settled);
    const edit = rec2.events.find((event) => event.type === "tool_execution_end");
    expect(edit).toMatchObject({ toolName: "edit", isError: false });
    expect(JSON.stringify(edit?.result)).toContain("+new");
    // The turn's cumulative diff is surfaced; the browser uses it to refresh an open 最近一轮 Diff.
    const diff = rec2.events.find((event) => event.type === "turn_diff");
    expect(String(diff?.diff)).toContain("+++ b/src/x.ts");
  });

  it("surfaces a failed turn as an assistant error and settles", async () => {
    const b = setup();
    const session = await b.factory().create({ sessionId: "s-fail" });
    const rec = recorder(session);
    await session.prompt("fail please");
    await rec.until(settled);
    const end = rec.events.find((event) => event.type === "message_end") as { message: { stopReason?: string; errorMessage?: string } };
    expect(end.message).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("fake upstream failure") });
  });

  it("routes command approvals to the browser as confirm dialogs and forwards the answer", async () => {
    const b = setup();
    const session = await b.factory({ approvalPolicy: "on-request" }).create({ sessionId: "s-approve" });
    const rec = recorder(session);
    await session.prompt("run rm -rf build");
    const ask = await rec.until((event) => event.type === "extension_ui_request");
    expect(ask).toMatchObject({ method: "confirm", message: expect.stringContaining("rm -rf build") });
    expect(String(ask.id)).toMatch(/^codex-/);
    await session.respondUi({ id: String(ask.id), confirmed: false });
    await rec.until(settled);
    const end = rec.events.find((event) => event.type === "tool_execution_end");
    expect(end).toMatchObject({ isError: true });

    const rec2 = recorder(session);
    await session.prompt("run make");
    const ask2 = await rec2.until((event) => event.type === "extension_ui_request");
    await session.respondUi({ id: String(ask2.id), confirmed: true });
    await rec2.until(settled);
    expect(rec2.events.find((event) => event.type === "tool_execution_end")).toMatchObject({ isError: false });
  });

  it('cancels before any native input when Stop arrives during asynchronous preparation',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'stop-before-send'}),events=recorder(session);
    const prompt=expect(session.prompt('must not start')).rejects.toBeInstanceOf(DeliveryCancelledError);
    await session.abort();
    await prompt;
    expect(existsSync(join(b.codexHome,'fake-input.json'))).toBe(false);
    expect(events.events.filter(e=>e.type==='agent_start'||settled(e))).toHaveLength(0);
    await session.prompt('explicit next turn');await events.until(settled);
    expect(text(events.events)).toBe('echo: explicit next turn');
  });

  it('never borrows an unrelated same-thread turn that starts before local dispatch',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'stop-unrelated-turn'}),events=recorder(session);
    writeFileSync(join(b.codexHome,'fake-skills.json'),JSON.stringify([{cwd:b.cwd,skills:[]}]));
    writeFileSync(join(b.codexHome,'hold-skills'),'1');
    writeFileSync(join(b.codexHome,'external-during-skills'),'1');
    const prompt=expect(session.prompt('$example pending')).rejects.toBeInstanceOf(DeliveryCancelledError);
    await events.until(e=>e.type==='agent_start');
    await expect(session.steer('do not redirect')).rejects.toBeInstanceOf(DeliveryCancelledError);
    await expect(session.abort()).rejects.toThrow(/unconfirmed/i);
    writeFileSync(join(b.codexHome,'allow-skills'),'1');await prompt;
    expect(existsSync(join(b.codexHome,'fake-input.json'))).toBe(false);
    expect(existsSync(join(b.codexHome,'interrupt-log'))).toBe(false);
    expect(existsSync(join(b.codexHome,'steer-log'))).toBe(false);
  });

  it.each(['receipt','notification'])('stops the original parent exactly once when its first identity arrives by %s',async order=>{
    const b=setup(),session=await b.factory().create({sessionId:'stop-in-flight'}),events=recorder(session);
    const path=(name:string)=>join(b.codexHome,name);
    const prompt=session.prompt('fixture:stop-before-'+order);
    await expect.poll(()=>existsSync(path('start-waiting'))).toBe(true);
    const target=JSON.parse(readFileSync(path('start-waiting'),'utf8'));
    let confirmed=false;
    const aborted=Promise.all([session.abort(),session.abort()]).then(()=>{confirmed=true;});
    await session.getModels(); // Fence child notifications and premature interrupts.
    expect(confirmed).toBe(false);
    expect(existsSync(path('interrupt-log'))).toBe(false);
    expect(events.events.some(e=>e.type==='subagent_count')).toBe(true);
    writeFileSync(path('allow-start-id'),'1');
    await aborted;
    await session.abort();
    expect(readFileSync(path('interrupt-log'),'utf8').trim().split('\n').map(s=>JSON.parse(s))).toEqual([target]);
    expect(events.events.filter(settled)).toHaveLength(0);
    writeFileSync(path('allow-start-other'),'1');
    expect(await prompt).toEqual({nativeRunId:target.turnId});
    await expect(events.until(settled)).resolves.toMatchObject({aborted:true});
    expect(text(events.events)).toBe('');
    const next=recorder(session);await session.prompt('another turn');await next.until(settled);
    expect(text(next.events)).toBe('echo: another turn');
  });

  it('does not acknowledge Stop on an unidentified native start or carry that Stop into a later turn',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'unknown-start'}),events=recorder(session);
    const prompt=expect(session.prompt('fixture:stop-before-unknown')).rejects.toThrow(/unconfirmed/i);
    await expect.poll(()=>existsSync(join(b.codexHome,'start-waiting'))).toBe(true);
    const stop=expect(session.abort()).rejects.toThrow(/unconfirmed/i);
    writeFileSync(join(b.codexHome,'allow-start-id'),'1');
    await stop;await prompt;
    expect(events.events.filter(settled)).toHaveLength(0);
    await session.prompt('manual next turn');await events.until(settled);
    expect(text(events.events)).toBe('echo: manual next turn');
    expect(existsSync(join(b.codexHome,'interrupt-log'))).toBe(false);
  });

  it('does not settle or replay an interrupt when its receipt identifies another turn',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'mismatched-stop'}),events=recorder(session);
    await session.prompt('fixture:late-completion');await events.until(e=>e.type==='agent_start');
    writeFileSync(join(b.codexHome,'mismatched-stop'),'1');
    await expect(session.abort()).rejects.toThrow(/unconfirmed/i);
    await expect(session.abort()).rejects.toThrow(/unconfirmed/i);
    expect(readFileSync(join(b.codexHome,'interrupt-log'),'utf8').trim().split('\n')).toHaveLength(1);
    expect(events.events.filter(settled)).toHaveLength(0);
    writeFileSync(join(b.codexHome,'release-current-turn'),'1');await events.until(settled);
  });

  it('never converts a stale steer into a prompt or delivers it to a replacement turn after skill discovery',async()=>{
    const b=setup(),session=await b.factory().create({sessionId:'steer-generation'}),events=recorder(session);
    await expect(session.steer('no parent')).rejects.toBeInstanceOf(DeliveryCancelledError);
    expect(existsSync(join(b.codexHome,'fake-input.json'))).toBe(false);
    await session.prompt('fixture:late-completion');await events.until(e=>e.type==='agent_start');
    writeFileSync(join(b.codexHome,'fake-skills.json'),JSON.stringify([{cwd:b.cwd,skills:[]}]));
    writeFileSync(join(b.codexHome,'hold-skills'),'1');
    const steer=expect(session.steer('$example late')).rejects.toBeInstanceOf(DeliveryCancelledError);
    await expect.poll(()=>existsSync(join(b.codexHome,'skills-waiting'))).toBe(true);
    writeFileSync(join(b.codexHome,'release-current-turn'),'1');await events.until(settled);
    const next=recorder(session);await session.prompt('run delayed final tracking');await next.until(e=>e.type==='agent_start');
    writeFileSync(join(b.codexHome,'allow-skills'),'1');await steer;
    expect(existsSync(join(b.codexHome,'steer-log'))).toBe(false);
    await expect(session.steer('fixture:wrong-steer-receipt')).rejects.toThrow(/unconfirmed/i);
    expect(next.events.some(e=>e.type==='queue_update')).toBe(false);
    writeFileSync(join(b.codexHome,'allow-final'),'1');writeFileSync(join(b.codexHome,'allow-terminal'),'1');
    await next.until(settled);
  });

  it("aborts a running turn and flushes follow-ups after the turn ends", async () => {
    const b = setup();
    const session = await b.factory().create({ sessionId: "s-abort" });
    const rec = recorder(session);
    await session.prompt("first");
    await rec.until((event) => event.type === "agent_start");
    await session.abort();
    await rec.until(settled);
    expect(text(rec.events)).toBe("");

    const rec2 = recorder(session);
    await session.prompt("second");
    await rec2.until((event) => event.type === "agent_start");
    await session.followUp("third");
    await rec2.until((event) => event.type === "queue_update");
    await rec2.until((event) => event.type === "agent_settled" && text(rec2.events).includes("echo: third"));
    expect(text(rec2.events)).toContain("echo: second");
  });

  it("delivers Host queue edits through native Codex steering without a duplicate follow-up",async()=>{
    const b=setup(),factory=b.factory(),registry=new HostSessionRegistry({factory,idleTimeoutMs:0});
    try{
      const {session}=await registry.open('queue-codex');const frames:any[]=[];session.attach({send:frame=>frames.push(frame)});
      session.reservePrompt('run');await session.prompt('run','ask structured');
      await expect.poll(()=>frames.find(f=>f.event?.type==='native_request')).toBeTruthy();
      await session.enqueue('follow_up','original');const first=session.queueFrame.items[0];
      await session.changeQueue({...first,action:'edit',text:'edited steering'});
      await session.enqueue('follow_up','cancelled');await session.changeQueue({...session.queueFrame.items[1],action:'cancel'});
      await session.changeQueue({...session.queueFrame.items[0],action:'promote'});
      expect(session.queueFrame.items).toEqual([]);
      const question=frames.find(f=>f.event?.type==='native_request').event;
      await session.respondUi({id:question.id,value:'Blue'});
      await expect.poll(()=>session.isStreaming).toBe(false);
      const history=(await factory.create({sessionId:'queue-codex'})).getHistory();
      expect(frames.filter(f=>f.event?.type==='queue_update'&&f.event.steering?.includes('edited steering'))).toHaveLength(1);
      expect(JSON.stringify(await history)).not.toContain('cancelled');
      expect(frames.filter(f=>f.event?.type==='agent_start')).toHaveLength(1);
    }finally{await registry.close();}
  });

  it("renames, reports models and stats, and deletes", async () => {
    const b = setup();
    const factory = b.factory();
    const session = await factory.create({ sessionId: "s-misc" });
    const rec = recorder(session);
    await session.rename("Kitchen sink");
    expect((await factory.list())[0]).toMatchObject({ id: "s-misc", name: "Kitchen sink" });

    const models = await session.getModels();
    expect(models.models.map((m) => m.id)).toEqual(["gpt-fake", "gpt-fake-mini"]);
    // A model configured outside the catalog (custom provider) is still offered and current.
    await session.setModel("codex", "gpt-custom-terra");
    const custom = await session.getModels();
    expect(custom.current).toEqual({ provider: "codex", id: "gpt-custom-terra" });
    expect(custom.models[0]).toEqual({ provider: "codex", id: "gpt-custom-terra" });
    expect(models.current).toEqual({ provider: "codex", id: "gpt-fake" });
    await session.setModel("codex", "gpt-fake-mini");
    expect((await session.getModels()).current?.id).toBe("gpt-fake-mini");

    await session.prompt("count me");
    await rec.until(settled);
    const stats = await session.getStats();
    expect(stats.tokens.total).toBeGreaterThan(0);

    expect(await factory.delete("s-misc")).toBe(true);
    expect(await factory.list()).toEqual([]);
    expect(await factory.delete("s-misc")).toBe(false);
  });
});

describe("Codex app-server adapter: usage meters and native threads", () => {
  const benches: Bench[] = [];
  const setup = () => { const b = bench(); benches.push(b); return b; };

  afterEach(async () => {
    for (const b of benches.splice(0)) {
      for (const factory of b.factories) await factory.close();
      rmSync(b.root, { recursive: true, force: true });
    }
  });

  it("reports the account's 5h / weekly limit windows in stats and refreshes them from account/rateLimits/updated (P1)", async () => {
    const b = setup();
    const session = await b.factory().create({ sessionId: "s-limits" });
    const first = await session.getStats();
    // Classified by window length, not by the primary/secondary slot names.
    expect(first.rateLimits).toEqual({
      fiveHour: { usedPercent: 42, windowMinutes: 300, resetsAt: new Date(1_788_265_323 * 1000).toISOString() },
      weekly: { usedPercent: 61, windowMinutes: 10080, resetsAt: new Date(1_788_765_541 * 1000).toISOString() },
      plan: "plus",
    });
    const rec = recorder(session);
    await session.prompt("burn some quota");
    await rec.until(settled);
    // The fake pushes account/rateLimits/updated after every turn (usedPercent +10).
    const after = await session.getStats();
    expect(after.rateLimits?.fiveHour?.usedPercent).toBe(52);
    expect(after.contextUsage?.contextWindow).toBe(1000);
  });

  it("keeps stats usable when the server has no rate-limit data (API-key login)", async () => {
    const b = setup();
    const factory = new CodexSessionFactory({ cwd: b.cwd, cliPath: b.cliPath, codexHome: b.codexHome, env: { FAKE_CODEX_NO_LIMITS: "1" } });
    b.factories.push(factory);
    const session = await factory.create({ sessionId: "s-nolimits" });
    const stats = await session.getStats();
    expect(stats.rateLimits).toBeUndefined();
    expect(stats.tokens.total).toBe(0);
  });

  it("lists threads the VM admin started from the terminal with their source, and opens them read-only while their turn runs (P3)", async () => {
    const b = setup();
    const factory = b.factory();
    // Seed a thread the way `codex` in a terminal would: same cwd, source cli, one finished turn.
    const cliThread = { id: "11111111-2222-4333-8444-555555555555", cwd: b.cwd, createdAt: 1_700_000_000, updatedAt: 1_700_000_500, source: "cli", preview: "fix the flaky test", turns: [{ id: "t1", items: [{ type: "userMessage", id: "u1", content: [{ type: "text", text: "fix the flaky test" }] }, { type: "agentMessage", id: "a1", text: "done" }], status: "completed" }], activeExternally: true };
    const { mkdirSync, writeFileSync: write } = await import("node:fs");
    mkdirSync(b.codexHome, { recursive: true });
    write(join(b.codexHome, "fake-threads.json"), JSON.stringify({ [cliThread.id]: cliThread }));

    const listed = await factory.list();
    expect(listed).toEqual([expect.objectContaining({ id: cliThread.id, source: "cli", preview: "fix the flaky test" })]);
    // Our own threads carry the app-server source so the sidebar can tell them apart.
    const own = await factory.create({ sessionId: "s-own" });
    const rec = recorder(own);
    await own.prompt("hello");
    await rec.until(settled);
    expect((await factory.list()).find((s) => s.id === "s-own")?.source).toBe("appServer");

    // Taking over = resuming the native thread; while another process drives it we only watch.
    const taken = await factory.create({ sessionId: cliThread.id });
    expect(await taken.getState()).toMatchObject({ isStreaming: true });
    const history = await taken.getHistory();
    expect(history.entries.map((e) => e.kind)).toEqual(["user", "assistant"]);
    // No notification reaches us when the terminal's turn ends; getState re-reads the thread status.
    const stored = JSON.parse(readFileSync(join(b.codexHome, "fake-threads.json"), "utf8"));
    stored[cliThread.id].activeExternally = false;
    write(join(b.codexHome, "fake-threads.json"), JSON.stringify(stored));
    expect(await taken.getState()).toMatchObject({ isStreaming: false });
  });
});

describe("projectTurns", () => {
  it("projects Codex turns into display-ready history entries", () => {
    const entries = projectTurns([
      {
        id: "t1", status: "completed", items: [
          { type: "userMessage", id: "u1", content: [{ type: "text", text: "do it" }, { type: "image", url: "data:image/png;base64,AAAA" }] },
          { type: "reasoning", id: "r1", summary: ["thinking"], content: [] },
          { type: "commandExecution", id: "c1", command: "ls", cwd: "/w", status: "completed", aggregatedOutput: "a\nb\n", exitCode: 0, durationMs: 3 },
          { type: "fileChange", id: "f1", status: "failed", changes: [{ path: "x.ts", kind: "update", diff: "@@\n-a\n+b" }] },
          { type: "agentMessage", id: "m1", text: "done" },
        ],
      },
    ]);
    expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool", "tool", "assistant"]);
    expect(entries[0]).toMatchObject({ kind: "user", text: "do it" });
    expect(entries[1]).toMatchObject({ kind: "tool", name: "bash" });
    expect(entries[1]).not.toHaveProperty("isError", true);
    expect(entries[2]).toMatchObject({ kind: "tool", name: "edit", isError: true });
    expect(entries[3]).toMatchObject({ kind: "assistant", text: "done" });
  });
});
