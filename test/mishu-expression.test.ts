import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect, it, vi} from 'vitest';
import {WebSocket} from 'ws';
import {greetByExpression, setupRosterPi} from './fixtures/mishu-pi.js';
import {iLink, inbound, page, pair, post} from './fixtures/mishu-wechat.js';

async function openChat(root: string, user: string, ordinary = false) {
  const app = await setupRosterPi(root, user, greetByExpression);
  const base = '127.0.0.1:' + app.host.address().port;
  const headers = {authorization: 'Bearer fixture', 'x-pi-coffee-user': user, 'content-type': 'application/json'};
  const call = async (body: object) => {
    const res = await fetch('http://' + base + '/api/mishu', {method: 'POST', headers, body: JSON.stringify(body)});
    expect(res.status).toBe(200);
    return res.json();
  };
  const frames: any[] = [];
  let socket: WebSocket | undefined;
  const close = async () => {socket?.close(); await app.close();};
  try {
    const roster = () => call({action: 'openRoster'});
    const initial = await roster();
    const {secretaryId, selectedIds} = initial.secretaryId ? initial : await call({
      action: 'commitRoster', expectedRevision: initial.revision, operationId: 'enable', rosterToken: initial.rosterToken,
      selectedIds: [user === 'bob' ? app.otherId : app.targetId],
    });
    socket = new WebSocket('ws://' + base + '/host', {headers});
    socket.on('message', raw => frames.push(JSON.parse(String(raw))));
    await once(socket, 'open');
    const send = (frame: object) => socket!.send(JSON.stringify({v: 1, ...frame}));
    const wait = (from: number, predicate: (frame: any) => boolean) => expect.poll(() => {
      const batch = frames.slice(from);
      const error = batch.find(f => f.type === 'error' || f.event?.type === 'extension_error');
      return error ? error.message ?? error.event?.type : batch.some(predicate);
    }, {timeout: 20000}).toBe(true);
    send({type: 'open', sessionId: ordinary ? app.otherId : secretaryId, nativeProtocol: 1});
    await wait(0, f => f.type === 'opened');
    const prompt = async (text: string, requestId: string = randomUUID()) => {
      const offset = frames.length;
      send({type: 'prompt', requestId, text});
      await wait(offset, f => f.event?.type === 'agent_settled');
      return JSON.stringify(frames.slice(offset).filter(f => f.event?.type === 'message_end' && f.event.message?.role === 'assistant'));
    };
    const replay = async (text: string, requestId: string) => {
      const offset = frames.length;
      send({type: 'prompt', requestId, text});
      await expect.poll(() => frames.slice(offset).find(f => f.requestId === requestId &&
        ['error', 'ack'].includes(f.type)), {timeout: 5000}).toMatchObject({type: 'error', message: expect.stringContaining('already accepted')});
    };
    return {...app, secretaryId, selectedIds, roster, prompt, replay, close};
  } catch (error) {await close(); throw error;}
}

it('applies the user’s address, tone and correction to later Pi replies without reading or starting a named task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const chat = await openChat(root, 'alice');
  try {
    expect(await chat.prompt('早上好')).toContain('老板，早上好呀！');
    await chat.prompt('以后叫我海港。');
    await chat.prompt('以后语气正式一点。');
    expect(await chat.prompt('早上好')).toContain('海港，祝您早安。');
    await chat.prompt('别再叫我海港，改叫我周老师。');
    expect(await chat.prompt('早上好')).toContain('周老师，祝您早安。');
    expect((await chat.roster()).selectedIds).toEqual([chat.targetId]);
    expect(chat.reads.filter(id => id !== chat.secretaryId)).toEqual([]);
    expect(chat.starts).toEqual([chat.secretaryId]);
    expect(JSON.stringify(chat.requests)).not.toMatch(/已通过 17 项检查|PI_COFFEE_MISHU_TOKEN/);
    expect(chat.requests.some(req => req.tools?.some((tool: any) => tool.function?.name === 'mishu'))).toBe(false);
  } finally {
    await chat.close();
    await cleanRosterTemp(root);
  }
}, 70000);

it('shares only the paired owner’s explicit preferences with Web across a restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  let chat:Awaited<ReturnType<typeof openChat>>|undefined;
  const waiting:unknown[] = [], replies:{context:string;text:string}[] = [];
  iLink((path,body)=>{
    if (path.endsWith('/sendmessage')) {
      replies.push({context:body.msg.context_token,text:body.msg.item_list[0].text_item.text});
      return Response.json({ret:0});
    }
    return page(waiting.splice(0),'style');
  });
  try {
    chat = await openChat(root,'alice');
    const {host,secretaryId} = chat;
    const call = (action:string,args={}) => post(host,{action,secretaryId,...args},'alice');
    const pairId = await pair(call);
    const now = Date.now();
    const preference = inbound('211','以后叫我海港，语气正式一点。',now);
    waiting.push(preference,preference,
      {...inbound('212','以后叫我陌生人。',now),from_user_id:'not-the-owner'},
      {...inbound('213','以后叫我机器人。',now),message_type:2},
      inbound('214','仅信息通知：以后叫我访客。',now),
      inbound('215','这次请叫我船长，语气简洁一点。',now),
      inbound('216','早上好',now));
    await expect.poll(()=>replies.length,{timeout:35_000}).toBe(4);
    expect(replies).toEqual([
      {context:'reply-211',text:'海港，祝您早安。'},
      {context:'reply-214',text:'海港，祝您早安。'},
      {context:'reply-215',text:'船长，早。'},
      {context:'reply-216',text:'海港，祝您早安。'},
    ]);
    expect(await (await call('wechatStatus')).json()).toMatchObject({active:false});
    expect(JSON.stringify(chat.requests)).not.toMatch(/陌生人|以后叫我机器人|synthetic-secret|reply-21/u);
    expect(chat.requests).toHaveLength(4);
    expect(chat.reads.filter(id=>id!==secretaryId)).toEqual([]);
    expect(chat.starts).toEqual([secretaryId]);
    expect((await call('wechatUnbind',{pairId})).status).toBe(200);
    await chat.close();
    chat = undefined;
    chat = await openChat(root,'alice');
    expect(chat.secretaryId).toBe(secretaryId);
    expect(await chat.prompt('早上好')).toContain('海港，祝您早安。');
    expect(chat.reads.filter(id=>id!==secretaryId)).toEqual([]);
  } finally {await chat?.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},90_000);

it('keeps a one-off style out of later replies, another account and ordinary Chat across restart and replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const alice = join(root, 'alice');
  let chat: Awaited<ReturnType<typeof openChat>> | undefined;
  try {
    chat = await openChat(alice, 'alice');
    const original = chat.secretaryId;
    await chat.prompt('以后叫我周老师。', 'named');
    await chat.prompt('以后语气正式一点。');
    const temporary = await chat.prompt('这次请叫我船长，语气简洁一点。');
    expect(await chat.prompt('早上好')).toContain('周老师，祝您早安。');
    await chat.close();
    chat = undefined;
    chat = await openChat(alice, 'alice');
    expect(chat.secretaryId).toBe(original);
    await chat.replay('以后叫我周老师。', 'named');
    await chat.replay('以后叫我海港。', 'named');
    expect(chat.requests).toHaveLength(0);
    const {env} = await chat.host.mishuRuntime('alice', original);
    const runtime = (body: object) => fetch(env.PI_COFFEE_MISHU_URL, {
      method: 'POST', headers: {authorization: 'Bearer ' + env.PI_COFFEE_MISHU_TOKEN, 'content-type': 'application/json'},
      body: JSON.stringify({action: 'status', schemaVersion: 1, ...body}),
    });
    expect((await runtime({expression: {address: '仿冒'}})).status).toBe(409);
    expect(await (await runtime({})).json()).not.toHaveProperty('expression');
    expect(await chat.prompt('早上好')).toContain('周老师，祝您早安。');
    expect(JSON.stringify(chat.requests.at(-1).messages.at(-1))).not.toMatch(/船长|仿冒/);
    expect(chat.reads.filter(id => id !== original)).toEqual([]);
    await chat.close();
    chat = undefined;
    chat = await openChat(alice, 'alice', true);
    expect(await chat.prompt('早上好')).toContain('早上好。');
    expect(JSON.stringify(chat.requests)).not.toMatch(/本轮表达|周老师|仿冒|你是 MISHU/);
    await chat.close();
    chat = undefined;
    chat = await openChat(join(root, 'bob'), 'bob');
    expect(await chat.prompt('早上好', 'named')).toContain('老板，早上好呀！');
    expect(JSON.stringify(chat.requests)).not.toMatch(/周老师|船长|仿冒/);
    // Here the named task is explicitly outside the selected roster.
    await chat.prompt('以后叫我海港。');
    expect(await chat.prompt('早上好')).toContain('海港，早上好呀！');
    expect((await chat.roster()).selectedIds).toEqual([chat.otherId]);
    expect(chat.reads.filter(id => id !== chat!.secretaryId)).toEqual([]);
    expect(chat.starts).toEqual([chat.secretaryId]);
    expect(temporary).toContain('船长，早。');
  } finally {
    await chat?.close();
    await cleanRosterTemp(root);
  }
}, 120000);
