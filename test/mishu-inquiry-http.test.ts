import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket} from 'ws';
import {expect, it, vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import type {HistoryEntry} from '../src/shared/protocol.js';
import {pair, phone, post as wechatRequest} from './fixtures/mishu-wechat.js';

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

it('reads the latest conversation and work before exactly one tool-free Pi inquiry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const app = await setupRosterPi(root, undefined, request => {
    const latest = JSON.stringify(request.messages.at(-1));
    if (latest.includes('仅信息通知')) return '已完成 8 项，待复核。';
    if (latest.includes('等待回信')) return '海港正在等待回信。';
  }, undefined, '收到。');
  const {host, targetId, otherId, requests, starts, trace} = app;
  let secretary: Awaited<ReturnType<typeof openSession>> | undefined;
  try {
    const {secretaryId} = await select(host, [targetId]);
    secretary = await openSession(host, secretaryId);
    // Distinguish the two native senders independently of any prompt wording.
    secretary.send({type:'set_model', requestId:'change', provider:'fixture', id:'fixture-large'});
    await secretary.wait(f => f.type === 'ack' && f.operation === 'set_model');
    expect(trace).not.toContain('work:' + targetId);
    const input = {type:'prompt', requestId:'survey-one', text:'海港进展如何？'};
    secretary.send(input);
    await secretary.wait(f => f.event?.type === 'agent_settled');
    expect(starts).toEqual([secretaryId, targetId]);
    const start = trace.indexOf('start:' + targetId);
    expect(trace.slice(0, start)).toContain('history:' + targetId);
    expect(trace.slice(0, start)).toContain('work:' + targetId);
    await secretary.wait(f => f.type === 'mishu_report' && f.entry.text.includes('已完成 8 项，待复核。'));
    expect(requests.map(r => r.model).sort()).toEqual(['fixture', 'fixture-large']);
    const target = requests.find(r => r.model === 'fixture');
    expect(JSON.stringify(target.messages.at(-1))).toContain('「仅信息通知」');
    expect(JSON.stringify(target.messages)).toContain('完成海港接口检查');
    expect(JSON.stringify(target.messages)).not.toMatch(/授权执行|你是 MISHU|PI_COFFEE_MISHU_TOKEN/u);
    expect(target.tools ?? []).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain(otherId);
    expect(JSON.stringify(secretary.frames)).toContain('海港正在等待回信。');
    secretary.send(input);
    await expect.poll(() => secretary!.frames.some(f => f.type === 'error' && f.requestId === input.requestId)).toBe(true);
    expect(requests.map(r => r.model).sort()).toEqual(['fixture', 'fixture-large']);
  } finally {
    secretary?.socket.close();
    await app.close();
    await cleanRosterTemp(root);
  }
}, 70000);

// Synthetic engine boundary. Real command acceptance, owner capability, WS,
// Host queue, roster editor and receipts remain in the exercised path.
async function controlled(root:string, answers=new Map<string,Promise<string>>(), loseAck=false,
  transcript:HistoryEntry[]=[]) {
  const {Workspaces}=await import('../src/host/workspaces.js');
  const workspaces=new Workspaces(join(root,'projects'));
  if (!await workspaces.lookup('A')) {
    for (const id of ['A','B','C']) await workspaces.createChatConversation(id);
  }
  let host:HostServer;
  const actions:string[]=[], inbox:{id:string; text:string; runId:string}[]=[], results:any[]=[];
  const names=new Map<string,string>();
  const record={action:'progress',reply:'',work:'',truncated:false,current:true,continued:false,holdForeground:false,holdAbortEvent:false};
  const listeners=new Map<string,(event:unknown)=>void>();
  const emit=(id:string,type:string,extra:object={})=>listeners.get(id)!({type,...extra});
  const factory:import('../src/host/agent-adapter.js').AgentSessionFactory={
    list:async()=>[...names].map(([id,name])=>({id,name,preview:'',messageCount:2,
      createdAt:'2026-12-24',updatedAt:'2026-12-24'})), delete:async()=>false,
    supportsReadOnlyInquiry:async id=>id==='A',
    supportsDispatchCorrelation:async()=>true,
    readHistory:async id=>{
      actions.push('history:'+id);
      return {binding:'pi:'+id+':fixture', checkedAt:new Date().toISOString(),
        sourceGeneration:'1',sourceFreshness:record.current?'current':'unknown',
        history:{leafId:record.continued?'q2':record.reply?'a':'q',
          entries:[{kind:'user',id:'q',text:'准备评审材料'},
            ...(record.reply?[{kind:'assistant' as const,id:'a',text:record.reply}]:[]),
            ...(record.continued?[{kind:'user' as const,id:'q2',text:'继续核对下一批'}]:[])]}};
    },
    readRunEvidence:async (id,runId)=>{
      actions.push(runId?'audit:'+runId:'work:'+id);
      if (!runId && record.work) return {supported:true,freshness:'current',state:'reply-available',
        binding:'pi:'+id+':fixture',entries:[{id:'review',revision:'one',text:record.work,truncated:record.truncated}]};
      if (runId && answers.has(runId)) {
        const text=await answers.get(runId)!;
        return {supported:true,freshness:'current',state:'reply-available',runId,
          binding:'pi:'+id+':fixture',entries:[{id:'message-'+runId,revision:'one',text}]};
      }
      return {supported:true,freshness:'unknown',state:'uncertain',runId};
    },
    create:async ({sessionId:id})=>{
      const {env}=await host.mishuRuntime(undefined,id);
      return {
        getHistory:async()=>env.PI_COFFEE_MISHU_TOKEN
          ? {entries:transcript.slice(),leafId:transcript.at(-1)?.id??null} : {entries:[],leafId:null},
        getState:async()=>({isStreaming:false,messageCount:0}),
        onEvent:(listener:(event:unknown)=>void)=>{listeners.set(id,listener);return ()=>listeners.delete(id);},
        stop:async()=>{},
        abort:async()=>{if (!record.holdAbortEvent) emit(id,'agent_settled',{aborted:true});},
        respondUi:async()=>{actions.push('approval:'+id); emit(id,'agent_settled');},
        prompt:async(text:string,_images:unknown,correlation?:{runId:string})=>{
          if (id==='A'||id==='B'||id==='C') {
            emit(id,'agent_start');
            if (text==='hold') {
              emit(id,'native_request',{method:'confirm',id:'permission',title:'Continue?'});
              return;
            }
            inbox.push({id,text,runId:correlation!.runId});
            if (loseAck) throw Error('Lost native acknowledgement');
            return;
          }
          if (text==='hold-secretary') {emit(id,'agent_start');return;}
          const response=await fetch(env.PI_COFFEE_MISHU_URL,{method:'POST',
            headers:{authorization:'Bearer '+env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
            body:JSON.stringify({action:record.action,schemaVersion:1,question:text==='forge'?'A进度':text})});
          results.push({status:response.status,...await response.json()});
          emit(id,record.holdForeground?'agent_start':'agent_settled');
        },
      } as unknown as import('../src/host/agent-adapter.js').AgentSession;
    },
  };
  host=new HostServer({port:0,token:'fixture',factory,workspaces,mishuEnabled:true});
  await host.start();
  const roster=await post(host,{action:'openRoster'});
  const {secretaryId}=roster.secretaryId?roster:await select(host,['A','B']);
  const secretary=await openSession(host,secretaryId);
  async function ask(text:string,requestId=String(crypto.randomUUID())) {
    const start=secretary.frames.length;
    secretary.send({type:'prompt',requestId,text});
    await expect.poll(()=>secretary.frames.slice(start).some(f=>f.type==='error'||f.event?.type==='agent_settled')).toBe(true);
    return secretary.frames.slice(start).find(f=>f.type==='error')??results.at(-1);
  }
  return {host,workspaces,secretary,secretaryId,ask,actions,inbox,emit,record,results,names,close:async()=>{
    secretary.socket.close();
    await host.close();
  }};
}

it.each(['unchanged','rejoined','renamed'])('checks a queued Web progress question after a different watch changes (%s target)',async change=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const {send,wait}=app.secretary;
  try {
    app.record.reply=app.record.work='已复核 17 项，等待签字。';
    send({type:'prompt',requestId:'first',text:'hold-secretary'});
    await wait(f=>f.event?.type==='agent_start' && f.requestId==='first');
    send({type:'prompt',mode:'follow_up',requestId:'watch',text:'持续关注 A'});
    await wait(f=>f.type==='ack' && f.requestId==='watch');
    if (change==='renamed') app.names.set('B','海港');
    send({type:'prompt',mode:'follow_up',requestId:'progress',text:change==='renamed'?'海港进展如何？':'B进展如何？'});
    await wait(f=>f.type==='ack' && f.requestId==='progress');
    expect(app.actions).not.toContain('work:B');
    if (change==='rejoined') {
      await select(app.host,['A']);
      await select(app.host,['A','B']);
    } else if (change==='renamed') {
      app.names.set('B','旧港');
      app.names.set('A','海港');
    }
    app.emit(app.secretaryId,'agent_settled');
    await wait(f=>f.type==='queue_state' && !f.items.length);
    if (change==='unchanged') {
      expect((await post(app.host,{action:'openRoster'})).watchedIds).toEqual(['A']);
      expect(app.results.at(-1)).toMatchObject({status:200,target:{id:'B'},
        entries:expect.arrayContaining([expect.objectContaining({text:'已复核 17 项，等待签字。'})])});
      expect(app.actions.filter(a=>a==='work:B')).toHaveLength(1);
    } else {
      expect(app.results.at(-1).status).toBe(409);
      expect(app.actions).not.toContain('history:B');
      expect(app.actions).not.toContain('work:A');
    }
    expect(app.inbox).toEqual([]);
  } finally {await app.close();await cleanRosterTemp(root);}
},30000);

it('asks once when the only work and conversation evidence is an acknowledgement followed by a promise',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  try {
    for (const text of ['收到，已完成 17 项。','收到，尚未完成。','收到，我先查一下。']) {
      app.record.reply=app.record.work=text;
      const result=await app.ask('A进展');
      if (text.includes('查一下')) expect(result).toMatchObject({status:200,gap:'missing',contact:'waiting'});
      else expect(result.gap).toBeUndefined();
    }
    expect(app.inbox).toEqual([expect.objectContaining({id:'A',text:expect.stringMatching(/^「仅信息通知」/u)})]);
  } finally {await app.close();await cleanRosterTemp(root);}
},15000);

it('does not contact the target when current evidence differs only in spacing or a final full stop',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  try {
    app.record.reply='已复核 17 项，等待签字。';
    app.record.work=' 已复核  17 项，等待签字\n';
    const result=await app.ask('A进展');
    expect(result.status).toBe(200);
    expect(app.inbox).toEqual([]);
    expect(app.actions.filter(a=>a!=='history:'+app.secretaryId)).toEqual(['history:A','work:A']);
    expect(result.entries).toContainEqual(expect.objectContaining({role:'assistant',text:'已复核 17 项，等待签字。'}));
    expect(result.gap).toBeUndefined();
    expect(result.contact).toBeUndefined();
  } finally {await app.close();await cleanRosterTemp(root);}
},15000);

it.each([
  {work:'已复核 18 项，等待签字。',gap:'conflict'},
  {work:'未复核 17 项，等待签字。',gap:'conflict'},
  {work:'已复核 17 项，等待签字？',gap:'conflict'},
  {work:'已复核 17 项，等待签字',truncated:true,gap:'truncated'},
  {work:'已复核 17 项，等待签字',continued:true,gap:'missing'},
  {work:'已复核 17 项，等待签字',current:false,gap:'unknown'},
])('preserves $gap for $work when checking progress',async({gap,...evidence})=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  try {
    Object.assign(app.record,{reply:'已复核 17 项，等待签字。'},evidence);
    const result=await app.ask('A进展');
    expect(result).toMatchObject({status:200,gap});
    if (gap==='unknown') {
      expect(result.entries).toEqual([]);
      expect(app.inbox).toEqual([]);
    } else {
      expect(result.contact).toBe('waiting');
      expect(app.inbox).toEqual([expect.objectContaining({id:'A',text:expect.stringMatching(/^「仅信息通知」/u)})]);
    }
  } finally {await app.close();await cleanRosterTemp(root);}
},15000);

it('keeps only one pending question behind a native approval and invalidates it on removal', async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const target=await openSession(app.host,'A');
  try {
    target.send({type:'prompt',requestId:'existing',text:'hold'});
    await target.wait(f=>f.event?.type==='native_request');
    expect(app.actions).not.toContain('work:A');
    for (const text of ['C进展','forge']) expect(await app.ask(text)).toMatchObject({status:409});
    expect(app.actions).not.toContain('work:C');
    expect(await app.ask('B进展')).toMatchObject({gap:'missing',contact:'unavailable'});
    expect(await app.ask('A进展','before')).toMatchObject({gap:'missing',contact:'permission'});
    const queue=()=>target.frames.filter(f=>f.type==='queue_state').at(-1)?.items;
    await expect.poll(()=>queue()?.length).toBe(1);
    expect(await app.ask('A进度','another')).toMatchObject({contact:'busy'});
    expect(queue()).toHaveLength(1);
    expect(app.inbox).toEqual([]);
    expect(app.actions).not.toContain('approval:A');
    await select(app.host,['B']);
    await expect.poll(()=>queue()?.length).toBe(0);
    await select(app.host,['A','B']);
    expect(await app.ask('A进度','before')).toMatchObject({type:'error'});
    expect(await app.ask('A进度','after')).toMatchObject({contact:'permission'});
    target.send({type:'ui_response',id:'permission',confirmed:true});
    await expect.poll(()=>app.inbox.length).toBe(1);
    expect(app.inbox[0]).toMatchObject({id:'A',text:expect.stringContaining('仅信息通知')});
    expect(app.actions.filter(a=>a==='approval:A')).toHaveLength(1);
    expect(app.actions.filter(a=>a==='work:A')).toHaveLength(3);
  } finally {target.socket.close(); await app.close(); await cleanRosterTemp(root);}
},30000);

it('attributes a delayed Pi answer to its original question after a second request, including on reconnect', async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupRosterPi}=await import('./fixtures/mishu-pi.js');
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve;});
  const app=await setupRosterPi(root,undefined,async request=>{
    const latest=JSON.stringify(request.messages.at(-1));
    if (latest.includes('仅信息通知')) {
      await gate;
      return '港区已核对 6 项，下一步请用户决定复核范围。';
    }
    if (latest.includes('等待回信')) return '海港正在等待回信。';
    return '正在核对另一项。';
  }, undefined, '收到。');
  const {host,targetId,otherId,requests}=app;
  let source:Awaited<ReturnType<typeof openSession>>|undefined;
  try {
    const {secretaryId}=await select(host,[targetId,otherId]);
    source=await openSession(host,secretaryId);
    source.send({type:'prompt',text:'海港进展如何？',requestId:'original'});
    await source.wait(f=>f.event?.type==='agent_settled');
    expect(JSON.stringify(source.frames)).toContain('海港正在等待回信。');
    source.frames.length=0;
    source.send({type:'prompt',text:otherId+'进展',requestId:'later'});
    await source.wait(f=>f.event?.type==='agent_settled');
    expect(source.frames.filter(f=>f.type==='mishu_report')).toEqual([]);
    finish();
    await source.wait(f=>f.type==='mishu_report');
    const report=source.frames.find(f=>f.type==='mishu_report');
    expect(report.sessionId).toBe(secretaryId);
    expect(report.entry.text).toContain('海港进展如何？');
    expect(report.entry.text).toContain('港区已核对 6 项');
    expect(report.entry.text).not.toContain(otherId);
    source.socket.close();
    source=await openSession(host,secretaryId);
    await source.wait(f=>f.type==='history');
    const entries=source.frames.find(f=>f.type==='history').entries;
    expect(entries.filter((row:any)=>row.text?.includes('港区已核对 6 项'))).toEqual([report.entry]);
    expect(requests.filter(req=>JSON.stringify(req.messages.at(-1)).includes('仅信息通知'))).toHaveLength(1);
    expect(requests).toHaveLength(3);
  } finally {finish();source?.socket.close();await app.close();await cleanRosterTemp(root);}
},70000);

it.each(['ahead','behind','duplicate key','missing key'])(
  'keeps each phone correction after its own native answer on reopen (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const transcript:HistoryEntry[]=[],expected:HistoryEntry[]=[];
  let app=await controlled(root,undefined,false,transcript);
  const mobile=phone();
  try {
    const {secretaryId,secretary}=app;
    await pair((action,args={})=>wechatRequest(app.host,{action,secretaryId,...args}));
    app.record.holdForeground=true;
    const base=Date.now(), text='模型未提供阻塞详情。';
    for (const [i,detail] of ['连接超时','缺少签字'].entries()) {
      const question=i?'A卡在哪里？':'A为什么停了？';
      app.record.reply=app.record.work='阻塞：'+detail+'。';
      mobile.ask(String(941+i),question);
      await expect.poll(()=>app.results.length,{timeout:5000}).toBe(i+1);
      // The Pi event and its native transcript share a message key. The
      // transcript timestamp is written independently of the Host clock.
      const stamp=base+(mode==='duplicate key'?0:i);
      const at=new Date(Date.now()+(mode==='ahead'?60000:mode==='behind'?-60000:0)).toISOString();
      const user={id:'user-'+i,kind:'user' as const,text:question,at};
      const model={id:'model-'+i,kind:'assistant' as const,text,at,
        ...(mode!=='missing key' && {sourceMessageKey:'pi-message:'+stamp})};
      transcript.push(user,model);
      app.emit(secretaryId,'message_end',{message:{role:'assistant',timestamp:stamp,content:[{type:'text',text}]}});
      app.emit(secretaryId,'agent_settled');
      const reply=await mobile.reply(i);
      expect(reply.text).toContain(detail);
      await secretary.wait(f=>f.type==='mishu_report' && f.entry.text.includes(reply.text));
      const checked=secretary.frames.find(f=>f.type==='mishu_report' && f.entry.text.includes(reply.text)).entry;
      expect(checked).not.toHaveProperty('afterMessageKey');
      expected.push(user,model,checked);
    }
    // An unrelated later turn must stay last, even with repeated model text.
    const later={kind:'user' as const,id:'later',text:'下午好',at:new Date(Date.now()+120000).toISOString()};
    transcript.push(later);
    expected.push(later);
    await app.close();
    app=await controlled(root,undefined,false,transcript);
    expect(app.secretaryId).toBe(secretaryId);
    await app.secretary.wait(f=>f.type==='history');
    expect(app.secretary.frames.find(f=>f.type==='history').entries).toEqual(expected);
    expect(mobile.sent).toHaveLength(2);
    expect(app.inbox).toEqual([]);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},30000);

it.each(['current','rebound'])('checks the started phone answer before correcting Coffee after another watch expires (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const mobile=phone();
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try {
    const {host,secretaryId}=app;
    const call=(action:string,args={})=>wechatRequest(host,{action,secretaryId,...args});
    await app.ask('持续关注 B 1秒');
    await pair(call);
    app.record.holdForeground=true;
    app.record.reply=app.record.work='已核实 17 项，明早复检。';
    mobile.ask('915','A进展如何了');
    await expect.poll(()=>app.results.at(-1)?.target?.id,{timeout:5_000}).toBe('A');
    expect((await (await call('wechatStatus')).json()).lastInput).toBe('started');
    now+=1_001;
    await expect.poll(async ()=>(await post(host,{action:'openRoster'})).revision,{timeout:5_000}).toBe(3);
    if (mode==='rebound') await app.workspaces.commitContextReset('A',{id:'clear',expectedNativeId:'A'},crypto.randomUUID());
    app.emit(secretaryId,'message_completed',{id:'wrong',text:'没有可核实的记录。'});
    app.emit(secretaryId,'agent_settled');
    await expect.poll(async ()=>(await (await call('wechatStatus')).json()).lastReply,{timeout:5_000})
      .toBe(mode==='current'?'accepted':'cancelled');
    const checked=app.secretary.frames.filter(f=>f.type==='mishu_report' && f.entry.text.includes('已核实 17 项'));
    expect(checked).toHaveLength(mode==='current'?1:0);
    expect(mobile.sent).toHaveLength(mode==='current'?1:0);
    if (mode==='current') {
      expect(mobile.sent[0].context).toBe('reply-915');
      expect(checked[0].entry.text).toContain(mobile.sent[0].text);
    }
    expect(app.actions.filter(a=>a==='work:A')).toHaveLength(1);
    expect(app.inbox).toEqual([]);
  } finally {await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},20_000);

it.each(['current','resumed','rebound','expired'])(
  'retains only a still-current phone blocker brief when another watch expires (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const mobile=phone();
  const target=await openSession(app.host,'A');
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try {
    const {host,secretaryId}=app;
    const call=(action:string,args={})=>wechatRequest(host,{action,secretaryId,...args});
    const status=async ()=>(await call('wechatStatus')).json();
    await app.ask('持续关注 B 1秒');
    await pair(call);
    app.record.holdForeground=true;
    app.record.reply=app.record.work='阻塞：连接超时。';
    const asked=mobile.ask('918','A为什么停了？');
    await expect.poll(()=>app.results.at(-1)?.target?.id,{timeout:5_000}).toBe('A');
    expect(await status()).toMatchObject({lastInput:'started',lastUserAt:asked});
    now+=1_001;
    await expect.poll(async ()=>(await post(host,{action:'openRoster'})).revision,{timeout:5_000}).toBe(3);
    if (mode==='resumed') {
      target.send({type:'prompt',requestId:'new-work',text:'hold'});
      await target.wait(f=>f.event?.type==='native_request');
    }
    if (mode==='rebound') await app.workspaces.commitContextReset('A',{id:'clear',expectedNativeId:'A'},crypto.randomUUID());
    if (mode==='expired') now=asked+3_600_001;
    app.emit(secretaryId,'message_completed',{id:'wrong',text:'模型猜测已经完成。'});
    app.emit(secretaryId,'agent_settled');
    await expect.poll(async ()=>(await status()).lastReply,{timeout:5_000}).toBe(mode==='current'?'accepted':'cancelled');
    const checked=app.secretary.frames.filter(f=>f.type==='mishu_report' && f.entry.text.includes('连接超时'));
    expect(checked).toHaveLength(mode==='current'?1:0);
    expect(mobile.sent).toHaveLength(mode==='current'?1:0);
    if (mode==='current') {
      const answer=mobile.sent[0];
      expect(answer.context).toBe('reply-918');
      expect(answer.text).toMatch(/A.*停下.*连接超时.*决定/su);
      expect(answer.text).not.toMatch(/猜测|授权解阻/u);
      expect(checked[0].entry.text).toContain(answer.text);
    }
    expect(app.actions.filter(a=>a==='work:A')).toHaveLength(1);
    expect(app.actions).not.toContain('approval:A');
    expect(app.inbox).toEqual([]);
  } finally {target.socket.close();await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},25_000);

it.each(['started','pending'])(
  'keeps the same stop readable without its stale approval number after a different watch expires (%s)',async stage=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const mobile=phone();
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try {
    const {host,secretary,secretaryId}=app;
    const call=(action:string,args={})=>wechatRequest(host,{action,secretaryId,...args});
    const status=async ()=>(await call('wechatStatus')).json();
    app.names.set('A','海港');
    app.names.set('B','海港');
    await app.ask('A完成「核对接口」后告诉我');
    await app.ask('持续关注 B 1秒');
    app.record.action='assignment';
    expect(await app.ask('派工给 A：核对接口')).toMatchObject({status:200,id:'A'});
    app.emit('A','message_completed',{id:'blocked',text:'阻塞：连接超时。'});
    app.emit('A','agent_settled');
    await secretary.wait(f=>f.type==='mishu_report' && f.entry.text.includes('连接超时'));
    app.record.action='progress';
    app.record.reply=app.record.work='阻塞：连接超时。';
    await pair(call);
    mobile.ask('920','A为什么停了？');
    const first=await mobile.reply(0);
    const approval=first.text.match(/授权解阻 [a-f0-9]{12}/u)?.[0];
    expect(approval).toBeDefined();
    const received=app.results.length;
    app.record.holdForeground=true;
    mobile.ask('921','A为什么停了？');
    await expect.poll(()=>app.results.length,{timeout:5_000}).toBe(received+1);
    expect((await status()).lastInput).toBe('started');
    await mobile.pause();
    const settle=async()=>{
      app.emit(secretaryId,'agent_settled');
      await expect.poll(async ()=>(await status()).lastReply,{timeout:5_000}).toBe('pending');
    };
    if (stage==='pending') await settle();
    now+=1_001;
    await expect.poll(async ()=>(await post(host,{action:'openRoster'})).revision,{timeout:5_000}).toBe(4);
    if (stage==='started') await settle();
    mobile.resume();
    const checked=await mobile.reply(1);
    expect(checked.context).toBe('reply-921');
    expect(checked.text).toMatch(/海港.*A.*核对接口.*连接超时/su);
    expect(checked.text).not.toContain('授权解阻');
    app.record.holdForeground=false;
    mobile.ask('922',approval!);
    expect((await mobile.reply(2)).text).toMatch(/失效.*未变更授权/u);
    expect(app.inbox).toHaveLength(1);
  } finally {await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},45_000);

it.each(['assignment receipt','intervention notice'].flatMap(kind=>
  ['current','target reset','secretary reset'].map(mode=>[kind,mode])))(
  'checks both native bindings before publishing a phone %s correction (%s)',async (kind,mode)=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await controlled(root);
  const mobile=phone();
  try {
    const {host,secretary,secretaryId}=app;
    const call=(action:string,args={})=>wechatRequest(host,{action,secretaryId,...args});
    const assignment=kind==='assignment receipt';
    if (assignment) {
      app.record.action='assignment';
      expect(await app.ask('派工给 A：核对接口文档')).toMatchObject({status:200,id:'A'});
      expect(app.inbox).toEqual([expect.objectContaining({id:'A',text:expect.stringContaining('核对接口文档')})]);
      app.emit('A','agent_settled');
    } else {
      await app.ask('A完成「核对接口文档」后告诉我');
      expect((await post(host,{action:'openRoster'})).watchedIds).toEqual(['A']);
    }
    await pair(call);
    app.record.holdForeground=true;
    mobile.ask('919',assignment?'查询 A 派工回执':'授权解决A的阻塞「连接超时」');
    await expect.poll(()=>app.results.length,{timeout:5_000}).toBe(2);
    if (assignment) expect(app.results.at(-1)?.state).toBe('settled');
    else expect((await post(host,{action:'openRoster'})).revision).toBe(3);
    if (mode!=='current') {
      const id=mode==='target reset'?'A':secretaryId;
      await app.workspaces.commitContextReset(id,{id:'clear',expectedNativeId:id},crypto.randomUUID());
    }
    const before=secretary.frames.length;
    app.emit(secretaryId,'message_completed',{id:'wrong',text:'模型猜测尚未派工。'});
    app.emit(secretaryId,'agent_settled');
    await expect.poll(()=>secretary.frames.slice(before).some(f=>f.event?.type==='agent_settled')).toBe(true);
    if (mode==='secretary reset') {
      expect((await call('wechatStatus')).status).toBe(409);
    } else {
      await expect.poll(async ()=>(await (await call('wechatStatus')).json()).lastReply,{timeout:5_000})
        .toBe(mode==='current'?'accepted':'cancelled');
    }
    const checked=secretary.frames.slice(before).filter(f=>f.type==='mishu_report');
    expect(checked).toHaveLength(mode==='current'?1:0);
    expect(mobile.sent).toHaveLength(mode==='current'?1:0);
    if (mode==='current') {
      expect(mobile.sent[0].context).toBe('reply-919');
      expect(mobile.sent[0].text).toContain(assignment?'这一轮已结束':'已记录本项解阻授权');
      expect(checked[0].entry.text).toContain(mobile.sent[0].text);
    }
    expect(app.inbox).toHaveLength(assignment?1:0);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},20_000);

it.each(['current','expired','repaired','interrupted'])(
  'keeps the started progress inquiry and late reply in their original phone window (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const answers=new Map<string,Promise<string>>();
  const app=await controlled(root,answers);
  const mobile=phone();
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try {
    const {host,secretary,secretaryId}=app;
    const call=(action:string,args={})=>wechatRequest(host,{action,secretaryId,...args});
    const status=async ()=>(await call('wechatStatus')).json();
    await app.ask('持续关注 B 1秒');
    const pairId=await pair(call);
    app.record.holdForeground=true;
    const asked=mobile.ask('916','A进展如何了');
    await expect.poll(()=>app.results.at(-1)?.contact,{timeout:5_000}).toBe('waiting');
    expect(app.inbox).toEqual([expect.objectContaining({id:'A',text:expect.stringMatching(/^「仅信息通知」/u)})]);
    now+=1_001;
    await expect.poll(async ()=>(await post(host,{action:'openRoster'})).revision,{timeout:5_000}).toBe(3);
    expect(await status()).toMatchObject({lastInput:'started',lastUserAt:asked});
    if (mode==='expired') now=asked+3_600_001;
    if (mode==='repaired') {
      expect((await call('wechatUnbind',{pairId})).status).toBe(200);
      await pair(call);
    }
    app.emit(secretaryId,'agent_settled',{aborted:mode==='interrupted'});
    if (mode==='current') {
      const first=await mobile.reply(0);
      expect(first.context).toBe('reply-916');
      expect(first.text).toMatch(/A.*等待回信/su);
    } else if (mode==='interrupted') {
      await expect.poll(async ()=>(await status()).lastInput).toBe('unknown');
    } else if (mode==='expired') {
      await expect.poll(async ()=>(await status()).lastReply,{timeout:5_000}).toBe('cancelled');
    }
    answers.set(app.inbox[0].runId,Promise.resolve('已核对 6 项，等待复检。'));
    app.emit('A','agent_settled');
    if (mode!=='interrupted') await secretary.wait(f=>f.type==='mishu_report' && f.entry.text.includes('已核对 6 项'));
    if (mode==='current') {
      const late=await mobile.reply(1);
      expect(late.context).toBe('reply-916');
      expect(late.text).toMatch(/A.*补报.*A进展如何了.*已核对 6 项/su);
      expect(await status()).toMatchObject({lastUserAt:asked});
    }
    // A fresh verified inquiry drains any earlier pending reply. Neither
    // an altered replay nor a new pairing can reclaim the previous route.
    app.record.holdForeground=false;
    app.record.reply=app.record.work='B 已验收，准备归档。';
    mobile.ask('916','派工给A：继续执行');
    mobile.ask('917','B进展如何？');
    const fresh=await mobile.reply(mode==='current'?2:0);
    expect(fresh.context).toBe('reply-917');
    expect(fresh.text).toContain('B 已验收');
    expect(mobile.sent).toHaveLength(mode==='current'?3:1);
    expect(app.inbox).toHaveLength(1);
    expect(app.actions.filter(a=>a==='work:A')).toHaveLength(1);
  } finally {await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},45_000);

it.each(['Web','phone','expired phone','Stop','Stop before terminal event','rejoined'])(
  'reconciles a single inquiry interrupted before its first answer (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const answers=new Map<string,Promise<string>>();
  let app=await controlled(root,answers);
  const mobile=phone();
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  const reports=()=>app.secretary.frames.flatMap(f=>f.type==='history'?f.entries:f.type==='mishu_report'?[f.entry]:[])
    .filter(e=>e.id.startsWith('mishu-report:'));
  try {
    app.record.holdForeground=true;
    const {secretary,secretaryId}=app;
    if (mode.includes('phone')) {
      await pair((action,args={})=>wechatRequest(app.host,{action,secretaryId,...args}));
      mobile.ask('914','A进展');
    } else secretary.send({type:'prompt',text:'A进展',requestId:'single-restart'});
    await secretary.wait(f=>f.event?.type==='agent_start');
    expect(app.inbox.map(q=>q.id)).toEqual(['A']);
    const {runId}=app.inbox[0];
    if (mode.startsWith('Stop')) {
      app.record.holdAbortEvent=mode==='Stop before terminal event';
      secretary.send({type:'abort',requestId:'user-stop'});
      await secretary.wait(f=>f.type==='ack' && f.operation==='abort');
      if (app.record.holdAbortEvent) expect(secretary.frames.some(f=>f.event?.type==='agent_settled')).toBe(false);
    }
    if (mode==='rejoined') {
      await select(app.host,['B']);
      await select(app.host,['A','B']);
    }
    expect(mobile.sent).toHaveLength(0);
    await app.close();
    answers.set(runId,Promise.resolve('断线时已核对17项，下一步签字。'));
    if (mode==='expired phone') now+=3_600_001;
    app=await controlled(root,answers);
    expect(app.secretaryId).toBe(secretaryId);
    await app.secretary.wait(f=>f.type==='history');
    const cancelled=mode.startsWith('Stop') || mode==='rejoined';
    if (!cancelled) {
      await expect.poll(()=>reports().some(e=>/A.*补报.*A进展.*断线时已核对17项，下一步签字/su.test(e.text)),
        {timeout:4_000}).toBe(true);
      if (mode==='phone') await expect.poll(()=>mobile.sent[0],{timeout:4_000})
        .toMatchObject({context:'reply-914',text:reports()[0].text});
    }
    expect(app.actions.filter(a=>a.startsWith('audit:'))).toEqual(cancelled?[]:['audit:'+runId]);
    expect(app.inbox).toEqual([]);
    await app.close();
    app=await controlled(root,answers);
    await app.secretary.wait(f=>f.type==='history');
    expect(reports()).toHaveLength(cancelled?0:1);
    expect(app.actions).not.toContain('audit:'+runId);
    expect(app.inbox).toEqual([]);
    expect(mobile.sent).toHaveLength(mode==='phone'?1:0);
  } finally {await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},30_000);

it('reconciles a single inquiry when native evidence appears late without another event',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const answers=new Map<string,Promise<string>>();
  const app=await controlled(root,answers);
  try {
    expect(await app.ask('A进展','slow-writer')).toMatchObject({contact:'waiting'});
    const {runId}=app.inbox[0];
    app.record.work='无关的新一轮答复。';
    app.emit('A','agent_settled');
    await expect.poll(()=>app.actions.includes('audit:'+runId)).toBe(true);
    // The native writer appends the correlated marker well after settlement.
    await new Promise(resolve=>setTimeout(resolve,450));
    answers.set(runId,Promise.resolve('晚写入的校验结果。'));
    const reports=()=>app.secretary.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    await expect.poll(reports,{timeout:5_000}).toEqual([expect.stringMatching(/补报.*A进展.*晚写入的校验结果/su)]);
    expect(reports().join('')).not.toContain('无关');
    expect(app.inbox).toHaveLength(1);
    expect(app.actions.filter(a=>a==='work:A')).toHaveLength(1);
    expect(app.actions.filter(a=>a.startsWith('audit:')).every(a=>a==='audit:'+runId)).toBe(true);
  } finally {await app.close();await cleanRosterTemp(root);}
},15_000);

it('recovers only the exact answer after a lost native ack without repeating a launch or reviving old epochs', async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const answers=new Map<string,Promise<string>>();
  let app=await controlled(root,answers,true);
  try {
    expect(await app.ask('A进展','lost')).toMatchObject({contact:'uncertain'});
    expect(app.inbox).toHaveLength(1);
    const id=app.inbox[0].runId;
    await app.close();
    answers.set(id,Promise.resolve('审查已通过，等待合并。'));
    app=await controlled(root,answers);
    const reports=()=>app.secretary.frames.flatMap(f=>f.type==='history'?f.entries:f.type==='mishu_report'?[f.entry]:[])
      .filter(e=>e.id.startsWith('mishu-report:'));
    await expect.poll(()=>reports().some(row=>row.text.includes('审查已通过')),{timeout:5000}).toBe(true);
    expect(app.inbox).toHaveLength(0);
    expect(await app.ask('A进展','lost')).toMatchObject({type:'error'});
    expect(await app.ask('B进展','lost')).toMatchObject({type:'error'});
    expect(app.inbox).toHaveLength(0);

    expect(await app.ask('A进展','withdraw-before-answer')).toMatchObject({contact:'waiting'});
    const first=app.inbox[0].runId;
    await select(app.host,['B']);
    await select(app.host,['A','B']);
    answers.set(first,Promise.resolve('撤销后不可见一'));
    app.emit('A','agent_settled');

    expect(await app.ask('A进度','withdraw-before-release')).toMatchObject({contact:'waiting'});
    const second=app.inbox[1].runId;
    let release!:(answer:string)=>void;
    answers.set(second,new Promise(resolve=>{release=resolve;}));
    app.emit('A','agent_settled');
    await expect.poll(()=>app.actions.includes('audit:'+second)).toBe(true);
    const removed=await select(app.host,['B']);
    await select(app.host,['A','B']);
    release('撤销后不可见二');
    expect(removed.memoryChoices).toContainEqual(expect.objectContaining({targetId:'A',state:'pending'}));
    await app.close();
    app=await controlled(root,answers);
    await app.secretary.wait(f=>f.type==='history');
    expect(reports()).toHaveLength(1);
    expect(reports()[0].text).toContain('审查已通过');
    expect(JSON.stringify(app.secretary.frames)).not.toContain('撤销后不可见');
    expect((await post(app.host,{action:'openRoster'})).memoryChoices).toEqual(removed.memoryChoices);
    expect(app.inbox).toHaveLength(0);
  } finally {await app.close();await cleanRosterTemp(root);}
},40000);
