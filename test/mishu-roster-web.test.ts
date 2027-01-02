// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {IDBFactory} from 'fake-indexeddb';
import {afterEach, expect, it, vi} from 'vitest';

const tick = () => vi.advanceTimersByTimeAsync(100);
const click = (selector:string) => document.querySelector<HTMLElement>(selector)!.click();
const listeners: Array<() => void> = [];
afterEach(() => {
  for (const remove of listeners.splice(0)) remove();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
  vi.resetModules();
});

// Boot the shipped Coffee shell. Only browser storage and the HTTP/WS peers are synthetic.
async function boot({loseReceipt=false, engine='pi'} = {}) {
  const add = EventTarget.prototype.addEventListener;
  vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function(this:EventTarget, type, listener, options) {
    listeners.push(() => this.removeEventListener(type, listener, options));
    add.call(this, type, listener, options);
  });
  vi.useFakeTimers();
  document.documentElement.innerHTML = readFileSync('public/index.html', 'utf8');
  vi.stubGlobal('matchMedia', () => ({matches:false, addEventListener() {}}));
  vi.stubGlobal('indexedDB', new IDBFactory());
  Element.prototype.scrollTo = vi.fn();
  const frames:any[] = [], requests:any[] = [], sockets:Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 0;
    onopen?:() => void;
    onmessage?:(event:{data:string}) => void;
    constructor() { sockets.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    send(frame:string) { frames.push(JSON.parse(frame)); }
    receive(frame:unknown) { this.onmessage?.({data:JSON.stringify(frame)}); }
    close() { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', Socket);
  const candidates = Array.from({length:10}, (_, i) => ({
    id:'task-' + (12-i), title:'任务 ' + (12-i), engine:'pi', state:1,
    lastActivityAt:new Date(Date.UTC(2026,11,12-i)).toISOString()
  }));
  const conversations = Array.from({length:12}, (_, i) => ({
    id:'task-' + (i+1), name:'任务 ' + (i+1), engine, workspaceKind:'chat',
    createdAt:'2026-12-01T00:00:00Z'
  }));
  let roster:{schemaVersion:number,revision:number,rosterToken:string,selectedIds:string[],candidates:typeof candidates,secretaryId?:string} =
    {schemaVersion:1, revision:0, rosterToken:'shown-bindings', selectedIds:[], candidates};
  let committed:string|undefined;
  vi.stubGlobal('fetch', async (url:string, init?:RequestInit) => {
    const json = (v:unknown) => new Response(JSON.stringify(v));
    if (url === '/auth/me') return json({auth:true, user:'test-account'});
    if (url === '/api/engines/directory') return json({
      independentReadiness:true, engines:[{id:'pi',name:'Pi'},{id:'codex',name:'Codex'}], chatEngines:['pi','codex'],
      mishuEnabled:true, mishuRosterVersion:1
    });
    if (url === '/api/engines/pi') return json({engine:{id:'pi', available:true}});
    if (url === '/api/engines/codex') return json({engine:{id:'codex', available:true}});
    // This peer speaks WS history v1. A 200 without a sync userScope invalidates the login.
    if (String(url).includes('/api/conversations/')) return new Response(null, {status:404});
    if (url === '/api/workspace') return json({conversations, projects:[], sidebar:{pinned:['task-7']}});
    if (url === '/api/mishu') {
      expect(new Headers(init?.headers).get('x-coffee-expected-scope')).toBe('test-account');
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (body.action === 'openRoster') return json(committed && committed === body.operationId
        ? {...roster, committedRevision:1} : roster);
      if (body.action === 'commitRoster') {
        if (!roster.secretaryId && !body.fromId) conversations.push({...conversations[0],id:'secretary',name:'MISHU'});
        roster = {...roster, revision:roster.revision + 1, secretaryId:roster.secretaryId || body.fromId || 'secretary',
          selectedIds:body.selectedIds};
        committed = body.operationId;
        if (loseReceipt) throw new TypeError('Connection lost');
        return json(roster);
      }
    }
    return json({});
  });
  await import('../public/app.js');
  await tick();
  document.querySelector<HTMLButtonElement>('.login-coffee-skip')?.click();
  sockets.at(-1)!.receive({type:'sessions', sessions:conversations});
  await tick();
  expect(document.getElementById('session-list')!.querySelectorAll('[data-session-id]')).toHaveLength(12);
  return {requests, frames, sockets, conversations, candidates};
}

async function openRoster() {
  click('#brand-menu-btn');
  expect(document.querySelector('#brand-menu #mishu-menu-btn')!.closest('.hidden,[hidden]')).toBeNull();
  click('#mishu-menu-btn');
  await tick();
  return [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')]
    .filter(input => !input.closest('.hidden,[hidden]'));
}

it('opens the ten most recent candidates before selecting a Chat and cancels without creating or waking a conversation', async () => {
  const {requests, frames} = await boot();
  const rows = await openRoster();
  expect(rows.map(input => input.value)).toEqual([
    'task-12','task-11','task-10','task-9','task-8','task-7','task-6','task-5','task-4','task-3'
  ]);
  expect(rows[0].labels?.[0].textContent).toContain('任务 12');
  expect(rows.some(input => input.checked)).toBe(false);
  rows[0].click();
  const dialog = rows[0].closest('[role="dialog"]')!;
  [...dialog.querySelectorAll('button')].find(button => button.textContent === '取消')!.click();
  await tick();
  expect(rows[0].isConnected && !rows[0].closest('.hidden,[hidden]')).toBe(false);
  expect(requests).toEqual([{action:'openRoster'}]);
  expect(frames.filter(frame => ['open','prompt'].includes(frame.type))).toEqual([]);
});

it('confirms just the checked target once, pins one secretary and opens the ordinary Chat with the selected Pi model', async () => {
  const {requests, frames, sockets, conversations} = await boot();
  const rows = await openRoster();
  rows[1].click();
  const confirm = [...rows[1].closest('[role="dialog"]')!.querySelectorAll('button')]
    .find(button => button.textContent === '确定');
  expect(confirm).toBeDefined();
  confirm!.click();
  confirm!.click();
  await tick();
  expect(requests).toEqual([
    {action:'openRoster'},
    {action:'commitRoster', operationId:expect.any(String), expectedRevision:0, rosterToken:'shown-bindings', selectedIds:['task-11']}
  ]);
  expect(frames.filter(frame => frame.type === 'open')).toMatchObject([{sessionId:'secretary'}]);
  const socket = sockets.at(-1)!;
  const sessionId = 'secretary';
  socket.receive({type:'opened',engine:'pi',sessionId,state:{},capabilities:{models:true}});
  socket.receive({type:'history',sessionId,entries:[]});
  socket.receive({type:'sessions', sessions:[{...conversations[0], updatedAt:'2026-12-24T12:00:00Z'}, ...conversations.slice(1)]});
  const models = [{provider:'test',id:'first'}, {provider:'test',id:'second'}];
  socket.receive({type:'models', models, current:models[0]});
  await tick();
  const list = document.getElementById('session-list')!;
  const pinned = [...list.querySelectorAll<HTMLElement>('[data-session-id]')];
  expect(pinned.slice(0,2).map(node => node.dataset.sessionId), list.innerHTML.slice(0,500)).toEqual(['secretary','task-7']);
  expect(pinned.filter(node => node.dataset.sessionId === sessionId)).toHaveLength(1);
  expect(pinned[0].querySelector('.title')?.textContent).toBe('MISHU');
  expect(pinned[0].firstElementChild?.getAttribute('aria-label')).toContain('秘书');
  click('#agent-menu-btn');
  click('#agent-model-row');
  [...document.querySelectorAll<HTMLButtonElement>('#agent-model-pane button')]
    .find(button => button.textContent?.includes('second'))!.click();
  click('#agent-confirm');
  await tick();
  const change = frames.findLast(frame => frame.type === 'set_model');
  expect(change).toMatchObject(models[1]);
  socket.receive({type:'ack', operation:'set_model', requestId:change.requestId});
  await tick();
  const read = frames.findLast(frame => frame.type === 'get_models');
  socket.receive({type:'models', requestId:read.requestId, models, current:models[1]});
  await tick();
  expect(document.querySelector('#agent-model-value')?.textContent).toBe('second');
  const prompt = document.querySelector<HTMLTextAreaElement>('#prompt')!;
  prompt.value = '任务 11 进展如何？';
  prompt.dispatchEvent(new Event('input'));
  click('#send');
  expect(frames.filter(frame => frame.type === 'prompt')).toMatchObject([{
    text:'任务 11 进展如何？', timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
  }]);
  socket.receive({type:'event',sessionId,cursor:1,event:{type:'message_end',
    message:{role:'assistant',content:[{type:'text',text:'任务 11 已完成验证。'}]}}});
  await tick();
  expect(document.querySelector('#thread')?.textContent).toContain('任务 11 已完成验证。');
  expect((await openRoster()).filter(input => input.checked).map(input => input.value)).toEqual(['task-11']);
});

it('includes the browser time zone for a queued Web watch in the secretary composer', async () => {
  const {frames,sockets} = await boot();
  const rows = await openRoster();
  rows[1].click();
  click('#mishu-roster-save');
  await tick();
  const socket = sockets.at(-1)!;
  socket.receive({type:'opened',engine:'pi',sessionId:'secretary',state:{isStreaming:true},capabilities:{followUp:true}});
  socket.receive({type:'history',sessionId:'secretary',entries:[]});
  await tick();
  const prompt = document.querySelector<HTMLTextAreaElement>('#prompt')!;
  prompt.value = '持续关注任务 11 一个月';
  prompt.dispatchEvent(new Event('input'));
  click('#send');
  expect(frames.filter(f=>f.type==='prompt')).toMatchObject([{
    mode:'follow_up',text:'持续关注任务 11 一个月',timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
  }]);
});

it('checks a lost receipt by operation ID without repeating a write', async () => {
  const {requests, frames} = await boot({loseReceipt:true});
  const rows = await openRoster();
  rows[0].click();
  click('#mishu-roster-save');
  await tick();
  expect(requests).toHaveLength(3);
  expect(requests[2]).toEqual({action:'openRoster', operationId:requests[1].operationId});
  expect(frames.filter(frame => frame.type === 'open')).toMatchObject([{sessionId:'secretary'}]);
});

it('keeps legacy MISHU commands and requests out of a normal Codex Chat on a roster Host', async () => {
  const {requests, frames, sockets} = await boot({engine:'codex'});
  click('[data-session-id="task-1"]');
  await tick();
  const socket = sockets.at(-1)!;
  socket.receive({type:'opened',engine:'codex',sessionId:'task-1',state:{},capabilities:{commands:true}});
  socket.receive({type:'history',sessionId:'task-1',entries:[]});
  socket.receive({type:'commands',commands:[]});
  await tick();
  const draft = document.querySelector<HTMLTextAreaElement>('#prompt')!;
  draft.value = '/';
  draft.dispatchEvent(new Event('input'));
  expect(document.querySelector('#slash')?.textContent).toContain('/sshme');
  expect(document.querySelector('#slash')?.textContent).not.toContain('/mishu');
  draft.value = '/mishu-setup';
  draft.dispatchEvent(new Event('input'));
  click('#send');
  expect(frames.filter(frame => frame.type === 'prompt')).toEqual([]);
  expect(requests).toEqual([]);
  draft.value = '持续关注海港一个月';
  draft.dispatchEvent(new Event('input'));
  click('#send');
  const ordinary = frames.filter(frame => frame.type === 'prompt');
  expect(ordinary).toMatchObject([{text:'持续关注海港一个月'}]);
  expect(ordinary[0]).not.toHaveProperty('timeZone');
});

it('opens /setup-mishu locally, cancels, attaches once, then removes the grey eye from the menu', async () => {
  const {requests, frames, sockets} = await boot();
  click('[data-session-id="task-1"]');
  await tick();
  const socket = sockets.at(-1)!;
  socket.receive({type:'opened',engine:'pi',sessionId:'task-1',state:{},capabilities:{commands:true}});
  socket.receive({type:'history',sessionId:'task-1',entries:[]});
  await tick();
  const submit = async () => {
    const draft = document.querySelector<HTMLTextAreaElement>('#prompt')!;
    draft.value = '/setup-mishu';
    draft.dispatchEvent(new Event('input'));
    click('#send');
    await tick();
  };
  await submit();
  expect(requests).toEqual([{action:'openRoster', fromId:'task-1'}]);
  expect(frames.some(f => f.type === 'prompt')).toBe(false);
  click('#mishu-roster-cancel');
  await submit();
  click('#mishu-roster input[value="task-10"]');
  click('#mishu-roster-save');
  await tick();
  expect(requests[2]).toMatchObject({action:'commitRoster', fromId:'task-1', selectedIds:['task-10']});
  const icon = () => document.querySelector('[data-session-id="task-10"]')?.firstElementChild;
  expect(icon()?.getAttribute('aria-label')).toContain('按需');
  expect(icon()?.getAttribute('shape-rendering')).toBe('crispEdges');
  const selected = (await openRoster()).filter(row => row.checked);
  expect(selected.map(row => row.value)).toEqual(['task-10']);
  selected[0].click();
  click('#mishu-roster-save');
  await tick();
  expect(requests.at(-1)).toMatchObject({action:'commitRoster', expectedRevision:1, selectedIds:[]});
  expect(icon()?.getAttribute('role')).not.toBe('img');
});

it('paginates twenty entries, refuses an eleventh and preserves replacements across pages', async () => {
  const {requests, candidates} = await boot();
  const first = await openRoster();
  for (const row of first) row.click();
  click('#mishu-roster-save');
  await tick();
  candidates.push(...candidates.map(row => ({...row, id:'recent-' + row.id})));
  const selected = await openRoster();
  expect(selected).toHaveLength(10);
  expect(selected.every(row => row.checked)).toBe(true);
  const page = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('#mishu-roster button')]
    .find(button => button.textContent === name)!.click();
  page('下一页');
  const last = document.querySelector<HTMLInputElement>('#mishu-roster input[value="recent-task-12"]')!;
  expect(last.closest('[hidden]')).toBeNull();
  last.click();
  expect(last.checked).toBe(false);
  expect(document.querySelector('#mishu-roster [role="status"]')?.textContent).toContain('先取消');
  page('上一页');
  selected[0].click();
  page('下一页');
  last.click();
  click('#mishu-roster-save');
  await tick();
  expect(requests.at(-1).selectedIds).toEqual([...first.slice(1).map(row => row.value), 'recent-task-12']);
});

it('lets the user inspect an unnamed conversation ID without selecting it', async () => {
  const {candidates} = await boot();
  const id = 'abcdef12-3456-7890-9012-345678901234';
  candidates[0] = {...candidates[0],id,title:id};
  const [row] = await openRoster();
  expect(row.labels?.[0].textContent).toContain('未命名对话');
  const dialog = row.closest('[role="dialog"]')!;
  const reveal = [...dialog.querySelectorAll('button')].find(button => button.textContent?.includes('abcdef12'))!;
  expect(reveal.getAttribute('aria-expanded')).toBe('false');
  reveal.click();
  expect(document.getElementById(reveal.getAttribute('aria-controls')!)?.textContent).toBe(id);
  expect(reveal.getAttribute('aria-expanded')).toBe('true');
  expect(row.checked).toBe(false);
});
