import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {WebSocket} from 'ws';
import type {HostServer} from '../src/host/server.js';

async function request(host: HostServer, body: object) {
  const result = await fetch('http://127.0.0.1:' + host.address().port + '/api/mishu', {
    method: 'POST', headers: {authorization: 'Bearer fixture', 'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  expect(result.status, await result.clone().text()).toBe(200);
  return result.json();
}

async function select(host: HostServer, selectedIds: string[]) {
  const {rosterToken, revision} = await request(host, {action: 'openRoster'});
  return request(host, {action: 'commitRoster', rosterToken, expectedRevision: revision, operationId: 'roster-' + revision, selectedIds});
}

async function connect(host: HostServer, id: string) {
  const ws = new WebSocket('ws://127.0.0.1:' + host.address().port + '/host', {headers: {authorization: 'Bearer fixture'}});
  const frames: any[] = [];
  ws.on('message', raw => frames.push(JSON.parse(String(raw))));
  await once(ws, 'open');
  const send = (frame: object) => ws.send(JSON.stringify({v: 1, ...frame}));
  const wait = (matches: (f: any) => boolean, from = 0) => expect.poll(() =>
    frames.find(f => f.type === 'error')?.message ?? frames.slice(from).some(matches), {timeout: 20000}).toBe(true);
  send({type: 'open', sessionId: id, nativeProtocol: 1});
  await wait(f => f.type === 'opened');
  return {frames, close: () => ws.close(), send, wait, prompt: async (requestId: string, text: string, timeZone?: string) => {
    const from = frames.length;
    send({type:'prompt', requestId, text, timeZone});
    await wait(f => f.event?.type === 'agent_settled',from);
  }};
}

it('a direct Pi Chat instruction starts and stops continuous attention independently of membership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const app = await setupRosterPi(root);
  const {host, targetId, otherId, starts} = app;
  const state = async (id: string) => (await request(host, {action:'openRoster'})).candidates.find((t:any) => t.id === id)?.state;
  let source;
  try {
    const {secretaryId,revision} = await select(host, [targetId]);
    source = await connect(host, secretaryId);
    expect(await state(targetId)).toBe(2);
    await source.prompt('on-demand-stop', '停止监督海港');
    expect(await request(host,{action:'openRoster'})).toMatchObject({revision,watchedIds:[],selectedIds:[targetId]});
    const feedback=JSON.stringify(app.requests.at(-1).messages.at(-1));
    expect(feedback).toContain('已停止监督');
    expect(feedback).not.toContain('已开启持续关注');
    await source.prompt('begin', '请帮我持续关注海港，直到我叫停。');
    expect(await state(targetId)).toBe(3);
    expect(await state(otherId)).toBe(1);
    await source.prompt('stop', '停止监督 ' + targetId);
    expect(await state(targetId)).toBe(2);
    expect(starts).toEqual([secretaryId]);
  } finally {
    source?.close();
    await app.close();
    await cleanRosterTemp(root);
  }
}, 70000);

it('a new ordinary stop reaches the live secretary and its reopened history without an extra provider turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const app = await setupRosterPi(root, undefined, req =>
    JSON.stringify(req.messages).includes('完成海港接口检查') ? '预算表已核对，还缺测试机编号。' : '收到。');
  const {host, targetId, requests} = app;
  let source, target;
  try {
    const {secretaryId} = await select(host, [targetId]);
    source = await connect(host, secretaryId);
    await source.prompt('begin', '持续关注海港');
    expect(JSON.stringify(requests[0])).toContain('已开启持续关注');
    target = await connect(host, targetId);
    await target.prompt('work', '请继续核对预算表');

    await source.wait(f => f.type === 'mishu_report' && f.entry.text.includes('还缺测试机编号'));
    const report = source.frames.find(f => f.type === 'mishu_report' && f.entry.text.includes('还缺测试机编号'));
    expect(report.entry.text).toMatch(/海港.*等待.*输入/u);
    expect(source.frames.filter(f => f.type === "mishu_report" && f.entry.text.includes("还缺测试机编号"))).toHaveLength(1);
    source.close();
    source = await connect(host, secretaryId);
    await source.wait(f => f.type === 'history');
    const entries = source.frames.find(f => f.type === 'history').entries;
    expect(entries.filter((e:any) => e.id === report.entry.id)).toEqual([report.entry]);
    expect(requests).toHaveLength(2);
  } finally {
    source?.close(); target?.close();
    await app.close();
    await cleanRosterTemp(root);
  }
}, 70000);

it('sends one authorized intervention for the original plan to Pi and returns the next stop to the user', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const plan = '核对接口文档，保留原参数';
  const app = await setupRosterPi(root, undefined, request => {
    if (!JSON.stringify(request.messages).includes('完成海港接口检查')) return '收到。';
    const latest = request.messages.filter((m:any) => m.role === 'user').at(-1);
    return JSON.stringify(latest).includes('授权执行') ? '接口仍然连不上，等待响应超时。' : '阻塞：连接超时。';
  });
  const {host,targetId,requests} = app;
  let source, target;
  try {
    const {secretaryId} = await select(host,[targetId]);
    source = await connect(host,secretaryId);
    await source.prompt('watch','海港完成「' + plan + '」后告诉我');
    await source.prompt('grant','授权解决海港的阻塞「连接超时」');
    target = await connect(host,targetId);
    await target.prompt('job', plan);
    const reports = () => source.frames.filter(f => f.type === 'mishu_report').map(f => f.entry.text);
    await expect.poll(reports).toContainEqual(expect.stringMatching(/海港.*连接超时/u));
    const messages = () => requests.filter(r => JSON.stringify(r.messages).includes('完成海港接口检查'))
      .map(r => JSON.stringify(r.messages.filter((m:any) => m.role === 'user').at(-1)));
    await expect.poll(messages, {timeout:10000}).toHaveLength(2);
    expect(messages()[1]).toContain('「授权执行」');
    expect(messages()[1]).toContain(plan);
    expect(messages()[1]).toContain('连接超时');
    await expect.poll(reports).toContainEqual(expect.stringMatching(/海港.*响应超时.*决定/u));
    expect(reports()).toHaveLength(2);
    expect((await request(host,{action:'openRoster'})).watchedIds).toEqual([targetId]);
    expect(messages()).toHaveLength(2);
    expect(app.starts).not.toContain(app.otherId);
  } finally {source?.close(); target?.close(); await app.close(); await cleanRosterTemp(root);}
}, 70000);

// A synthetic native transport permits replay, disconnects and precise ordering.
// The application still owns authentication, lifecycle, WS, membership and storage.
async function bench(root: string, objective?: string, loseReceipt = false) {
  const {HostServer} = await import('../src/host/server.js');
  const {Workspaces} = await import('../src/host/workspaces.js');
  const {savedMishuScopes} = await import('../src/host/mishu-recovery.js');
  const workspaces = new Workspaces(join(root, 'projects'));
  if (!await workspaces.lookup('A')) {
    for (const id of ['A','B','C','D']) await workspaces.createChatConversation(id, id === 'B' ? 'codex' : 'pi');
    await workspaces.setNativeBinding('B', {state:'bound',id:'thread-b'});
  }
  let host: HostServer;
  const starts: string[] = [], inputs: string[] = [], answers: string[] = [], reads: string[] = [];
  const listeners = new Map<string,(event: unknown) => void>();
  const emit = (id:string, type:string, rest:object = {}) => listeners.get(id)!({type,...rest});
  const factory: import('../src/host/agent-adapter.js').AgentSessionFactory = {
    list: async () => [], delete: async () => false,
    supportsDispatchCorrelation: async id => id === 'A' || id === 'goal-work',
    readHistory: async id => {
      reads.push(id);
      return {sourceFreshness:'current',sourceGeneration:'one',checkedAt:new Date().toISOString(),
        binding:'pi:' + id + ':fixture', history: {entries:objective && id === 'A' ?
          [{kind:'user',id:'job',text:objective}] : [],leafId:null}};
    },
    create: async ({sessionId:id}) => {
      starts.push(id);
      const {env} = await host.mishuRuntime(undefined,id);
      return {
        getHistory:async () => ({entries:[],leafId:null}),
        getState:async () => ({isStreaming:false,messageCount:1}),
        onEvent:(listener:(event:unknown)=>void) => {listeners.set(id,listener); return () => listeners.delete(id);},
        stop:async () => {},
        goalCapability:async () => id === 'goal-work' ? 'goal' : 'unavailable',
        startGoal:async (goal:import('../src/host/agent-adapter.js').NativeGoal) => {
          await goal.authorize();
          inputs.push(id + ':' + goal.objective);
          emit(id,'agent_start');
          return {nativeRunId:'native-run'};
        },
        prompt:async (text:string) => {
          inputs.push(id + ':' + text);
          if (loseReceipt && id === 'B' && text.includes('「授权执行」')) throw Error('synthetic lost receipt');
          emit(id, 'agent_start');
          if (env.PI_COFFEE_MISHU_TOKEN && text.startsWith('派工给')) {
            const response = await fetch(env.PI_COFFEE_MISHU_URL,{method:'POST',
              headers:{authorization:'Bearer '+env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
              body:JSON.stringify({action:'assignment',schemaVersion:1,question:text})});
            expect(response.status).toBe(200);
          }
          if (env.PI_COFFEE_MISHU_TOKEN) emit(id,'agent_settled');
        },
        respondUi:async () => {answers.push(id);},
      } as unknown as import('../src/host/agent-adapter.js').AgentSession;
    },
  };
  host = new HostServer({token:'fixture',port:0,workspaces,factory,mishuEnabled:true,
    savedMishuScopes: () => savedMishuScopes(root,workspaces.root,'roster')});
  await host.start();
  return {host,workspaces,starts,inputs,answers,emit,reads};
}

it.each(['matching','different'])('respects the GoalPlus operation receipt when granting mid-run (%s operation)',async mode=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const id='goal-work', cwd=join(root,'projects','checkouts',id), storage=join(root,'projects','.coffee');
  await mkdir(storage,{recursive:true});
  await mkdir(cwd,{recursive:true});
  await writeFile(join(storage,'state.json'),JSON.stringify({version:2,projects:[{id:'work',name:'Work',branch:'main',path:''}],
    conversations:[{id,cwd,engine:'pi',workspaceKind:'project',projectId:'work',branch:'fixture',
      archived:false,creationState:'ready',createdAt:new Date().toISOString()}]}),{flag:'wx'});
  const app=await bench(root);
  const plan='核对接口文档，保留原参数';
  let source, target;
  try {
    const {secretaryId}=await select(app.host,[id]);
    source=await connect(app.host,secretaryId);
    target=await connect(app.host,id);
    await source.prompt('assign','派工给 '+id+'：'+plan+'，做到完成再通知我。');
    await target.wait(f=>f.event?.type==='agent_start' && f.requestId?.startsWith('mishu-dispatch-r1-'));
    const operation=target.frames.find(f=>f.event?.type==='agent_start').requestId;
    const snapshot={status:'active',goalId:'native-goal',runId:'native-run',revision:1,objective:plan,
      constraints:[],criteria:[{id:mode==='matching'?operation:'another-assignment'}]};
    app.emit(id,'tool_execution_start',{toolName:'goalplus_read',toolCallId:'check',args:{}});
    app.emit(id,'tool_execution_end',{toolName:'goalplus_read',toolCallId:'check',isError:false,
      result:{content:[{type:'text',text:JSON.stringify(snapshot)}]}});
    await source.prompt('allow','授权解决 '+id+' 的阻塞「连接超时」');
    app.emit(id,'message_completed',{id:'stop',text:'阻塞：连接超时。'});
    app.emit(id,'agent_settled');
    await source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('连接超时'));
    const report=source.frames.find(f=>f.type==='mishu_report' && f.entry.text.includes('连接超时')).entry.text;
    const received=()=>app.inputs.filter(t=>t.startsWith(id+':'));
    if (mode==='different') {
      expect(report).toContain('未介入');
      expect(received()).toEqual([id+':'+plan]);
    } else {
      expect(report).toContain('已登记一次解阻尝试');
      await expect.poll(received,{timeout:5000}).toHaveLength(2);
      expect(received()[1]).toContain('原计划：'+plan);
    }
  } finally {source?.close();target?.close();await app.host.close();await cleanRosterTemp(root);}
},35000);

it('honors a permit for work already running when the completion watch starts, once', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const plan = '核对接口文档，保留原参数';
  const app = await bench(root,plan);
  let source, target;
  try {
    const {secretaryId} = await select(app.host,['A']);
    source = await connect(app.host,secretaryId);
    target = await connect(app.host,'A');
    target.send({type:'prompt',requestId:'job',text:plan});
    await target.wait(f => f.event?.type === 'agent_start');
    await source.prompt('current','A 完成以后给我汇报');
    await source.prompt('allow','授权解决 A 的阻塞「连接超时」');
    const work = () => app.inputs.filter(t => t.startsWith('A:'));
    const stop = (id:string) => {
      app.emit('A','message_completed',{id,text:'阻塞：连接超时。'});
      app.emit('A','agent_settled');
    };
    expect(work()).toEqual(['A:' + plan]);
    stop('first');
    await source.wait(f => f.type === 'mishu_report' && f.entry.text.includes('连接超时'));
    await expect.poll(work,{timeout:5000}).toHaveLength(2);
    expect(work()[1]).toContain('「授权执行」');
    expect(work()[1]).toContain(plan);
    await target.wait(f => f.event?.type === 'agent_start' && f.requestId?.startsWith('mishu-dispatch-r1-'));
    stop('second');
    await source.wait(f => f.type === 'mishu_report' && /连接超时.*决定.*不再自动重试/u.test(f.entry.text));
    expect(work()).toHaveLength(2);
    expect(source.frames.filter(f => f.type === 'mishu_report')).toHaveLength(2);
  } finally {source?.close();target?.close();await app.host.close();await cleanRosterTemp(root);}
},70000);

it.each(['other plan','notification','removed and reselected'])('rejects a late watch relying on history alone (%s)', async reason => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const plan = '核对接口文档，保留原参数';
  const app = await bench(root,plan);
  let source, target;
  try {
    const {secretaryId} = await select(app.host,['A']);
    source = await connect(app.host,secretaryId);
    target = await connect(app.host,'A');
    const text = reason === 'other plan' ? '核对另一项工作' : plan;
    target.send({type:'prompt',requestId:reason === 'notification' ? 'notification-job' : 'job',text});
    await target.wait(f => f.event?.type === 'agent_start');
    if (reason === 'removed and reselected') {
      await select(app.host,[]);
      await select(app.host,['A']);
    }
    await source.prompt('current','A 完成以后给我汇报');
    await source.prompt('allow','授权解决 A 的阻塞「连接超时」');
    app.emit('A','message_completed',{id:'stop',text:'阻塞：连接超时。'});
    app.emit('A','agent_settled');
    await source.wait(f => f.type === 'mishu_report' && /连接超时.*未介入/u.test(f.entry.text));
    expect(app.inputs.filter(t => t.startsWith('A:'))).toEqual(['A:' + text]);
  } finally {source?.close();target?.close();await app.host.close();await cleanRosterTemp(root);}
},70000);

it('takes a late grant on a verified Codex stop once and preserves the decision across replay and restart', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let app = await bench(root);
  const plan = '复核交付清单，保留签字要求';
  const sockets: Awaited<ReturnType<typeof connect>>[] = [];
  const open = async (id:string) => {
    const socket = await connect(app.host,id);
    sockets.push(socket);
    return socket;
  };
  const close = async () => {for (const socket of sockets.splice(0)) socket.close(); await app.host.close();};
  const work = () => app.inputs.filter(t => t.startsWith('B:'));
  const end = (id:string,text:string) => {
    app.emit('B','message_completed',{id,text});
    app.emit('B','run_completed',{status:'completed'});
    app.emit('B','run_completed',{status:'completed'});
  };
  try {
    const {secretaryId} = await select(app.host,['B']);
    let source = await open(secretaryId), target = await open('B');
    await source.prompt('watch','B 完成「' + plan + '」后告诉我');
    target.send({type:'prompt',requestId:'job',text:plan});
    await target.wait(f => f.event?.type === 'agent_start');
    end('first','阻塞：签字页丢失。');
    await source.wait(f => f.type === 'mishu_report' && /签字页丢失.*等待/u.test(f.entry.text));
    expect(work()).toEqual(['B:' + plan]);
    await source.prompt('allow','授权解决 B 的阻塞「签字页丢失」');
    await expect.poll(work,{timeout:5000}).toHaveLength(2);
    expect(work()[1]).toContain(plan);
    expect(work()[1]).toContain('签字页丢失');
    await target.wait(f => f.event?.type === 'agent_start' && f.requestId?.startsWith('mishu-dispatch-r1-'));
    end('second','仍然找不到有签名的那一页。');
    await source.wait(f => f.type === 'mishu_report' && /有签名.*决定/u.test(f.entry.text));
    expect(work()).toHaveLength(2);
    await close();
    app = await bench(root);
    source = await open(secretaryId);
    await source.wait(f => f.type === 'history');
    const prior = source.frames.find(f => f.type === 'history').entries.filter((e:any) => e.id.startsWith('mishu-report:'));
    expect(prior).toHaveLength(2);
    expect(prior[1].text).toMatch(/有签名.*决定/u);
    expect(app.starts).toEqual([secretaryId]);
    target = await open('B');
    target.send({type:'prompt',requestId:'resume',text:plan});
    await target.wait(f => f.event?.type === 'agent_start');
    end('third','阻塞：签字页丢失。');
    await source.wait(f => f.type === 'mishu_report' && /签字页丢失.*决定/u.test(f.entry.text));
    expect(source.frames.filter(f => f.type === 'mishu_report')).toHaveLength(1);
    expect(work()).toEqual(['B:' + plan]);
    expect((await request(app.host,{action:'openRoster'})).watchedIds).toEqual(['B']);
  } finally {await close();await cleanRosterTemp(root);}
},70000);

it('keeps wrong plans, other blockers, withdrawals, native approvals and unselected targets out of intervention', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await bench(root);
  const plan = '按保留项清单验收';
  const grant = '授权解决 B 的阻塞「签字页丢失」';
  let source, target, outside;
  try {
    const {secretaryId} = await select(app.host,['B']);
    source = await connect(app.host,secretaryId);
    await source.prompt('watch','B 完成「' + plan + '」后告诉我');
    await source.prompt('allow',grant);
    await source.prompt('other','授权解决 C 的阻塞「签字页丢失」');
    target = await connect(app.host,'B');
    outside = await connect(app.host,'C');
    const delivered = () => app.inputs.filter(t => !t.startsWith(secretaryId + ':'));
    const reports = () => source.frames.filter(f => f.type === 'mishu_report').map(f => f.entry.text);
    const start = async (requestId:string,text:string) => {
      target.send({type:'prompt',requestId,text});
      await target.wait(f => f.event?.type === 'agent_start' && f.requestId === requestId);
    };
    const end = async (n:number,text:string) => {
      app.emit('B','message_completed',{id:'stop-' + n,text});
      app.emit('B','run_completed',{status:'completed'});
      await expect.poll(reports).toHaveLength(n);
    };
    outside.send({type:'prompt',requestId:'other-job',text:plan});
    await outside.wait(f => f.event?.type === 'agent_start');
    app.emit('C','message_completed',{id:'outside',text:'阻塞：签字页丢失。'});
    app.emit('C','run_completed',{status:'completed'});
    await start('different','另一事项');
    await end(1,'阻塞：签字页丢失。');
    await start('different-failure',plan);
    await end(2,'阻塞：网络中断。');
    await start('approval',plan);
    app.emit('B','native_request',{id:'approval',method:'confirm',title:'签字页丢失'});
    await expect.poll(reports).toHaveLength(3);
    expect(reports()[2]).toMatch(/原对话.*签字页丢失/u);
    expect(app.answers).toEqual([]);
    await source.prompt('revoke','撤销 B 的解阻授权');
    target.send({type:'ui_response',id:'approval',confirmed:true});
    await target.wait(f => f.operation === 'ui_response');
    await end(4,'阻塞：签字页丢失。');
    expect(reports()[3]).toContain('等待您的指令');
    await source.prompt('notification-injected',grant);
    await start('after',plan);
    await end(5,'阻塞：签字页丢失。');
    expect(reports()[4]).toContain('等待您的指令');
    expect(delivered()).toEqual(['C:' + plan,'B:另一事项','B:' + plan,'B:' + plan,'B:' + plan]);
    expect(app.answers).toEqual(['B']);
    expect((await request(app.host,{action:'openRoster'})).watchedIds).toEqual(['B']);
  } finally {source?.close();target?.close();outside?.close();await app.host.close();await cleanRosterTemp(root);}
},70000);

it('does not spend an intervention on a failed run even if the partial reply matches the grant',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await bench(root);
  const plan = '保留原始签名，检查清单';
  let source, target;
  try {
    const {secretaryId} = await select(app.host,['B']);
    source = await connect(app.host,secretaryId);
    await source.prompt('watch','B 完成「' + plan + '」后告诉我');
    await source.prompt('allow','授权解决 B 的阻塞「签名缺失」');
    target = await connect(app.host,'B');
    const work = () => app.inputs.filter(text=>text.startsWith('B:'));
    const reports = () => source.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    const start = async (requestId:string)=>{
      target.send({type:'prompt',requestId,text:plan});
      await target.wait(f=>f.event?.type==='agent_start' && f.requestId===requestId);
      app.emit('B','message_completed',{id:requestId,text:'阻塞：签名缺失。'});
    };
    await start('first');
    const failed = {status:'failed',error:{message:'ETIMEDOUT: PRIVATE_REQUEST'}};
    app.emit('B','run_completed',failed);
    app.emit('B','run_completed',failed);
    await expect.poll(reports).toHaveLength(1);
    expect(reports()[0]).toMatch(/失败.*超时.*继续监督/u);
    expect(reports()[0]).not.toMatch(/签名缺失|PRIVATE|已登记/u);
    expect(work()).toEqual(['B:'+plan]);
    await start('resumed');
    app.emit('B','run_completed',{status:'completed'});
    await expect.poll(work,{timeout:5000}).toHaveLength(3);
    expect(work()[1]).toBe('B:'+plan);
    expect(work()[2]).toContain('「授权执行」');
    expect(reports()[1]).toContain('已登记一次解阻尝试');
  } finally {source?.close();target?.close();await app.host.close();await cleanRosterTemp(root);}
},35000);

it('preserves an uncertain intervention after a lost receipt and never automatically resends it', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await bench(root,undefined,true);
  const plan = '保留原始签名，检查清单';
  let source, target;
  try {
    const {secretaryId} = await select(app.host,['B']);
    source = await connect(app.host,secretaryId);
    await source.prompt('watch','B 完成「' + plan + '」后告诉我');
    await source.prompt('allow','授权解决 B 的阻塞「签名缺失」');
    target = await connect(app.host,'B');
    const reports = () => source.frames.filter(f => f.type === 'mishu_report').map(f => f.entry.text);
    const attempts = () => app.inputs.filter(t => t.startsWith('B:「授权执行」'));
    const stop = async (requestId:string) => {
      target.send({type:'prompt',requestId,text:plan});
      await target.wait(f => f.event?.type === 'agent_start' && f.requestId === requestId);
      app.emit('B','message_completed',{id:requestId,text:'阻塞：签名缺失。'});
      app.emit('B','run_completed',{status:'completed'});
    };
    await stop('first');
    await expect.poll(attempts).toHaveLength(1);
    await expect.poll(reports,{timeout:5000}).toContainEqual(expect.stringMatching(/B.*未能确认.*解阻.*回执.*决定/u));
    await stop('new-run');
    await expect.poll(reports).toContainEqual(expect.stringMatching(/签名缺失.*不再自动重试/u));
    expect(attempts()).toHaveLength(1);
    expect(reports().filter(text => text.includes('等待文字输入'))).toHaveLength(2);
  } finally {source?.close();target?.close();await app.host.close();await cleanRosterTemp(root);}
},70000);

it('keeps a monthly watch only through its original deadline across idle time and restarts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  vi.setSystemTime(new Date('2028-01-31T19:00:00.000Z'));
  let app = await bench(root);
  const row = async () => (await request(app.host, {action:'openRoster'})).candidates.find((t:any) => t.id === 'A');
  const before = {state:3, watchUntil:Date.parse('2028-02-29T19:00:00.000Z'), timeZone:'America/Los_Angeles'};
  let source, target;
  try {
    const {secretaryId} = await select(app.host,['A']);
    source = await connect(app.host,secretaryId);
    await source.prompt('month','持续关注 A 一个月', before.timeZone);
    expect(await row()).toMatchObject(before);
    source.close();
    await app.host.close();
    vi.setSystemTime(before.watchUntil - 60000);
    app = await bench(root);
    expect(await row()).toMatchObject(before);
    expect(app.starts).toEqual([]);
    source = await connect(app.host,secretaryId);
    target = await connect(app.host,'A');
    target.send({type:'prompt',requestId:'before',text:'原任务'});
    await target.wait(f => f.event?.type === 'agent_start');
    app.emit('A','message_completed',{id:'before',text:'缺少用户名'});
    app.emit('A','run_completed',{status:'completed'});
    await source.wait(f => f.type === 'mishu_report' && f.entry.text.includes('缺少用户名'));
    expect(app.inputs).toEqual(['A:原任务']);
    source.close(); target.close();
    await app.host.close();
    vi.setSystemTime(before.watchUntil);
    app = await bench(root);
    expect(await row()).toMatchObject({state:2});
    expect(app.starts).toEqual([]);
    expect(app.reads).toEqual([]);
    expect(app.inputs).toEqual([]);
  } finally {
    source?.close(); target?.close(); await app.host.close();
    vi.useRealTimers(); await cleanRosterTemp(root);
  }
}, 70000);

it('reports unverified stops, then closes just the matching work after native proof and preserves the last report', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const objective = '生成 report.md';
  let app = await bench(root,objective);
  const state = async () => (await request(app.host,{action:'openRoster'})).candidates.find((t:any)=>t.id === 'A').state;
  let source, target;
  try {
    const {secretaryId} = await select(app.host,['A']);
    source = await connect(app.host,secretaryId);
    target = await connect(app.host,'A');
    target.send({type:'prompt',requestId:'job',text:objective});
    await target.wait(f => f.event?.type === 'agent_start');
    await source.prompt('current','A 完成以后给我汇报');
    expect(await state()).toBe(3);
    await source.prompt('second','A 完成「生成 budget.md」后告诉我');
    const frames = source.frames;
    const reports = () => frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    const end = (id:string,text:string) => {
      app.emit('A','message_completed',{id,text});
      app.emit('A','agent_settled');
      app.emit('A','agent_settled');
    };
    end('claim','工作已完成，等待进一步指示。');
    await expect.poll(reports).toEqual([expect.stringMatching(/工作已完成.*缺少.*证据.*继续监督/u)]);
    expect(await state()).toBe(3);
    const write = (id:string,path:string,isError:boolean) => {
      app.emit('A','run_started',{runId:id});
      app.emit('A','tool_execution_start',{toolCallId:id,toolName:'write',args:{path,content:'PRIVATE BODY'}});
      app.emit('A','tool_execution_end',{toolCallId:id,toolName:'write',isError,result:{content:[{type:'text',text:'tool reply'}]}});
    };
    write('bad','report.md',true);
    end('error','权限不足，无法写入。');
    await expect.poll(reports).toHaveLength(2);
    expect(reports()[1]).toMatch(/权限不足.*继续监督/u);
    write('first','report.md',false);
    end('ok','文件已交付。');
    await expect.poll(reports).toHaveLength(3);
    expect(reports()[2]).toMatch(/已完成.*report\.md/u);
    expect(await state()).toBe(3);
    write('last','budget.md',false);
    end('final','预算表已交付。');
    await expect.poll(state).toBe(2);
    await expect.poll(reports).toHaveLength(4);
    expect(reports()[3]).toMatch(/已完成.*budget\.md/u);
    expect(JSON.stringify(reports())).not.toContain('PRIVATE BODY');
    app.emit('A','run_started',{runId:'later'});
    end('later','不应汇报');
    expect(app.inputs.filter(input=>!input.startsWith(secretaryId))).toEqual(['A:'+objective]);
    expect(app.answers).toEqual([]);
    source.close(); target.close();
    await app.host.close();
    app = await bench(root,objective);
    expect(await state()).toBe(2);
    expect(app.starts).toEqual([]);
    expect(app.reads).toEqual([]);
    source = await connect(app.host,secretaryId);
    await source.wait(f=>f.type==='history');
    const entries = source.frames.find(f=>f.type==='history').entries;
    expect(entries.filter((e:any)=>e.id.startsWith('mishu-report:')).map((e:any)=>e.text)).toEqual(reports());
  } finally {source?.close(); target?.close(); await app.host.close(); await cleanRosterTemp(root);}
}, 70000);

it('checks native goal audits and commands, ignores model claims, wrong runs and removed members', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await bench(root);
  const {host,emit} = app;
  const watched = async () => (await request(host,{action:'openRoster'})).watchedIds;
  const sockets: Awaited<ReturnType<typeof connect>>[] = [];
  try {
    const {secretaryId} = await select(host,['A','B','C']);
    const source = await connect(host,secretaryId);
    sockets.push(source);
    await source.prompt('audit','A 完成「核对接口文档」后告诉我');
    await source.prompt('command','B 完成「运行 npm test」后告诉我');
    await source.prompt('removed','C 完成「运行 npm test」后告诉我');
    await select(host,['A','B']);
    expect((await watched()).sort()).toEqual(['A','B']);
    for (const id of ['A','B','C','D']) sockets.push(await connect(host,id));
    const reports = () => source.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    const tool = (id:string,toolCallId:string,toolName:string,args:object,result:object) => {
      emit(id,'tool_execution_start',{toolCallId,toolName,args});
      emit(id,'tool_execution_end',{toolCallId,toolName,isError:false,
        result:{content:[{type:'text',text:JSON.stringify(result)}]}});
    };
    const audit = (runId:string,proposed:string) => {
      emit('A','run_started',{runId});
      tool('A',runId+'-read','goalplus_read',{},{
        goalId:'objective-1',revision:1,runId,status:'active',objective:'核对接口文档',
        criteria:[{id:'c1',requirement:'核对',verification:'对照原文'}],constraints:[]});
      tool('A',runId+'-proposal','goalplus_complete',{goalId:'objective-1',revision:1,runId},
        {status:'completionProposed',runId:proposed});
      emit('A','extension_ui_request',{method:'setWidget',widgetKey:'pi-goalplus',
        widgetLines:['Goal [Complete] · 1/1 verified · 核对接口文档']});
      emit('A','message_completed',{id:runId,text:'已核对'});
      emit('A','agent_settled');
    };
    audit('mismatch','old-run');
    await expect.poll(reports).toHaveLength(1);
    expect(reports()[0]).toContain('继续监督');
    audit('verified','verified');
    await expect.poll(watched).toEqual(['B']);
    expect(reports()[1]).toMatch(/已完成.*核对接口文档/u);
    emit('B','run_started',{runId:'false'});
    emit('B','goal_updated',{goal:{objective:'运行 npm test',status:'complete'}});
    emit('B','message_completed',{id:'false',text:'根据我的判断已完成'});
    emit('B','agent_settled');
    await expect.poll(reports).toHaveLength(3);
    expect(reports()[2]).toContain('继续监督');
    for (const id of ['C','D','B']) {
      emit(id,'run_started',{runId:'actual'});
      emit(id,'goal_updated',{goal:{objective:'运行 npm test',status:'active'}});
      tool(id,'shell','bash',{command:'npm test'},{output:'passed'});
      emit(id,'message_completed',{id:'actual',text:'已完成'});
      emit(id,'agent_settled');
      emit(id,'goal_updated',{goal:{objective:'运行 npm test',status:'complete'}});
    }
    await expect.poll(watched).toEqual([]);
    expect(reports()).toHaveLength(4);
    expect(reports()[3]).toMatch(/B.*已完成.*npm test/u);
    expect(app.inputs.every(input=>input.startsWith(secretaryId+':'))).toBe(true);
    expect(app.answers).toEqual([]);
  } finally {for (const socket of sockets) socket.close(); await host.close(); await cleanRosterTemp(root);}
}, 70000);

it('watches an already running Pi and Codex independently across approvals, reconnect, restart, stop and removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  let app = await bench(root);
  const sockets: Awaited<ReturnType<typeof connect>>[] = [];
  const open = async (id:string) => {const socket = await connect(app.host,id); sockets.push(socket); return socket;};
  const history = async (id:string) => {
    const socket = await open(id);
    await socket.wait(f => f.type === 'history');
    const entries = socket.frames.find(f => f.type === 'history').entries;
    socket.close();
    return entries.filter((e:any) => e.id.startsWith('mishu-report:')).map((e:any) => e.text);
  };
  const close = async () => {for(const socket of sockets.splice(0)) socket.close(); await app.host.close();};
  try {
    const {secretaryId} = await select(app.host,['A','B','C']);
    const source = await open(secretaryId);
    for (const id of ['A','B','C','D']) {
      const socket = await open(id);
      socket.send({type:'prompt',requestId:'user-' + id,text:'原任务'});
      await socket.wait(f => f.event?.type === 'agent_start');
    }
    const {emit} = app;
    emit('B','native_request',{id:'q',method:'confirm',title:'批准读取文档？'});
    await source.prompt('watch-a','持续关注 A');
    await source.prompt('watch-b','持续关注 B');
    await expect.poll(() => history(secretaryId)).toEqual([expect.stringMatching(/B.*codex.*原对话.*批准读取文档/u)]);
    emit('B','native_request',{id:'q',method:'confirm',title:'换了措辞'});
    const b = await open('B');
    await b.wait(f => f.event?.id === 'q');
    for (const id of ['C','D']) {
      emit(id,'message_completed',{id:'silent',text:'名单外或按需'});
      emit(id,'run_completed',{status:'completed'});
    }
    emit('A','tool_execution_start',{toolCallId:'tool'});
    emit('A','message_end',{message:{role:'assistant',content:[{type:'text',text:'工具尚未完成'}]}});
    emit('A','agent_end');
    expect(await history(secretaryId)).toHaveLength(1);
    expect(app.answers).toEqual([]);
    b.send({type:'ui_response',id:'q',confirmed:true});
    await b.wait(f => f.operation === 'ui_response');
    emit('B','message_completed',{id:'reply-b',text:'文档已核对，请指定下一步'});
    emit('B','run_completed',{status:'completed'});
    emit('B','run_completed',{status:'completed'});
    emit('A','tool_execution_end',{toolCallId:'tool'});
    emit('A','message_end',{id:'reply-a',message:{role:'assistant',content:[{type:'text',text:'需要设备编号'}]}});
    emit('A','agent_settled');
    await expect.poll(() => history(secretaryId)).toHaveLength(3);
    expect(await history(secretaryId)).toEqual(expect.arrayContaining([
      expect.stringMatching(/A.*需要设备编号/u),expect.stringMatching(/B.*指定下一步/u)]));
    expect(app.answers).toEqual(['B']);
    expect(app.inputs.filter(input => !input.startsWith(secretaryId))).toEqual(['A:原任务','B:原任务','C:原任务','D:原任务']);
    await close();
    app = await bench(root);
    await expect.poll(() => app.reads.includes('A')).toBe(true);
    expect(app.starts).toEqual([]);
    expect(await history(secretaryId)).toHaveLength(3);
    const second = await open(secretaryId);
    const a = await open('A');
    a.send({type:'prompt',requestId:'resume',text:'继续'});
    await a.wait(f => f.event?.type === 'agent_start');
    app.emit('A','message_completed',{id:'next-a',text:'需要设备编号'});
    app.emit('A','run_completed',{status:'completed'});
    await expect.poll(() => history(secretaryId)).toHaveLength(4);
    await second.prompt('stop-a','停止监督 A');
    expect((await select(app.host,['A','C'])).watchedIds).toEqual([]);
    await open('B');
    for (const id of ['A','B']) {
      app.emit(id,'run_started',{runId:'new'});
      app.emit(id,'native_request',{id:'new-q',method:'input',title:'不应再报告'});
    }
    await close();
    app = await bench(root);
    expect(await history(secretaryId)).toHaveLength(4);
    const after = await select(app.host,['A','B','C']);
    expect(after.candidates.find((c:any) => c.id === 'B').state).toBe(2);
  } finally {await close(); await cleanRosterTemp(root);}
}, 70000);
