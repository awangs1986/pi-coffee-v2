import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {mkdtemp, mkdir, readFile, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {channel} from 'node:diagnostics_channel';
import {WebSocket} from 'ws';
import {expect, it} from 'vitest';
import type {HostServer} from '../src/host/server.js';

function authenticated(host:HostServer) {
  return async (input:object,status=200,user='alice') => {
    const response = await fetch('http://127.0.0.1:'+host.address().port+'/api/mishu',{
      method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json','x-pi-coffee-user':user},
      body:JSON.stringify(input),
    });
    expect(response.status).toBe(status);
    return response.json();
  };
}

async function open(host:HostServer, sessionId:string, engine:string) {
  const socket = new WebSocket('ws://127.0.0.1:'+host.address().port+'/host',
    {headers:{authorization:'Bearer fixture','x-pi-coffee-user':'alice'}});
  const frames:any[]=[];
  socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
  await once(socket,'open');
  const send = (frame:object)=>socket.send(JSON.stringify({v:1,...frame}));
  const wait = (match:(frame:any)=>boolean) => expect.poll(() =>
    frames.find(f=>f.type==='error')?.message ?? frames.some(match),{timeout:20000}).toBe(true);
  send({type:'open',sessionId,nativeProtocol:1});
  await wait(f=>f.type==='history');
  expect(frames.find(f=>f.type==='opened')).toMatchObject({sessionId,engine});
  return {socket,frames,send,ask:async(requestId:string,text:string)=>{
    const before = frames.length;
    send({type:'prompt',requestId,text});
    await wait(f=>frames.indexOf(f)>=before && f.event?.type==='agent_settled');
    return JSON.stringify(frames.slice(before));
  }};
}

it('retains the previous brain on model mismatch, retires its capability after commit and fences each subsequent query', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const app = await setupRosterPi(root,'alice',undefined,home);
  const post = authenticated(app.host);
  const native = async () => (await readFile(join(home,'mishu-input.jsonl'),'utf8'))
    .split('\n').filter(Boolean).map(line=>JSON.parse(line));
  try {
    const menu = await post({action:'openRoster'});
    const saved = await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    const {secretaryId,brainToken} = saved;
    const pi = await open(app.host,secretaryId,'pi');
    const {env} = await app.host.mishuRuntime('alice',secretaryId);
    const old = async () => (await fetch(env.PI_COFFEE_MISHU_URL,{method:'POST',
      headers:{authorization:'Bearer '+env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
      body:JSON.stringify({action:'status',schemaVersion:1})})).status;
    const select = {action:'switchBrain',secretaryId,expectedRevision:1,brainToken,operationId:'switch',
      engine:'codex',provider:'codex',model:'gpt-fake-mini'};
    for (const change of [{model:'not-listed'},{brainToken:'invalid'},{provider:'fake'},{secretaryId:app.otherId},
        {expectedRevision:0},{user:'bob'},{engine:'unknown'}]) await post({...select,...change},409);
    await post(select,503,'bob');
    await mkdir(home,{recursive:true});
    await writeFile(join(home,'refuse-model'),'1',{flag:'wx'});
    await post({...select,operationId:'mismatch'},409);
    await unlink(join(home,'refuse-model'));
    expect(await old()).toBe(200);
    expect((await native()).map(c=>c.method)).toEqual(['thread/start']);
    expect(await pi.ask('still-pi','海港进展如何？')).toContain('海港已通过 17 项检查');
    const changed = await post(select);
    expect(changed).toMatchObject({secretaryId,revision:2,selectedIds:[app.targetId]});
    expect(await old()).toBe(401);
    await post(select);
    await post({...select,model:'gpt-fake'},409);
    expect((await native()).map(c=>c.method)).toEqual(['thread/start','thread/start']);
    const fresh = await post({action:'openRoster',operationId:'switch'});
    expect(fresh.committedRevision).toBe(2);
    const codex = await open(app.host,secretaryId,'codex');
    expect(await codex.ask('outside',app.otherId+' 进展如何？')).toContain('无本轮证据');
    expect(await codex.ask('inside','海港进展如何？')).toContain('读到 17 项检查已通过');
    await post({action:'commitRoster',operationId:'remove',expectedRevision:2,selectedIds:[],rosterToken:fresh.rosterToken});
    expect(await codex.ask('removed','海港进展如何？')).toContain('无本轮证据');
    const turns = (await native()).filter(c=>c.method==='turn/start');
    expect(turns.map(t=>JSON.stringify(t).includes('已通过 17 项检查'))).toEqual([false,true,false]);
    expect(turns.every(t=>t.params.model==='gpt-fake-mini')).toBe(true);
    expect(app.reads.filter(id=>id===app.targetId)).toHaveLength(2);
    expect(app.reads).not.toContain(app.otherId);
    expect(app.starts).toEqual([secretaryId]);
    codex.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
},90000);

it('keeps the selected roster when switching engines but expires an unconfirmed choice', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const {namedTask,rosterAnswer} = await import('./fixtures/mishu-roster-add.js');
  const app = await setupRosterPi(root,'alice',rosterAnswer,home);
  const post = authenticated(app.host);
  try {
    const second = await namedTask(root,app.workspaces,'海港');
    const menu = await post({action:'openRoster'});
    const {secretaryId,brainToken} = await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.otherId]});
    const pi = await open(app.host,secretaryId,'pi');
    expect(await pi.ask('pending','加入海港')).toContain('确认加入');
    await post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',expectedRevision:1,
      engine:'codex',provider:'codex',model:'gpt-fake'});
    const codex = await open(app.host,secretaryId,'codex');
    await codex.ask('stale','确认加入 ' + second);
    expect((await post({action:'openRoster'})).selectedIds).toEqual([app.otherId]);
    await codex.ask('current','加入海港');
    await codex.ask('choice','确认加入 ' + second);
    expect(await post({action:'openRoster'})).toMatchObject({selectedIds:[app.otherId,second],watchedIds:[],revision:3});
    const calls = (await readFile(join(home,'mishu-input.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const prompts = calls.filter(c=>c.method==='turn/start').map(c=>c.params.collaborationMode.settings.developer_instructions);
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain('失效');
    expect(prompts[1]).toContain(app.targetId);
    expect(prompts[1]).toContain(second);
    expect(prompts[2]).toContain('已加入');
    expect(prompts[2]).not.toContain(app.targetId);
    expect(JSON.stringify(calls)).not.toMatch(/此处是私有历史|PRIVATE_WORK_PROMPT|PI_COFFEE_MISHU_TOKEN/);
    expect(app.reads.filter(id=>id!==secretaryId)).toEqual([]);
    expect(app.starts).toEqual([secretaryId]);
    codex.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
},90000);

it('offers a queued Web question on restricted Codex and reads its own evidence without native steering', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const app = await setupRosterPi(root,'alice',undefined,home);
  const post = authenticated(app.host);
  try {
    const menu=await post({action:'openRoster'});
    const {secretaryId,brainToken}=await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    await open(app.host,secretaryId,'pi');
    await post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',expectedRevision:1,
      engine:'codex',provider:'codex',model:'gpt-fake'});
    const {send,frames,socket}=await open(app.host,secretaryId,'codex');
    expect(frames.find(f=>f.type==='opened').capabilities).toMatchObject({followUp:true,steer:false,tools:false});
    send({type:'prompt',requestId:'first',text:'run delayed final tracking'});
    await expect.poll(()=>frames.some(f=>f.event?.type==='agent_start'),{timeout:10000}).toBe(true);
    send({type:'prompt',mode:'follow_up',requestId:'web-next',text:'海港进展如何？'});
    await expect.poll(()=>frames.find(f=>f.requestId==='web-next')).toMatchObject({type:'ack',operation:'follow_up'});
    expect(app.reads).not.toContain(app.targetId);
    for (const gate of ['allow-final','allow-terminal']) await writeFile(join(home,gate),'1',{flag:'wx'});
    await expect.poll(()=>frames.filter(f=>f.event?.type==='agent_settled').length,{timeout:15000}).toBe(2);
    expect(JSON.stringify(frames)).toContain('读到 17 项检查已通过');
    expect(app.reads.filter(id=>id===app.targetId)).toHaveLength(1);
    expect(app.starts).not.toContain(app.targetId);
    socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
},70000);

it('closes an already-connected Codex foreground path on a transition to emergency mode', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const app = await setupRosterPi(root,'alice',undefined,home);
  const post = authenticated(app.host);
  try {
    const menu=await post({action:'openRoster'});
    const {secretaryId,brainToken}=await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    await open(app.host,secretaryId,'pi');
    await post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',expectedRevision:1,
      engine:'codex',provider:'codex',model:'gpt-fake'});
    const codex=await open(app.host,secretaryId,'codex');
    app.runtime.mode='emergency';
    expect(await post({action:'capabilities'})).toMatchObject({enabled:false});
    codex.send({type:'prompt',requestId:'disabled',text:'海港进展如何？'});
    await expect.poll(()=>codex.frames.some(frame=>frame.type==='error'||frame.event?.type==='agent_settled'),
      {timeout:15000}).toBe(true);
    expect(app.reads).not.toContain(app.targetId);
    expect(await readFile(join(home,'mishu-input.jsonl'),'utf8')).not.toContain('turn/start');
    codex.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
},90000);

it.each(['before','during'])('carries one intervention across two switches during native work and keeps the next matter separate (watch %s work)', async timing => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const plan = '核对接口文档，保留原参数', received:string[] = [];
  const first = Promise.withResolvers<void>(), retry = Promise.withResolvers<void>();
  const app = await setupRosterPi(root,'alice',async req => {
    if (!JSON.stringify(req.messages).includes('完成海港接口检查')) return '收到。';
    const input = JSON.stringify(req.messages.filter((m:any)=>m.role==='user').at(-1));
    received.push(input);
    if (input.includes('另查报表')) return '报表缺少日期。';
    if (input.includes('「授权执行」')) {
      await retry.promise;
      return '还是等不到服务器响应。';
    }
    await first.promise;
    return '阻塞：连接超时。';
  },home);
  const post = authenticated(app.host);
  const replace = async (engine:string, provider:string, model:string) => {
    const {secretaryId,brainToken,revision} = await post({action:'openRoster'});
    const after = await post({action:'switchBrain',secretaryId,brainToken,operationId:'to-'+engine,
      expectedRevision:revision,engine,provider,model});
    expect(after).toMatchObject({secretaryId,selectedIds:[app.targetId],watchedIds:[app.targetId]});
    return open(app.host,secretaryId,engine);
  };
  try {
    const menu = await post({action:'openRoster'});
    const {secretaryId} = await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    const pi = await open(app.host,secretaryId,'pi');
    const authorize = async (instruction:string) => {
      await pi.ask('watch',instruction);
      await pi.ask('grant','授权解决海港的阻塞「连接超时」');
    };
    if (timing === 'before') await authorize('海港完成「' + plan + '」后告诉我');
    const target = await open(app.host,app.targetId,'pi');
    target.send({type:'prompt',requestId:'work',text:plan});
    await expect.poll(()=>received.length,{timeout:15000}).toBe(1);
    if (timing === 'during') await authorize('海港完成以后给我汇报');
    const codex = await replace('codex','codex','gpt-fake-mini');
    expect(await codex.ask('greeting','早上好')).toContain('Codex gpt-fake-mini');
    first.resolve();
    await expect.poll(()=>received.length,{timeout:15000}).toBe(2);
    expect(received[1]).toContain('「授权执行」');
    expect(received[1]).toContain(plan);
    expect(received[1]).toContain('仅针对「连接超时」');
    expect(received[1]).toContain('不得跳过验收');
    const back = await replace('pi','fixture','fixture-large');
    const prior = back.frames.find(f=>f.type==='history').entries.filter((e:any)=>e.id.startsWith('mishu-report:'));
    expect(prior).toHaveLength(1);
    expect(prior[0].text).toMatch(/连接超时.*一次解阻尝试/u);
    retry.resolve();
    const reports = () => back.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    await expect.poll(reports,{timeout:15000}).toHaveLength(1);
    expect(reports()[0]).toMatch(/服务器响应.*连接超时.*决定.*不再自动重试/u);
    await back.ask('receipt','查询海港派工回执');
    expect(app.requests.at(-1).model).toBe('fixture-large');
    expect(JSON.stringify(app.requests.at(-1))).toContain('原对话这一轮已结束');
    await target.ask('different','另查报表');
    await expect.poll(reports).toHaveLength(2);
    expect(reports()[1]).toContain('报表缺少日期');
    expect(reports()[1]).not.toMatch(/连接超时|授权已用/u);
    expect(received).toHaveLength(3);
    expect(app.starts).not.toContain(app.otherId);
    expect((await post({action:'openRoster'})).watchedIds).toEqual([app.targetId]);
    back.socket.close();
    target.socket.close();
  } finally {first.resolve();retry.resolve();await app.close();await cleanRosterTemp(root);}
},120000);

it.each(['commit','rollback'])('keeps a late reply and the single authorized assignment queued behind it during brain preparation (%s)', async result => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const reply = Promise.withResolvers<void>(), received:string[] = [];
  const app = await setupRosterPi(root,'alice',async req => {
    const input = JSON.stringify(req.messages.at(-1));
    if (input.includes('仅信息通知')) {
      received.push(input);
      await reply.promise;
      return '海港已检查六项，待签字。';
    }
    if (input.includes('「授权执行」')) {
      received.push(input);
      return '已核对清单，等候验收。';
    }
    if (input.includes('等待回信')) return '在等海港的回信。';
    if (input.includes('工作已排队')) return '清单已排队。';
  },home,'收到。');
  const post = authenticated(app.host);
  const release = () => writeFile(join(home,'release-brain'),'1');
  let switching:Promise<any>|undefined;
  try {
    await mkdir(home,{recursive:true});
    await writeFile(join(home,'hold-brain'),'1');
    if (result === 'rollback') await writeFile(join(home,'refuse-model'),'1');
    const menu = await post({action:'openRoster'});
    const {secretaryId,brainToken,revision} = await post({action:'commitRoster',operationId:'select',
      rosterToken:menu.rosterToken,expectedRevision:0,selectedIds:[app.targetId]});
    const pi = await open(app.host,secretaryId,'pi');
    const target = await open(app.host,app.targetId,'pi');
    expect(await pi.ask('investigate','海港进展如何？')).toContain('在等海港的回信');
    await expect.poll(()=>received.length,{timeout:15000}).toBe(1);
    expect(await pi.ask('assign','派工给海港：核对清单')).toContain('清单已排队');
    const queue = () => target.frames.filter(f=>f.type==='queue_state').flatMap(f=>f.items.map((i:any)=>i.status));
    expect(queue()).toContain('pending');
    switching = post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',
      expectedRevision:revision,engine:'codex',provider:'codex',model:'gpt-fake'},result === 'rollback' ? 409 : 200);
    await expect.poll(()=>readFile(join(home,'mishu-input.jsonl'),'utf8').catch(()=>''),{timeout:15000})
      .toContain('thread/start');
    reply.resolve();
    await expect.poll(queue,{timeout:12000}).toContain('sending');
    await release();
    await switching;
    const source = result === 'rollback' ? pi : await open(app.host,secretaryId,'codex');
    const supplements = () => source.frames.flatMap(f=>f.type==='history'?f.entries:f.type==='mishu_report'?[f.entry]:[])
      .filter(e=>e.id.startsWith('mishu-report:')).map(e=>e.text);
    await expect.poll(()=>({supplements:supplements(),received:received.length,failed:queue().includes('failed')}),
      {timeout:8000}).toEqual({supplements:[expect.stringMatching(/海港.*补报.*海港进展如何.*已检查六项/su)],received:2,failed:false});
    expect(received[1]).toContain('「授权执行」');
    expect(received[1]).toContain('核对清单');
    expect(app.starts).not.toContain(app.otherId);
    source.socket.close();
    target.socket.close();
  } finally {
    reply.resolve();
    await release().catch(()=>{});
    await switching?.catch(()=>{});
    await app.close();
    await cleanRosterTemp(root);
  }
},95000);

it('honors separate withdrawals of queued work and intervention after a swap while retaining passive supervision', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const plan = '核对接口文档，保留原参数', received:string[] = [];
  const stop = Promise.withResolvers<void>();
  const app = await setupRosterPi(root,'alice',async req => {
    if (!JSON.stringify(req.messages).includes('完成海港接口检查')) return '收到。';
    received.push(JSON.stringify(req.messages.filter((m:any)=>m.role==='user').at(-1)));
    await stop.promise;
    return '阻塞：连接超时。';
  },home);
  const post = authenticated(app.host);
  try {
    const menu = await post({action:'openRoster'});
    const {secretaryId} = await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    const pi = await open(app.host,secretaryId,'pi');
    await pi.ask('watch','海港完成「' + plan + '」后告诉我');
    await pi.ask('grant','授权解决海港的阻塞「连接超时」');
    const target = await open(app.host,app.targetId,'pi');
    target.send({type:'prompt',requestId:'original',text:plan});
    await expect.poll(()=>received.length,{timeout:15000}).toBe(1);
    await pi.ask('queue','派工给海港：核对清单');
    const queued = () => target.frames.filter(f=>f.type==='queue_state').at(-1)?.items;
    await expect.poll(queued).toMatchObject([{text:expect.stringContaining('核对清单'),status:'pending'}]);
    const {brainToken,revision} = await post({action:'openRoster'});
    await post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',expectedRevision:revision,
      engine:'codex',provider:'codex',model:'gpt-fake'});
    const codex = await open(app.host,secretaryId,'codex');
    await codex.ask('withdraw-job','撤销给海港的派工');
    await expect.poll(queued).toEqual([]);
    await codex.ask('withdraw-permit','撤销海港的解阻授权');
    const calls = (await readFile(join(home,'mishu-input.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const status = calls.filter(c=>c.method==='turn/start').map(c=>c.params.collaborationMode.settings.developer_instructions);
    expect(status).toEqual([expect.stringContaining('派工已撤销'),expect.stringContaining('已撤销本项解阻授权')]);
    stop.resolve();
    const reports = () => codex.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    await expect.poll(reports,{timeout:15000}).toEqual([expect.stringMatching(/连接超时.*等待您的指令/u)]);
    await target.ask('resumed',plan);
    await expect.poll(reports).toHaveLength(2);
    expect(reports()[1]).toContain('等待您的指令');
    expect(received).toHaveLength(2);
    expect(received.join('')).not.toContain('授权执行');
    expect((await post({action:'openRoster'})).watchedIds).toEqual([app.targetId]);
    codex.socket.close();
    target.socket.close();
  } finally {stop.resolve();await app.close();await cleanRosterTemp(root);}
},100000);

it('drops an old inquiry on removal and isolates a rebound target and an unselected conversation across a switch', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const answer = Promise.withResolvers<void>(), lookups:unknown[] = [];
  const app = await setupRosterPi(root,'alice',async req => {
    if (JSON.stringify(req.messages.at(-1)).includes('仅信息通知')) {
      await answer.promise;
      return '这次旧询问的回信不得送达。';
    }
    return '收到。';
  },home,'收到。');
  const monitor = channel('pi-coffee.mishu.task-memory.lookup');
  const track = (event:unknown) => lookups.push(event);
  monitor.subscribe(track);
  const post = authenticated(app.host);
  try {
    const {id} = await app.workspaces.createChatConversation(undefined,'codex');
    await app.workspaces.setNativeBinding(id,{state:'bound',id:'original-thread'});
    const menu = await post({action:'openRoster'});
    const {secretaryId} = await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId,id]});
    const pi = await open(app.host,secretaryId,'pi');
    await pi.ask('remember','记住'+id+'的验收码是蓝帆-47。');
    expect(JSON.stringify(app.requests.at(-1))).toContain('已保存任务记忆');
    await pi.ask('watch','持续关注海港');
    await pi.ask('other-watch','持续关注 '+id);
    const target = await open(app.host,app.targetId,'pi');
    await pi.ask('read','海港进展如何？');
    const inquiries = () => app.requests.filter(req=>JSON.stringify(req.messages.at(-1)).includes('仅信息通知'));
    await expect.poll(()=>inquiries().length,{timeout:15000}).toBe(1);
    const {brainToken,revision,watchedIds} = await post({action:'openRoster'});
    expect(watchedIds).toEqual([app.targetId,id]);
    await app.workspaces.rebindCodexThread(id,'original-thread','other-thread');
    const changed = await post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',expectedRevision:revision,
      engine:'codex',provider:'codex',model:'gpt-fake-mini'});
    expect(changed).toMatchObject({selectedIds:[app.targetId],watchedIds:[app.targetId]});
    const codex = await open(app.host,secretaryId,'codex');
    const fresh = await post({action:'openRoster'});
    const removed = await post({action:'commitRoster',operationId:'remove',rosterToken:fresh.rosterToken,
      expectedRevision:fresh.revision,selectedIds:[]});
    expect(removed).toMatchObject({selectedIds:[],watchedIds:[]});
    answer.resolve();
    await expect.poll(()=>target.frames.some(f=>f.event?.type==='agent_settled'),{timeout:15000}).toBe(true);
    const before = app.reads.length;
    for (const task of [app.targetId,id,app.otherId]) {
      await codex.ask('read-'+task,task+' 进展如何？');
      await codex.ask('memory-'+task,task+'的验收码是什么？');
      await codex.ask('work-'+task,'派工给'+task+'：核对清单');
    }
    expect(app.reads.slice(before).filter(t=>t!==secretaryId)).toEqual([]);
    expect(lookups).toEqual([]);
    expect(inquiries()).toHaveLength(1);
    expect(app.starts).toEqual([secretaryId,app.targetId]);
    expect(await readFile(join(home,'mishu-input.jsonl'),'utf8')).not.toMatch(/蓝帆-47|旧询问的回信|授权执行|PI_COFFEE_MISHU_TOKEN/u);
    expect(codex.frames.filter(f=>f.type==='mishu_report')).toEqual([]);
    codex.socket.close();
    const reopened = await open(app.host,secretaryId,'codex');
    expect(JSON.stringify(reopened.frames)).not.toContain('旧询问的回信');
    reopened.socket.close();
    target.socket.close();
  } finally {monitor.unsubscribe(track);answer.resolve();await app.close();await cleanRosterTemp(root);}
},110000);

it('keeps an explicit assignment and its durable receipt available to the selected brain only while the target is authorized', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
  const app = await setupRosterPi(root,'alice',undefined,home);
  const post = authenticated(app.host);
  try {
    const menu=await post({action:'openRoster'});
    const saved=await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    const {secretaryId,brainToken}=saved;
    const pi=await open(app.host,secretaryId,'pi');
    await pi.ask('authorized','请派工给海港：核对接口文档。');
    await expect.poll(()=>app.starts.includes(app.targetId),{timeout:15000}).toBe(true);
    await post({action:'switchBrain',secretaryId,brainToken,operationId:'switch',expectedRevision:1,
      engine:'codex',provider:'codex',model:'gpt-fake'});
    const codex = await open(app.host,secretaryId,'codex');
    await codex.ask('receipt','查询海港派工回执');
    const calls=(await readFile(join(home,'mishu-input.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const turns=calls.filter(c=>c.method==='turn/start');
    expect(turns).toHaveLength(1);
    expect(turns[0].params.collaborationMode.settings.developer_instructions).toMatch(/原对话已接收|原对话已开始|原对话这一轮已结束/);
    expect(app.starts.filter(id=>id===app.targetId)).toHaveLength(1);
    expect(app.starts).not.toContain(app.otherId);
    codex.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
},90000);

it('keeps a live watch through the Pi to Codex switch and accepts a direct stop in that same window', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-')), home = join(root,'codex');
  const app = await setupRosterPi(root,'alice', req =>
    JSON.stringify(req.messages).includes('完成海港接口检查') ? '等您指定测试设备' : '收到',home);
  const post = authenticated(app.host);
  try {
    const menu = await post({action:'openRoster'});
    const {secretaryId} = await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
      expectedRevision:0,selectedIds:[app.targetId]});
    const pi = await open(app.host,secretaryId,'pi');
    await pi.ask('watch','持续关注海港');
    const watched = await post({action:'openRoster'});
    expect(watched.watchedIds).toEqual([app.targetId]);
    const after = await post({action:'switchBrain',secretaryId,brainToken:watched.brainToken,
      operationId:'switch',expectedRevision:watched.revision,engine:'codex',provider:'codex',model:'gpt-fake'});
    expect(after.watchedIds).toEqual([app.targetId]);
    const codex = await open(app.host,secretaryId,'codex');
    const target = await open(app.host,app.targetId,'pi');
    await target.ask('continue','继续');
    await expect.poll(() => codex.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text))
      .toEqual([expect.stringMatching(/海港.*等您指定测试设备/u)]);
    await codex.ask('stop','停止监督海港');
    expect((await post({action:'openRoster'})).watchedIds).toEqual([]);
    const calls = (await readFile(join(home,'mishu-input.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const turns = calls.filter(c=>c.method==='turn/start');
    expect(turns).toHaveLength(1);
    expect(turns[0].params.collaborationMode.settings.developer_instructions).toContain('已停止监督');
    expect(JSON.stringify(turns)).not.toContain('等您指定测试设备');
    codex.socket.close(); target.socket.close();
  } finally {await app.close();await cleanRosterTemp(root);}
},90000);

it.runIf(process.env.PI_COFFEE_TEST_MISHU_PROJECTS==='1')('consumes one Rust receipt handoff on the first matching turn without repeating the assignment',async()=>{
 const root=await mkdtemp(join(tmpdir(),'coffee-roster-')),home=join(root,'codex');
 const app=await setupRosterPi(root,'alice',undefined,home),post=authenticated(app.host);
 const lines=async()=> (await readFile(join(home,'mishu-input.jsonl'),'utf8')).trim().split('\n').map(s=>JSON.parse(s)).filter(e=>e.method==='turn/start');
 try{
  const menu=await post({action:'openRoster'});
  const {secretaryId}=await post({action:'commitRoster',operationId:'select',rosterToken:menu.rosterToken,
    expectedRevision:0,selectedIds:[app.targetId]});
  const pi=await open(app.host,secretaryId,'pi');
  const target=app.targetId;
  const goal=await post({action:'submitGoal',operationId:'case-50',expectedRevision:1,text:'交接检查，禁止改动线上设置\n交给海港：核对接口，保留参数且禁止发布'});
  expect(goal.tasks.map((t:any)=>t.id)).toEqual([target]);
  await post({action:'dispatchGoal',operationId:'case-50',expectedRevision:1});
  const current=()=>post({action:'goalStatus',operationId:'case-50'});
  await expect.poll(async()=>(await current()).tasks[0].nativeRunId,{timeout:20000}).toBeTruthy();
  const before=(await current()).tasks[0],roster=await post({action:'openRoster'});
  const changed=await post({action:'switchBrain',secretaryId,expectedRevision:roster.revision,brainToken:roster.brainToken,
    operationId:'transfer',engine:'codex',provider:'codex',model:'gpt-fake-mini'});
  expect(changed.revision).toBe(2);
  pi.socket.close();
  const codex=await open(app.host,secretaryId,'codex');
  await post({action:'openRoster'});
  await codex.ask('foreign',app.otherId+' 进展如何？');
  await codex.ask('first','海港进展如何？');
  await codex.ask('after','海港进展如何？');
  const turns=(await lines()).map(t=>JSON.stringify(t));
  expect(turns.map(s=>s.includes('本轮交接资料'))).toEqual([false,true,false]);
  expect(turns[1]).toContain('保留参数且禁止发布');
  expect(turns[1]).toContain('禁止改动线上设置');
  expect(turns[1]).toContain('没有可核实的工作记录');
  expect((await current()).tasks[0]).toMatchObject({assignment:before.assignment,nativeRunId:before.nativeRunId});
  expect((await current()).tasks[0].handoff).toMatchObject({mode:'lightweight',state:'consumed',requestId:'first'});
  const after=await post({action:'openRoster'});
  await post({action:'switchBrain',secretaryId,expectedRevision:after.revision,brainToken:after.brainToken,
   operationId:'return',engine:'pi',provider:'fixture',model:'fixture-large'});
  codex.socket.close();
  const back=await open(app.host,secretaryId,'pi');
  const offset=app.requests.length;
  await back.ask('back-1','海港进展如何？');
  await back.ask('back-2','海港进展如何？');
  expect(app.requests.slice(offset).map(req=>JSON.stringify(req.messages).includes('本轮交接资料'))).toEqual([true,false]);
  expect((await current()).tasks[0]).toMatchObject({assignment:before.assignment,nativeRunId:before.nativeRunId});
  expect((await current()).tasks[0].handoff).toMatchObject({state:'consumed',requestId:'back-1'});
  expect(app.starts.filter(id=>id===target)).toHaveLength(1);
  back.socket.close();
 }finally{await app.close();await cleanRosterTemp(root);}
},120000);
