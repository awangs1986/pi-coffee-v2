import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket} from 'ws';
import {expect, it, vi} from 'vitest';
import {pair, phone, post as phoneRequest} from './fixtures/mishu-wechat.js';
import {HostServer} from '../src/host/server.js';

async function post(host: HostServer, body: object) {
  const response = await fetch('http://127.0.0.1:' + host.address().port + '/api/mishu', {
    method: 'POST', headers: {authorization: 'Bearer fixture', 'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function select(host: HostServer, selectedIds: string[]) {
  const {revision, rosterToken} = await post(host, {action: 'openRoster'});
  return post(host, {action: 'commitRoster', rosterToken, expectedRevision: revision,
    selectedIds, operationId: 'choose-' + revision});
}

async function openSession(host: HostServer, sessionId: string) {
  const frames: any[] = [];
  const socket = new WebSocket('ws://127.0.0.1:' + host.address().port + '/host', {headers: {authorization: 'Bearer fixture'}});
  socket.on('message', raw => frames.push(JSON.parse(String(raw))));
  await once(socket, 'open');
  const send = (frame: object) => socket.send(JSON.stringify({v: 1, ...frame}));
  const wait = async (match: (f: any) => boolean) => {
    await expect.poll(() => frames.find(f => f.type === 'error')?.message ?? frames.some(match), {timeout: 20000}).toBe(true);
  };
  send({type: 'open', sessionId, nativeProtocol: 1});
  await wait(f => f.type === 'opened');
  return {socket, frames, send, wait};
}

it('delivers the original Web assignment to the existing Pi conversation through the native provider', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const app = await setupRosterPi(root);
  const {host, targetId, requests, starts} = app;
  let secretary: Awaited<ReturnType<typeof openSession>> | undefined;
  try {
    const {secretaryId} = await select(host, [targetId]);
    secretary = await openSession(host, secretaryId);
    const text = '请派工给海港：核对接口文档，保留现有参数。';
    secretary.send({type: 'prompt', requestId: 'web-dispatch-1', text});
    await secretary.wait(f => f.event?.type === 'agent_settled');
    expect(starts).toEqual([secretaryId, targetId]);
    const targetRequests = () => requests.filter(req => JSON.stringify(req.messages).includes('完成海港接口检查'));
    await expect.poll(() => targetRequests().length, {timeout: 15000}).toBe(1);
    const messages = targetRequests()[0].messages;
    const latest = messages.filter((m: any) => m.role === 'user').at(-1);
    expect(JSON.stringify(latest)).toContain('授权执行');
    expect(JSON.stringify(latest)).toContain('核对接口文档，保留现有参数。');
    expect(JSON.stringify(messages)).not.toContain('你是 MISHU');
    expect(JSON.stringify(requests)).not.toContain('PI_COFFEE_MISHU_TOKEN');
  } finally {
    secretary?.socket.close();
    await app.close();
    await cleanRosterTemp(root);
  }
}, 70000);

// Simulate only the native transport boundary. Keep actual Workspace, Host,
// SQLite, loopback runtime authorization, input queue and WS command ledger.
async function controlled(root: string, engine: 'pi' | 'codex' = 'pi', markers = new Set<string>()) {
  const {Workspaces} = await import('../src/host/workspaces.js');
  const workspaces = new Workspaces(join(root, 'projects'));
  const targetId = 'selected';
  if (!await workspaces.lookup(targetId)) {
    await workspaces.createChatConversation(targetId, engine);
    if (engine === 'codex') await workspaces.setNativeBinding(targetId, {state: 'bound', id: 'thread-1'});
    await workspaces.createChatConversation('other');
  }
  const starts: string[] = [], received: string[] = [], answers: unknown[] = [], results: any[] = [];
  const names = new Map<string,string>();
  const listeners = new Map<string, (event: unknown) => void>();
  const emit = (type: string, fields: object = {}) => listeners.get(targetId)!({type, ...fields});
  let host: HostServer;
  const factory: import('../src/host/agent-adapter.js').AgentSessionFactory = {
    list: async () => [targetId, 'other'].map(id => ({
      id, name:names.get(id) ?? '同名', createdAt: '2026-12-24', updatedAt: '2026-12-24', messageCount: 1, preview: '',
    })),
    delete: async () => false,
    supportsDispatchCorrelation: async () => engine === 'pi',
    readRunEvidence: async (id, runId) => runId && markers.has(runId)
      ? {supported:true, freshness:'current', runId, state:'reply-available', binding:'pi:' + id + ':fixture'}
      : {supported:true, freshness:'unknown', state:'uncertain'},
    create: async ({sessionId}) => {
      starts.push(sessionId);
      const {env} = await host.mishuRuntime(undefined, sessionId);
      const session = {
        getHistory: async () => ({entries: [], leafId: null}),
        getState: async () => ({isStreaming: false, messageCount: 0}),
        onEvent: (listener: (event: unknown) => void) => {
          listeners.set(sessionId, listener);
          return () => listeners.delete(sessionId);
        },
        stop: async () => {},
        respondUi: async (response: unknown) => {answers.push(response); emit('run_completed');},
        prompt: async (text: string, _images: unknown, correlation?: {runId:string}) => {
          if (sessionId === 'other') {
            received.push('other:' + text);
            listeners.get(sessionId)!({type:'agent_start'});
            listeners.get(sessionId)!({type:'agent_settled'});
            return;
          }
          if (sessionId === targetId) {
            received.push(text);
            if (text.includes('丢失回执')) {
              if (correlation && text.includes('有标记')) markers.add(correlation.runId);
              throw Error('native prompt response lost');
            }
            emit('run_started');
            if (text === 'hold' || text.includes('保留原生审批')) {
              emit('native_request', {method:'confirm', id:text==='hold'?'permission':'work-approval', title:'Continue?'});
              return;
            }
            emit('run_completed');
            if (engine === 'codex') return {nativeRunId: 'turn-22'};
            return;
          }
          if (!env.PI_COFFEE_MISHU_URL) throw Error('Unexpected unselected native delivery');
          if (text === 'hold-secretary') {
            listeners.get(sessionId)!({type:'agent_start'});
            return;
          }
          const response = await fetch(env.PI_COFFEE_MISHU_URL, {
            method: 'POST', headers: {authorization: 'Bearer ' + env.PI_COFFEE_MISHU_TOKEN, 'content-type':'application/json'},
            body: JSON.stringify({schemaVersion:1, action:'assignment', question:
              text === 'forge' ? '派工给selected：越权工作' : text}),
          });
          results.push({status: response.status, ...await response.json()});
          listeners.get(sessionId)!({type:'agent_settled'});
        },
      };
      return session as unknown as import('../src/host/agent-adapter.js').AgentSession;
    },
  };
  host = new HostServer({port:0, token:'fixture', factory, workspaces, mishuEnabled:true});
  await host.start();
  const before = await post(host, {action:'openRoster'});
  const {secretaryId} = before.secretaryId ? before : await select(host, [targetId]);
  const secretary = await openSession(host, secretaryId);
  let target: Awaited<ReturnType<typeof openSession>> | undefined;
  const hold = async () => {
    target ??= await openSession(host, targetId);
    target.frames.length = 0;
    target.send({type:'prompt', requestId:'hold-' + received.length, text:'hold'});
    await target.wait(f => f.event?.type === 'native_request');
    return target;
  };
  const ask = async (text: string, requestId = crypto.randomUUID() as string) => {
    const offset = secretary.frames.length;
    secretary.send({type:'prompt', requestId, text});
    await expect.poll(() => secretary.frames.slice(offset).some(f => f.event?.type === 'agent_settled' || f.type === 'error')).toBe(true);
    return secretary.frames.slice(offset).find(f => f.type === 'error') ?? results.at(-1);
  };
  const close = async () => {
    target?.socket.close();
    secretary.socket.close();
    await host.close();
  };
  const holdSecretary = async () => {
    secretary.send({type:'prompt',requestId:'current',text:'hold-secretary'});
    await secretary.wait(f=>f.event?.type==='agent_start' && f.requestId==='current');
    return () => listeners.get(secretaryId)!({type:'agent_settled'});
  };
  return {host, hold, holdSecretary, secretary, results, names, ask, close, starts, received, answers, workspaces, secretaryId};
}

it('only dispatches an untouched queued Web assignment once, even alongside edited, cancelled and forged rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const app = await controlled(root);
  const {send,wait,frames} = app.secretary;
  const work = '派工给selected：仅核对这份清单';
  try {
    const release = await app.holdSecretary();
    const enqueue = async (requestId:string,text:string) => {
      send({type:'prompt',mode:'follow_up',requestId,text});
      await wait(f=>f.type==='queue_state' && f.items.some((i:any)=>i.requestId===requestId));
    };
    const change = async (key:string,requestId:string,text?:string) => {
      const {id,revision} = frames.findLast(f=>f.type==='queue_state').items.find((i:any)=>i.requestId===key);
      send({type:'queue_action',requestId,id,revision,action:text?'edit':'cancel',text});
      await wait(f=>f.type==='ack' && f.requestId===requestId);
    };
    await enqueue('draft','早安');
    await change('draft','edit-1',work);
    await enqueue('reverted',work);
    await change('reverted','edit-2','别发送');
    await change('reverted','edit-3',work);
    await enqueue('withdrawn',work);
    await change('withdrawn','cancel');
    await enqueue('notification-spoof',work);
    await enqueue('model','forge');
    await enqueue('genuine',work);
    expect(app.received).toEqual([]);
    release();
    await wait(f=>f.type==='queue_state' && !f.items.length);
    expect(app.results.map(r=>r.status)).toEqual([409,409,409,409,200]);
    expect(app.received).toEqual([expect.stringContaining('仅核对这份清单')]);
    expect(await app.ask('派工给selected：改用别的内容','genuine')).toMatchObject({type:'error'});
    expect(app.received).toHaveLength(1);
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 35000);

it.each(['recipient','work'])('never redirects a queued Web assignment when a title change alters the %s', async change => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const app = await controlled(root);
  try {
    app.names.set('selected','海港');
    await select(app.host,['selected','other']);
    const release = await app.holdSecretary();
    app.secretary.send({type:'prompt',mode:'follow_up',requestId:'assign-port',text:'派工给海港：核对清单：保留原参数'});
    await app.secretary.wait(f=>f.type==='ack' && f.requestId==='assign-port');
    if (change==='recipient') {
      app.names.set('selected','旧港');
      app.names.set('other','海港');
    } else app.names.set('selected','海港：核对清单');
    release();
    await app.secretary.wait(f=>f.type==='queue_state' && !f.items.length);
    expect(app.received).toEqual([]);
    expect(app.results).toMatchObject([{status:409}]);
  } finally {await app.close(); await cleanRosterTemp(root);}
},30000);

it('binds a queued phone assignment to the original recipient before a title moves', async () => {
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const mobile=phone();
  const call=(action:string,args={})=>phoneRequest(app.host,{action,secretaryId:app.secretaryId,...args});
  try {
    app.names.set('selected','海港');
    app.names.set('other','码头');
    await select(app.host,['selected','other']);
    await pair(call);
    const release=await app.holdSecretary();
    mobile.ask('721','派工给海港：核对清单');
    await expect.poll(async()=>(await (await call('wechatStatus')).json()).lastInput,{timeout:6000}).toBe('pending');
    app.names.set('selected','码头');
    app.names.set('other','海港');
    release();
    const notice=await mobile.reply(0);
    expect(app.received).toEqual([]);
    expect(notice.text).toContain('完整 ID');
    mobile.ask('722','派工给selected：核对清单');
    await mobile.reply(1);
    expect(app.received).toEqual([expect.stringMatching(/^「授权执行」.*核对清单/su)]);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},35000);

it.each(['rejoined','rebound'])('refuses a queued Web assignment after the original target is %s', async change => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const app = await controlled(root,'codex');
  try {
    const release = await app.holdSecretary();
    app.secretary.send({type:'prompt',mode:'follow_up',requestId:'queued-work',text:'派工给selected：核对清单'});
    await app.secretary.wait(f=>f.type==='ack' && f.requestId==='queued-work');
    if (change==='rejoined') {
      await select(app.host,[]);
      await select(app.host,['selected']);
    } else await app.workspaces.rebindCodexThread('selected','thread-1','thread-2');
    release();
    await app.secretary.wait(f=>f.type==='queue_state' && !f.items.length);
    expect(app.results).toMatchObject([{status:409}]);
    expect(app.received).toEqual([]);
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 30000);

it('queues only direct work behind a native approval, allows withdrawal and never answers for the user', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const app = await controlled(root);
  try {
    const target = await app.hold();
    expect(await app.ask('派工给selected：核对清单')).toMatchObject({state:'queued'});
    await target.wait(f => f.type === 'queue_state' && f.items.some((i: any) => i.text.includes('核对清单')));
    expect(app.received).toEqual(['hold']);
    expect(await app.ask('撤销给selected的派工')).toMatchObject({state:'cancelled'});
    await target.wait(f => f.type === 'queue_state' && !f.items.length);
    expect(await app.ask('派工给selected：仅复核清单的第二项')).toMatchObject({state:'queued'});
    expect(app.answers).toEqual([]);
    target.send({type:'ui_response', id:'permission', confirmed:true});
    await expect.poll(() => app.received.length).toBe(2);
    expect(app.received[1]).toContain('仅复核清单的第二项');
    expect(app.answers).toHaveLength(1);
    expect(await app.ask('查询selected派工回执')).toMatchObject({state:'settled'});
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 30000);

for (const channel of ['web','phone']) {
  it.each(['watch','on-demand stop','replacement','delivery'])('pins queued '+channel+' assignment withdrawal to the original receipt across a %s',async mode=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const app=await controlled(root);
    const mobile=channel==='phone'?phone():undefined;
    const call=(action:string,args={})=>phoneRequest(app.host,{action,secretaryId:app.secretaryId,...args});
    try {
      const {revision:initialRevision}=await select(app.host,['selected','other']);
      if (mobile) await pair(call);
      const target=await app.hold();
      const work=mode==='delivery'?'核对原清单，保留原生审批':'核对原清单';
      expect(await app.ask('派工给selected：'+work)).toMatchObject({state:'queued'});
      await target.wait(f=>f.type==='queue_state' && f.items.some((item:any)=>item.text.includes('核对原清单')));
      const release=await app.holdSecretary();
      const first=mode==='replacement'?'派工给selected：核对新清单':mode==='on-demand stop'?'停止监督 other':'持续关注 other';
      const texts=[first,'撤销给 selected 的派工'];
      const offset=app.secretary.frames.length;
      const last=async()=>(await (await call('wechatStatus')).json()).lastInput;
      if (mobile) {
        texts.forEach((text,i)=>mobile.ask(String(731+i),text));
        await expect.poll(last,{timeout:6000}).toBe('pending');
      } else {
        for (const [i,text] of texts.entries()) {
          const requestId='queued-'+i;
          app.secretary.send({type:'prompt',mode:'follow_up',requestId,text});
          await app.secretary.wait(f=>f.type==='ack' && f.requestId===requestId);
        }
      }
      if (mode==='replacement') {
        // The target owner removes the old grant while the secretary is
        // busy. The queued withdrawal must not migrate to the next grant.
        const {id,revision}=target.frames.findLast(f=>f.type==='queue_state').items[0];
        target.send({type:'queue_action',requestId:'cancel-old',action:'cancel',id,revision});
        await target.wait(f=>f.type==='ack' && f.requestId==='cancel-old');
      } else if (mode==='delivery') {
        target.send({type:'ui_response',id:'permission',confirmed:true});
        await target.wait(f=>f.event?.type==='native_request' && f.event.id==='work-approval');
      }
      release();
      if (mobile) await expect.poll(last,{timeout:12000}).toMatch(/^(answered|cancelled|unknown)$/);
      else await expect.poll(()=>app.secretary.frames.slice(offset).some(f=>f.type==='queue_state' && !f.items.length)).toBe(true);
      if (mode==='delivery') {
        expect(app.answers).toHaveLength(1);
        expect(app.received).toEqual(['hold',expect.stringContaining(work)]);
        expect(await app.ask('查询selected派工回执')).toMatchObject({state:'running'});
      } else {
        expect(app.answers).toEqual([]);
        expect(app.received).toEqual(['hold']);
      }
      // A separate owner message behind the tracked item proves that the
      // native queue actually drained after the owner granted permission.
      target.send({type:'prompt',mode:'follow_up',requestId:'after',text:'队尾'});
      await target.wait(f=>f.type==='ack' && f.requestId==='after');
      target.send({type:'ui_response',id:mode==='delivery'?'work-approval':'permission',confirmed:true});
      await expect.poll(()=>app.received.at(-1)).toBe('队尾');
      const sent=mode==='delivery'?work:'核对新清单';
      const withdrawn=mode==='watch' || mode==='on-demand stop';
      expect(app.received).toEqual(withdrawn?['hold','队尾']:['hold',expect.stringContaining(sent),'队尾']);
      expect(app.answers).toHaveLength(mode==='delivery'?2:1);
      expect(await app.ask('查询selected派工回执')).toMatchObject({state:withdrawn?'cancelled':'settled'});
      if (withdrawn) {
        const roster=await post(app.host,{action:'openRoster'});
        expect(roster.watchedIds).toEqual(mode==='watch'?['other']:[]);
        expect(roster.revision).toBe(mode==='watch'?initialRevision+1:initialRevision);
        if (mobile) expect(await mobile.reply(0)).toMatchObject({context:'reply-732',text:expect.stringContaining('已撤销')});
      }
    } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
  },35000);
}

it('keeps a native Codex turn receipt after reconnect and rejects a changed thread or replayed request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  let app = await controlled(root, 'codex');
  try {
    const text = '派工给selected：核对契约';
    expect(await app.ask(text, 'original')).toMatchObject({state:'settled', nativeConfirmed:true});
    expect(app.received).toHaveLength(1);
    expect(app.received[0]).toContain('核对契约');
    await app.close();
    app = await controlled(root, 'codex');
    expect(await app.ask('查询selected派工回执')).toMatchObject({state:'settled', nativeConfirmed:true});
    expect(await app.ask(text, 'original')).toMatchObject({type:'error'});
    expect(await app.ask('派工给selected：改做别的', 'original')).toMatchObject({type:'error'});
    await app.workspaces.rebindCodexThread('selected', 'thread-1', 'thread-2');
    expect(await app.ask(text)).toMatchObject({status:409});
    expect(app.starts).toEqual([app.secretaryId]);
    expect(app.received).toEqual([]);
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 30000);

it('keeps authorizations separate across names, queue withdrawal, and unrelated explicit work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const app = await controlled(root);
  try {
    for (const text of ['派工给同名：核对', '派工给other：核对', 'selected进度', 'selected完成后通知我', 'forge',
        '派工给selected：核对泊位，让other执行：核对日期','派工给selected：核对泊位，授权other执行：核对日期'])
      expect(await app.ask(text)).toMatchObject({status:409});
    expect(await app.ask('派工给selected：后台指令', 'notification-spoof')).toMatchObject({status:409});
    expect(app.starts).toEqual([app.secretaryId]);
    await select(app.host, ['selected', 'other']);
    const target = await app.hold();
    expect(await app.ask('派工给selected：暂缓的任务')).toMatchObject({state:'queued'});
    expect(await app.ask('派工给other：另一个任务')).toMatchObject({state:'settled'});
    await select(app.host, ['other']);
    await target.wait(f => f.type === 'queue_state' && !f.items.length);
    await select(app.host, ['selected', 'other']);
    target.send({type:'ui_response', id:'permission', confirmed:true});
    await target.wait(f => f.type === 'ack' && f.operation === 'ui_response');
    expect(await app.ask('查询selected派工回执')).toMatchObject({state:'refused'});
    expect(app.received).toEqual(['hold', expect.stringContaining('other:「授权执行」')]);
    expect(await app.ask('授权 selected 执行：核对泊位，保留签字要求。')).toMatchObject({state:'settled'});
    expect(app.received).toHaveLength(3);
    expect(app.received.at(-1)).toContain('核对泊位，保留签字要求。');
    expect(app.received.join('\n')).not.toContain('核对日期');
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 40000);

it('audits the exact Pi marker passively on reconnect and never retries an uncertain delivery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const markers = new Set<string>();
  let app = await controlled(root, 'pi', markers);
  try {
    const text = '派工给selected：丢失回执，有标记';
    await app.ask(text, 'lost');
    expect(app.received).toEqual([expect.stringContaining('丢失回执，有标记')]);
    await app.close();
    app = await controlled(root, 'pi', markers);
    expect(await app.ask('查询selected派工回执')).toMatchObject({state:'settled', nativeConfirmed:true});
    expect(await app.ask(text, 'lost')).toMatchObject({type:'error'});
    expect(app.starts).toEqual([app.secretaryId]);
    expect(await app.ask('派工给selected：丢失回执，无标记')).toMatchObject({state:'uncertain'});
    expect(await app.ask('查询selected派工回执')).toMatchObject({state:'uncertain'});
    expect(app.received).toEqual([expect.stringContaining('丢失回执，无标记')]);
  } finally {await app.close(); await cleanRosterTemp(root);}
}, 30000);
