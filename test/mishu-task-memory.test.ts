import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, readdir, rename, rmdir} from 'node:fs/promises';
import {channel} from 'node:diagnostics_channel';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect, it} from 'vitest';
import {WebSocket} from 'ws';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {collectMishuBackupSource} from '../src/host/mishu-backup-source.js';

// Read only the actual transient projection. Native turn history and the
// user's own text must never supply the synthetic provider's answer.
function answer(request: any) {
  const context = request.messages.at(-1).content;
  const text = typeof context === 'string' ? context : context.map((c:any) => c.text).join('');
  const fact = text.match(/【任务记忆】(.+)/u);
  return fact ? '查到' + JSON.parse(fact[1]).value : text.includes('已保存任务记忆') ? '已保存' : '无笔记';
}

async function openChat(root: string, user = 'alice') {
  const app = await setupRosterPi(root, user, answer);
  const base = '127.0.0.1:' + app.host.address().port;
  const headers = {authorization:'Bearer fixture', 'x-pi-coffee-user':user, 'content-type':'application/json'};
  const post = (body: object) => fetch('http://' + base + '/api/mishu', {method:'POST',headers,body:JSON.stringify(body)});
  const call = async (body: object) => {
    const res = await post(body);
    expect(res.status).toBe(200);
    return res.json();
  };
  const frames: any[] = [];
  let socket: WebSocket | undefined;
  const close = async () => {socket?.close(); await app.close();};
  try {
    const roster = () => call({action:'openRoster'});
    const select = async (selectedIds:string[]) => {
      const {revision,rosterToken} = await roster();
      return call({action:'commitRoster', expectedRevision:revision, operationId:randomUUID(), rosterToken, selectedIds});
    };
    const initial = await roster();
    const {secretaryId, selectedIds} = initial.secretaryId ? initial : await select([app.targetId]);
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
    return {...app,secretaryId,selectedIds,roster,select,prompt,post,call,close};
  } catch (error) {await close(); throw error;}
}

it('saves a user fact and recalls only the requested field through the real Pi provider', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const chat = await openChat(root);
  try {
    expect(await chat.prompt('请记住海港的验收码是蓝帆-47。')).toContain('已保存');
    expect(await chat.prompt('记住海港的码头是南港-19。')).toContain('已保存');
    expect(await chat.prompt('早上好')).toContain('无笔记');
    expect(JSON.stringify(chat.requests.at(-1))).not.toMatch(/蓝帆-47|南港-19/);
    expect(await chat.prompt('海港的验收码是什么？')).toContain('查到蓝帆-47');
    expect(JSON.stringify(chat.requests.at(-1))).not.toMatch(/南港-19|PI_COFFEE_MISHU_TOKEN/);
    expect(await chat.prompt('谢谢')).toContain('无笔记');
    expect(JSON.stringify(chat.requests.at(-1))).not.toMatch(/蓝帆-47|南港-19/);
    expect(chat.starts).toEqual([chat.secretaryId]);
    expect(chat.reads.filter(id => id !== chat.secretaryId)).toEqual([]);
  } finally {await chat.close(); await cleanRosterTemp(root);}
}, 70000);

async function notes(root:string) {
  const base = join(root, 'projects', '.coffee', 'mishu', 'r1', 'notes');
  const files = await readdir(base,{recursive:true});
  return files.filter(name => name.endsWith('.json')).map(name => join(base,name));
}

it('isolates a removed task before any answer, retains the original across restart and deletes only its files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const accesses:unknown[] = [], monitor = channel('pi-coffee.mishu.task-memory.lookup');
  const record = (event:unknown) => accesses.push(event);
  monitor.subscribe(record);
  let chat = await openChat(root);
  try {
    const {targetId,secretaryId} = chat;
    const recall = targetId + '的验收码是什么？';
    await chat.prompt('记住海港的验收码是蓝帆-47。');
    const [file] = await notes(root);
    expect(await readFile(file,'utf8')).toContain('蓝帆-47');
    await chat.prompt('持续关注海港');
    expect((await chat.roster()).watchedIds).toEqual([targetId]);
    const removed = await chat.select([]);
    expect(removed).toMatchObject({selectedIds:[],watchedIds:[],
      memoryChoices:[{targetId,title:'海港',state:'pending',choiceId:expect.any(String)}]});
    expect(JSON.stringify(removed)).not.toContain('蓝帆-47');
    expect(await chat.prompt(recall)).toContain('无笔记');
    expect(accesses).toEqual([]);
    expect(await readFile(file,'utf8')).toContain('蓝帆-47');
    await chat.close();
    chat = await openChat(root);
    const reopened = await chat.roster();
    expect(reopened).toMatchObject({secretaryId,selectedIds:[],watchedIds:[],memoryChoices:removed.memoryChoices});
    const retain = {action:'memoryChoice',choiceId:removed.memoryChoices[0].choiceId,choice:'keep',
      secretaryId,expectedRevision:reopened.revision,operationId:'hold-1'};
    expect((await chat.post({...retain,secretaryId:chat.otherId})).status).toBe(409);
    expect((await chat.post({...retain,choiceId:'wrong'})).status).toBe(409);
    expect((await chat.call(retain)).memoryChoices).toEqual([]);
    expect((await chat.call(retain)).memoryChoices).toEqual([]);
    expect((await chat.post({...retain,choice:'delete'})).status).toBe(409);
    expect(await readFile(file,'utf8')).toContain('蓝帆-47');
    expect(await chat.prompt(recall)).toContain('无笔记');
    expect(accesses).toEqual([]);
    // Reopening the fixture created a different native task with the same name.
    expect(chat.targetId).not.toBe(targetId);
    await chat.select([chat.targetId]);
    expect(await chat.prompt('海港的验收码是什么？')).toContain('无笔记');
    expect(await chat.prompt(recall)).toContain('无笔记');
    expect(accesses).toEqual([]);
    expect(await chat.prompt(chat.targetId + '的验收码是什么？')).toContain('无笔记');
    expect(accesses).toEqual([expect.objectContaining({id:chat.targetId,found:false})]);
    await chat.prompt('记住' + chat.targetId + '的码头是北岸-29。');
    const back = await chat.select([chat.targetId,targetId]);
    expect(back.watchedIds).toEqual([]);
    expect(back.candidates.find((c:any) => c.id === targetId).state).toBe(2);
    await chat.prompt('早上好');
    expect(accesses).toHaveLength(1);
    expect(JSON.stringify(chat.requests)).not.toContain('蓝帆-47');
    expect(await chat.prompt(recall)).toContain('查到蓝帆-47');
    expect(accesses).toHaveLength(2);
    expect(accesses.at(-1)).toMatchObject({id:targetId,found:true});
    const again = await chat.select([chat.targetId]);
    const erase = {...retain,operationId:'delete-2',choice:'delete',expectedRevision:again.revision,
      choiceId:again.memoryChoices[0].choiceId};
    expect((await chat.call(erase)).memoryChoices).toEqual([]);
    expect((await chat.call(erase)).memoryChoices).toEqual([]);
    await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'});
    expect(await notes(root)).toHaveLength(1);
    await chat.select([targetId,chat.targetId]);
    expect(await chat.prompt(recall)).toContain('无笔记');
    expect(JSON.stringify(chat.requests.at(-1))).not.toContain('蓝帆-47');
    expect(await chat.prompt(chat.targetId + '的码头是什么？')).toContain('查到北岸-29');
    expect(chat.starts).toEqual([secretaryId]);
    expect(chat.reads.filter(id => id !== secretaryId)).toEqual([]);
  } finally {monitor.unsubscribe(record); await chat.close(); await cleanRosterTemp(root);}
}, 130000);

it('resumes an interrupted deletion after restart without touching newer facts or backing up the old value', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  let chat = await openChat(root);
  const {targetId,secretaryId} = chat;
  const archive = async () => {
    const snapshot = await collectMishuBackupSource({root:join(root,'projects','.coffee','mishu'),taskId:targetId});
    await snapshot.validate();
    return snapshot.sources[0].data!.toString();
  };
  try {
    await chat.prompt('记住海港的码头是旧港-44。','original');
    const [file] = await notes(root);
    const departure = await chat.select([]);
    const renewed = await chat.select([targetId]);
    expect(await chat.prompt('海港的码头是什么？')).toContain('无笔记');
    await chat.prompt('记住海港的码头是新港-21。','replacement');
    // Simulate an unavailable file at the unlink boundary. The Host is
    // allowed to remove only the recorded regular file, never a directory.
    const held = join(root,'held');
    await rename(file,held);
    await mkdir(file);
    const input = {action:'memoryChoice',choiceId:departure.memoryChoices[0].choiceId,
      choice:'delete',secretaryId,expectedRevision:renewed.revision,operationId:'erase-old'};
    try {
      const blocked = await chat.call(input);
      expect(blocked.memoryChoices).toMatchObject([{targetId,state:'deleting'}]);
      expect((await chat.post({...input,choice:'keep',operationId:'late'})).status).toBe(409);
    } finally {await rmdir(file); await rename(held,file);}
    expect(await chat.prompt('海港的码头是什么？')).toContain('查到新港-21');
    const before = await archive();
    expect(before).not.toContain('旧港-44');
    expect(before).toContain('新港-21');
    expect(before).toContain('"deleted":true');
    expect(before).not.toMatch(/requestId|operationId|PI_COFFEE_MISHU_TOKEN/);
    await chat.close();
    chat = await openChat(root);
    await expect.poll(async () => (await chat.roster()).memoryChoices).toEqual([]);
    await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'});
    expect((await chat.call(input)).memoryChoices).toEqual([]);
    expect(await notes(root)).toHaveLength(1);
    expect(await chat.prompt(targetId + '的码头是什么？')).toContain('查到新港-21');
    expect(await archive()).toBe(before);
  } finally {await chat.close(); await cleanRosterTemp(root);}
}, 100000);
