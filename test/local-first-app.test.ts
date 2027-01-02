// @vitest-environment jsdom
// Run the real app controller and renderers through its public DOM/transport seams.
// Transport fixtures are synthetic; these are correctness tests, not browser SLOs.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {ConversationModels} from '../public/conversation-models.js';

type Engine = 'pi' | 'codex' | 'claude' | 'cursor' | 'grok';
type PreparationFixture = { ready: boolean; readFailures: number; reads: number };
const capabilities = { stop: true, steer: true, followUp: true, tools: true, questions: true };
const allFrames: any[] = [];
const listeners: any[] = [];
const tick = (ms = 32) => vi.advanceTimersByTimeAsync(ms);
const thread = () => document.querySelector<HTMLElement>('#thread')!;
const prompt = () => document.querySelector<HTMLTextAreaElement>('#prompt')!;
const choose = (id: string) => {
  const row = document.querySelector<HTMLElement>(`#session-list [data-session-id="${id}"]`);
  expect(row, `conversation ${id} is offered in the real sidebar`).not.toBeNull();
  row!.click();
};
function draft(text: string) { prompt().value = text; prompt().dispatchEvent(new Event('input')); }
function giant(length: number, marker: string) {
  return `${marker}\n\`\`\`typescript\n` + 'const safe = "<img src=x onerror=alert(1)>";\n'.repeat(Math.ceil(length / 30)).slice(0, length) + '\nFINAL-' + marker;
}

afterEach(() => {
  for (const [target, type, listener, options] of listeners.splice(0)) target.removeEventListener(type, listener, options);
  delete (document as any).visibilityState;
  vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
  history.replaceState(null,'','/');localStorage.clear(); sessionStorage.clear(); vi.resetModules(); allFrames.length = 0;
});
async function setup(engine: Engine = 'codex', protocol: 1 | 2 = 1, beforeBoot=(network:{workspaceGate:Promise<void>|null;showGroups:boolean;preparation:PreparationFixture|null})=>{},initialKind?:'project'|'chat') {
  const originalAdd = EventTarget.prototype.addEventListener;
  vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (this: EventTarget, type: string, listener: any, options: any) { listeners.push([this, type, listener, options]); originalAdd.call(this, type, listener, options); });
  document.documentElement.innerHTML = readFileSync('public/index.html', 'utf8');
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {} }) });
  Element.prototype.scrollTo = vi.fn();
  vi.stubGlobal('indexedDB', new IDBFactory());
  const conversations = ['a', 'b', 'c'].map(id => ({ id, name: `Conversation ${id}`, engine, workspaceKind: initialKind??(engine === 'pi' ? 'chat' : 'work'), createdAt: '2026-10-03T00:00:00Z' }));
  const syncReads: string[] = [];
  const syncStates = new Map<string, any>(conversations.map(c => [c.id, { revision: '1', runState: 'running', entries: [{ kind: 'assistant', id: c.id + '-answer', entityRevision: '1', text: 'SYNC-' + c.id }] }]));
  const network = { projects:[] as any[], sidebar:{} as any, creationGate:null as Promise<void>|null, afterCreateGate:null as Promise<void>|null, preparation:null as PreparationFixture|null, creates:[] as any[], release:{webVersion:'0.12',hostVersion:'0.11',frontendVersion:'0.13',webBackendCommit:'a'.repeat(40),hostBackendCommit:'b'.repeat(40),frontendCommit:'c'.repeat(40)} as any,showGroups:true, authStatus:200, authGate:null as Promise<void>|null, workspaceGate:null as Promise<void>|null, user: 'synthetic-local-first-user', custom: null as null | ((url: string) => any), hang: false, deferred: new Map<string, (response: Response) => void>() };
  const snapshot = (id: string) => { const state = syncStates.get(id)!; return { syncProtocol: 2, userScope:network.user, conversationId: id, sessionId: id, bindingEpoch: 'epoch-' + id, snapshotId: 'snapshot-' + id + '-' + state.revision, baseRevision: state.revision, headRevision: state.revision, olderCursor: state.olderCursor || null, sourceFreshness: 'current', lastSourceCheckAt:state.lastSourceCheckAt||'2026-10-03T00:00:00Z', runState: state.runState, entries: state.entries }; };
  const sockets: Socket[] = [];
  const transport={holdHandshake:false,replyPings:false};
  class Socket {
    static CONNECTING = 0; static OPEN = 1; readyState = 0;
    onopen: any; onmessage: any; onclose: any; onerror: any;
    constructor() { sockets.push(this); if(!transport.holdHandshake)queueMicrotask(() => {this.readyState=1;this.onopen?.();}); }
    send(text: string) { const frame=JSON.parse(text);allFrames.push(frame);if(frame.type==='ping'&&transport.replyPings)queueMicrotask(()=>this.receive({type:'pong',nonce:frame.nonce})); }
    close() { this.readyState = 3; }
    receive(frame: any) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    let data: any = {};
    if (url === '/auth/me') {
      await network.authGate;
      if(network.authStatus===401)return new Response(JSON.stringify({loginUrl:'/auth/login'}),{status:401});
      if(network.authStatus===503)return new Response(null,{status:503});
      data = { auth: true, user: network.user };
    }
    else if (url === '/api/me') data = null;
    else if(url==='/api/release')data=network.release;
    else if (url === '/api/engines') data = { chatEngines:['pi','codex'], engines: ['pi', 'codex', 'claude', 'cursor', 'grok'].map(id => ({ id, available: true, modelCatalog: Boolean(network.preparation)&&id==='codex' })) };
    else if (url === '/api/workspace') {
      if(network.preparation && ['preparation_start','preparation_get'].includes(body.action)){
        const preparing=network.preparation;
        if(body.action==='preparation_start')network.creates.push(body);
        else {
          preparing.reads++;
          if(preparing.readFailures>0){
            preparing.readFailures--;
            return new Response(JSON.stringify({error:'Temporary workspace read failure'}),{status:503});
          }
        }
        const request=network.creates.find(c=>c.operationId===body.operationId);
        if(!request)return new Response(JSON.stringify({error:'Unknown preparation'}),{status:404});
        const task={id:request.targetTaskId,engine:request.engine,workspaceKind:'project',creationState:'ready',createdAt:new Date().toISOString()};
        if(preparing.ready){
          const existing=conversations.find(c=>c.id===task.id);
          if(existing)Object.assign(existing,task);else conversations.push(task);
        }
        data={operationId:body.operationId,status:preparing.ready?'completed':'running',phase:preparing.ready?'completed':'workspace',...(preparing.ready?{task}:{})};
        return {ok:true,status:200,json:async()=>data};
      }
      if(body.action==='conversation'){
        network.creates.push(body);
        if(network.creationGate)await new Promise<void>((resolve,reject)=>{const abort=()=>reject(new DOMException('Aborted','AbortError'));init?.signal?.addEventListener('abort',abort,{once:true});network.creationGate!.then(resolve,reject).finally(()=>init?.signal?.removeEventListener('abort',abort));});
        const task={...body,creationState:'ready',cwd:'/synthetic/'+body.id,createdAt:new Date().toISOString()};conversations.push(task);
        return {ok:true,status:200,json:async()=>task};
      }
      if(network.creates.length)await network.afterCreateGate;
      await network.workspaceGate;data = ['files', 'changes'].includes(body.action) ? { state: 'local', files: [] } : { projects: network.projects, conversations, sidebar: { showGroups:network.showGroups, assignments: {}, collapsed: [], ...network.sidebar }, capabilities: { chatWorkspaces: true, ...(network.preparation?{taskPreparation:true}:{}) } };}
    // Unknown read-only sync is held, never mistaken for a valid empty snapshot.
    else if (String(url).includes('/api/conversations/')) {
      syncReads.push(String(url));
      if (protocol === 1 || network.hang) return new Promise(() => {});
      const custom = network.custom?.(String(url)); if (custom) return custom;
      const match = String(url).match(/\/api\/conversations\/([^/]+)\/(meta|page|changes|content)/)!;
      const id = match[1], action = match[2], state = syncStates.get(id)!;
      if (network.deferred.has(id)) return new Promise<Response>(resolve => network.deferred.set(id, resolve));
      if (action === 'meta') data = { ...snapshot(id), oldestAvailableRevision: '0' };
      else if (action === 'page') data = snapshot(id);
      else if (action === 'changes') {
        const from = new URL(String(url), 'http://localhost').searchParams.get('afterRevision')!;
        data = { ...snapshot(id), fromExclusive: from, throughRevision: state.revision, hasMore: false, operations: from === state.revision ? [] : state.operations || [{ opId: id + '-op-' + state.revision, revision: state.revision, entityId: id + '-answer', entityRevision: state.revision, type: 'replaceText', payload: { entry: state.entries[0] } }] };
      } else data = {};
      return new Response(JSON.stringify(data), { status: 200 });
    }
    return { ok: true, status: 200, json: async () => data };
  }));
  vi.useFakeTimers();
  beforeBoot(network);
  await import('../public/app.js'); await tick();
  sockets.at(-1)!.receive({ type: 'sessions', sessions: conversations }); await tick();
  let cursor = 0;
  const select = async (id: string, history: any[] = [{ kind: 'user', id: `${id}-u`, text: `HISTORY-${id}` }], streaming = false) => {
    choose(id); await tick();
    const socket = sockets.at(-1)!;
    socket.receive({ type: 'opened', ...(protocol===2?{syncProtocol:2,bindingEpoch:'epoch-'+id}:{}), engine, sessionId: id, capabilities, state: { isStreaming: streaming } });
    socket.receive(protocol === 2 ? { type: 'history', ...snapshot(id) } : { type: 'history', sessionId: id, entries: history }); await tick(150);
    return socket;
  };
  const emit = (socket: Socket, id: string, event: any) => socket.receive({ type: 'event', sessionId: id, cursor: ++cursor, event });
  return { sockets, select, emit, engine, network, snapshot, syncStates, syncReads, conversations, transport };
}
function assistantEvent(engine: Engine, text: string, complete = false) {
  if(engine==='codex')return complete?{type:'message_end',id:'live-answer',text,message:{role:'assistant'}}:{type:'message_update',id:'live-answer',assistantMessageEvent:{type:'text_delta',delta:text}};
  if (engine !== 'pi') return complete ? { type: 'message_completed', id: 'live-answer', text } : { type: 'message_delta', id: 'live-answer', delta: text };
  return complete ? { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } } : { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } };
}

it.each(['codex','pi'] as const)('sends an explicit %s administrator command once and retains only ordinary text for retry',async engine=>{
  const app=await setup(engine,1,undefined,'project');
  const socket=await app.select('a');
  const form=document.querySelector<HTMLFormElement>('#composer')!;
  const command='/administrator test check service';
  draft(command);await tick(250);
  expect(JSON.stringify(sessionStorage)).not.toContain('/administrator');
  form.requestSubmit();await tick();
  const sent=allFrames.filter(frame=>frame.type==='prompt');
  expect(sent).toMatchObject([{text:command}]);
  expect(thread().textContent).toContain('check service');
  expect(thread().textContent).not.toContain('/administrator');
  draft(command);form.requestSubmit();
  expect(allFrames.filter(frame=>frame.type==='prompt')).toHaveLength(1);
  draft('');
  socket.receive({type:'error',requestId:sent[0].requestId,code:'operation_failed',message:'rejected'});
  await tick();
  const recover=Array.from(thread().querySelectorAll('button')).find(button=>button.textContent==='恢复到输入框');
  expect(recover).toBeDefined();recover!.click();
  expect(prompt().value).toBe('check service');
  form.requestSubmit();
  expect(allFrames.filter(frame=>frame.type==='prompt')).toMatchObject([{text:command},{text:'check service'}]);
});

it('offers a confirmed Web-side restart from the top-left menu when the Agent socket is down',async()=>{
 const {sockets,network}=await setup();
 const socket=sockets.at(-1)!;socket.close();socket.onclose({code:1006});
 const fallback=vi.mocked(fetch).getMockImplementation()!;
 const confirm=vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
 vi.stubGlobal('confirm',confirm);
 const posts:string[]=[];
 vi.mocked(fetch).mockImplementation(async(url,opts)=>{
  if(!String(url).startsWith('/api/restart'))return fallback(url,opts);
  if(opts?.method==='POST'){
   const {id}=JSON.parse(String(opts.body));posts.push(id);
   return Response.json({operation:{id,phase:'scheduled'}},{status:202});
  }
  const operation=posts.length?{id:posts[0],phase:'succeeded'}:null;
  return Response.json({available:true,busy:false,operation});
 });
 draft('/restart');
 const open=()=>document.querySelector<HTMLButtonElement>('#brand-menu-btn')!.click();
 const item=document.querySelector<HTMLButtonElement>('#brand-menu [role="menuitem"]#restart-btn')!;
 expect(item.textContent).toContain('重启 Host + Web');
 open();item.click();await tick();
 expect(confirm).toHaveBeenCalledOnce();expect(posts).toHaveLength(0);
 expect(document.querySelector('#brand-menu-btn')!.getAttribute('aria-expanded')).toBe('false');
 open();item.click();await tick();
 expect(posts).toHaveLength(1);
 const post=vi.mocked(fetch).mock.calls.find(([url,init])=>url==='/api/restart'&&init?.method==='POST')!;
 expect(new Headers(post[1]?.headers).get('x-coffee-expected-scope')).toBe(network.user);
 expect(prompt().value).toBe('/restart');
 expect(allFrames.filter(f=>['prompt','steer','follow_up'].includes(f.type))).toEqual([]);
});

it('keeps active input queued after an unrelated operation error', async () => {
  const app = await setup(), socket = await app.select('a', undefined, true);
  socket.receive({type:'error',code:'operation_failed',requestId:'unrelated',message:'Auxiliary operation failed'});
  draft('next instruction');
  document.querySelector('#composer')!.dispatchEvent(new Event('submit', {cancelable:true}));
  expect(allFrames.filter(f=>f.type==='prompt')).toMatchObject([{mode:'follow_up',text:'next instruction'}]);
});

describe('idle connection recovery at the app-controller seam', () => {
  const cases=(['pi','codex'] as const).flatMap(engine=>(['chat','project'] as const).flatMap(kind=>
    [true,false].flatMap(ack=>[true,false].map(streamed=>({engine,kind,ack,streamed})))));
  it.each(cases)('resumes retained $engine $kind output with no retransmission (ack=$ack, streamed=$streamed)',async({engine,kind,ack,streamed})=>{
    const app=await setup(engine,1,undefined,kind);
    expect(app.conversations[0]).toMatchObject({id:'a',engine,workspaceKind:kind});
    choose('a');await tick();
    const first=app.sockets.at(-1)!;
    const opening={type:'opened',sessionId:'a',engine,capabilities,eventEpoch:'stream-a',cursor:0,state:{isStreaming:false}};
    const history={type:'history',sessionId:'a',entries:[{kind:'assistant',id:'old',text:'previous history'}]};
    first.receive(opening);first.receive(history);await tick();
    draft('one submission');
    document.querySelector('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
    const sent=allFrames.filter(f=>f.type==='prompt');
    expect(sent).toHaveLength(1);
    if(ack)first.receive({type:'ack',operation:'prompt',sessionId:'a',requestId:sent[0].requestId});
    app.emit(first,'a',{type:'agent_start'});
    if(streamed)app.emit(first,'a',assistantEvent(engine,'first fragment'));
    await tick();
    draft('draft while away');
    const original=thread().querySelectorAll('.msg.assistant')[streamed?1:0];
    expect(original.textContent).toContain(streamed?'first fragment':'previous history');
    const after=streamed?2:1;
    first.close();first.onclose({code:1006});
    window.dispatchEvent(new Event('pageshow'));await tick();
    expect(allFrames.filter(f=>f.type==='open').at(-1)).toMatchObject({sessionId:'a',resume:{eventEpoch:'stream-a',after}});
    const next=app.sockets.at(-1)!;
    next.receive({...opening,cursor:after+1,resumedAfter:after,state:{isStreaming:true}});
    expect(original.isConnected).toBe(true);
    next.receive(history);
    next.receive({type:'event',sessionId:'a',cursor:after,event:assistantEvent(engine,'duplicated fragment')});
    if(!streamed)app.emit(next,'a',assistantEvent(engine,'first fragment'));
    app.emit(next,'a',assistantEvent(engine,' last fragment'));await tick();
    expect(original.isConnected).toBe(true);
    expect(thread().textContent).toContain('first fragment last fragment');
    if(streamed)expect(original.textContent).toContain('first fragment last fragment');
    expect(thread().textContent).not.toContain('duplicated fragment');
    expect(prompt().value).toBe('draft while away');
    expect(location.pathname).toBe('/conversations/a');
    expect(allFrames.filter(f=>f.type==='prompt')).toHaveLength(1);
    expect(allFrames.some(f=>f.type==='abort')).toBe(false);
  });
  it('recovers an existing conversation whose socket answers heartbeats but never delivers history',async()=>{
    const app=await setup();
    app.transport.replyPings=true;
    choose('a');await tick();
    const stalled=app.sockets.at(-1)!;
    stalled.receive({type:'opened',sessionId:'a',engine:'codex',capabilities,state:{isStreaming:true}});
    draft('keep this instruction');
    await tick(21000);
    const recovered=app.sockets.at(-1)!;
    expect(recovered).not.toBe(stalled);
    expect(allFrames.filter(f=>f.type==='open').at(-1)).toMatchObject({sessionId:'a'});
    recovered.receive({type:'opened',sessionId:'a',engine:'codex',capabilities,state:{isStreaming:true}});
    recovered.receive({type:'history',sessionId:'a',entries:[{kind:'assistant',text:'Recovered output'}]});
    await tick();
    expect(thread().textContent).toContain('Recovered output');
    expect(prompt().value).toBe('keep this instruction');
    expect(allFrames.filter(f=>f.type==='prompt')).toEqual([]);
  });
  it('accepts new Host cursors after reconnect while retaining indexed history', async()=>{
    const app=await setup('codex',2), first=await app.select('a');
    first.receive({type:'event',sessionId:'a',cursor:90,event:{type:'agent_settled'}});
    first.close();first.onclose?.({code:1006});
    window.dispatchEvent(new Event('focus'));await tick();
    const next=app.sockets.at(-1)!;
    next.receive({type:'opened',syncProtocol:2,bindingEpoch:'epoch-a',sessionId:'a',engine:'codex',capabilities,state:{isStreaming:false},cursor:0});
    next.receive({type:'history',sessionId:'a',...app.snapshot('a')});await tick();
    next.receive({type:'event',sessionId:'a',cursor:1,event:{type:'agent_start'}});
    draft('after restart');document.querySelector('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
    expect(allFrames.filter(f=>f.type==='prompt')).toMatchObject([{mode:'follow_up'}]);
  });
  it.each(['focus','pageshow','resume'])('restores the selected reply on %s before a throttled retry, without navigation',async event=>{
    const app=await setup();const socket=await app.select('b');draft('Unsent draft for B');
    socket.close();socket.onclose?.({code:1006});
    (event==='resume'?document:window).dispatchEvent(new Event(event));
    await tick();
    const restored=app.sockets.at(-1)!;
    expect(restored,'wake must reconnect without waiting for the scheduled retry').not.toBe(socket);
    restored.receive({type:'opened',sessionId:'b',engine:'codex',capabilities,state:{isStreaming:false}});
    restored.receive({type:'history',sessionId:'b',entries:[{kind:'assistant',text:'Latest reply while away'}]});await tick(150);
    expect(thread().textContent).toContain('Latest reply while away');
    expect(prompt().value).toBe('Unsent draft for B');
    expect(location.pathname).toBe('/conversations/b');
  });
  it('recovers a silent socket handshake after returning from background without navigation',async()=>{
    const app=await setup();await app.select('b');draft('Keep my B draft');
    window.dispatchEvent(new Event('online'));await tick();
    const old=app.sockets.at(-1)!;
    // A network handover may leave readyState CONNECTING without an error/close event.
    app.transport.holdHandshake=true;old.close();old.onclose?.({code:1006});await tick(1500);
    const stuck=app.sockets.at(-1)!;
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
    vi.setSystemTime(Date.now()+60000);app.transport.holdHandshake=false;
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    document.dispatchEvent(new Event('visibilitychange'));await tick();
    const recovered=app.sockets.at(-1)!;
    expect(recovered,'stalled handshake must not require navigating to another conversation').not.toBe(stuck);
    recovered.receive({type:'opened',sessionId:'b',engine:'codex',capabilities,state:{isStreaming:false}});
    recovered.receive({type:'history',sessionId:'b',entries:[{kind:'assistant',text:'Reply after background'}]});await tick(150);
    expect(thread().textContent).toContain('Reply after background');expect(prompt().value).toBe('Keep my B draft');
  });
  it('retries a suspended identity request after wake without bypassing identity checks',async()=>{
    const app=await setup();const old=await app.select('b');
    app.network.authGate=new Promise(()=>{});old.close();old.onclose?.({code:1006});
    window.dispatchEvent(new Event('focus'));await tick();
    app.network.authGate=null;
    await tick(15000);window.dispatchEvent(new Event('focus'));await tick(1500);
    expect(app.sockets.at(-1),'stalled identity fetch must not block recovery forever').not.toBe(old);
    expect(location.pathname).toBe('/conversations/b');
  });

  it('keeps history, chosen model and unsent text through a temporary identity failure',async()=>{
    const app=await setup('codex',2);
    const socket=await app.select('a');
    const model={provider:'codex',id:'chosen-model'};
    const settings={type:'models',sessionId:'a',models:[model],current:model,thinkingLevel:'high',thinkingLevels:['medium','high']};
    socket.receive(settings);
    await tick(150);
    draft('unsent message');
    const oldHandler=socket.onmessage;
    app.network.authStatus=503;
    socket.close();socket.onclose?.({code:1006});
    window.dispatchEvent(new Event('focus'));
    await tick();
    oldHandler({data:JSON.stringify({...settings,current:{provider:'pi',id:'late-model'}})});
    oldHandler({data:JSON.stringify({type:'history',...app.snapshot('a'),entries:[]})});
    expect(thread().textContent).toContain('SYNC-a');
    expect(prompt().value).toBe('unsent message');
    expect(document.querySelector('#agent-name')!.textContent).toBe('chosen-model');
    expect(app.sockets.at(-1)).toBe(socket);

    app.network.authStatus=200;
    window.dispatchEvent(new Event('focus'));await tick();
    const recovered=app.sockets.at(-1)!;
    expect(recovered).not.toBe(socket);
    expect(allFrames.findLast(f=>f.type==='open')).toMatchObject({sessionId:'a'});
    recovered.receive({type:'opened',engine:'codex',sessionId:'a',capabilities:{...capabilities,models:true,thinking:true},state:{},syncProtocol:2,bindingEpoch:'epoch-a'});
    recovered.receive({type:'history',sessionId:'a',...app.snapshot('a')});
    recovered.receive(settings);
    await tick(150);
    expect(thread().textContent).toContain('SYNC-a');
    expect(prompt().value).toBe('unsent message');
    expect(document.querySelector('#agent-name')!.textContent).toBe('chosen-model');
    expect(document.querySelector('#agent-thinking-value')!.textContent).toBe('high');
    expect(allFrames.filter(f=>['set_model','set_thinking','prompt'].includes(f.type))).toEqual([]);
    document.querySelector('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
    expect(allFrames.filter(f=>f.type==='prompt')).toMatchObject([{text:'unsent message'}]);
  });

  it('keeps the page and scoped draft after a reconnect detects expired login',async()=>{
    const app=await setup();
    app.network.projects=[{id:'private-repository',name:'Private repository'}];
    const socket=await app.select('b');
    socket.receive({type:'history',sessionId:'b',entries:[{kind:'assistant',text:'Protected conversation text'}]});
    await tick(150);expect(thread().textContent).toContain('Protected conversation text');
    const projectSelect=document.querySelector<HTMLSelectElement>('#project-select')!;
    const branch=document.querySelector<HTMLInputElement>('#start-branch')!;
    const runner=document.querySelector<HTMLDialogElement>('#runners-dialog')!;
    const password=document.querySelector<HTMLInputElement>('#runner-password')!;
    expect(projectSelect.textContent).toContain('Private repository');
    branch.value='private-branch';runner.setAttribute('open','');password.value='synthetic-secret';
    draft('Unsent text before login expired');
    const count=app.sockets.length;
    app.network.authStatus=401;socket.close();socket.onclose?.({code:1006});
    window.dispatchEvent(new Event('focus'));await tick();

    const login=document.querySelector<HTMLAnchorElement>('#conn-banner a');
    expect(login?.textContent).toBe('重新登录');
    expect(login?.getAttribute('href')).toBe('/auth/login?returnTo=%2Fconversations%2Fb');
    expect(location.pathname).toBe('/conversations/b');
    expect(app.sockets).toHaveLength(count);
    expect(thread().textContent).not.toContain('Protected conversation text');
    expect(document.querySelectorAll('#session-list [data-session-id]')).toHaveLength(0);
    expect(projectSelect.textContent).not.toContain('Private repository');
    expect(branch.value).toBe('');
    expect(runner.open).toBe(false);
    expect(password.value).toBe('');
    expect(prompt().disabled).toBe(true);
    expect(prompt().value).toBe('');

    app.network.authStatus=200;window.dispatchEvent(new Event('focus'));await tick();
    expect(app.sockets).toHaveLength(count+1);
    expect(prompt().disabled).toBe(false);
    expect(prompt().value).toBe('Unsent text before login expired');
    expect(document.querySelector('#conn-banner a')).toBeNull();
    expect(allFrames.filter(f=>f.type==='prompt')).toHaveLength(0);
  });
  it.each([['before',false],['after',false],['before',true]] as const)(
   'keeps recovered history when models arrive %s late workspace metadata after a 401 (new account: %s)',async(order,otherAccount)=>{
    const app=await setup('codex',1,()=>{},'project');
    const initial=await app.select('b',[{kind:'assistant',text:'OLD-PRIVATE-VIEW'}]);
    const late=initial.onmessage;
    draft('unsent draft B');
    const wake=async()=>{window.dispatchEvent(new Event('focus'));await tick(100);};
    app.network.authStatus=401;
    initial.close();initial.onclose({code:1006});await wake();
    expect(thread().textContent).not.toContain('OLD-PRIVATE-VIEW');
    expect(prompt().value).toBe('');
    const list=Promise.withResolvers<void>();
    if(otherAccount)app.network.user='different-recovery-account';
    app.network.workspaceGate=list.promise;app.network.authStatus=200;await wake();
    const socket=app.sockets.at(-1)!;
    expect(socket).not.toBe(initial);
    expect(allFrames.findLast(frame=>frame.type==='open')).toMatchObject({sessionId:'b'});
    socket.receive({type:'sessions',sessions:app.conversations});
    socket.receive({type:'opened',sessionId:'b',engine:'codex',capabilities:{...capabilities,models:true},state:{}});
    socket.receive({type:'history',sessionId:'b',entries:[{kind:'assistant',text:'FRESH-REPLY-B'}]});
    const model=()=>socket.receive({type:'models',sessionId:'b',requestId:allFrames.findLast(f=>f.type==='get_models')?.requestId,
      models:[{provider:'codex',id:'gpt-6-luna'}],current:{provider:'codex',id:'gpt-6-luna'}});
    if(order==='before')model();
    await tick(160);
    expect(thread().textContent).toContain('FRESH-REPLY-B');
    if(order==='before')expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6-luna');
    list.resolve();await tick(250);
    if(order==='after'){model();await tick();}
    late({data:JSON.stringify({type:'history',sessionId:'b',entries:[{kind:'assistant',text:'OLD-PRIVATE-VIEW'}]})});
    await tick();
    expect(thread().textContent).toContain('FRESH-REPLY-B');
    expect(thread().textContent).not.toContain('OLD-PRIVATE-VIEW');
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6-luna');
    expect(prompt().value).toBe(otherAccount?'':'unsent draft B');
    expect(prompt().disabled).toBe(false);
    expect(allFrames.filter(f=>['prompt','set_model','set_thinking'].includes(f.type))).toEqual([]);
    // Actual replacements and archive notices must still retire the view.
    Object.assign(app.conversations[1],order==='after'?{archived:true}:{nativeBinding:{id:'replacement-B'}});
    socket.receive({type:'sessions',sessions:app.conversations});await tick(100);
    expect(thread().textContent).not.toContain('FRESH-REPLY-B');
    expect(document.querySelector('#agent-name')?.textContent).not.toBe('gpt-6-luna');
  });
  it('retires a rebound indexed conversation even when the preview timer ran before the first workspace list',async()=>{
    const app=await setup('codex',2,()=>{},'project');
    const first=await app.select('b');
    draft('pending indexed draft');
    const wake=async()=>{window.dispatchEvent(new Event('focus'));await tick(100);};
    app.network.authStatus=401;first.close();first.onclose({code:1006});await wake();
    expect(thread().textContent).not.toContain('SYNC-b');
    const gate=Promise.withResolvers<void>();
    let nativeId='first-native-b';
    const original=vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async(url,init)=>{
      const response=await original(url,init);
      if(url!=='/api/workspace'||init?.body)return response;
      // Real workspace responses do not share mutable rows between reads.
      const state=await response.json();
      return Response.json({...state,conversations:state.conversations.map((task:any)=>
        task.id==='b'?{...task,nativeBinding:{id:nativeId}}:task)});
    });
    app.network.workspaceGate=gate.promise;app.network.authStatus=200;await wake();
    const socket=app.sockets.at(-1)!;
    const refresh=()=>socket.receive({type:'sessions',sessions:app.conversations});
    refresh();
    socket.receive({type:'opened',engine:'codex',sessionId:'b',state:{},capabilities:{...capabilities,models:true},
      syncProtocol:2,bindingEpoch:'epoch-b'});
    socket.receive({type:'history',...app.snapshot('b')});
    socket.receive({type:'models',sessionId:'b',current:{provider:'codex',id:'gpt-6-luna'},models:[]});
    await tick(750);
    expect(thread().textContent).toContain('SYNC-b');
    gate.resolve();await tick(400);
    refresh();await tick(150);
    expect(thread().textContent).toContain('SYNC-b');
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6-luna');
    nativeId='replacement-native-b';refresh();await tick(150);
    expect.soft(thread().textContent).not.toContain('SYNC-b');
    expect.soft(document.querySelector('#agent-name')?.textContent).not.toBe('gpt-6-luna');
    expect(prompt().value).toBe('pending indexed draft');
    expect(allFrames.filter(f=>['prompt','set_model','set_thinking'].includes(f.type))).toEqual([]);
  });
  it('coalesces overlapping wake events while identity verification is pending',async()=>{
    const app=await setup();const socket=await app.select('a');socket.close();socket.onclose?.({code:1006});
    let release!:()=>void;app.network.authGate=new Promise<void>(resolve=>{release=resolve;});
    const requests=()=>vi.mocked(fetch).mock.calls.filter(([url])=>url==='/auth/me').length;
    const before=requests(),count=app.sockets.length;
    window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('pageshow'));document.dispatchEvent(new Event('resume'));window.dispatchEvent(new Event('online'));await tick();
    expect(requests()-before).toBe(1);expect(app.sockets.length).toBe(count);
    release();await tick();expect(app.sockets.length).toBe(count+1);
  });
  it('checks account changes on wake even when the old socket still answers pings',async()=>{
    const app=await setup('pi'), old=await app.select('a');
    app.transport.replyPings=true;
    draft('draft for the prior account');
    expect(thread().textContent).toContain('HISTORY-a');
    app.network.user='second-synthetic-account';
    document.dispatchEvent(new Event('resume'));await tick(100);
    expect(old.readyState).toBe(3);
    expect(thread().textContent).not.toContain('HISTORY-a');
    expect(prompt().value).toBe('');
    expect(allFrames.filter(f=>f.type==='prompt')).toEqual([]);
  });
  it('probes a healthy unfocused socket without reopening or repeating metadata reads',async()=>{
    const app=await setup();const socket=await app.select('a');const count=app.sockets.length;const writes=vi.spyOn(socket,'send');
    window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('pageshow'));document.dispatchEvent(new Event('resume'));await tick();
    expect(app.sockets.length).toBe(count);expect(app.sockets.at(-1)).toBe(socket);
    const frames=writes.mock.calls.map(([raw])=>JSON.parse(raw));
    expect(frames.filter(f=>f.type==='ping')).toHaveLength(1);
    expect(frames.filter(f=>f.type==='list_sessions')).toHaveLength(1);
    expect(frames.some(f=>f.type==='open')).toBe(false);
    const ping=frames.find(f=>f.type==='ping');socket.receive({type:'pong',nonce:ping.nonce});await tick(10000);
    expect(app.sockets.length).toBe(count);
  });
});

describe('Skill menu recovery',()=>{
 it.each([
  ['/refocus 核对目标', '$refocus 核对目标'],
  ['/cat-skills:fresh-agent 核对目标\n保留第二行', '$cat-skills:fresh-agent 核对目标\n保留第二行'],
  ['/fresh-agent 核对目标', '$cat-skills:fresh-agent 核对目标'],
  ['/skill:refocus 核对目标', '$refocus 核对目标'],
  ['$refocus 核对目标', '$refocus 核对目标'],
 ])('sends Codex Skill input from %s using the same native invocation',async (input,expected)=>{
  const app=await setup();
  const socket=await app.select('a');
  socket.receive({type:'commands',commands:[
   {name:'refocus',invocation:'$refocus',source:'skill'},
   {name:'cat-skills:fresh-agent',invocation:'$cat-skills:fresh-agent',source:'skill'},
  ]});
  draft(input);
  document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
  expect(allFrames.filter(frame=>frame.type==='prompt')).toMatchObject([{text:expected}]);
 });
 it.each([false,true])('holds a pasted skill command until the catalog arrives, with draft edits=%s',async edit=>{
  const app=await setup();
  const socket=await app.select('a');
  socket.receive({type:'opened',sessionId:'a',engine:'codex',capabilities:{...capabilities,commands:true},state:{isStreaming:false}});
  socket.receive({type:'history',sessionId:'a',entries:[]});
  draft('/tdd 修复问题');
  document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
  expect(prompt().value).toBe('/tdd 修复问题');
  expect(allFrames.filter(frame=>frame.type==='prompt')).toHaveLength(0);
  if(edit)draft('/tdd 一份新的草稿');
  socket.receive({type:'commands',commands:[{name:'tdd',invocation:'$tdd',source:'skill'}]});
  expect(allFrames.filter(frame=>frame.type==='prompt')).toMatchObject(edit?[]:[{text:'$tdd 修复问题'}]);
  if(edit)expect(prompt().value).toBe('/tdd 一份新的草稿');
 });
 it('retains unknown and ambiguous slash drafts and gives reserved commands precedence',async()=>{
  const app=await setup();
  const socket=await app.select('a');
  socket.receive({type:'commands',commands:['goal','logout','one:check','two:check'].map(name=>({name,invocation:'$'+name,source:'skill'}))});
  const form=document.querySelector<HTMLFormElement>('#composer')!;
  for(const input of ['/missing request','/check request','/logout']){
   draft(input);form.requestSubmit();
   expect(prompt().value).toBe(input);
   expect(allFrames.filter(frame=>frame.type==='prompt')).toHaveLength(0);
  }
  draft('/goal finish this');form.requestSubmit();
  expect(allFrames.filter(frame=>frame.type==='agent_command')).toContainEqual(expect.objectContaining({name:'goal',args:'finish this'}));
  expect(allFrames.filter(frame=>frame.type==='prompt')).toHaveLength(0);
 });
 it('offers remote help without a separate desktop mode or slash command',async()=>{
  const app=await setup();const socket=await app.select('a');
  socket.receive({type:'commands',commands:[]});
  draft('/');await tick();
  expect(document.querySelector('#slash')?.textContent).toContain('/sshme');
  expect(document.querySelector('#slash')?.textContent).not.toContain('/desktop');
  const options=[...document.querySelectorAll<HTMLInputElement>('#sshme-form input[type=checkbox]')];
  expect(options.map(box=>box.id)).toEqual(['sshme-borrow']);
  expect(options[0].checked).toBe(false);
  expect(options[0].closest('label')?.textContent).toContain('仅本次项目测试');
  expect(document.querySelector("#desktop-btn")).toBeNull();
 });
 it('offers a retry after command discovery fails and then shows refocus without navigating',async()=>{
  const app=await setup();const socket=await app.select('a');
  socket.receive({type:'opened',sessionId:'a',engine:'codex',capabilities:{...capabilities,commands:true},state:{isStreaming:false}});await tick();
  socket.receive({type:'error',code:'metadata_unavailable',operation:'get_commands',message:'timeout'});
  draft('/refocus');await tick();
  const retry=[...document.querySelectorAll<HTMLButtonElement>('#slash button')].find(b=>b.textContent==='重新读取命令');
  expect(retry,'a transient metadata failure needs a local recovery action').toBeDefined();
  const before=allFrames.filter(f=>f.type==='get_commands').length;retry!.click();await tick();
  expect(allFrames.filter(f=>f.type==='get_commands')).toHaveLength(before+1);
  socket.receive({type:'commands',commands:[{name:'refocus',invocation:'$refocus',source:'skill',description:'Re-anchor requirements'}]});await tick();
  expect(document.querySelector('#slash')?.textContent).toContain('$refocus');expect(location.pathname).toBe('/conversations/a');
 });
});

describe('actual app local-first live output', () => {
  it.each([false,true])('places an older task with today’s conversation under Today in grouped=%s',async grouped=>{
    const app=await setup('codex',2,network=>{network.showGroups=grouped;});
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    Object.assign(app.conversations[0],{createdAt:'2026-10-04T13:24:27Z',lastActivityAt:'2026-10-06T11:04:02Z'});
    Object.assign(app.conversations[1],{createdAt:'2026-10-05T10:00:00Z',lastActivityAt:'2026-10-05T11:00:00Z'});
    Object.assign(app.conversations[2],{createdAt:'2026-10-03T00:00:00Z'});
    const native=app.conversations.map(c=>({...c,lastActivityAt:undefined,updatedAt:c.createdAt,running:c.id==='a'}));
    app.sockets.at(-1)!.receive({type:'sessions',sessions:native});await tick();
    const ids=()=>[...document.querySelectorAll('#session-list [data-session-id]')].map(n=>n.getAttribute('data-session-id'));
    expect(ids()).toEqual(['a','b','c']);
    expect(document.querySelector('[data-session-id="a"]')?.previousElementSibling?.textContent).toBe('今天');
    app.sockets.at(-1)!.receive({type:'sessions',sessions:native.map(c=>({...c,updatedAt:c.id==='c'?c.updatedAt:'2026-10-06T12:01:00Z',attention:c.id==='b'?'waiting':undefined}))});await tick();
    expect(ids()).toEqual(['a','b','c']);
    expect(document.querySelector('[data-session-id="b"]')?.previousElementSibling?.textContent).toBe('昨天');
  });

  it('restores the completed coffee icon from Host status without unread attention after reload',async()=>{
    const app=await setup('codex',2);
    const rows=app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'a-run-1'}:{})}));
    app.sockets.at(-1)!.receive({type:'sessions',sessions:rows});await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    expect(document.querySelector('[data-session-id="a"]')?.textContent).toContain('已完成');
    expect(document.querySelector('[data-session-id="a"]')?.textContent).toContain('待查看');
    app.sockets.at(-1)!.receive({type:'sessions',sessions:rows.map(c=>({...c,running:c.id==='a',attention:'finished'}))});await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
    app.sockets.at(-1)!.receive({type:'sessions',sessions:rows.map(c=>({...c,runStatus:'interrupted'}))});await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it('acknowledges indexed completion only after fresh latest history is rendered',async()=>{
    const app=await setup('codex',2);
    const state=app.syncStates.get('a')!;
    state.runState='settled';state.lastSourceCheckAt='2026-10-03T00:00:00Z';
    const rows=app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'a-run-1',completedAt:'2026-10-03T01:00:00Z'}:{})}));
    app.sockets.at(-1)!.receive({type:'sessions',sessions:rows});await tick();
    const socket=await app.select('a');
    expect(thread().textContent).toContain('SYNC-a');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    state.lastSourceCheckAt='2026-10-03T02:00:00Z';
    socket.receive({type:'sync_changed',sessionId:'a',bindingEpoch:'epoch-a'});await tick(500);
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
    // A delayed summary for the same run cannot resurrect the reminder.
    socket.receive({type:'sessions',sessions:rows});await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
    const scroller=document.querySelector<HTMLElement>('#scroller')!;
    Object.defineProperties(scroller,{scrollHeight:{value:1000,configurable:true},clientHeight:{value:100,configurable:true}});
    scroller.scrollTop=0;scroller.dispatchEvent(new Event('scroll'));
    rows[0]={...rows[0],completionId:'a-run-2',completedAt:'2026-10-03T03:00:00Z'};
    state.revision='2';state.lastSourceCheckAt='2026-10-03T04:00:00Z';state.entries=[{kind:'assistant',id:'a-answer-2',entityRevision:'2',text:'NEW-RESULT'}];
    socket.receive({type:'sessions',sessions:rows});
    socket.receive({type:'history',...app.snapshot('a')});await tick(500);
    expect(thread().textContent).toContain('NEW-RESULT');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    scroller.scrollTop=900;scroller.dispatchEvent(new Event('scroll'));await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it.each(['pi','codex'] as const)('reads a live %s completion only after pending native renders finish',async engine=>{
    const app=await setup(engine,1),socket=await app.select('a',[],true);
    app.emit(socket,'a',{type:engine==='pi'?'agent_start':'run_started'});
    socket.receive({type:'sessions',sessions:app.conversations.map(c=>({...c,running:c.id==='a',runStatus:c.id==='a'?'running':undefined}))});
    app.emit(socket,'a',assistantEvent(engine,'LIVE-COMPLETED-REPLY',true));
    app.emit(socket,'a',{type:engine==='pi'?'agent_settled':'run_completed',status:'completed'});
    socket.receive({type:'sessions',sessions:app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'live-run-1'}:{})}))});
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    await tick(150);
    expect(thread().textContent).toContain('LIVE-COMPLETED-REPLY');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it('does not assign a first completion to an older unbound native export',async()=>{
    const app=await setup('codex',1);
    choose('a');await tick();const socket=app.sockets.at(-1)!;
    socket.receive({type:'sessions',sessions:app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'first-result'}:{})}))});
    socket.receive({type:'opened',sessionId:'a',engine:'codex',capabilities,state:{isStreaming:false}});
    socket.receive({type:'history',sessionId:'a',completionId:null,entries:[{kind:'user',id:'old-user',text:'OLD-EXPORT'}]});await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    socket.receive({type:'history',sessionId:'a',completionId:'first-result',entries:[{kind:'assistant',id:'new-answer',text:'ACTUAL-RESULT'}]});await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it('keeps a long completed reply unread until its latest content segment is viewed',async()=>{
    const app=await setup('codex',2),state=app.syncStates.get('a')!;
    state.runState='settled';state.lastSourceCheckAt='2026-10-03T02:00:00Z';
    state.entries=[{kind:'assistant',id:'long-answer',entityRevision:'1',text:'OLD-SEGMENT',contentOffset:0,contentLength:5000,contentTruncated:true}];
    app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'long-result',completedAt:'2026-10-03T01:00:00Z'}:{})}))});
    app.network.custom=url=>{
      if(!url.includes('/content'))return;
      const offset=Number(new URL(url,'http://localhost').searchParams.get('offset')),text='L'.repeat(5000-offset);
      return new Response(JSON.stringify({...app.snapshot('a'),entityId:'long-answer',entityRevision:'1',encoding:'utf-16',offset,nextOffset:5000,totalLength:5000,text}),{status:200});
    };
    await app.select('a');
    expect(thread().textContent).toContain('OLD-SEGMENT');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    const latest=[...thread().querySelectorAll<HTMLButtonElement>('.content-page-trigger')].find(button=>button.textContent==='最新内容')!;
    latest.click();await tick();
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it('acknowledges a completion replayed after an older native export finishes',async()=>{
    const app=await setup('codex',1);choose('a');await tick();const socket=app.sockets.at(-1)!;
    socket.receive({type:'sessions',sessions:app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'replayed-result'}:{})}))});
    socket.receive({type:'opened',sessionId:'a',engine:'codex',cursor:3,capabilities,state:{isStreaming:false}});
    socket.receive({type:'history',sessionId:'a',completionId:null,entries:[{kind:'user',id:'old-user',text:'OLD-EXPORT'}]});
    app.emit(socket,'a',{type:'run_started'});
    app.emit(socket,'a',assistantEvent('codex','REPLAYED-COMPLETED-REPLY',true));
    app.emit(socket,'a',{type:'run_completed',status:'completed'});
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    await tick(150);
    expect(thread().textContent).toContain('REPLAYED-COMPLETED-REPLY');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it.each(['pi','codex'] as const)('does not acknowledge a later %s run during partial replay',async engine=>{
    const app=await setup(engine,1);choose('a');await tick();const socket=app.sockets.at(-1)!;
    socket.receive({type:'sessions',sessions:app.conversations.map(c=>({...c,running:false,...(c.id==='a'?{runStatus:'settled',completionId:'second-replay-result'}:{})}))});
    socket.receive({type:'opened',sessionId:'a',engine,cursor:6,capabilities,state:{isStreaming:false}});
    socket.receive({type:'history',sessionId:'a',completionId:null,entries:[{kind:'user',id:'old-user',text:'OLD-EXPORT'}]});
    const start={type:engine==='pi'?'agent_start':'run_started'},end={type:engine==='pi'?'agent_settled':'run_completed',status:'completed'};
    app.emit(socket,'a',start);app.emit(socket,'a',assistantEvent(engine,'FIRST-REPLAY-REPLY',true));app.emit(socket,'a',end);await tick(150);
    expect(thread().textContent).toContain('FIRST-REPLAY-REPLY');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).not.toBeNull();
    app.emit(socket,'a',start);app.emit(socket,'a',assistantEvent(engine,'LATEST-REPLAY-REPLY',true));app.emit(socket,'a',end);await tick(150);
    expect(thread().textContent).toContain('LATEST-REPLAY-REPLY');
    expect(document.querySelector('[data-session-id="a"] .finished-coffee')).toBeNull();
  });

  it('restores the model after verified page reload before native attachment replies',async()=>{
    await setup('codex',2,network=>{
      network.workspaceGate=new Promise<void>(()=>{});
      const cache=new ConversationModels();cache.setScope('synthetic-local-first-user');
      cache.put('a',{current:{provider:'codex',id:'gpt-6.1-sol'},thinkingLevel:'medium'},{engine:'codex',fingerprint:JSON.stringify(['codex',null,null])});
      history.replaceState(null,'','/conversations/a');
    });
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6.1-sol');
    expect(allFrames.some(f=>f.type==='open')).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('#agent-model-row')?.disabled).toBe(true);
  });

  it.each(['pi','codex','claude','cursor','grok'] as const)('immediately restores the selected %s conversation model while its connection is pending',async engine=>{
    const app=await setup(engine,2);
    const model=(id:string)=>({type:'models',models:[{provider:'codex',id,name:id}],current:{provider:'codex',id},thinkingLevel:'medium',thinkingLevels:['medium']});
    const a=await app.select('a');a.receive(model('gpt-6.1-sol'));await tick();
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6.1-sol');
    const b=await app.select('b');b.receive(model('gpt-6-luna'));await tick();
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6-luna');
    app.network.authGate=new Promise<void>(()=>{});
    choose('a');
    expect(document.querySelector('#agent-name')?.textContent,'switch must use A’s last model before any auth/socket reply').toBe('gpt-6.1-sol');
    expect(allFrames.filter(frame=>frame.type==='set_model')).toHaveLength(0);
  });

  it('keeps a recalled model through native open, rejects old sockets, then corrects it from the selected session',async()=>{
    const app=await setup('codex',2);
    const model=(id:string)=>({type:'models',models:[{provider:'codex',id}],current:{provider:'codex',id},thinkingLevel:'high',thinkingLevels:['medium','high'],context:{preset:'maximum'}});
    const a=await app.select('a');a.receive(model('gpt-6.1-sol'));await tick();
    const b=await app.select('b');b.receive(model('gpt-6-luna'));await tick();const stale=b.onmessage;
    let release!:()=>void;app.network.authGate=new Promise<void>(resolve=>{release=resolve;});
    choose('a');stale({data:JSON.stringify(model('stale-model'))});
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6.1-sol');
    expect(document.querySelector('#agent-thinking-value')?.textContent).toBe('high');
    expect(document.querySelector('#agent-context-value')?.textContent).toBe('500K');
    release();await tick();
    const ws=app.sockets.at(-1)!;ws.receive({type:'opened',engine:'codex',sessionId:'a',capabilities:{...capabilities,models:true}});await tick();
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6.1-sol');
    expect(document.querySelector<HTMLButtonElement>('#agent-model-row')?.disabled).toBe(true);
    ws.receive(model('gpt-6.1-new'));await tick();
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6.1-new');
    expect(document.querySelector<HTMLButtonElement>('#agent-model-row')?.disabled).toBe(false);
    expect(allFrames.filter(f=>['set_model','set_thinking','set_context'].includes(f.type))).toHaveLength(0);
  });

  it('shows an unknown destination instead of carrying the previous model or catalog',async()=>{
    const app=await setup('codex',2);const ws=await app.select('a');
    ws.receive({type:'models',models:[{provider:'codex',id:'gpt-6.1-sol'}],current:{provider:'codex',id:'gpt-6.1-sol'},thinkingLevel:'medium'});await tick();
    app.network.authGate=new Promise<void>(()=>{});choose('c');
    expect(document.querySelector('#agent-name')?.textContent).toBe('模型加载中');
    expect(document.querySelector('#agent-model-value')?.textContent).toBe('—');
    expect(document.querySelector('#agent-menu-btn')?.getAttribute('data-state')).toBeNull();
  });

  it('invalidates a remembered model when workspace metadata proves a different native binding',async()=>{
    const app=await setup('codex',2);const ws=await app.select('a');
    ws.receive({type:'models',models:[],current:{provider:'codex',id:'gpt-6.1-sol'},thinkingLevel:'medium'});await tick();
    await app.select('b');Object.assign(app.conversations[0],{nativeBinding:{id:'replacement-native'}});
    await tick(5100);app.network.authGate=new Promise<void>(()=>{});choose('a');
    expect(document.querySelector('#agent-name')?.textContent).toBe('模型加载中');
  });

  it('never remembers an unconfirmed model choice or carries it across a cookie-account change',async()=>{
    const app=await setup('codex',2);const ws=await app.select('a');
    ws.receive({type:'models',models:[{provider:'codex',id:'gpt-6.1-sol'},{provider:'codex',id:'unconfirmed'}],current:{provider:'codex',id:'gpt-6.1-sol'},thinkingLevel:'medium'});await tick();
    const select=document.querySelector<HTMLSelectElement>('#model')!;select.value='codex/unconfirmed';select.dispatchEvent(new Event('change'));
    await app.select('b');choose('a');
    expect(document.querySelector('#agent-name')?.textContent).toBe('gpt-6.1-sol');
    app.network.user='different-user';await tick(50);
    expect(document.querySelector('#agent-name')?.textContent).not.toBe('gpt-6.1-sol');
    expect(document.querySelector('#agent-model-value')?.textContent).toBe('—');
  });

  it('restores sidebar focus without scrolling back to the busy row on refresh',async()=>{
    const app=await setup('pi',2);await app.select('a');
    const row=document.querySelector<HTMLElement>('#session-list [data-session-id="a"]')!;
    row.focus();
    const focus=vi.spyOn(HTMLElement.prototype,'focus');
    app.sockets.at(-1)!.receive({type:'sessions',sessions:['a','b','c'].map(id=>({id,name:'Conversation '+id,engine:'pi',running:id==='a',createdAt:'2026-10-03T00:00:00Z'}))});
    await tick(32);
    expect(document.activeElement?.getAttribute('data-session-id')).toBe('a');
    expect(focus).toHaveBeenCalledWith({preventScroll:true});
  });

  it('keeps concurrent running conversations in place when their output timestamps alternate',async()=>{
    const app=await setup('codex',2);await app.select('a');
    const ws=app.sockets.at(-1)!;
    const frame=(a:string,b:string)=>({type:'sessions',sessions:[{id:'a',name:'A',engine:'codex',running:true,updatedAt:a},{id:'b',name:'B',engine:'codex',running:true,updatedAt:b}]});
    const order=()=>[...document.querySelectorAll('#session-list .session-item')].map(node=>node.getAttribute('data-session-id')).filter(id=>id==='a'||id==='b');
    ws.receive(frame('2026-10-04T00:00:01Z','2026-10-04T00:00:02Z'));await tick();const original=order();
    ws.receive(frame('2026-10-04T00:00:03Z','2026-10-04T00:00:02Z'));await tick();expect(order()).toEqual(original);
    ws.receive(frame('2026-10-04T00:00:03Z','2026-10-04T00:00:04Z'));await tick();expect(order()).toEqual(original);
    expect(document.querySelectorAll('.sidebar-running-cat')).toHaveLength(2);
  });

  it('links restored V2 upload chips with current grants regardless of arrival order',async()=>{
    const app=await setup('codex',2);const ws=await app.select('a');
    ws.receive({type:'transfer',sessionId:'a',url:'http://files.example',scope:'scope-a',token:'fixture-first'});
    app.syncStates.set('a',{revision:'2',runState:'settled',entries:[{kind:'user',id:'a-upload',entityRevision:'1',text:'Read report\n\n[已上传到工作目录的文件]\n- ../attachments/report.pdf (10 KB)'}]});
    ws.receive({type:'history',...app.snapshot('a')});await tick(100);
    const chip=thread().querySelector<HTMLAnchorElement>('a.file-chip');
    expect(chip?.href).toContain('fixture-first');expect(chip?.href).toContain('report.pdf');
    expect(thread().querySelector('.text')?.textContent).toBe('Read report');
    ws.receive({type:'transfer',sessionId:'a',url:'http://files.example',scope:'scope-a',token:'fixture-renewed'});await tick(32);
    expect(thread().querySelector<HTMLAnchorElement>('a.file-chip')?.href).toContain('fixture-renewed');
    await app.select('b');expect(thread().querySelector('a.file-chip')).toBeNull();
  });

  it('switches on the first pointer gesture while a busy task updates the sidebar', async()=>{
    const app=await setup('codex',2);await app.select('b');await app.select('a',[],true);
    const target=document.querySelector<HTMLElement>('#session-list [data-session-id="b"]')!;
    target.dispatchEvent(new Event('pointerdown',{bubbles:true}));
    app.sockets.at(-1)!.receive({type:'sessions',sessions:['a','b','c'].map(id=>({id,name:'Conversation '+id,engine:'codex',running:id==='a',createdAt:'2026-10-03T00:00:00Z'}))});
    await tick(32);
    expect(target.isConnected,'sidebar refresh detached the row before pointerup').toBe(true);
    target.dispatchEvent(new Event('pointerup',{bubbles:true}));target.click();await tick(32);
    expect(document.querySelector('#session-list [data-session-id="b"]')?.classList.contains('active')).toBe(true);
    expect(thread().textContent).toContain('SYNC-b');
    expect(allFrames.some(frame=>frame.type==='abort')).toBe(false);
  });

  it('retains the already rendered cached view when same-user reconnect authentication finishes',async()=>{
    const app=await setup('codex',2);await app.select('a');await app.select('b');
    let release!:()=>void;app.network.authGate=new Promise<void>(resolve=>{release=resolve;});
    choose('a');await tick(32);const cached=thread().querySelector('.synced-transcript');expect(cached).not.toBeNull();
    release();await tick(64);expect(thread().querySelector('.synced-transcript')).toBe(cached);expect(thread().textContent).toContain('SYNC-a');
  });

  it.each(['pi', 'codex', 'claude'] as const)('bounds %s live deltas and final completion at 45k and 225k', async engine => {
    const app = await setup(engine);
    for (const size of [45_000, 225_000]) {
      const ws = await app.select('a', [], true);
      app.emit(ws, 'a', { type: engine === 'pi' ? 'agent_start' : 'run_started' });
      const text = giant(size, `LIVE-${size}`);
      app.emit(ws, 'a', assistantEvent(engine, text)); await tick();
      expect(thread().textContent).toContain(`LIVE-${size}`);
      expect(thread().textContent!.length, 'one giant live reply has a bounded visible representation').toBeLessThan(20_000);
      for (let index = 0; index < 20; index++) app.emit(ws, 'a', assistantEvent(engine, ` chunk-${index}`));
      draft(`Typing while ${engine} streams`); await tick();
      expect(prompt().value).toBe(`Typing while ${engine} streams`);
      const final = text + ' FINAL-AUTHORITATIVE';
      app.emit(ws, 'a', assistantEvent(engine, final, true));
      app.emit(ws, 'a', { type: engine === 'pi' ? 'agent_settled' : 'run_completed', status: 'completed' }); await tick();
      expect(thread().textContent!.length, 'completion does not restore an unbounded Markdown pass').toBeLessThan(20_000);
      expect(thread().querySelector('img, script, iframe')).toBeNull();
      const answer = thread().querySelector<HTMLElement>('.msg.assistant')!;
      expect(answer.textContent).toContain('FINAL-AUTHORITATIVE');
      // Navigate the real controls: bounded display must not discard the source.
      for (let n = 0; n < 100; n++) { const previous = answer.querySelector<HTMLButtonElement>('[data-text-page="previous"]'); if (!previous || previous.disabled) break; previous.click(); }
      expect(answer.textContent).toContain(`LIVE-${size}`);
      answer.querySelector<HTMLButtonElement>('[data-text-page="latest"]')?.click();
      expect(answer.textContent).toContain('FINAL-AUTHORITATIVE');
      expect(document.querySelector('#stop')!.classList.contains('hidden')).toBe(true);
    }
  });

  it.each(['pi', 'codex', 'claude'] as const)('bounds %s tool updates and completion without losing status', async engine => {
    const app = await setup(engine); const ws = await app.select('a', [], true);
    const result = giant(225_000, 'TOOL-LIVE');
    if (engine === 'pi') {
      app.emit(ws, 'a', { type: 'tool_execution_start', toolCallId: 't', toolName: 'bash', args: { command: 'synthetic output' } });
      app.emit(ws, 'a', { type: 'tool_execution_update', toolCallId: 't', partialResult: { content: [{ type: 'text', text: result }] } });
    } else app.emit(ws, 'a', { type: 'tool_update', id: 't', name: 'bash', args: { command: 'synthetic output' }, result, status: 'inProgress' });
    await tick();
    expect(thread().textContent!.length).toBeLessThan(20_000);
    if (engine === 'pi') app.emit(ws, 'a', { type: 'tool_execution_end', toolCallId: 't', result: { content: [{ type: 'text', text: result + '-DONE' }] } });
    else app.emit(ws, 'a', { type: 'tool_update', id: 't', result: result + '-DONE', status: 'completed' });
    await tick();
    expect(thread().textContent!.length).toBeLessThan(20_000);
    expect(thread().querySelector('.tool .state')?.textContent).toMatch(/^完成(?: · \d+ 字符)?$/);
    const tool = thread().querySelector<HTMLDetailsElement>('.tool')!;
    tool.open = true; tool.dispatchEvent(new Event('toggle')); await tick();
    const source = tool.querySelector<HTMLSelectElement>('.tool-source-select');
    if (source) { source.value = '输出'; source.dispatchEvent(new Event('change')); }
    tool.querySelector<HTMLButtonElement>('[data-text-page="latest"]')?.click();
    expect(tool.textContent, 'the final output remains retrievable rather than being truncated at ingest').toContain('-DONE');
    expect(tool.textContent!.length).toBeLessThan(20_000);
    expect(thread().querySelector('img, script, iframe')).toBeNull();
  });

  it.each([1, 2] as const)('opens the latest line on A/B/A with protocol %i', async protocol => {
    const app = await setup('codex', protocol);
    const scroller = document.querySelector<HTMLElement>('#scroller')!;
    let height = 1200;
    let top = 0;
    Object.defineProperties(scroller, {
      scrollHeight: {get: () => height, configurable: true},
      clientHeight: {value: 200, configurable: true},
      scrollTop: {
        get: () => top,
        set: value => { top = Math.min(height - 200, value); },
        configurable: true,
      },
    });
    await app.select('a');
    scroller.scrollTop = 350;
    scroller.dispatchEvent(new Event('scroll'));
    await app.select('b');
    height = 1800;
    choose('a');
    await tick(150);
    expect(thread().textContent).toContain(protocol === 1 ? 'HISTORY-a' : 'SYNC-a');
    expect(scroller.scrollTop).toBe(1600);
    if (protocol === 1) {
      height = 2300;
      const socket = app.sockets.at(-1)!;
      socket.receive({type:'opened',engine:'codex',sessionId:'a',capabilities,state:{}});
      socket.receive({type:'history',sessionId:'a',entries:[{kind:'assistant',text:'Newest reply'}]});
      await tick(150);
      expect(scroller.scrollTop).toBe(2100);

      await app.select('b');
      choose('a');
      await tick();
      scroller.scrollTop = 420;
      scroller.dispatchEvent(new Event('scroll'));
      const pending = app.sockets.at(-1)!;
      pending.receive({type:'opened',engine:'codex',sessionId:'a',capabilities,state:{}});
      pending.receive({type:'history',sessionId:'a',entries:[{kind:'assistant',text:'Updated reply'}]});
      await tick(150);
      expect(scroller.scrollTop).toBe(420);
    }
  });

  it('restores independent drafts and cached views while old and new sockets keep delivering frames', async () => {
    const app = await setup();
    const a = await app.select('a'); draft('draft for A');
    const staleHandler = a.onmessage;
    await app.select('b'); expect(prompt().value).toBe(''); draft('draft for B');
    choose('a');
    expect(thread().textContent).toContain('HISTORY-a');
    expect(prompt().value).toBe('draft for A');
    await tick();
    const active = app.sockets.at(-1)!;
    active.receive({ type: 'opened', engine: 'codex', sessionId: 'a', capabilities, state: { isStreaming: true } });
    active.receive({ type: 'history', sessionId: 'a', entries: [{ kind: 'user', text: 'HISTORY-a' }] });
    app.emit(active, 'a', { type: 'message_delta', id: 'live-answer', delta: giant(225_000, 'LIVE-A') });
    choose('b'); // Deliberately before the queued render's animation frame.
    expect(thread().textContent).toContain('HISTORY-b');
    expect(prompt().value).toBe('draft for B');
    staleHandler({ data: JSON.stringify({ type: 'history', sessionId: 'a', entries: [{ kind: 'assistant', text: 'STALE-A-POISON' }] }) });
    active.receive({ type: 'event', sessionId: 'a', cursor: 999, event: { type: 'message_completed', id: 'live-answer', text: 'LATE-A-POISON' } });
    await tick(1000);
    expect(thread().textContent).toContain('HISTORY-b');
    expect(thread().textContent).not.toMatch(/STALE-A-POISON|LATE-A-POISON|LIVE-A/);
    expect(allFrames.filter(frame => frame.type === 'abort' || frame.type === 'prompt')).toEqual([]);
  });

  it('keeps a 10k-history view bounded and cached navigation usable when the next history never arrives', async () => {
    const app = await setup('pi');
    const history = Array.from({ length: 10_000 }, (_, index) => ({ kind: index % 2 ? 'assistant' : 'user', id: `h-${index}`, text: `history-${index} ` + 'x'.repeat(2000) }));
    await app.select('a', history); await app.select('b');
    choose('a'); await tick(); // Auth succeeds, but no opened/history response follows.
    expect(thread().textContent).toContain('history-9999');
    expect(thread().querySelectorAll('.msg').length).toBeLessThanOrEqual(40);
    expect(thread().textContent!.length, 'forty messages also obey the page byte budget').toBeLessThanOrEqual(65_536 + 1000);
    draft('offline draft'); await tick(11_000);
    expect(prompt().disabled).toBe(false); expect(prompt().value).toBe('offline draft');
    expect(document.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(true);
    choose('b'); expect(thread().textContent).toContain('HISTORY-b');
    choose('a'); expect(prompt().value).toBe('offline draft');
    expect(allFrames.filter(frame => frame.type === 'abort' || frame.type === 'prompt')).toEqual([]);
  });
});


describe('actual app durable sync protocol', () => {
  it.each(['pi','codex'] as const)('keeps %s message IDs and body segments through live updates, reattachment and older pages',async engine=>{
    const app=await setup(engine,2);
    const state=app.syncStates.get('a')!;
    const entries=Array.from({length:8},(_,i)=>({kind:i%2?'assistant':'user',id:'native-'+i,
      entityRevision:'1',text:'Synthetic message '+i}));
    const segments=['First segment '+'春🌱'.repeat(625),'Last segment '+'秋🍂'.repeat(625)];
    const answer={kind:'assistant',id:'native-live-answer',entityRevision:'2',text:segments[1],
      contentOffset:segments[0].length,contentLength:segments.join('').length,contentTruncated:true};
    state.olderCursor='middle';
    state.entries=entries.slice(6);
    app.network.custom=url=>{
      const route=new URL(url,'http://localhost');
      if(!route.pathname.includes('/a/'))return;
      const json=(data:any)=>Promise.resolve(Response.json(data));
      const cursor=route.searchParams.get('cursor');
      if(cursor==='middle')return json({...app.snapshot('a'),entries:entries.slice(3,6),olderCursor:'first'});
      if(cursor==='first')return json({...app.snapshot('a'),entries:entries.slice(0,3),olderCursor:null});
      if(route.pathname.endsWith('/content')){
        const offset=Number(route.searchParams.get('offset'));
        expect(route.searchParams.get('entityId')).toBe(answer.id);
        expect(route.searchParams.get('entityRevision')).toBe('2');
        expect(offset).toBe(0);
        return json({...app.snapshot('a'),entityId:answer.id,entityRevision:'2',
          encoding:'utf-16',offset,nextOffset:segments[0].length,totalLength:answer.contentLength,text:segments[0]});
      }
    };
    const visible=()=>[...thread().querySelectorAll<HTMLElement>('[data-entity-id]')];
    const body=(node:HTMLElement)=>{
      const content=node.querySelector('.body,.text')!;
      return (content.querySelector('.bounded-text-content')??content).textContent;
    };
    const expectLatest=()=>{
      const rows=visible();
      expect(rows.map(row=>row.dataset.entityId)).toEqual([...entries.slice(6).map(entry=>entry.id),answer.id]);
      expect(rows.map(body)).toEqual([...entries.slice(6).map(entry=>entry.text),segments[1]]);
      expect(rows.at(-1)!.dataset.entityRevision).toBe('2');
    };
    const old=await app.select('a');
    state.revision='2';state.runState='settled';
    state.entries.push(answer);
    state.operations=[{opId:'native-append',revision:'2',entityId:answer.id,entityRevision:'2',type:'replaceText',payload:{entry:answer,isNew:true}}];
    old.receive({type:'sync_changed',sessionId:'a',headRevision:'2',bindingEpoch:'epoch-a',sourceFreshness:'current'});
    await tick(500);expectLatest();

    old.close();old.onclose?.({code:1006});window.dispatchEvent(new Event('focus'));await tick();
    const recovered=app.sockets.at(-1)!;
    expect(recovered).not.toBe(old);
    recovered.receive({type:'opened',sessionId:'a',engine,capabilities,state:{},syncProtocol:2,bindingEpoch:'epoch-a'});
    recovered.receive({type:'history',...app.snapshot('a')});
    await tick(500);expectLatest();

    await app.select('b');
    await app.select('a');await tick(500);expectLatest();
    for(const page of ['middle','first']){
      document.querySelector<HTMLButtonElement>('.history-page-trigger')!.click();
      await tick(500);
      expect(app.syncReads.some(url=>url.includes('cursor='+page))).toBe(true);
    }
    expect(visible().map(row=>row.dataset.entityId)).toEqual([...entries.map(entry=>entry.id),answer.id]);
    expect(visible().slice(0,-1).map(body)).toEqual(entries.map(entry=>entry.text));
    const tail=visible().at(-1)!;
    const last=body(tail);
    [...tail.querySelectorAll<HTMLButtonElement>('.content-page-trigger')].find(button=>button.textContent==='上一段')!.click();
    await tick(500);
    expect(body(tail)+last).toBe(segments.join(''));
    expect(allFrames.some(frame=>frame.type==='prompt')).toBe(false);
  });

  it('renders negotiated snapshots and later revisions once, with no parallel legacy replay duplication', async () => {
    const app = await setup('codex', 2); const ws = await app.select('a');
    await tick(500);
    expect(thread().textContent).toContain('SYNC-a');
    expect(thread().querySelectorAll('[data-entity-id="a-answer"]')).toHaveLength(1);
    const state = app.syncStates.get('a')!;
    state.revision = '2'; state.entries = [{ kind: 'assistant', id: 'a-answer', entityRevision: '2', text: 'AUTHORITATIVE-UPDATED-A' }];
    ws.receive({ type: 'sync_changed', sessionId: 'a', conversationId: 'a', bindingEpoch: 'epoch-a', headRevision: '2', sourceFreshness: 'current' });
    app.emit(ws, 'a', { type: 'message_delta', id: 'a-answer', delta: 'LEGACY-DUPLICATE-POISON' });
    await tick(500);
    expect(thread().textContent).toContain('AUTHORITATIVE-UPDATED-A');
    expect(thread().textContent).not.toContain('LEGACY-DUPLICATE-POISON');
    expect(thread().querySelectorAll('[data-entity-id="a-answer"]')).toHaveLength(1);
    expect(app.syncReads.some(url => url.includes('/changes?'))).toBe(true);
  });

  it('shows sync feedback for the selected conversation and remains editable when reads hang', async () => {
    const app = await setup('codex', 2); await app.select('a'); await tick(500);
    draft('A draft'); await app.select('b'); await tick(500); draft('B draft');
    app.network.hang = true; choose('a'); await tick(1);
    const status = document.querySelector<HTMLElement>('.conversation-sync-status')!;
    expect(status).not.toBeNull();
    expect(status.dataset.state).toBe('syncing');
    expect(prompt().value).toBe('A draft');
    expect(prompt().disabled).toBe(false);
    await tick(11_000);
    expect(['timeout', 'error', 'offline']).toContain(status.dataset.state);
    expect(status.querySelector('.running-cat')?.getAttribute('data-running')).not.toBe('true');
    expect(thread().textContent).toContain('SYNC-a');
    choose('b'); await tick(1);
    expect(prompt().value).toBe('B draft');
    expect(thread().textContent).toContain('SYNC-b');
    expect(allFrames.filter(frame => frame.type === 'abort' || frame.type === 'prompt')).toEqual([]);
  });
});

it('does not let a late durable sync for A change B content or selected sync feedback', async () => {
  const app = await setup('codex', 2);
  await app.select('a'); await tick(500); await app.select('b'); await tick(500);
  app.network.deferred.set('a', () => {});
  choose('a'); await tick(10);
  const finishA = app.network.deferred.get('a')!;
  app.network.hang = true;
  choose('b'); await tick(100);
  const selectedState = document.querySelector<HTMLElement>('.conversation-sync-status')!.dataset.state;
  const late = { ...app.snapshot('a'), oldestAvailableRevision: '0', sourceFreshness: 'current' };
  app.network.deferred.delete('a'); finishA(new Response(JSON.stringify(late), { status: 200 }));
  await tick(500);
  expect(thread().textContent).toContain('SYNC-b');
  expect(thread().textContent).not.toContain('SYNC-a');
  expect(document.querySelector<HTMLElement>('.conversation-sync-status')!.dataset.state).toBe(selectedState);
});

it('ignores a delayed older page after switching to another durable conversation', async () => {
  const app = await setup('codex', 2); app.syncStates.get('a')!.olderCursor = 'older-a';
  await app.select('a'); await tick(500);
  let finish: ((response: Response) => void) | undefined;
  app.network.custom = url => url.includes('/a/page?cursor=older-a') ? new Promise<Response>(resolve => { finish = resolve; }) : null;
  document.querySelector<HTMLButtonElement>('.history-page-trigger')!.click(); await tick(10);
  expect(finish).toBeTypeOf('function');
  await app.select('b'); await tick(100);
  finish!(new Response(JSON.stringify({ ...app.snapshot('a'), entries: [{ kind: 'assistant', id: 'older-a-entity', entityRevision: '1', text: 'OLD-PAGE-A-POISON' }] }), { status: 200 }));
  await tick(500);
  expect(thread().textContent).toContain('SYNC-b');
  expect(thread().textContent).not.toContain('OLD-PAGE-A-POISON');
});

it('applies deletion to an older message the user is reading instead of leaving a live stale page', async () => {
  const app = await setup('codex', 2); app.syncStates.get('a')!.olderCursor = 'older-a';
  const ws = await app.select('a'); await tick(500);
  app.network.custom = url => url.includes('/a/page?cursor=older-a') ? Promise.resolve(new Response(JSON.stringify({ ...app.snapshot('a'), entries: [{ kind: 'assistant', id: 'older-a-entity', entityRevision: '1', text: 'DELETE-THIS-OLD-MESSAGE' }] }), { status: 200 })) : null;
  document.querySelector<HTMLButtonElement>('.history-page-trigger')!.click(); await tick(150);
  expect(thread().textContent).toContain('DELETE-THIS-OLD-MESSAGE');
  const state = app.syncStates.get('a')!; state.revision = '2';
  state.operations = [{ opId: 'delete-old-a', revision: '2', entityId: 'older-a-entity', entityRevision: '2', type: 'deleteEntity', payload: {} }];
  ws.receive({ type: 'sync_changed', sessionId: 'a', conversationId: 'a', bindingEpoch: 'epoch-a', headRevision: '2', sourceFreshness: 'current' });
  await tick(500);
  expect(thread().textContent).not.toContain('DELETE-THIS-OLD-MESSAGE');
  expect(thread().textContent).toContain('SYNC-a');
});

it('revokes visible cache and drafts on identity change and rejects the old identity late result', async () => {
  const app = await setup('codex', 2); await app.select('a'); await tick(500); draft('PRIVATE-OLD-DRAFT');
  app.network.deferred.set('a', () => {});
  choose('b'); await tick(10); choose('a'); await tick(10);
  const finish = app.network.deferred.get('a')!;
  app.network.user = 'different-synthetic-user';
  window.dispatchEvent(new StorageEvent('storage', { key: 'pi-coffee.preview-clear.v1', newValue: 'identity:changed' }));
  await tick(100);
  expect(prompt().value).toBe(''); expect(thread().textContent).not.toContain('SYNC-a');
  app.network.deferred.delete('a'); finish(new Response(JSON.stringify({ ...app.snapshot('a'), oldestAvailableRevision: '0' }), { status: 200 }));
  await tick(500);
  expect(prompt().value).toBe(''); expect(thread().textContent).not.toMatch(/SYNC-a|PRIVATE-OLD-DRAFT/);
});


it('rejects an obsolete A socket after rapid A to B to A navigation', async () => {
  const app = await setup(); const old = await app.select('a'); const late = old.onmessage;
  await app.select('b'); await app.select('a', [{ kind: 'assistant', id: 'latest-a', text: 'CURRENT-A-GENERATION' }]);
  late({ data: JSON.stringify({ type: 'history', sessionId: 'a', entries: [{ kind: 'assistant', id: 'stale-a', text: 'OBSOLETE-SAME-CONVERSATION' }] }) });
  await tick(100);
  expect(thread().textContent).toContain('CURRENT-A-GENERATION');
  expect(thread().textContent).not.toContain('OBSOLETE-SAME-CONVERSATION');
});

it('shows one newly accepted prompt from the durable index and never resends it during navigation', async () => {
  const app = await setup('codex', 2); const ws = await app.select('a'); await tick(200);
  draft('ONE-AUTHORITATIVE-USER-PROMPT');
  document.querySelector('#composer')!.dispatchEvent(new Event('submit', { cancelable: true }));
  const commands = allFrames.filter(frame => frame.type === 'prompt');
  expect(commands).toHaveLength(1); expect(commands[0].text).toBe('ONE-AUTHORITATIVE-USER-PROMPT');
  ws.receive({ type: 'ack', sessionId: 'a', operation: 'prompt', requestId: commands[0].requestId });
  const state = app.syncStates.get('a')!; state.revision = '2';
  const entry = { kind: 'user', id: 'new-user-message', entityRevision: '2', text: 'ONE-AUTHORITATIVE-USER-PROMPT' };
  state.entries.push(entry);
  state.operations = [{ opId: 'new-user-op', revision: '2', entityId: entry.id, entityRevision: '2', type: 'replaceText', payload: { entry, isNew: true } }];
  ws.receive({ type: 'sync_changed', sessionId: 'a', conversationId: 'a', bindingEpoch: 'epoch-a', headRevision: '2', sourceFreshness: 'current' });
  await tick(500);
  expect(thread().textContent!.split('ONE-AUTHORITATIVE-USER-PROMPT')).toHaveLength(2);
  expect(thread().querySelectorAll('[data-entity-id="new-user-message"]')).toHaveLength(1);
  choose('b'); await tick(40); choose('a'); await tick(50);
  expect(allFrames.filter(frame => frame.type === 'prompt')).toHaveLength(1);
});

it('revokes cached transcript and draft on sync401 while socket stays open',async()=>{const app=await setup('codex',2);const ws=await app.select('a');await tick(500);draft('PRIVATE-401-DRAFT');expect(thread().textContent).toContain('SYNC-a');app.network.custom=()=>Promise.resolve(new Response('{}',{status:401}));ws.receive({type:'sync_changed',sessionId:'a',conversationId:'a',bindingEpoch:'epoch-a',headRevision:'2',sourceFreshness:'current'});await tick(500);expect(thread().textContent).not.toContain('SYNC-a');expect(prompt().value).toBe('');});

it('shows a newly created durable conversation without manual sidebar reselection', async () => {
  const app = await setup('codex', 2);
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (url === '/api/workspace' && body.action === 'conversation') return Promise.resolve({ ok: true, status: 200, json: async () => ({ id: 'a' }) } as Response);
    return fetcher(url, init);
  });
  document.querySelector<HTMLButtonElement>('#new-task')!.click(); await tick(50);
  document.querySelector<HTMLSelectElement>('#task-kind')!.value = 'chat';
  document.querySelector<HTMLButtonElement>('#create-task')!.click(); await tick(100);
  expect(allFrames.filter(frame => frame.type === 'open').at(-1)?.sessionId).toBe('a');
  const ws = app.sockets.at(-1)!;
  ws.receive({ type: 'opened', syncProtocol: 2, engine: 'codex', sessionId: 'a', bindingEpoch: 'epoch-a', capabilities, state: { isStreaming: false } });
  ws.receive({ type: 'history', ...app.snapshot('a') }); await tick(500);
  expect(thread().textContent).toContain('SYNC-a');
});

it('retains uncertain prompt recovery across durable conversation switches and root replacement', async () => {
  const app = await setup('codex', 2); await app.select('a'); await tick(500);
  draft('UNACKNOWLEDGED-PROMPT-TO-RECOVER');
  document.querySelector('#composer')!.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(allFrames.filter(frame => frame.type === 'prompt')).toHaveLength(1);
  await app.select('b'); await app.select('a'); await tick(500);
  expect(thread().textContent).toContain('UNACKNOWLEDGED-PROMPT-TO-RECOVER');
  const recover = [...thread().querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '恢复到输入框');
  expect(recover).toBeTruthy(); recover!.click();
  expect(prompt().value).toBe('UNACKNOWLEDGED-PROMPT-TO-RECOVER');
  expect(allFrames.filter(frame => frame.type === 'prompt')).toHaveLength(1);
});

it('returns to the latest window after switching away and can still page back', async () => {
  const app = await setup('codex', 2); app.syncStates.get('a')!.olderCursor = 'older-a';
  await app.select('a'); await tick(500);
  app.network.custom = url => url.includes('/a/page?cursor=older-a') ? Promise.resolve(new Response(JSON.stringify({ ...app.snapshot('a'), olderCursor: null, entries: [{ kind: 'assistant', id: 'older-a-entity', entityRevision: '1', text: 'RETURN-TO-THIS-OLDER-PAGE' }] }), { status: 200 })) : null;
  document.querySelector<HTMLButtonElement>('.history-page-trigger')!.click(); await tick(150);
  expect(thread().textContent).toContain('RETURN-TO-THIS-OLDER-PAGE');
  await app.select('b'); await app.select('a'); await tick(500);
  expect(thread().textContent).toContain('SYNC-a');
  expect(thread().textContent).not.toContain('RETURN-TO-THIS-OLDER-PAGE');
  document.querySelector<HTMLButtonElement>('.history-page-trigger')!.click();
  await tick(150);
  expect(thread().textContent).toContain('RETURN-TO-THIS-OLDER-PAGE');
});

it.each(['inProgress', 'completed'])('loads tool arguments and diff on demand while preserving the %s tool card', async status => {
  const app = await setup('codex', 2);
  const state = app.syncStates.get('a')!;
  const fields: Record<string, string> = { args: '{"command":"VISIBLE-DEMAND-COMMAND"}', result: 'bounded result', diff: '- before\n+ VISIBLE-DEMAND-DIFF' };
  state.entries = [{ kind: 'tool', id: 'paged-tool', entityRevision: '1', name: 'bash', status, result: fields.result, contentTruncated: true, contentLength: fields.result.length, contentLengths: Object.fromEntries(Object.entries(fields).map(([field, text]) => [field, text.length])) }];
  app.network.custom = url => {
    if (!url.includes('/a/content?')) return null;
    const query = new URL(url, 'http://localhost').searchParams, field = query.get('field')!;
    const text = fields[field], offset = Number(query.get('offset'));
    return Promise.resolve(new Response(JSON.stringify({ ...app.snapshot('a'), entityId: 'paged-tool', entityRevision: '1', field, encoding: 'utf-16', offset, nextOffset: offset + text.length, totalLength: text.length, text }), { status: 200 }));
  };
  await app.select('a'); await tick(500);
  expect(app.syncReads.some(url => url.includes('/content?'))).toBe(false);
  const card = thread().querySelector<HTMLDetailsElement>('[data-entity-id="paged-tool"]')!;
  card.open = true; card.dispatchEvent(new Event('toggle')); await tick();
  for (const [field, marker] of [['args', 'VISIBLE-DEMAND-COMMAND'], ['diff', 'VISIBLE-DEMAND-DIFF']]) {
    const source = card.querySelector<HTMLSelectElement>('.remote-content-source');
    expect(source).toBeTruthy(); source!.value = field; source!.dispatchEvent(new Event('change')); await tick(150);
    expect(card.textContent).toContain(marker);
    expect(card.querySelector('summary'), 'lazy remote content must retain tool identity and open/close controls').not.toBeNull();
    expect(card.querySelector('.state')?.textContent).toContain(status === 'inProgress' ? '运行中' : '完成');
  }
});

it('updates a durable live tail during an unbroken sequence of sync hints',async()=>{
 const app=await setup('codex',2),ws=await app.select('a');await tick(500);
 const state=app.syncStates.get('a')!;state.revision='2';state.entries=[{kind:'assistant',id:'a-answer',entityRevision:'2',text:'VISIBLE-DURING-UNBROKEN-STREAM'}];
 for(let i=0;i<10;i++){ws.receive({type:'sync_changed',sessionId:'a',conversationId:'a',bindingEpoch:'epoch-a',headRevision:'2',sourceFreshness:'current'});await tick(20);}
 expect(thread().textContent).toContain('VISIBLE-DURING-UNBROKEN-STREAM');
});
it('binds negotiated task commands to their selected conversation and durable epoch',async()=>{
 const app=await setup('codex',2);await app.select('a');await tick(500);draft('Explicit scoped prompt');document.querySelector('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
 expect(allFrames.find(frame=>frame.type==='prompt')).toMatchObject({conversationId:'a',bindingEpoch:'epoch-a',text:'Explicit scoped prompt'});
 document.querySelector<HTMLButtonElement>('#stop')!.click();expect(allFrames.find(frame=>frame.type==='abort')).toMatchObject({conversationId:'a',bindingEpoch:'epoch-a'});
});
it('rechecks identity before attaching after a cookie-account change without a logout broadcast',async()=>{
 const app=await setup('codex',2);await app.select('a');await tick(500);draft('ACCOUNT-A-UNSENT');
 let release!:()=>void;app.network.authGate=new Promise<void>(resolve=>release=resolve);app.network.user='account-b';
 // Keep read-only transport pending so only the attachment identity check can
 // discover the new login; no storage logout notification is sent.
 app.network.hang=true;const count=app.sockets.length;choose('b');await tick(50);expect(app.sockets.length).toBe(count);
 release();await tick(100);expect(app.sockets.length).toBeGreaterThan(count);expect(prompt().value).toBe('');expect(thread().textContent).not.toContain('SYNC-a');
 // Only fresh account-B metadata may repopulate the cleared sidebar.
 app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations});await tick(50);
 choose('a');await tick(100);expect(prompt().value).not.toContain('ACCOUNT-A-UNSENT');
});

it('collapses finished live tool activity when the Agent resumes dialogue',async()=>{
 const app=await setup('codex',1),ws=await app.select('a');
 app.emit(ws,'a',{type:'tool_update',id:'fold-tool',name:'bash',args:{command:'echo fixture'},result:'working',status:'inProgress'});await tick();
 const group=thread().querySelector<HTMLDetailsElement>('details.activity')!;expect(group.open).toBe(true);
 app.emit(ws,'a',{type:'tool_update',id:'fold-tool',name:'bash',result:'done',status:'completed'});
 app.emit(ws,'a',assistantEvent('codex','Here is the answer',true));await tick();
 expect(thread().textContent).toContain('Here is the answer');expect(group.open).toBe(false);
});

it('refreshes workspace conversation activity even while the new-conversation composer is selected',async()=>{
 const app=await setup('codex',2);vi.mocked(fetch).mockClear();
 app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations});await tick();
 expect(vi.mocked(fetch).mock.calls.some(([url,init])=>url==='/api/workspace'&&!init?.body)).toBe(true);
 expect(allFrames.some(frame=>frame.type==='open')).toBe(false);
});
it('clears previous-account sidebar metadata immediately while the next workspace response is delayed',async()=>{
 const app=await setup('codex',2);await app.select('a');await tick(500);
 expect(document.querySelector('[data-session-id="c"]')?.textContent).toContain('Conversation c');
 let release!:()=>void;app.network.authGate=new Promise<void>(resolve=>{release=resolve;});
 app.network.user='account-b';app.network.workspaceGate=new Promise<void>(()=>{});app.network.hang=true;
 choose('b');await tick(30);
 document.querySelector('[data-session-id="c"] .more')!.dispatchEvent(new Event('pointerdown',{bubbles:true}));
 document.querySelector<HTMLButtonElement>('[data-session-id="c"] .more')!.click();
 release();await tick(100);
 expect(document.querySelector('[data-session-id="a"]')).toBeNull();
 expect(document.querySelector('[data-session-id="c"]')).toBeNull();
 expect(document.querySelector('#session-list')?.textContent).not.toContain('Conversation');
});

// Attachment drafts use the same real controller boundary as text drafts.
const attachmentNames=()=>[...document.querySelectorAll('#attachments .upload-name')].map(n=>n.textContent);
function chooseAttachment(name:string){
 const input=document.querySelector<HTMLInputElement>('#file')!;
 Object.defineProperty(input,'files',{configurable:true,value:[new File(['synthetic'],name,{type:'text/plain'})]});
 input.dispatchEvent(new Event('change'));
}
it.each(['pi','codex'] as const)('keeps unsent attachments and text with their original %s conversation, including immediate selection',async engine=>{
 const app=await setup(engine);await app.select('a');draft('A draft');chooseAttachment('a.txt');
 expect(attachmentNames()).toEqual(['a.txt']);
 const switchToB=app.select('b');expect(attachmentNames()).toEqual([]);await switchToB;
 draft('B draft');chooseAttachment('b.txt');await app.select('a');
 expect(prompt().value).toBe('A draft');expect(attachmentNames()).toEqual(['a.txt']);
 document.querySelector<HTMLButtonElement>('#attachments .attachment-remove')!.click();
 await app.select('b');expect(attachmentNames()).toEqual(['b.txt']);expect(prompt().value).toBe('B draft');
 await app.select('a');expect(attachmentNames()).toEqual([]);
 expect(allFrames.filter(f=>['prompt','steer','follow_up'].includes(f.type))).toEqual([]);
 expect(vi.mocked(fetch).mock.calls.some(([url])=>String(url).includes('/prepare-upload'))).toBe(false);
});
it('isolates the new-task attachment draft and removes all account-owned drafts on logout',async()=>{
 const app=await setup();await app.select('a');chooseAttachment('a.txt');
 document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
 expect(attachmentNames()).toEqual([]);draft('New draft');chooseAttachment('new.txt');await app.select('a');expect(attachmentNames()).toEqual(['a.txt']);
 document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();expect(attachmentNames()).toEqual(['new.txt']);expect(prompt().value).toBe('New draft');
 window.dispatchEvent(new StorageEvent('storage',{key:'pi-coffee.preview-clear.v1',newValue:'identity:logout'}));await tick();expect(attachmentNames()).toEqual([]);
 expect(document.querySelector('#session-list [data-session-id]')).toBeNull();
 app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations});await tick();
 await app.select('a');expect(attachmentNames()).toEqual([]);
});
it('clears both active and saved attachment drafts when authentication changes users',async()=>{
 const app=await setup();await app.select('a');chooseAttachment('alice-a.txt');await app.select('b');chooseAttachment('alice-b.txt');
 app.network.user='another-synthetic-user';app.sockets.at(-1)!.onclose({code:1006});await tick(2000);
 expect(attachmentNames()).toEqual([]);app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations});await tick();await app.select('a');expect(attachmentNames()).toEqual([]);await app.select('b');expect(attachmentNames()).toEqual([]);
});

it('shows the actually deployed Web/Host/browser versions in the compact Logo menu',async()=>{
 const app=await setup();document.querySelector<HTMLButtonElement>('#brand-menu-btn')!.click();await tick();const label=document.querySelector('#release-status')!;expect(label.textContent).toContain('Web v0.12');expect(label.textContent).toContain('Host v0.11');expect(label.textContent).toContain('页面 v0.13');expect(label.getAttribute('title')).toContain('aaaaaaa');
 const toggle=()=>document.querySelector<HTMLButtonElement>('#brand-menu-btn')!.click();
 toggle();app.network.release={...app.network.release,webVersion:'2.0.0',hostVersion:'2.00',frontendVersion:'2.0.10'};toggle();await tick();
 expect(label.textContent).toContain('Web v2.0.0');expect(label.textContent).toContain('Host v2.00');expect(label.textContent).toContain('页面 v2.0.10');
 document.querySelector<HTMLButtonElement>('#brand-menu-btn')!.click();app.network.release={webVersion:'<img src=x>',webBackendCommit:'/private/path',hostVersion:'unknown'};document.querySelector<HTMLButtonElement>('#brand-menu-btn')!.click();await tick();expect(label.textContent).toContain('未标记');expect(label.querySelector('img')).toBeNull();expect(label.getAttribute('title')).not.toContain('/private');
});

it('shows disk-backup health and the last completed backup in Beijing time below the versions', async () => {
  const app = await setup();
  const brand = document.querySelector<HTMLButtonElement>('#brand-menu-btn')!;
  const label = document.querySelector('#release-status')!;
  const lastBackupAt = '2026-11-21T22:10:52.000Z';
  app.network.release.diskBackup = {state:'healthy',lastBackupAt};
  brand.click();
  await tick();
  expect(label.textContent).toContain('备份状态 · 正常');
  expect(label.textContent).toContain('最后备份 · 2026-11-22 06:10（北京时间）');
  expect(label.textContent!.indexOf('页面 v0.13')).toBeLessThan(label.textContent!.indexOf('备份状态'));

  for (const [state, caption] of [['running','备份中'], ['retrying','等待重试'], ['warning','异常'], ['stale','监控超时']]) {
    brand.click();
    app.network.release.diskBackup = {state,lastBackupAt};
    brand.click();
    await tick();
    expect(label.textContent).toContain('备份状态 · '+caption);
    expect(label.textContent).toContain('最后备份 · 2026-11-22');
  }
  brand.click();
  app.network.release.diskBackup = {state:'waiting',lastBackupAt:null};
  brand.click();
  await tick();
  expect(label.textContent).toContain('备份状态 · 等待备份');
  expect(label.textContent).toContain('最后备份 · 暂无成功记录');

  window.dispatchEvent(new StorageEvent('storage',{key:'pi-coffee.preview-clear.v1',newValue:'identity:logout'}));
  await tick();
  expect(label.textContent).not.toContain('最后备份');
});


describe('conversation display menu',()=>{
 it.each(['pi','codex','claude','cursor','grok'] as const)('defaults to compact below speed and changes a busy %s conversation without losing the draft',async engine=>{
  const app=await setup(engine,2);await app.select('a',undefined,true);draft('KEEP DRAFT');
  expect(document.querySelector<HTMLButtonElement>('#agent-menu-btn')!.disabled).toBe(false);
  const row=document.querySelector<HTMLButtonElement>('#agent-display-row');expect(row).not.toBeNull();
  expect(row!.previousElementSibling?.id).toBe('agent-speed-row');
  expect(document.querySelector('#agent-display-value')?.textContent).toBe('精简');
  row!.click();await tick();
  const detail=Array.from(document.querySelectorAll<HTMLButtonElement>('#agent-display-pane button')).find(b=>b.textContent?.includes('详细'));expect(detail).toBeDefined();detail!.click();document.querySelector<HTMLButtonElement>('#agent-confirm')!.click();await tick(200);
  expect(document.querySelector('#agent-display-value')?.textContent).toBe('详细');expect(prompt().value).toBe('KEEP DRAFT');
  expect(allFrames.some(frame=>frame.type==='set_display_mode'&&frame.mode==='detailed')).toBe(true);
  expect(allFrames.some(frame=>frame.type==='abort')).toBe(false);
  expect(vi.mocked(fetch).mock.calls.some(([url,init])=>url==='/api/workspace'&&String(init?.body).includes('conversation_display'))).toBe(true);
 });
});


it('keeps a question and draft while changing display mode, and rejects late detailed history',async()=>{
 const app=await setup('pi',1),socket=await app.select('a',undefined,true);draft('NOT SENT');
 const change=async(label:string)=>{document.querySelector<HTMLButtonElement>('#agent-display-row')!.click();await tick();Array.from(document.querySelectorAll<HTMLButtonElement>('#agent-display-pane button')).find(button=>button.textContent===label)!.click();document.querySelector<HTMLButtonElement>('#agent-confirm')!.click();await tick();};
 app.emit(socket,'a',{type:'extension_ui_request',id:'keep-question',method:'select',title:'KEEP QUESTION',options:['Yes','No']});await tick();
 await change('详细');socket.receive({type:'history',sessionId:'a',displayMode:'detailed',displayRefresh:true,entries:[{id:'a',kind:'assistant',text:'ANSWER'},{id:'t',kind:'tool',name:'bash',result:'TOOL LOG'}]});await tick();
 expect(thread().querySelector('.tool')).not.toBeNull();
 await change('精简');socket.receive({type:'history',sessionId:'a',displayMode:'compact',displayRefresh:true,entries:[{id:'a',kind:'assistant',text:'ANSWER'}]});await tick();
 socket.receive({type:'history',sessionId:'a',displayMode:'detailed',entries:[{id:'late',kind:'assistant',text:'OBSOLETE MODE'}]});await tick();
 expect(thread().textContent).toContain('ANSWER');expect(thread().textContent).not.toContain('OBSOLETE MODE');expect(thread().querySelector('.tool')).toBeNull();expect(prompt().value).toBe('NOT SENT');
 expect(document.querySelector('#ui-modal')?.classList.contains('hidden')).toBe(false);expect(document.querySelector('#ui-modal')?.textContent).toContain('KEEP QUESTION');
 expect(allFrames.some(frame=>frame.type==='ui_response')).toBe(false);
});


it('does not mark a running task idle when changing display mode fails',async()=>{
 const app=await setup('pi',1),socket=await app.select('a',undefined,true);
 document.querySelector<HTMLButtonElement>('#agent-display-row')!.click();await tick();Array.from(document.querySelectorAll<HTMLButtonElement>('#agent-display-pane button')).find(button=>button.textContent==='详细')!.click();document.querySelector<HTMLButtonElement>('#agent-confirm')!.click();await tick();
 const request=allFrames.findLast(frame=>frame.type==='set_display_mode');expect(request).toBeDefined();
 socket.receive({type:'error',requestId:request.requestId,code:'operation_failed',message:'History temporarily unavailable'});await tick();
 expect(document.querySelector('#stop')?.classList.contains('hidden')).toBe(false);
});

it('never drops questions or completion merely because their display-mode tag is older',async()=>{
 const app=await setup('pi',1),socket=await app.select('a',undefined,true);
 socket.receive({type:'event',sessionId:'a',cursor:49,displayMode:'detailed',event:{type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'ANSWER DURING SWITCH'}}});await tick();
 expect(thread().textContent).toContain('ANSWER DURING SWITCH');
 socket.receive({type:'event',sessionId:'a',cursor:50,displayMode:'detailed',event:{type:'extension_ui_request',id:'race-question',method:'select',title:'ANSWER ME',options:['Yes','No']}});await tick();
 expect(document.querySelector('#ui-modal')?.classList.contains('hidden')).toBe(false);
 socket.receive({type:'event',sessionId:'a',cursor:51,displayMode:'detailed',event:{type:'agent_settled'}});await tick();
 expect(document.querySelector('#stop')?.classList.contains('hidden')).toBe(true);
});


it.each(['chat','project'])('opens a newly created Codex %s without waiting for unrelated workspace refresh',async kind=>{
 const app=await setup();document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
 const engine=document.querySelector<HTMLSelectElement>('#task-engine')!;engine.value='codex';engine.dispatchEvent(new Event('change'));await tick();
 if(kind==='project'){const kindSelect=document.querySelector<HTMLSelectElement>('#task-kind')!;kindSelect.value='project';kindSelect.dispatchEvent(new Event('change'));const select=document.querySelector<HTMLSelectElement>('#project-select')!;select.add(new Option('Synthetic repo','project-1'));select.value='project-1';}
 app.network.afterCreateGate=new Promise(()=>{});
 draft('Keep this first instruction');document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(app.network.creates).toHaveLength(1);const id=app.network.creates[0].id;
 expect(allFrames.some(f=>f.type==='open'&&f.sessionId===id)).toBe(true);
 const socket=app.sockets.at(-1)!;socket.receive({type:'opened',engine:'codex',sessionId:id,state:{},capabilities:{...capabilities,models:true}});socket.receive({type:'history',sessionId:id,entries:[]});socket.receive({type:'models',sessionId:id,models:[{provider:'codex',id:'gpt-6.1-sol'}],current:{provider:'codex',id:'gpt-6.1-sol'},thinkingLevel:'medium',thinkingLevels:['medium'],context:{preset:'272k'}});await tick();
 expect(allFrames.filter(f=>f.type==='prompt').map(f=>f.text)).toEqual(['Keep this first instruction']);
});

it.each(['socket loss','status read failure','confirmation timeout'])('keeps the first message and chosen model through slow durable creation after %s',async interruption=>{
 const preparation={ready:false,readFailures:interruption==='status read failure'?1:0,reads:0};
 const app=await setup('codex',1,network=>{network.preparation=preparation;});
 app.transport.replyPings=true;
 document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
 const kind=document.querySelector<HTMLSelectElement>('#task-kind')!;
 kind.value='project';kind.dispatchEvent(new Event('change'));
 const engine=document.querySelector<HTMLSelectElement>('#task-engine')!;
 engine.value='codex';engine.dispatchEvent(new Event('change'));
 const project=document.querySelector<HTMLSelectElement>('#project-select')!;
 project.add(new Option('Synthetic repository','project-1'));project.value='project-1';
 const models=[{provider:'codex',id:'gpt-6.2-sol',thinkingLevels:['medium']},{provider:'codex',id:'gpt-6.2-astra',thinkingLevels:['medium']}];
 const before=app.sockets.at(-1)!,catalog=allFrames.findLast(f=>f.type==='get_model_catalog');
 before.receive({type:'model_catalog',requestId:catalog.requestId,engine:'codex',models,current:models[0],thinkingLevels:['medium'],thinkingLevel:'medium'});
 const model=document.querySelector<HTMLSelectElement>('#model')!;
 model.value='codex/gpt-6.2-astra';model.dispatchEvent(new Event('change'));
 draft('hi');document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 const id=app.network.creates[0].targetTaskId;
 if(interruption==='socket loss'){before.close();before.onclose({code:1006});}
 const timedOut=interruption==='confirmation timeout';
 await tick(timedOut?130001:61000);
 if(timedOut){
   expect(prompt().value).toBe('hi');
   const task={id,name:'Prepared task',engine:app.engine,workspaceKind:'project',creationState:'creating',
     createdAt:new Date().toISOString(),preparationId:id,projectId:'project-1'};
   app.conversations.push(task);
   app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations});await tick();
   choose(id);await tick();
 }
 const after=app.sockets.at(-1)!;
 if(interruption==='socket loss')expect(after).not.toBe(before);
 expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
 preparation.ready=true;await tick(900);
 expect(app.network.creates).toHaveLength(1);
 expect(allFrames.findLast(f=>f.type==='open')).toMatchObject({sessionId:id});
 after.receive({type:'opened',sessionId:id,engine:'codex',state:{},capabilities:{...capabilities,models:true}});
 after.receive({type:'history',sessionId:id,entries:[]});
 const modelChange=allFrames.findLast(f=>f.type==='set_model');
 expect(modelChange).toMatchObject({provider:'codex',id:'gpt-6.2-astra'});
 expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
 after.receive({type:'ack',operation:'set_model',requestId:modelChange.requestId});
 const confirmation=allFrames.findLast(f=>f.type==='get_models');
 after.receive({type:'models',sessionId:id,requestId:confirmation.requestId,models,current:models[1],thinkingLevels:['medium'],thinkingLevel:'medium',context:{preset:'272k'}});
 await tick();
 if(timedOut){
   expect(prompt().value).toBe('hi');
   expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
   document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
 }
 expect(allFrames.filter(f=>f.type==='prompt').map(f=>f.text)).toEqual(['hi']);
});


it('recovers an accepted Pi Work task and its unsent first draft after the creation page reloads',async()=>{
 const id='unconfirmed-pi-work',user='synthetic-local-first-user';
 const app=await setup('pi',1,network=>{
  network.preparation={ready:true,readFailures:0,reads:0};
  sessionStorage.setItem('coffee.pending-creation',JSON.stringify({id,owner:user,engine:'pi',settings:{model:null,thinking:null,context:null,speed:'standard'}}));
  sessionStorage.setItem('pi-coffee.composer-text.v1',JSON.stringify({owner:user,drafts:[[id,'hi']]}));
 });
 app.conversations.push({id,engine:'pi',workspaceKind:'project',creationState:'ready',preparationId:id,createdAt:new Date().toISOString()} as any);
 app.sockets.at(-1)!.receive({type:'sessions',sessions:[]});await tick(150);
 expect(location.pathname).toBe('/conversations/'+id);
 expect(prompt().value).toBe('hi');
 expect(app.network.creates).toHaveLength(0);
 expect(allFrames.filter(f=>f.type==='prompt')).toEqual([]);
 const socket=app.sockets.at(-1)!;
 socket.receive({type:'opened',sessionId:id,engine:'pi',state:{},capabilities});
 socket.receive({type:'history',sessionId:id,entries:[]});await tick();
 expect(prompt().value).toBe('hi');
 expect(allFrames.filter(f=>f.type==='prompt')).toEqual([]);
});

it('recovers the first Pi Work submission after auth continuity is lost before Host acknowledgment',async()=>{
 const id='pi-work-awaiting-receipt',user='synthetic-local-first-user';
 const app=await setup('pi',2,network=>{
  history.replaceState(null,'','/conversations/'+id);
  network.preparation={ready:true,readFailures:0,reads:0};
  network.custom=url=>url.includes('/commands?')
    ? Promise.resolve(new Response(JSON.stringify({error:'not_found'}),{status:404})) : null;
  sessionStorage.setItem('coffee.pending-creation',JSON.stringify({id,owner:user,engine:'pi',settings:{model:{provider:'synthetic-pi',id:'chosen-model'},thinking:null,context:null,speed:'standard'}}));
 });
 app.conversations.push({id,engine:'pi',workspaceKind:'project',creationState:'ready',preparationId:id,createdAt:new Date().toISOString()} as any);
 let socket=app.sockets.at(-1)!;
 socket.receive({type:'opened',sessionId:id,engine:'pi',state:{},capabilities:{...capabilities,models:true}});
 socket.receive({type:'history',sessionId:id,entries:[]});await tick();
 const chosen=allFrames.findLast(frame=>frame.type==='set_model');
 expect(chosen).toMatchObject({provider:'synthetic-pi',id:'chosen-model'});
 socket.receive({type:'ack',operation:'set_model',requestId:chosen.requestId});
 const confirmation=allFrames.findLast(frame=>frame.type==='get_models');
 const model={provider:'synthetic-pi',id:'chosen-model'};
 socket.receive({type:'models',requestId:confirmation.requestId,sessionId:id,models:[model],current:model});
 draft('hi from the first Work turn');
 document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
 expect(allFrames.filter(f=>f.type==='prompt')).toHaveLength(1);
 app.network.authStatus=401;
 socket.close();socket.onclose({code:1006});await tick(1500);
 expect(thread().textContent).not.toContain('hi from the first Work turn');
 app.network.authStatus=200;await tick(3000);
 socket=app.sockets.at(-1)!;
 socket.receive({type:'opened',sessionId:id,engine:'pi',state:{},capabilities});
 socket.receive({type:'history',sessionId:id,entries:[]});await tick(7000);
 expect(thread().textContent).toContain('hi from the first Work turn');
 const sent=allFrames.filter(f=>f.type==='prompt');
 expect(sent).toHaveLength(1);
 socket.receive({type:'ack',operation:'prompt',requestId:sent[0].requestId});
 expect(thread().textContent).not.toContain('hi from the first Work turn');
});

it('returns a timed-out first prompt to the draft and retries the same creation ID',async()=>{
 const app=await setup();app.transport.replyPings=true;document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
 app.network.creationGate=new Promise(()=>{});app.network.afterCreateGate=new Promise(()=>{});
 draft('Unsent first instruction');document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 const id=app.network.creates[0].id;
 await tick(130001);
 expect(prompt().value).toBe('Unsent first instruction');expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
 app.network.creationGate=null;document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 expect(app.network.creates.map(c=>c.id)).toEqual([id,id]);expect(allFrames.some(f=>f.type==='open'&&f.sessionId===id)).toBe(true);
});

it('does not adopt a late creation response after switching to another task',async()=>{
 const app=await setup();document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
 let release!:()=>void;app.network.creationGate=new Promise(resolve=>{release=resolve;});
 draft('Draft belongs to new task');document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));await tick();
 const id=app.network.creates[0].id;await app.select('b');release();await tick();
 expect(location.pathname).toBe('/conversations/b');expect(allFrames.some(f=>f.type==='open'&&f.sessionId===id)).toBe(false);expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
});


describe('confirmed composer settings and nested MISHU navigation',()=>{
  const click=(selector:string)=>document.querySelector<HTMLButtonElement>(selector)!.click();
  const option=(pane:string,label:string)=>Array.from(document.querySelectorAll<HTMLButtonElement>(`#agent-${pane}-pane button`)).find(button=>button.querySelector('.agent-option-label')?.textContent===label)!.click();
  const catalog={type:'models',models:[{provider:'codex',id:'one',thinkingLevels:['low','medium']},{provider:'codex',id:'two',thinkingLevels:['low','medium']}],current:{provider:'codex',id:'one'},thinkingLevels:['low','medium'],thinkingLevel:'medium',context:{preset:'272k'},speed:{mode:'standard',fastAvailable:false}};
  it('stages repeated changes, cancels outside and on navigation, then saves only on confirmation',async()=>{
    const app=await setup(),socket=await app.select('a');socket.receive(catalog);await tick();
    click('#agent-menu-btn');click('#agent-model-row');option('model','two');click('#agent-thinking-row');option('thinking','low');
    expect(document.querySelector('#agent-menu')!.classList.contains('hidden')).toBe(false);
    expect(document.querySelector('#agent-model-value')!.textContent).toBe('two');
    expect(allFrames.some(f=>f.type.startsWith('set_'))).toBe(false);
    document.body.click();click('#agent-menu-btn');expect(document.querySelector('#agent-model-value')!.textContent).toBe('one');
    click('#agent-thinking-row');option('thinking','low');click('#agent-confirm');await tick();
    expect(allFrames.filter(f=>f.type==='set_thinking').map(f=>f.level)).toEqual(['low']);
    const request=allFrames.findLast(f=>f.type==='set_thinking');socket.receive({...catalog,thinkingLevel:'low'});socket.receive({type:'ack',operation:'set_thinking',requestId:request.requestId});await tick(100);
    click('#agent-menu-btn');click('#agent-model-row');option('model','two');await app.select('b');click('#agent-confirm');await tick();
    expect(allFrames.filter(f=>f.type==='set_model')).toHaveLength(0);
  });
  it('waits for model confirmation before applying the staged effort',async()=>{
    const app=await setup(),socket=await app.select('a');socket.receive(catalog);await tick();
    click('#agent-menu-btn');click('#agent-model-row');option('model','two');click('#agent-thinking-row');option('thinking','low');click('#agent-confirm');await tick();
    const change=allFrames.findLast(f=>f.type==='set_model');expect(change.id).toBe('two');
    expect(allFrames.some(f=>f.type==='set_thinking')).toBe(false);
    socket.receive({type:'ack',operation:'set_model',requestId:change.requestId});await tick();
    const read=allFrames.findLast(f=>f.type==='get_models');socket.receive({...catalog,requestId:read.requestId,current:{provider:'codex',id:'two'}});await tick(100);
    expect(allFrames.filter(f=>f.type==='set_thinking').map(f=>f.level)).toEqual(['low']);
    const effort=allFrames.findLast(f=>f.type==='set_thinking');socket.receive({...catalog,current:{provider:'codex',id:'two'},thinkingLevel:'low'});socket.receive({type:'ack',operation:'set_thinking',requestId:effort.requestId});await tick(100);
    expect(document.querySelector('#agent-model-value')!.textContent).toBe('two');
  });
  it('stops the staged sequence when the model is rejected',async()=>{
    const app=await setup(),socket=await app.select('a');socket.receive(catalog);await tick();
    click('#agent-menu-btn');click('#agent-model-row');option('model','two');click('#agent-thinking-row');option('thinking','low');click('#agent-confirm');await tick();
    const change=allFrames.findLast(f=>f.type==='set_model');socket.receive({type:'error',requestId:change.requestId,code:'operation_failed',message:'Synthetic rejection'});await tick(16100);
    expect(allFrames.some(f=>f.type==='set_thinking')).toBe(false);
    expect(document.querySelector('#agent-model-value')!.textContent).toBe('one');
  });
  it('does not overwrite refreshed native settings when only display was edited',async()=>{
    const app=await setup(),socket=await app.select('a');socket.receive(catalog);await tick();
    click('#agent-menu-btn');click('#agent-display-row');option('display','详细');
    socket.receive({...catalog,current:{provider:'codex',id:'two'},thinkingLevel:'low',context:{preset:'maximum'},speed:{mode:'fast',fastAvailable:true}});await tick();
    click('#agent-confirm');await tick(100);
    expect(allFrames.filter(f=>['set_model','set_thinking','set_context','set_speed'].includes(f.type))).toHaveLength(0);
    expect(allFrames.some(f=>f.type==='set_display_mode'&&f.mode==='detailed')).toBe(true);
  });
  it('does not send a Codex speed command after changing a Pi model',async()=>{
    const app=await setup('pi'),socket=await app.select('a');
    const piCatalog={...catalog,models:catalog.models.map(m=>({...m,provider:'pi'})),current:{provider:'pi',id:'one'},speed:undefined};socket.receive(piCatalog);await tick();
    click('#agent-menu-btn');click('#agent-model-row');option('model','two');click('#agent-confirm');await tick();
    const change=allFrames.findLast(f=>f.type==='set_model');socket.receive({type:'ack',operation:'set_model',requestId:change.requestId});await tick();
    const read=allFrames.findLast(f=>f.type==='get_models');socket.receive({...piCatalog,current:{provider:'pi',id:'two'},requestId:read.requestId});await tick(100);
    expect(allFrames.some(f=>f.type==='set_speed')).toBe(false);
  });
  it('reconciles a timed-out model save without replaying mutations or stranding the composer',async()=>{
    const app=await setup(),socket=await app.select('a');socket.receive(catalog);await tick();draft('Keep this unsent message');
    click('#agent-menu-btn');click('#agent-model-row');option('model','two');click('#agent-confirm');await tick(16200);
    socket.receive({...catalog,current:{provider:'codex',id:'two'}});await tick();
    expect(document.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(false);
    expect(document.querySelector('#agent-model-value')!.textContent).toBe('two');
    expect(prompt().value).toBe('Keep this unsent message');
    expect(allFrames.filter(f=>f.type==='set_model')).toHaveLength(1);
    expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
  });
  it('hides secretary controls when the Host does not advertise MISHU',async()=>{
    await setup();
    expect(document.querySelector('.mishu-menu-wrap')!.classList.contains('hidden')).toBe(true);

  });
  it('keeps all MISHU actions under one secondary entry and supports keyboard dismissal',async()=>{
    await setup();document.querySelector<HTMLButtonElement>('.login-coffee-skip')?.click();click('#brand-menu-btn');
    expect(document.querySelector('#mishu-submenu')!.classList.contains('hidden')).toBe(true);
    for(const id of ['toggle','memory','configure','usage','evidence','collaboration'])expect(document.querySelector(`#mishu-${id}`)!.closest('#mishu-submenu')).not.toBeNull();
    click('#mishu-menu-btn');expect(document.querySelector('#mishu-submenu')!.classList.contains('hidden')).toBe(false);
    document.querySelector('#mishu-submenu')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    expect(document.querySelector('#mishu-submenu')!.classList.contains('hidden')).toBe(true);
    expect(document.querySelector('#brand-menu')!.classList.contains('hidden')).toBe(false);
  });
});

it('hides empty sidebar folders without removing them from move destinations',async()=>{
 const app=await setup('codex',1,network=>{Object.assign(network,{projects:[{id:'full',name:'Folder One'},{id:'empty',name:'Empty Folder'}],sidebar:{assignments:{a:'full'}}});});
 expect(document.querySelector('[data-sidebar-project="full"] .project-folder')).not.toBeNull();
 expect(document.querySelector('[data-sidebar-project="full"] [data-session-id="a"]')).not.toBeNull();
 expect(document.querySelector('[data-sidebar-project="empty"]')).toBeNull();
 document.querySelector<HTMLButtonElement>('[data-session-id="a"] .more')!.click();
 expect(document.querySelector('.sidebar-move-select')?.textContent).toContain('Empty Folder');
 expect(app.conversations).toHaveLength(3);
});

describe('recovery generation at the real browser controller',()=>{
 it('keeps a queued pre-recovery input as a draft and marks only an explicit new submission with the observed generation',async()=>{
  const app=await setup('pi');const socket=await app.select('a');
  draft('uncertain old text');document.querySelector('#composer')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await tick();
  const before=allFrames.filter(f=>f.type==='prompt').length;
  socket.close();socket.onclose?.({code:1006});window.dispatchEvent(new Event('focus'));await tick();
  const fresh=app.sockets.at(-1)!;fresh.receive({type:'opened',sessionId:'a',engine:'pi',capabilities,state:{isStreaming:false},recoveryGeneration:'restored-operation'});fresh.receive({type:'history',sessionId:'a',entries:[{kind:'user',text:'restored historical turn'}]});await tick(150);
  expect(allFrames.filter(f=>f.type==='prompt')).toHaveLength(before);expect(thread().textContent).toContain('不会自动重发');
  draft('new explicit instruction');document.querySelector('#composer')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await tick();
  expect(allFrames.filter(f=>f.type==='prompt').at(-1)).toMatchObject({text:'new explicit instruction',recoveryGeneration:'restored-operation'});
 });
});

it('bounds a stalled Fork acceptance request and reconciles its original operation',async()=>{
 HTMLDialogElement.prototype.showModal=function(){};
 let aborted=false;const calls:any[]=[];
 const app=await setup('codex',1,()=>{
  const original=vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async(url:any,init:any)=>{
   const body=init?.body?JSON.parse(init.body):{};
   if(url==='/api/workspace'&&body.action==='preparation_start'){
    calls.push(body);return new Promise((_resolve,reject)=>init?.signal?.addEventListener('abort',()=>{aborted=true;reject(new DOMException('Aborted','AbortError'));},{once:true}));
   }
   if(url==='/api/workspace'&&body.action==='preparation_get'){
    calls.push(body);return {ok:true,status:200,json:async()=>({operationId:body.operationId,status:'failed',phase:'readiness',allowedActions:[],error:'Fixture terminal failure'})} as Response;
   }
   const response=await original(url,init);
   if(url==='/api/engines'){const data=await response.json();return {ok:true,json:async()=>({...data,forkModes:{codex:['handoff']}})} as Response;}
   if(url==='/api/workspace'&&!body.action){const data=await response.json();return {ok:true,json:async()=>({...data,capabilities:{...data.capabilities,taskPreparation:true}})} as Response;}
   return response;
  });
 });
 await app.select('a');
 document.querySelector<HTMLButtonElement>('[data-session-id="a"] .more')!.click();
 const fork=[...document.querySelectorAll<HTMLButtonElement>('.popitem')].find(button=>button.textContent==='Fork（分叉）')!;
 expect(fork.disabled).toBe(false);fork.click();document.getElementById('fork-confirm')!.click();await tick(15100);
 expect(aborted).toBe(true);expect(calls.map(c=>c.action)).toEqual(['preparation_start','preparation_get']);expect(calls[1].operationId).toBe(calls[0].operationId);
 expect(document.getElementById('fork-status')!.textContent).toContain('Fixture terminal failure');
 expect(prompt().disabled).toBe(false);
 expect(document.getElementById('composer-card')!.hasAttribute('inert')).toBe(false);
 expect(thread().hasAttribute('inert')).toBe(false);
 document.querySelector<HTMLButtonElement>('[data-session-id="a"] .more')!.click();
 expect([...document.querySelectorAll<HTMLButtonElement>('.popitem')].find(button=>button.textContent==='Fork（分叉）')!.disabled).toBe(false);
});

it('keeps a new native completion over a late recent-content response, including copy controls',async()=>{
 const app=await setup('codex');
 const ws=await app.select('a',[],true);
 const gate=Promise.withResolvers<Response>();
 const original=globalThis.fetch;
 const reads=vi.fn((_signal:AbortSignal)=>gate.promise);
 vi.stubGlobal('fetch',(url:any,opts:any)=>String(url).includes('/recent-content?')?reads(opts.signal):original(url,opts));
 ws.receive({type:'history',sessionId:'a',recentPage:{olderCursor:null},entries:[
   {kind:'assistant',id:'original',text:'PREVIEW',contentToken:'token'}
 ]});
 await tick();
 thread().querySelector<HTMLButtonElement>('.recent-content')!.click();
 expect(reads).toHaveBeenCalledOnce();
 app.emit(ws,'a',{type:'message_completed',id:'original',text:'**FRESH**'});
 await tick(100);
 expect(reads.mock.calls[0][0].aborted).toBe(true);
 gate.resolve(new Response(JSON.stringify({entry:{kind:'assistant',id:'original',text:'PREVIEW stale'}})));
 await tick(100);
 expect(thread().querySelector('strong')?.textContent).toBe('FRESH');
 expect(thread().textContent).not.toMatch(/stale|复制预览|正在读取原文/);
 expect(thread().querySelector('.recent-content')).toBeNull();
});

it('retrieves only the chosen recent entry, copies complete Markdown and never resends a user preview',async()=>{
 const app=await setup('codex');
 const ws=await app.select('a',[]);
 const origFetch=globalThis.fetch;
 const seen:string[]=[];
 const userText='REQUEST '+'字'.repeat(4000)+' REQUEST_END';
 const answer='REPLY '+'语'.repeat(5100)+'\n\n**END**\n\n[report](../artifacts/approved.md)';
 const items=[{kind:'user',id:'u',text:userText},{kind:'assistant',id:'r',text:answer}];
 const writeText=vi.fn().mockResolvedValue(undefined);
 const prior=Object.getOwnPropertyDescriptor(navigator,'clipboard');
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText}});
 try{
  vi.stubGlobal('fetch',(url:any,init:any)=>{
   if(!String(url).includes('/recent-content?'))return origFetch(url,init);
   seen.push(String(url));
   const entry=items.find(e=>e.id===new URL(String(url),'http://local').searchParams.get('token'));
   return Promise.resolve(new Response(JSON.stringify({entry})));
  });
  ws.receive({type:'history',sessionId:'a',recentPage:{olderCursor:null},entries:items.map(item=>({...item,text:item.text.slice(0,256),contentToken:item.id}))});
  await tick();
  expect(thread().querySelector('.regen')).toBeNull();
  const answerNode=thread().querySelector<HTMLElement>('.msg.assistant')!;
  const copy=answerNode.querySelector<HTMLButtonElement>('.msg-tools button')!;
  copy.click();await tick();
  expect(writeText.mock.calls[0]?.[0]).toBe(answer.slice(0,256));
  answerNode.querySelector<HTMLButtonElement>('.recent-content')!.click();
  await tick(1250);
  expect(seen).toEqual(['/api/conversations/a/recent-content?token=r']);
  expect(answerNode.querySelector('strong')?.textContent).toBe('END');
  expect(answerNode.querySelectorAll('[data-workspace-path="../artifacts/approved.md"]')).toHaveLength(1);
  expect(copy.textContent).toBe('复制');
  copy.click();
  await tick();
  expect(writeText.mock.calls[1]?.[0]===answer).toBe(true);
  const user=thread().querySelector<HTMLButtonElement>('.msg.user .recent-content')!;
  user.click();user.click();await tick();
  expect(seen).toHaveLength(2);
  expect(thread().querySelector('.msg.user .text')?.textContent===userText).toBe(true);
  expect(allFrames.filter(f=>f.type==='prompt')).toHaveLength(0);
  thread().querySelector<HTMLButtonElement>('.regen')!.click();await tick();
  expect(allFrames.find(f=>f.type==='prompt')?.text===userText).toBe(true);
 }finally{if(prior)Object.defineProperty(navigator,'clipboard',prior);else delete (navigator as any).clipboard;}
});

it('keeps a recent preview on a mismatched original and discards an outstanding retry on conversation switch',async()=>{
 const app=await setup('codex');
 const ws=await app.select('a',[]);
 const gate=Promise.withResolvers<Response>();
 const original=globalThis.fetch;
 const reads:AbortSignal[]=[];
 vi.stubGlobal('fetch',(url:any,opts:any)=>{
  if(!String(url).includes('/recent-content?'))return original(url,opts);
  reads.push(opts.signal);
  if(reads.length===1)return Promise.resolve(new Response(JSON.stringify({entry:{kind:'assistant',id:'not-a',text:'Begin WRONG'}})));
  return gate.promise;
 });
 ws.receive({type:'history',sessionId:'a',recentPage:{olderCursor:null},entries:[{kind:'assistant',id:'a',text:'Begin',contentToken:'token'}]});
 await tick();
 const expand=thread().querySelector<HTMLButtonElement>('.recent-content')!;
 expand.click();await tick();
 expect(thread().textContent).toContain('Begin');
 expect(thread().textContent).not.toContain('WRONG');
 expect(expand.textContent).toContain('重试');
 expand.click();await tick();
 await app.select('b',[{kind:'assistant',id:'a',text:'TARGET'}]);
 expect(reads[1].aborted).toBe(true);
 gate.resolve(new Response(JSON.stringify({entry:{kind:'assistant',id:'a',text:'Begin OUTDATED'}})));
 await tick();
 expect(thread().textContent).toContain('TARGET');
 expect(thread().textContent).not.toContain('OUTDATED');
 expect(allFrames.filter(f=>['prompt','abort'].includes(f.type))).toHaveLength(0);
});

it('drops a stale recent tool button when a newer native result arrives',async()=>{
 const app=await setup('codex');const ws=await app.select('a',[],true);
 ws.receive({type:'history',sessionId:'a',recentPage:{olderCursor:null},entries:[
  {kind:'tool',id:'old',name:'read',result:'PREVIEW',contentToken:'t'}
 ]});
 await tick();
 const card=thread().querySelector<HTMLDetailsElement>('.tool')!;
 expect(card.querySelector('.recent-content')).not.toBeNull();
 app.emit(ws,'a',{type:'tool_update',id:'old',status:'completed',name:'read',result:'FRESH'});
 await tick(100);
 card.open=true;card.dispatchEvent(new Event('toggle'));
 expect(card.textContent).toContain('FRESH');
 expect(card.querySelector('.recent-content')).toBeNull();
});

it('never offers a cut-off upload path and rebinds the full file list after the question is restored',async()=>{
 const app=await setup('codex');const ws=await app.select('a',[]);
 const original=globalThis.fetch;
 const preview='Question\n\n[已上传到工作目录的文件]\n- ../attachments/rep';
 const entry={kind:'user',id:'question',text:preview+'ort.pdf (10 KB)'};
 vi.stubGlobal('fetch',(url:any,init:any)=>String(url).includes('/recent-content?')
  ?Promise.resolve(new Response(JSON.stringify({entry}))):original(url,init));
 ws.receive({type:'history',sessionId:'a',recentPage:{olderCursor:null},entries:[{...entry,text:preview,contentToken:'upload'}]});
 await tick();
 expect(thread().querySelector('.file-chip,#upload-log')).toBeNull();
 thread().querySelector<HTMLButtonElement>('.recent-content')!.click();await tick();
 expect(thread().querySelector('.file-chip')?.getAttribute('data-upload-path')).toBe('../attachments/report.pdf');
 expect(thread().querySelector('#upload-log .upload-log-name')?.textContent).toContain('report.pdf');
});

// Transport and DOM only. These observations describe the existing contract,
// and do not mark W3.1 (round-trip recovery) or real-browser acceptance passed.
describe.each(['pi','codex'] as const)('V2-16 %s draft lifetime',engine=>{
  const text='Alice unsent synthetic text';
  const file='alice-draft.txt';
  const name='alice-'+engine;
  const settings=(id:string)=>({type:'models',sessionId:'a',models:[{provider:engine,id}],current:{provider:engine,id},
    thinkingLevel:'high',thinkingLevels:['medium','high']});
  async function start(){
    const app=await setup(engine,2);
    const socket=await app.select('a');
    socket.receive(settings(name));
    await tick(250);
    draft(text);chooseAttachment(file);
    await tick();
    expect(prompt().value).toBe(text);
    expect(attachmentNames()).toEqual([file]);
    expect(document.querySelector('#agent-name')?.textContent).toBe(name);
    expect(document.querySelector('#agent-thinking-value')?.textContent).toBe('high');
    return {app,socket};
  }
  const noWrites=()=>{
    expect(allFrames.filter(f=>['prompt','set_model','set_thinking','steer','follow_up'].includes(f.type))).toEqual([]);
    expect(vi.mocked(fetch).mock.calls.some(([url])=>String(url).includes('/prepare-upload'))).toBe(false);
  };
  const wake=async()=>{window.dispatchEvent(new Event('focus'));await tick(100);};
  it('retains same-account text and files during retryable 503, ignores late frames',async()=>{
    const {app,socket}=await start();
    const late=socket.onmessage;
    app.network.authStatus=503;socket.close();socket.onclose({code:1006});await wake();
    expect(app.sockets.at(-1)).toBe(socket);
    late({data:JSON.stringify(settings('stale-model'))});
    late({data:JSON.stringify({type:'history',...app.snapshot('a'),entries:[]})});
    await tick();
    expect(thread().textContent).toContain('SYNC-a');
    expect(prompt().value).toBe(text);
    expect(attachmentNames()).toEqual([file]);
    expect(document.querySelector('#agent-name')?.textContent).toBe(name);
    app.network.authStatus=200;await wake();
    const resumed=app.sockets.at(-1)!;
    expect(resumed).not.toBe(socket);
    expect(allFrames.findLast(f=>f.type==='open')).toMatchObject({sessionId:'a'});
    resumed.receive({type:'opened',engine,sessionId:'a',capabilities:{...capabilities,models:true,thinking:true},
      state:{},syncProtocol:2,bindingEpoch:'epoch-a'});
    resumed.receive({type:'history',...app.snapshot('a')});
    resumed.receive(settings(name));await tick(250);
    expect(prompt().value).toBe(text);expect(attachmentNames()).toEqual([file]);
    expect(document.querySelector('#agent-thinking-value')?.textContent).toBe('high');
    expect(thread().textContent).toContain('SYNC-a');
    noWrites();
  });
  it('hides a revoked 401 view and restores only text after same-account verification',async()=>{
    const {app,socket}=await start();
    app.network.authStatus=401;socket.close();socket.onclose({code:1006});await wake();
    expect(prompt().value).toBe('');expect(prompt().disabled).toBe(true);expect(attachmentNames()).toEqual([]);
    expect(thread().textContent).not.toContain('SYNC-a');
    app.network.authStatus=200;await wake();
    expect(prompt().value).toBe(text);expect(attachmentNames()).toEqual([]);
    noWrites();
  });
  it('loads the same tab after pagehide with text but without the original file',async()=>{
    await start();window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.getItem('pi-coffee.composer-text.v1')).toContain(text);
    expect(JSON.stringify(sessionStorage)+JSON.stringify(localStorage)).not.toContain(file);
    noWrites();
    for (const [target,type,listener,options] of listeners.splice(0)) target.removeEventListener(type,listener,options);
    vi.restoreAllMocks();vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();vi.resetModules();
    const fresh=await setup(engine,2);
    expect(allFrames.findLast(f=>f.type==='open')).toMatchObject({sessionId:'a'});
    expect(prompt().value).toBe(text);
    expect(attachmentNames()).toEqual([]);
    expect(fresh.network.creates).toEqual([]);
    noWrites();
  });
  it('purges both drafts on account change for identical task IDs, rejects former frames',async()=>{
    const {app,socket}=await start();
    const owner=app.network.user;
    const late=socket.onmessage;
    const oldSnapshot=app.snapshot('a');
    async function change(user:string,marker:string){
      app.network.user=user;
      app.syncStates.get('a')!.entries=[{kind:'assistant',id:'a-answer',entityRevision:'1',text:marker}];
      const current=app.sockets.at(-1)!;
      current.close();current.onclose({code:1006});await wake();
      expect(app.sockets.at(-1)).not.toBe(current);
      app.sockets.at(-1)!.receive({type:'sessions',sessions:app.conversations});await tick();
      await app.select('a');await tick(350);
      expect(prompt().value).toBe('');expect(attachmentNames()).toEqual([]);
      expect(thread().textContent).toContain(marker);
    }
    await change('synthetic-bob','BOB-HISTORY');
    expect(sessionStorage.getItem('pi-coffee.composer-text.v1')??'').not.toContain(text);
    draft('Bob unsent');chooseAttachment('bob-draft.txt');await tick(250);
    late({data:JSON.stringify({type:'history',...oldSnapshot})});
    late({data:JSON.stringify(settings(name))});await tick(250);
    expect(prompt().value).toBe('Bob unsent');expect(attachmentNames()).toEqual(['bob-draft.txt']);
    expect(thread().textContent).not.toContain('SYNC-a');
    expect(document.querySelector('#agent-name')?.textContent).not.toContain(name);
    await change(owner,'ALICE-HISTORY');
    expect(thread().textContent).not.toContain('BOB-HISTORY');
    expect(sessionStorage.getItem('pi-coffee.composer-text.v1')??'').not.toContain('Bob unsent');
    noWrites();
  });
});

it('reconnects the selected Work task on repository change, keeping the draft and dropping the old PR',async()=>{
  const app=await setup(),originalFetch=globalThis.fetch,calls:any[]=[];
  let revision=0,releaseOldStatus:((response:Response)=>void)|undefined;
  const projects=[
    {id:'first',name:'team/game',webUrl:'https://github.com/team/game',forge:'github',branch:'main'},
    {id:'other',name:'team/engine',webUrl:'https://gitea.example.org/team/engine',forge:'gitea',branch:'trunk'}
  ];
  vi.stubGlobal('fetch',vi.fn(async(url:string,init:any)=>{
    if(url!=='/api/workspace')return originalFetch(url,init);
    const body=init?.body?JSON.parse(init.body):{};
    const respond=(data:any)=>new Response(JSON.stringify(data),{status:200});
    if(body.action)calls.push(body);
    const side=revision===1;
    if(body.action==='task_repositories')return respond({revision,activeKey:side?'side':'primary',items:[
      {key:'primary',projectId:'first',cwd:'/work',branch:'coffee/one',active:true,baseBranch:'main',dirty:true,state:'ahead'},
      {key:'side',projectId:'other',cwd:'/side',branch:'coffee/two',active:false,baseBranch:'preview',dirty:false,state:'synced'}
    ]});
    if(body.action==='task_repository_change'){revision++;return respond({revision});}
    if(body.action==='status'&&revision===0)return new Promise<Response>(resolve=>{releaseOldStatus=resolve;});
    if(body.action==='status')return respond({state:'synced',branch:side?'coffee/two':'coffee/one'});
    if(body.action==='changes')return respond({files:[]});
    if(body.action)return originalFetch(url,init);
    const task={...app.conversations[0],id:'a',workspaceKind:'project',creationState:'ready',taskRoot:'/tasks/a',cwd:'/tasks/a/workspace',
      startSha:'abc',repositoryRevision:revision,branch:side?'coffee/two':'coffee/one',projectId:side?'other':'first',
      repositoryBaseBranch:side?'preview':'main',pullRequest:side?undefined:{number:42,url:'https://github.com/team/game/pull/42'}};
    return respond({projects,conversations:[task,...app.conversations.slice(1)],capabilities:{taskRepositories:true,forges:{github:true,gitea:true}}});
  }));
  const previous=await app.select('a');
  draft('unfinished user draft');
  const trigger=document.querySelector<HTMLButtonElement>('#task-repositories-trigger')!;
  expect(trigger.classList.contains('hidden')).toBe(false);
  expect(document.getElementById('pull-request-label')!.textContent).toContain('42');
  trigger.click();await tick();
  document.querySelector<HTMLButtonElement>('[data-checkout="side"]')!.click();await tick();
  expect(document.getElementById('modal-text')!.textContent).toContain('未提交');
  document.querySelector<HTMLButtonElement>('#modal-ok')!.click();await tick(120);
  expect(calls.find(v=>v.action==='task_repository_change')).toMatchObject({id:'a',operation:'switch',key:'side',expectedRevision:0});
  const next=app.sockets.at(-1)!;expect(next).not.toBe(previous);
  next.receive({type:'opened',engine:'codex',sessionId:'a',capabilities,state:{isStreaming:false}});
  next.receive({type:'history',sessionId:'a',entries:[]});await tick(180);
  expect(prompt().value).toBe('unfinished user draft');
  expect(document.getElementById('task-project')!.textContent).toBe('team/engine');
  expect(document.getElementById('task-branch')!.title).toContain('preview');
  expect(document.getElementById('pull-request-label')!.textContent).toBe('创建 PR');
  expect(calls.filter(v=>v.action==='status').at(-1)).toMatchObject({id:'a',expectedRevision:1});
  expect(releaseOldStatus).toBeDefined();
  releaseOldStatus!(new Response(JSON.stringify({state:'synced',branch:'stale-old-branch'}),{status:200}));
  await tick();
  expect(document.getElementById('task-branch')!.textContent).toBe('coffee/two');
  trigger.click();await tick();
  document.querySelector<HTMLButtonElement>('[data-checkout="primary"]')!.click();await tick();
  document.querySelector<HTMLButtonElement>('#modal-ok')!.click();await tick(150);
  const original=app.sockets.at(-1)!;
  expect(original).not.toBe(next);
  original.receive({type:'opened',engine:'codex',sessionId:'a',capabilities,state:{isStreaming:false}});
  original.receive({type:'history',sessionId:'a',entries:[]});await tick(180);
  expect(prompt().value).toBe('unfinished user draft');
  expect(document.getElementById('task-project')!.textContent).toBe('team/game');
  expect(document.getElementById('pull-request-label')!.textContent).toContain('42');
  expect(calls.filter(v=>v.action==='task_repository_change').map(v=>[v.key,v.expectedRevision])).toEqual([['side',0],['primary',1]]);
  expect(calls.filter(v=>v.action==='status').at(-1)).toMatchObject({id:'a',expectedRevision:2});
  expect(allFrames.filter(v=>v.type==='prompt')).toHaveLength(0);
});

it.each(['codex','pi'] as const)('shows the %s subagent taskbar above the composer, independently of the title and goal',async engine=>{
  const app=await setup(engine),socket=await app.select('a');
  const title=document.querySelector<HTMLButtonElement>('#title')!;
  const bar=document.querySelector<HTMLElement>('#subagent-bar')!;
  const toggle=document.querySelector<HTMLButtonElement>('#subagent-toggle')!;
  const panel=document.querySelector<HTMLElement>('#subagent-details')!;
  const goal=document.querySelector<HTMLElement>('#goal-status')!;
  const name=title.textContent;
  const now=Date.now()-7200000;
  const row={id:'a-1',name:'检查代码',model:'gpt-6.3-astra',status:'running',tokens:12345,startedAt:now-62000};
  const rows=[row,{id:'b-2',status:'running',startedAt:now}];
  const counts=(count:number,subagents:any[],at=now)=>({type:'subagent_count',count,subagents,subagentsAt:at});
  expect(bar?.hidden).toBe(true);
  draft('保留我的草稿');
  socket.receive({type:'opened',engine,sessionId:'a',cursor:4,capabilities:{...capabilities,commands:true},
   state:{isStreaming:true,runningSubagents:2,subagents:rows,subagentsAt:now}});
  socket.receive({type:'history',sessionId:'a',entries:[]});
  const send=(cursor:number,event:any,sessionId='a')=>socket.receive({type:'event',sessionId,cursor,event});
  if(engine==='codex')send(5,{type:'goal_updated',goal:{status:'active',objective:'检查功能'}});
  await tick();
  expect(title.textContent).toBe(name);
  expect(title.disabled).toBe(false);
  expect(bar.hidden).toBe(false);
  expect(bar.parentElement).toBe(goal.parentElement);
  expect(bar.previousElementSibling).toBe(goal);
  expect(goal.hidden).toBe(engine==='pi');
  expect(toggle.textContent).toContain('2');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  toggle.click();await tick();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(panel.hidden).toBe(false);
  expect(panel.textContent).toContain('检查代码');
  expect(panel.textContent).toContain('gpt-6.3-astra');
  expect(panel.textContent).toContain('12,345');
  expect(panel.textContent).toContain('01:02');
  expect(panel.textContent).toContain('未上报');
  await tick(2000);
  expect(panel.textContent).toContain('01:04');
  send(6,counts(2,[{...row,tokens:45678},rows[1]],now+2000));
  expect(panel.textContent).toContain('45,678');
  send(7,counts(0,[{...row,status:'completed',tokens:0,endedAt:now+3000}],now+3000));
  send(6,counts(2,rows));
  send(8,counts(2,rows),'other');
  await tick(3000);
  expect(panel.textContent).toContain('01:05');
  expect(panel.textContent).toContain('已完成');
  expect(panel.querySelector('[data-field="tokens"]')?.textContent).toBe('0');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(goal.hidden).toBe(engine==='pi');
  expect(prompt().value).toBe('保留我的草稿');
  toggle.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  expect(panel.hidden).toBe(true);
  await app.select('b');
  expect(bar.hidden).toBe(true);
  expect(panel.textContent).not.toContain('检查代码');
  expect(title.textContent).toContain('Conversation b');
});

it('binds native approval and cancellation to the observed turn and avoids offering an uncertain answer again', async () => {
  const app = await setup('pi',1), socket = await app.select('a',undefined,true);
  socket.receive({type:'event',sessionId:'a',controlEpoch:'epoch-one',cursor:17,
    event:{type:'extension_ui_request',method:'confirm',id:'confirm',title:'Test approval'}});
  await tick();
  const button = document.querySelector<HTMLButtonElement>('#ui-ok')!;
  button.click();
  const approval = allFrames.find(f=>f.type==='ui_response');
  expect(approval).toMatchObject({controlEpoch:'epoch-one',dialogCursor:17,id:'confirm',confirmed:true});
  socket.receive({type:'error',code:'control_uncertain',requestId:approval.requestId,message:'Reply lost'});
  await tick();
  expect(document.querySelector('#ui-meta')?.textContent).toContain('尚未确认');
  button.click();
  expect(allFrames.filter(f=>f.type==='ui_response')).toHaveLength(1);
  document.querySelector<HTMLButtonElement>('#stop')!.click();
  expect(allFrames.find(f=>f.type==='abort')).toMatchObject({requestId:expect.any(String),controlEpoch:'epoch-one'});
});

it('targets the in-flight prompt before acknowledgement and switches Stop to the acknowledged turn',async()=>{
 const app=await setup('pi',1),socket=await app.select('a');
 socket.receive({type:'event',sessionId:'a',controlEpoch:'earlier',cursor:1,event:{type:'agent_settled'}});
 draft('Cancel before admission');
 document.querySelector('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
 const prompt=allFrames.find(frame=>frame.type==='prompt');
 const stop=document.querySelector<HTMLButtonElement>('#stop')!;
 stop.click();
 const early=allFrames.find(frame=>frame.type==='abort');
 expect(early).toMatchObject({promptRequestId:prompt.requestId,preserveQueue:true});
 expect(early).not.toHaveProperty('controlEpoch');
 socket.receive({type:'ack',operation:'prompt',requestId:prompt.requestId,controlEpoch:'admitted'});
 stop.click();
 const late=allFrames.filter(frame=>frame.type==='abort').at(-1);
 expect(late).toMatchObject({controlEpoch:'admitted'});
 expect(late).not.toHaveProperty('promptRequestId');
});

it('runs clickable /goal controls from the picker and live result, fencing duplicates and retaining unrelated input',async()=>{
 const app=await setup('codex'),socket=await app.select('a');
 socket.receive({type:'opened',engine:'codex',sessionId:'a',capabilities:{...capabilities,commands:true},state:{isStreaming:false}});
 socket.receive({type:'history',sessionId:'a',entries:[]});await tick();
 const get=(selector:string)=>document.querySelector<HTMLButtonElement>(selector)!;
 const commands=()=>allFrames.filter(f=>f.type==='agent_command'&&f.name==='goal');
 const reply=(status:string|null)=>{
  const goal=status?{objective:'Ship',status}:null;
  socket.receive({type:'agent_command_result',name:'goal',sessionId:'a',requestId:commands().at(-1).requestId,text:JSON.stringify({goal})});
 };
 reply('active');
 draft('/goal');await tick();
 const pause=get('#slash [data-goal-action="pause"]');
 expect(pause?.textContent).toBe('暂停');
 pause.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}));pause.click();
 expect(commands().at(-1).args).toBe('pause');
 expect(prompt().value).toBe('');
 reply('paused');
 draft('/goal');
 document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
 expect(commands().at(-1).args).toBe('');
 reply('paused');await tick();
 const modal='#native-command-result ';
 expect(get(modal+'pre').textContent).toContain('Ship');
 draft('未发送的草稿');
 get(modal+'[data-goal-action="resume"]').click();
 get('#goal-toggle').click();get('#goal-clear').click();
 expect(commands().slice(1).map(f=>f.args)).toEqual(['pause','','resume']);
 reply('active');await tick();
 expect(get(modal+'pre').textContent).toContain('进行中');
 const old=get(modal+'[data-goal-action="clear"]');
 old.click();old.click();
 expect(commands().map(f=>f.args)).toEqual(['','pause','','resume','clear']);
 reply(null);await tick();
 expect(get('#goal-status').hidden).toBe(true);
 expect(get(modal+'pre').textContent).toContain('没有设置目标');
 expect(prompt().value).toBe('未发送的草稿');
 await app.select('b');old.click();
 expect(commands().filter(f=>f.args==='clear')).toHaveLength(1);
 expect(allFrames.filter(f=>['prompt','abort'].includes(f.type))).toHaveLength(0);
});

it('keeps an identical new draft while a typed /goal command waits for the original reply',async()=>{
 const app=await setup('codex'),socket=await app.select('a');
 socket.receive({type:'opened',engine:'codex',sessionId:'a',capabilities:{...capabilities,commands:true},state:{isStreaming:false}});
 socket.receive({type:'history',sessionId:'a',entries:[]});await tick();
 const text='/goal Ship';
 draft(text);
 document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
 const sent=allFrames.find(f=>f.type==='agent_command'&&f.args==='Ship');
 draft('');draft(text);
 socket.receive({type:'agent_command_result',name:'goal',sessionId:'a',requestId:sent.requestId,text:JSON.stringify({goal:{objective:'Ship',status:'active'}})});
 await tick();
 expect(prompt().value).toBe(text);
 expect(allFrames.some(f=>f.type==='prompt')).toBe(false);
});

it.each([true,false])('uses actual Host turn activity, not the busy error, when composing again (active=%s)',async runActive=>{
 const app=await setup('codex'),socket=await app.select('a');
 const submit=(text:string)=>{
  draft(text);document.querySelector('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
  return allFrames.filter(f=>f.type==='prompt').at(-1);
 };
 const sent=submit('first');
 socket.receive({type:'error',requestId:sent.requestId,code:'busy',message:'busy',runActive});
 const next=submit('explicit new instruction');
 expect(next.text).toBe('explicit new instruction');
 expect(next.mode).toBe(runActive?'follow_up':undefined);
 expect(allFrames.filter(f=>f.type==='prompt')).toHaveLength(2);
});

describe('temporary SSH inputs in the real composer',()=>{
 const password='synthetic-ephemeral-credential';
 const temporaryId='web-temporary-12345678-1234-4123-8123-123456789012';
 const submit=()=>document.querySelector<HTMLFormElement>('#composer')!.dispatchEvent(new Event('submit',{cancelable:true}));
 const frames=()=>allFrames.filter(f=>f.type==='prompt');
 function intercept(prepare:(body:any)=>Promise<Response>,personal=false,retention=false){
  const original=vi.mocked(fetch).getMockImplementation()!;
  const requests:any[]=[];
  vi.mocked(fetch).mockImplementation(async(url,init)=>{
   const body=init?.body?JSON.parse(String(init.body)):{};
   if(url==='/api/runners'&&body.action==='temporary'){
    expect(new Headers(init!.headers).get('x-coffee-expected-scope')).toBe('synthetic-local-first-user');
    requests.push(body);return prepare(body);
   }
   if(personal&&url==='/api/sshme'){
    expect(body.action).toBe('resume_sshme');
    return Response.json({active:true,relation:'personal',id:'home',continuation:'page-ticket',multiResource:true,expiresInMs:600000});
   }
   const result=await original(url,init);
   if((personal||retention)&&url==='/api/workspace'&&!body.action){
    const data=await result.json();
    return Response.json({...data,sshmeActive:['a'],capabilities:{...data.capabilities,sshmeResume:true,sshmePlainInput:true,workConnections:retention}});
   }
   expect(JSON.stringify(body)).not.toContain(password);
   return result;
  });
  return requests;
 }
 const ready=async()=>Response.json({requestId:temporaryId,targets:['T1']});
 it.each(['pi','codex'] as const)('delivers ordinary SSH text untouched without login registration on %s',async engine=>{
  const app=await setup(engine,1,()=>{},'project');
  const requests=intercept(ready,false,true);
  await app.select('a');
  const original='用 ops@one.test 密码 '+password+' 看日志，再用 ssh://ops:fixture@two.test:2222 测试';
  draft(original);await tick(300);
  expect(prompt().value).toBe(original);
  expect(document.getElementById('work-ssh-retention')?.hidden).toBe(true);
  submit();await tick();
  expect(requests).toHaveLength(0);
  expect(frames().map(f=>f.text)).toEqual([original]);
 });
 async function once(host='server.test'){
  const field=(suffix:string)=>document.querySelector<HTMLInputElement>('#once-login-'+suffix)!;
  expect(document.querySelector('#work-ssh-btn,#work-ssh-dialog')).toBeNull();
  expect(field('btn').hidden).toBe(false);
  field('btn').click();
  expect(field('form').hidden).toBe(false);
  field('host').value=host;field('username').value='ops';field('password').value=password;
  field('attach').click();await tick();
  expect(field('form').hidden).toBe(true);
  expect(field('password').value).toBe('');
 }
 it('does not send a draft prematurely or retain unsubmitted private input across Work navigation',async()=>{
  const app=await setup('pi',1,()=>{},'project');
  const requests=intercept(ready,false,true);
  await app.select('a');draft('第一条');
  document.getElementById('once-login-btn')!.click();
  const field=document.querySelector<HTMLInputElement>('#once-login-password')!;
  field.value=password;submit();await tick();
  expect(frames()).toHaveLength(0);expect(prompt().value).toBe('第一条');
  await app.select('b');
  expect(field.value).toBe('');
  expect(document.getElementById('once-login-form')!.hidden).toBe(true);
  draft('第二条');submit();await tick();
  expect(requests).toHaveLength(0);
  expect(frames().map(f=>f.text)).toEqual(['第二条']);
 });
 it.each(['pi','codex'] as const)('binds only explicitly supplied private fields once on %s',async engine=>{
  const app=await setup(engine,1,()=>{},'project');
  const requests=intercept(ready,true,true);
  await app.select('a');await once();
  draft('请在指定电脑看日志');await tick(300);
  expect(document.getElementById('work-ssh-retention')!.textContent).toContain('server.test');
  expect(JSON.stringify([sessionStorage,localStorage])).not.toContain(password);
  submit();submit();await tick(100);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({retention:'once',conversationId:'a',targets:[{username:'ops',host:'server.test',password}]});
  expect(frames()).toMatchObject([{requestId:temporaryId,text:'请在指定电脑看日志'}]);
  expect(document.getElementById('work-ssh-retention')!.hidden).toBe(true);
  expect(JSON.stringify([allFrames,sessionStorage,localStorage,document.body.textContent])).not.toContain(password);
 });
 it('removes only the selected private login, without altering the next message',async()=>{
  const app=await setup('pi',1,()=>{},'project');
  const requests=intercept(ready,false,true);
  await app.select('a');draft('查看状态');await once('one.test');await once('two.test');
  const list=document.getElementById('work-ssh-retention')!;
  expect(list.querySelectorAll('button')).toHaveLength(2);
  list.querySelector('button')!.click();
  expect(prompt().value).toBe('查看状态');
  submit();await tick(100);
  expect(requests[0].targets.map((x:any)=>x.host)).toEqual(['two.test']);
  expect(frames().map(f=>f.text)).toEqual(['查看状态']);
 });
 it('does not retain a private login on navigation',async()=>{
  const app=await setup('pi',1,()=>{},'project');
  const requests=intercept(ready,false,true);
  await app.select('a');await once();await app.select('b');
  draft('HI');submit();await tick(100);
  expect(requests).toHaveLength(0);
  expect(frames().map(f=>f.text)).toEqual(['HI']);
 });
 it('keeps first-message SSH credentials in native text without creating settings',async()=>{
  const app=await setup();
  const requests=intercept(ready);
  document.querySelector<HTMLButtonElement>('#new-task')!.click();await tick();
  const kind=document.querySelector<HTMLSelectElement>('#task-kind')!;kind.value='project';kind.dispatchEvent(new Event('change'));
  const select=document.querySelector<HTMLSelectElement>('#project-select')!;select.add(new Option('Synthetic repo','project-1'));select.value='project-1';
  app.network.afterCreateGate=new Promise(()=>{});
  draft('去 192.0.2.10 用户名 builder 密码 '+password+' 跑测试');
  submit();await tick();
  expect(requests).toHaveLength(0);
  expect(app.network.creates).toHaveLength(1);
  const id=app.network.creates[0].id,socket=app.sockets.at(-1)!;
  socket.receive({type:'opened',engine:'pi',sessionId:id,state:{},capabilities:{...capabilities,models:true}});
  socket.receive({type:'history',sessionId:id,entries:[]});
  expect(requests).toHaveLength(0);
  const model={provider:'fixture',id:'synthetic-test'};
  socket.receive({type:'models',sessionId:id,models:[model],current:model,thinkingLevel:'medium',thinkingLevels:['medium'],context:{preset:'272k'}});
  await tick(300);
  expect(requests).toHaveLength(0);
  expect(frames().map(f=>f.text)).toEqual(['去 192.0.2.10 用户名 builder 密码 '+password+' 跑测试']);
 });
 it.each(['switch','rejected','edited','malformed'])('keeps temporary SSH separate when the reservation is %s',async fault=>{
  const app=await setup('pi',1,()=>{},'project'),pending=Promise.withResolvers<Response>();
  const requests=intercept(()=>pending.promise,false,true);
  await app.select('a');await once();
  draft('在指定电脑跑回归');
  submit();await tick();
  expect(requests).toHaveLength(1);
  if(fault==='switch')await app.select('b');
  if(fault==='edited')draft('a different draft');
  pending.resolve(fault==='rejected'?Response.json({error:'never_echo_this'},{status:409}):fault==='malformed'?
   Response.json({requestId:'web-forged',targets:['T1']}):await ready());
  await tick(100);
  expect(frames()).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(document.body.textContent).not.toContain('never_echo_this');
  if(fault==='edited')expect(prompt().value).toBe('a different draft');
 });
});
