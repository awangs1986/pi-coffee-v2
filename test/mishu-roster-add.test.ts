import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect, it} from 'vitest';
import {WebSocket} from 'ws';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {namedTask,rosterAnswer} from './fixtures/mishu-roster-add.js';

async function open(root: string, answer = rosterAnswer) {
  const app = await setupRosterPi(root, 'alice', answer);
  const base = '127.0.0.1:' + app.host.address().port;
  const headers = {authorization:'Bearer fixture', 'x-pi-coffee-user':'alice', 'content-type':'application/json'};
  const call = async (body: object) => {
    const res = await fetch('http://' + base + '/api/mishu', {method:'POST',headers,body:JSON.stringify(body)});
    expect(res.status).toBe(200);
    return res.json();
  };
  const roster = () => call({action:'openRoster'});
  const select = async (selectedIds:string[]) => {
    const {revision,rosterToken} = await roster();
    return call({action:'commitRoster',expectedRevision:revision,operationId:randomUUID(),rosterToken,selectedIds});
  };
  const frames: any[] = [];
  let socket: WebSocket | undefined;
  const close = async () => {socket?.close(); await app.close();};
  try {
    const snapshot = await roster();
    const {secretaryId} = snapshot.secretaryId ? snapshot : await select([app.otherId]);
    socket = new WebSocket('ws://' + base + '/host', {headers});
    socket.on('message', raw => frames.push(JSON.parse(String(raw))));
    await once(socket, 'open');
    const send = (frame: object) => socket!.send(JSON.stringify({v:1, ...frame}));
    const wait = (from: number, predicate: (frame: any) => boolean) => expect.poll(() => {
      const batch = frames.slice(from);
      const error = batch.find(f => f.type === 'error' || f.event?.type === 'extension_error');
      return error ? error.message ?? error.event?.type : batch.some(predicate);
    }, {timeout:20000}).toBe(true);
    send({type:'open', sessionId:secretaryId, nativeProtocol:1});
    await wait(0, f => f.type === 'opened');
    const prompt = async (text:string, requestId:string = randomUUID()) => {
      const offset = frames.length;
      send({type:'prompt',requestId,text});
      await wait(offset, f => f.event?.type === 'agent_settled');
      return JSON.stringify(frames.slice(offset).filter(f => f.event?.type === 'message_end' && f.event.message?.role === 'assistant'));
    };
    const replay = async (text:string,requestId:string) => {
      const offset = frames.length;
      send({type:'prompt',requestId,text});
      await expect.poll(()=>frames.slice(offset).find(f=>f.requestId===requestId && ['ack','error'].includes(f.type)),
        {timeout:5000}).toMatchObject({type:'error',message:expect.stringContaining('already accepted')});
    };
    const named = (title:string) => namedTask(root,app.workspaces,title);
    return {...app,secretaryId,roster,select,prompt,named,replay,call,close};
  } catch (error) {await close(); throw error;}
}

it('adds old conversations only on the direct user request by title or precise ID and never wakes them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const chat = await open(root);
  try {
    const {workspaces,otherId,targetId,secretaryId} = chat;
    const old = await workspaces.createChatConversation();
    for (let i=0;i<10;i++) await workspaces.createChatConversation();
    const before = await chat.roster();
    const ids = before.candidates.map((row:any) => row.id);
    expect(ids).not.toContain(targetId);
    expect(ids).not.toContain(old.id);
    await chat.prompt('今天聊聊海港。');
    expect(await chat.roster()).toMatchObject({revision:before.revision,selectedIds:[otherId]});
    await chat.prompt('请把海港加入关注名单。');
    expect(await chat.roster()).toMatchObject({revision:before.revision+1,selectedIds:[otherId,targetId]});
    await chat.prompt('加入任务 ID：' + old.id);
    const after = await chat.roster();
    expect(after).toMatchObject({revision:before.revision+2,selectedIds:[otherId,targetId,old.id],watchedIds:[]});
    expect(after.candidates.slice(0,3)).toMatchObject([{state:2},{id:targetId,state:2},{id:old.id,state:2}]);
    expect(chat.starts).toEqual([secretaryId]);
    expect(chat.reads.filter(id => id !== secretaryId)).toEqual([]);
  } finally {await chat.close(); await cleanRosterTemp(root);}
}, 70000);

it('asks before adding a duplicate or a near match, cancels and accepts only a named candidate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const chat = await open(root);
  try {
    const {targetId,otherId,secretaryId} = chat;
    const second = await chat.named('海港');
    const duplicate = await chat.prompt('请加入海港');
    expect(duplicate).toContain('确认加入');
    for (const label of [targetId,second,'海港','pi',new Date().getUTCFullYear().toString()]) expect(duplicate).toContain(label);
    expect(duplicate).not.toContain(otherId);
    expect(await chat.roster()).toMatchObject({revision:1,selectedIds:[otherId]});
    await chat.prompt('取消加入');
    await chat.prompt('确认加入 ' + second);
    expect(await chat.roster()).toMatchObject({revision:1,selectedIds:[otherId]});
    const third = await chat.named('海港二期');
    const near = await chat.prompt('请把「海港二期」加入关注名单');
    for (const label of [targetId,second,third,'确认加入']) expect(near).toContain(label);
    expect(await chat.roster()).toMatchObject({revision:1,selectedIds:[otherId]});
    expect(await chat.prompt('确认加入 ' + second)).toContain('已加入');
    expect(await chat.roster()).toMatchObject({revision:2,selectedIds:[otherId,second],watchedIds:[]});
    expect(JSON.stringify(chat.requests)).not.toMatch(/此处是私有历史|PI_COFFEE_MISHU_TOKEN/);
    expect(chat.starts).toEqual([secretaryId]);
    expect(chat.reads.filter(id => id !== secretaryId)).toEqual([]);
  } finally {await chat.close(); await cleanRosterTemp(root);}
}, 70000);

it('protects all ten members until the owner removes one before title, ID and candidate admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const chat = await open(root);
  try {
    const old = await chat.workspaces.createChatConversation();
    const ten:string[] = [];
    for (let i=0;i<10;i++) ten.push((await chat.workspaces.createChatConversation()).id);
    const nine = ten.slice(0,9);
    await chat.select(ten);
    const byTitle = '请把海港加入关注名单';
    const byId = '加入任务 ID：' + old.id;
    expect(await chat.prompt(byTitle)).toMatch(/10.*先.*移出/u);
    expect((await chat.roster()).selectedIds).toEqual(ten);
    await chat.select(nine);
    expect(await chat.prompt(byTitle)).toContain('已加入');
    const selected = [...nine,chat.targetId];
    expect((await chat.roster()).selectedIds).toEqual(selected);
    expect(await chat.prompt(byId)).toMatch(/10.*先.*移出/u);
    expect((await chat.roster()).selectedIds).toEqual(selected);
    await chat.select(nine);
    expect(await chat.prompt(byId)).toContain('已加入');
    expect((await chat.roster()).selectedIds).toEqual([...nine,old.id]);
    const duplicate = await chat.named('海港');
    expect(await chat.prompt(byTitle)).toContain('确认加入');
    expect(await chat.prompt('确认加入 ' + duplicate)).toMatch(/10.*先.*移出/u);
    expect((await chat.roster()).selectedIds).toEqual([...nine,old.id]);
    await chat.select(nine);
    const pending = await chat.prompt(byTitle);
    for (const label of ['确认加入',chat.targetId,duplicate]) expect(pending).toContain(label);
    expect((await chat.roster()).selectedIds).toEqual(nine);
    const occupied = await chat.select(ten);
    expect(occupied.selectedIds).toEqual(ten);
    expect(await chat.prompt('确认加入 ' + duplicate)).toContain('失效');
    expect(await chat.roster()).toMatchObject({revision:occupied.revision,selectedIds:ten});
    await chat.select(nine);
    expect(await chat.prompt(byTitle)).toContain('确认加入');
    expect(await chat.prompt('确认加入 ' + duplicate)).toContain('已加入');
    expect((await chat.roster()).selectedIds).toEqual([...nine,duplicate]);
    expect(chat.starts).toEqual([chat.secretaryId]);
    expect(chat.reads.filter(id => id !== chat.secretaryId)).toEqual([]);
  } finally {await chat.close(); await cleanRosterTemp(root);}
}, 90000);

it('invalidates outstanding choices on rebind, removal and restart and rejects repeated user identities', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let chat = await open(root);
  try {
    const {targetId,otherId,secretaryId} = chat;
    const peer = await chat.named('海港二期');
    const outside = await chat.named('西岸');
    const offer = '把海港加入关注名单';
    expect(await chat.prompt(offer)).toContain(peer);
    await chat.prompt('确认加入 ' + outside);
    expect((await chat.roster()).selectedIds).toEqual([otherId]);
    expect(await chat.prompt(offer)).toContain(peer);
    await chat.workspaces.commitContextReset(peer,{id:randomUUID(),expectedNativeId:peer},randomUUID());
    expect(await chat.prompt('确认加入 ' + peer)).toContain('失效');
    expect((await chat.roster()).selectedIds).toEqual([otherId]);
    const second = await chat.named('海港');
    expect(await chat.prompt(offer)).toContain(second);
    await chat.select([]);
    expect(await chat.prompt('确认加入 ' + second)).toContain('失效');
    expect((await chat.roster()).selectedIds).toEqual([]);
    expect(await chat.prompt('加入任务 ID：'+targetId,'known-message')).toContain('已加入');
    expect(await chat.prompt(offer)).toContain(second);
    const pending = await chat.roster();
    expect(pending.selectedIds).toEqual([targetId]);
    await chat.close();
    chat = await open(root);
    expect(chat.secretaryId).toBe(secretaryId);
    await chat.replay('加入任务 ID：'+targetId,'known-message');
    await chat.replay('加入任务 ID：'+outside,'known-message');
    expect(chat.requests).toHaveLength(0);
    expect(await chat.prompt('确认加入 ' + second)).toContain('失效');
    expect(await chat.roster()).toMatchObject({revision:pending.revision,selectedIds:[targetId]});
    expect(JSON.stringify(chat.requests)).not.toContain('海港二期');
    const fresh = await chat.prompt(offer);
    for (const label of ['确认加入',targetId,second,chat.targetId]) expect(fresh).toContain(label);
    expect(await chat.roster()).toMatchObject({revision:pending.revision,selectedIds:[targetId]});
    expect(await chat.prompt('确认加入 ' + chat.targetId)).toContain('已加入');
    expect(await chat.roster()).toMatchObject({
      revision:pending.revision+1,selectedIds:[targetId,chat.targetId],watchedIds:[],
    });
    expect(chat.starts).toEqual([secretaryId]);
    expect(chat.reads.filter(id => id !== secretaryId)).toEqual([]);
  } finally {await chat.close();await cleanRosterTemp(root);}
},90000);

it('denies provider-originated, notification and unchosen task requests without reading any target', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const {secretaryId,otherId,targetId} = chat;
    const {env} = await chat.host.mishuRuntime('alice',secretaryId);
    const runtime = (body:object) => fetch(env.PI_COFFEE_MISHU_URL, {method:'POST',
      headers:{authorization:'Bearer '+env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
      body:JSON.stringify({schemaVersion:1,...body})});
    expect((await runtime({action:'add',id:targetId})).status).toBe(409);
    expect((await runtime({action:'status',addition:{state:'added',id:targetId}})).status).toBe(409);
    await chat.prompt('加入任务 ID：'+targetId,'notification-denied');
    const second = await chat.named('海港');
    expect(await chat.prompt('加入海港')).toContain(second);
    await chat.prompt('确认加入 '+second,'mishu-report-denied');
    await chat.prompt('查询'+second+'进度');
    await chat.prompt('派工给'+second+'：验收');
    await chat.prompt(second+'的验收码是什么？');
    expect(await chat.roster()).toMatchObject({revision:1,selectedIds:[otherId]});
    expect(await (await runtime({action:'status'})).json()).not.toHaveProperty('addition');
    expect(chat.reads.filter(id=>id!==secretaryId)).toEqual([]);
    expect(chat.starts).toEqual([secretaryId]);
    expect(chat.requests.some(r=>r.tools?.some((t:any)=>t.function?.name==='mishu'))).toBe(false);
  } finally {await chat.close();await cleanRosterTemp(root);}
},80000);

it('rejoins the retained binding on demand without automatically recalling its notes or reviving a watch', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const {secretaryId,otherId,targetId} = chat;
    await chat.prompt('加入海港');
    await chat.prompt('记住海港的验收码是蓝帆-47。');
    await chat.prompt('持续关注海港');
    expect((await chat.roster()).watchedIds).toEqual([targetId]);
    const removed = await chat.select([otherId]);
    await chat.call({action:'memoryChoice',choiceId:removed.memoryChoices[0].choiceId,choice:'keep',secretaryId,
      expectedRevision:removed.revision,operationId:'keep'});
    await chat.prompt('加入任务 ID：'+targetId);
    expect(await chat.roster()).toMatchObject({selectedIds:[otherId,targetId],watchedIds:[]});
    expect(JSON.stringify(chat.requests.at(-1))).not.toContain('蓝帆-47');
    await chat.prompt('海港的验收码是什么？');
    expect(JSON.stringify(chat.requests.at(-1).messages.at(-1))).toContain('蓝帆-47');
    expect(chat.starts).toEqual([secretaryId]);
  } finally {await chat.close();await cleanRosterTemp(root);}
},80000);

it('never equates a clipped directory label with an exact title', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const prefix = '海图'.repeat(100);
    const title = prefix + '北岸';
    const id = await chat.named(title);
    expect(await chat.prompt('请把「'+prefix+'」加入关注名单')).toContain('确认加入');
    expect(await chat.roster()).toMatchObject({revision:1,selectedIds:[chat.otherId]});
    expect(await chat.prompt('请把「'+title+'」加入关注名单')).toContain('已加入');
    expect(await chat.roster()).toMatchObject({revision:2,selectedIds:[chat.otherId,id]});
    expect(chat.starts).toEqual([chat.secretaryId]);
  } finally {await chat.close();await cleanRosterTemp(root);}
},70000);

it('uses the complete title for progress and dispatch after selection, never the displayed prefix', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const prefix = '海图'.repeat(100);
    const title = prefix+'北岸';
    const id = await chat.named(title);
    const menu = await chat.select([id]);
    expect(menu.candidates.find((row:any)=>row.id===id).title).toBe(prefix);
    const outsideReads = () => chat.reads.filter(t=>t!==chat.secretaryId);
    await chat.prompt(prefix+'进展如何？');
    await chat.prompt('派工给'+prefix+'：核对截断项。');
    expect({reads:outsideReads(),starts:chat.starts}).toEqual({reads:[],starts:[chat.secretaryId]});
    // Add the similar row only now. Two identical display excerpts would
    // conceal the previous false exact match through a coincidental tie.
    const neighbor = await chat.named(prefix+'南岸');
    await chat.prompt(prefix+'南岸进展如何？');
    await chat.prompt('派工给'+neighbor+'：核对未选项。');
    expect(outsideReads()).toEqual([]);
    expect(chat.starts).toEqual([chat.secretaryId]);
    await chat.prompt(title+'进展如何？');
    expect(outsideReads()).toEqual([id]);
    expect(JSON.stringify(chat.requests.at(-1).messages.at(-1))).toContain('此处是私有历史');
    expect(JSON.stringify(chat.requests.at(-1).messages.at(-1))).not.toMatch(/北岸|南岸/);
    await chat.prompt(id+'进展如何？');
    expect(outsideReads()).toEqual([id,id]);
    await chat.prompt('海港进展如何了？');
    expect(outsideReads()).toEqual([id,id]);
    await chat.prompt('派工给'+title+'：核对完整项。');
    await expect.poll(()=>chat.starts,{timeout:15000}).toEqual([chat.secretaryId,id]);
    await expect.poll(()=>chat.requests.filter(req=>JSON.stringify(req.messages).includes('授权执行') &&
      JSON.stringify(req.messages).includes('核对完整项')).length,{timeout:15000}).toBe(1);
  } finally {await chat.close();await cleanRosterTemp(root);}
},90000);

it('colon dispatch checks unselected and duplicate titles before sending to the exact native recipient', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  // Echo the current projection through the native reply, without consulting
  // previous replies or attempting to resolve the user's text in the fixture.
  const chat = await open(root,request=>JSON.stringify(request.messages.at(-1).content));
  try {
    const north = await chat.named('海港：北岸');
    const west = await chat.named('海港:西岸');
    await chat.select([chat.targetId]);
    const refuse = async (text:string) => {
      const answer = await chat.prompt(text);
      expect(chat.starts).toEqual([chat.secretaryId]);
      expect(answer).toMatch(/完整.*ID/u);
      expect(answer).not.toContain(north);
      expect(answer).not.toContain(west);
    };
    await refuse('派工给海港：北岸：核对');
    await refuse('请交给海港:西岸:核对');
    await chat.select([chat.targetId,north,west]);
    await refuse('派发给海港：北岸:核对');
    const duplicate = await chat.named('海港：北岸');
    await refuse('授权 海港：北岸 执行：核对');
    await chat.prompt('交给海港：先不要执行，只汇报当前进展。');
    await chat.prompt('派工给海港：核对接口，让海港:西岸执行：改写文件');
    expect(chat.starts).toEqual([chat.secretaryId]);
    expect(chat.reads.filter(id=>id!==chat.secretaryId)).toEqual([]);
    const work = '核对接口：保留 host:8080，不得删除文件。';
    await chat.prompt('派工给 '+north+'：'+work);
    const received = () => chat.requests.filter(req=>JSON.stringify(req.messages).includes('此处是私有历史'));
    await expect.poll(()=>received().length,{timeout:15000}).toBe(1);
    expect(chat.starts).toEqual([chat.secretaryId,north]);
    const messages = received()[0].messages;
    expect(JSON.stringify(messages)).toContain('确认加入 '+north);
    expect(JSON.stringify(messages)).not.toContain(duplicate);
    const latest = JSON.stringify(messages.filter((m:any)=>m.role==='user').at(-1));
    expect(latest).toContain('授权执行');
    expect(latest).toContain(work);
  } finally {await chat.close();await cleanRosterTemp(root);}
},90000);

it('keeps an unnamed native preview for display without authorizing work through it', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const preview = '航线'.repeat(60);
    const first = preview+'北岸站';
    const id = await namedTask(root,chat.workspaces,undefined,first);
    const menu = await chat.select([id]);
    expect(menu.candidates.find((row:any)=>row.id===id).title).toBe(preview);
    await chat.prompt('派工给'+preview+'：核对摘要。');
    expect(chat.starts).toEqual([chat.secretaryId]);
    await chat.prompt(preview+'进展如何？');
    expect(chat.reads.filter(t=>t!==chat.secretaryId)).toEqual([]);
    await chat.prompt('授权 '+id+' 执行：按完整编号核对。');
    const received = () => chat.requests.filter(req=>JSON.stringify(req.messages).includes(first));
    await expect.poll(()=>received().length,{timeout:15000}).toBe(1);
    expect(chat.starts).toEqual([chat.secretaryId,id]);
    const latest = JSON.stringify(received()[0].messages.filter((m:any)=>m.role==='user').at(-1));
    expect(latest).toContain('授权执行');
    expect(latest).toContain('按完整编号核对。');
    expect(latest).not.toContain('核对摘要');
  } finally {await chat.close();await cleanRosterTemp(root);}
},70000);

it('uses the complete title for task notes, supervision and intervention grants and revocation', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const prefix = '海图'.repeat(100), title = prefix+'北岸';
    const id = await chat.named(title);
    const {revision} = await chat.select([id]);
    const ask = async (text:string) => {
      await chat.prompt(text);
      return JSON.stringify(chat.requests.at(-1).messages.at(-1));
    };
    const plan = '完成「复核泊位」后告诉我';
    expect(await ask('记住'+prefix+'的码头是旧港。')).not.toContain('已保存任务记忆');
    expect(await ask(id+'的码头是什么？')).not.toContain('旧港');
    expect(await ask('记住'+title+'的码头是新港。')).toContain('已保存任务记忆');
    expect(await ask(prefix+'的码头是什么？')).not.toContain('新港');
    expect(await ask(title+'的码头是什么？')).toContain('新港');
    await chat.prompt(prefix+plan);
    expect(await chat.roster()).toMatchObject({revision,watchedIds:[]});
    await chat.prompt(title+plan);
    expect(await chat.roster()).toMatchObject({revision:revision+1,watchedIds:[id]});
    await chat.prompt('授权解决'+prefix+'的阻塞「水位过高」');
    expect((await chat.roster()).revision).toBe(revision+1);
    expect(await ask('授权解决'+title+'的阻塞「水位过高」')).toContain('已记录本项解阻授权');
    await chat.prompt('撤销'+prefix+'的解阻授权');
    expect((await chat.roster()).revision).toBe(revision+2);
    expect(await ask('撤销'+title+'的解阻授权')).toContain('已撤销本项解阻授权');
    await chat.prompt('停止监督'+prefix);
    expect(await chat.roster()).toMatchObject({revision:revision+3,watchedIds:[id]});
    await chat.prompt('停止监督'+id);
    expect(await chat.roster()).toMatchObject({revision:revision+4,watchedIds:[]});
    expect(chat.starts).toEqual([chat.secretaryId]);
  } finally {await chat.close();await cleanRosterTemp(root);}
},100000);

it('uses the complete title for the exact story question through the Pi user prompt',async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const chat = await open(root);
  try {
    const id=await chat.named('任务A');
    await chat.select([id]);
    await chat.prompt('任务A进展如何了');
    expect(chat.reads.filter(t=>t!==chat.secretaryId)).toEqual([id]);
    expect(JSON.stringify(chat.requests.at(-1).messages.at(-1))).toContain('此处是私有历史');
    await chat.prompt('请先别查任务A进展如何了');
    await chat.named('任务A');
    await chat.prompt('任务A进展如何了');
    expect(chat.reads.filter(t=>t!==chat.secretaryId)).toEqual([id]);
    expect(chat.starts).toEqual([chat.secretaryId]);
  } finally {await chat.close();await cleanRosterTemp(root);}
},70000);
