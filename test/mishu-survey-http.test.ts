import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {openWindow as open} from './fixtures/mishu-survey.js';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {pair, phone, post as wechatRequest} from './fixtures/mishu-wechat.js';

async function post(host:HostServer, body:object) {
  const response=await fetch('http://127.0.0.1:'+host.address().port+'/api/mishu',{
    method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
    body:JSON.stringify(body),
  });
  expect(response.status,await response.clone().text()).toBe(200);
  return response.json();
}

async function select(host:HostServer,selectedIds:string[]) {
  const {revision,rosterToken}=await post(host,{action:'openRoster'});
  return post(host,{action:'commitRoster',rosterToken,expectedRevision:revision,
    selectedIds,operationId:'choose-'+revision});
}

it('returns a mixed roster review before a late Pi answer and posts the answer in the original window',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupMixedReview}=await import('./fixtures/mishu-survey.js');
  const app=await setupMixedReview(root);
  const {host,targetId,otherId,outside,finish,trace,requests}=app;
  let session:Awaited<ReturnType<typeof open>>|undefined;
  try {
    const {secretaryId}=await select(host,[targetId,otherId]);
    session=await open(host,secretaryId);
    await session.ask('持续关注东岸');
    const before=trace.length;
    const asked=Date.now();
    const first=await session.ask('帮我复盘一下全局情况','overview-one');
    const events=trace.slice(before);
    expect(first).toContain('已验收四项，下一步封存。');
    expect(first).toMatch(/海港.*按需.*等待回信/u);
    expect(first).toMatch(/东岸.*持续/u);
    expect(first).not.toContain('已核对六项');
    expect(first).not.toContain(outside.id);
    expect(events).not.toContain('work:'+outside.id);
    const start=events.indexOf('start:'+targetId);
    for (const id of [targetId,otherId]) expect(events.slice(0,start)).toContain('work:'+id);
    expect(app.starts).toEqual([secretaryId,targetId]);
    console.info('synthetic mixed survey',{asked,first:Date.now(),events});
    await session.ask('早上好');
    finish();
    await session.wait(f=>f.type==='mishu_report'&&f.entry.text.includes('已核对六项'));
    const last=session.frames.filter(f=>f.type==='mishu_report').at(-1);
    expect(last.sessionId).toBe(secretaryId);
    expect(last.entry.text).toContain('帮我复盘一下全局情况');
    expect(last.entry.text).toContain(targetId);
    expect(last.entry.text).not.toContain(otherId);
    const inquiries=requests.filter(r=>JSON.stringify(r.messages.at(-1)).includes('仅信息通知'));
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0].tools??[]).toEqual([]);
    expect(JSON.stringify(inquiries)).not.toMatch(/东岸|授权执行|PI_COFFEE_MISHU_TOKEN/u);
    expect((await post(host,{action:'openRoster'})).watchedIds).toEqual([otherId]);
  } finally {finish();session?.socket.close();await app.close();await cleanRosterTemp(root);}
},90000);

it('keeps a real Pi review tool-free between a late watch and its single authorized intervention',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupRosterPi}=await import('./fixtures/mishu-pi.js');
  const work=Promise.withResolvers<void>(), inquiry=Promise.withResolvers<void>();
  const plan='核对接口文档，保留原参数';
  const inputs:string[]=[];
  const app=await setupRosterPi(root,undefined,async request=>{
    if (!JSON.stringify(request.messages).includes('完成海港接口检查')) return '收到。';
    const input=JSON.stringify(request.messages.findLast((entry:any)=>entry.role==='user'));
    inputs.push(input);
    if (input.includes('「仅信息通知」')) {
      await inquiry.promise;
      return '进度回信，已核对六项。';
    }
    if (input.includes('「授权执行」')) return '仍然无法连接。';
    await work.promise;
    return '阻塞：连接超时。';
  },undefined,'收到。');
  let source:Awaited<ReturnType<typeof open>>|undefined, target:Awaited<ReturnType<typeof open>>|undefined;
  try {
    const {secretaryId}=await select(app.host,[app.targetId]);
    source=await open(app.host,secretaryId);
    target=await open(app.host,app.targetId);
    target.send({type:'prompt',requestId:'work',text:plan});
    await expect.poll(()=>inputs.length,{timeout:15000}).toBe(1);
    await source.ask('海港完成以后给我汇报');
    await source.ask('授权解决海港的阻塞「连接超时」');
    expect(await source.ask('全局复盘')).toContain('询问已排队');
    work.resolve();
    await source.wait(f=>f.type==='mishu_report' && /连接超时.*已登记一次解阻尝试/u.test(f.entry.text));
    await expect.poll(()=>inputs.length,{timeout:15000}).toBe(2);
    expect(inputs[1]).toContain('「仅信息通知」');
    expect(app.requests.at(-1).tools??[]).toEqual([]);
    inquiry.resolve();
    await source.wait(f=>f.type==='mishu_report' && /补报.*全局复盘.*已核对六项/su.test(f.entry.text));
    await source.wait(f=>f.type==='mishu_report' && /仍然无法连接.*不再自动重试/u.test(f.entry.text));
    expect(inputs).toHaveLength(3);
    expect(inputs[2]).toContain('「授权执行」');
    expect(inputs[2]).toContain('原计划：'+plan);
    expect(source.frames.filter(f=>f.type==='mishu_report')).toHaveLength(4);
  } finally {
    work.resolve();inquiry.resolve();source?.socket.close();target?.socket.close();
    await app.close();await cleanRosterTemp(root);
  }
},100_000);

it('sequences two real Pi runs only after the user has seen and approved both native model choices',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupMixedReview}=await import('./fixtures/mishu-survey.js');
  const app=await setupMixedReview(root,undefined,true);
  const {host,targetId,otherId,outside,finish,requests,starts}=app;
  let session:Awaited<ReturnType<typeof open>>|undefined;
  try {
    const {secretaryId}=await select(host,[targetId,otherId]);
    session=await open(host,secretaryId);
    const first=await session.ask('全局复盘');
    expect(first.match(/fixture\/fixture/gu)).toHaveLength(2);
    expect(starts).toEqual([secretaryId]);
    const code=first.match(/批准复盘补问 [0-9a-f]{12}/u)![0];
    const sent=()=>requests.filter(r=>JSON.stringify(r.messages.at(-1)).includes('仅信息通知'));
    await session.ask(code);
    await expect.poll(()=>sent().length,{timeout:20000}).toBe(1);
    expect(starts).toEqual([secretaryId,targetId]);
    finish();
    await session.wait(f=>f.type==='mishu_report'&&f.entry.text.includes('已核对六项'));
    await session.wait(f=>f.type==='mishu_report'&&f.entry.text.includes('东岸已复核'));
    expect(starts).toEqual([secretaryId,targetId,otherId]);
    expect(sent()).toHaveLength(2);
    for (const request of sent()) {
      expect(request.tools??[]).toEqual([]);
      expect(request.model).toBe('fixture');
      expect(JSON.stringify(request)).not.toContain(outside.id);
    }
    const secretary=requests.filter(r=>!sent().includes(r));
    expect(JSON.stringify(secretary)).not.toMatch(/完成海港接口检查|检查东岸|PI_COFFEE_MISHU_TOKEN/u);
  } finally {finish();session?.socket.close();await app.close();await cleanRosterTemp(root);}
},90000);

const portRecords:Record<string,{title:string;reply:string}> = {
  'ship-0':{title:'北堤',reply:'护栏已修复，等待复检'},
  'ship-1':{title:'东港',reply:'收齐 7 份舱单，准备归档。'},
  'ship-2':{title:'南闸',reply:'水位偏高，等潮退。'},
  'ship-3':{title:'西渡',reply:'班次已确认，待售票。'},
  'ship-4':{title:'白塔',reply:'灯具已换，今晚试灯。'},
  'ship-5':{title:'青湾',reply:'清淤过半，明早继续。'},
  'ship-6':{title:'大桥',reply:'桥面已干，准备划线。'},
  'ship-7':{title:'沙洲',reply:'发现浅滩，待改航线。'},
  'ship-8':{title:'船厂',reply:'焊接完成，待测压。'},
  'ship-9':{title:'仓库',reply:'盘点少 2 箱，需对账。'},
};

// Native boundary with independently released replies. All authorization,
// command admission, persistence and WS delivery still run in the Host.
async function desk(root:string,selected=['A','B','C','D'],answers=new Map<string,string>()) {
  const {Workspaces}=await import('../src/host/workspaces.js');
  const workspaces=new Workspaces(join(root,'projects'));
  const ids=[...new Set(['A','B','C','D','outside',...selected])];
  if (!await workspaces.lookup('A')) {
    for (const id of ids) await workspaces.createChatConversation(id,id==='C'?'codex':'pi');
    await workspaces.setNativeBinding('C',{state:'bound',id:'codex-c'});
  }
  let host:HostServer;
  const actions:string[]=[],inbox:{id:string;text:string;runId:string}[]=[];
  const listeners=new Map<string,(event:unknown)=>void>();
  const emit=(id:string,type:string,rest:object={})=>listeners.get(id)!({type,...rest});
  const liveModels=new Map<string,string>();
  const fixture={failure:'',immediate:'',holdAcknowledgment:false,continuation:false,acknowledged:false,
    pause:undefined as undefined|((id:string)=>Promise<void>)};
  const factory:import('../src/host/agent-adapter.js').AgentSessionFactory={
    list:async()=>ids.map(id=>({
      id,name:id==='A'||id==='B'?'同名':portRecords[id]?.title??id,preview:'',messageCount:2,
      createdAt:'2020-01-01T00:00:00Z',updatedAt:!selected.includes(id)?'2019-01-02T00:00:00Z':
        id==='A'?'2020-01-02T00:00:00Z':'2026-01-02T00:00:00Z',
    })),
    delete:async()=>false,
    supportsReadOnlyInquiry:async id=>id!=='C',
    supportsDispatchCorrelation:async id=>id!=='C',
    readHistory:async id=>{
      actions.push('read:'+id);
      await fixture.pause?.(id);
      if (id==='A' && fixture.acknowledged) return {
        sourceGeneration:'1',sourceFreshness:'current',checkedAt:new Date().toISOString(),binding:'pi:A:fixture',
        history:{leafId:'a2',entries:[
          {kind:'assistant',id:'a1',text:'已校验17项，下一步签字。'},
          {kind:'user',id:'q2',text:'继续校验'},
          {kind:'assistant',id:'a2',text:'收到。'},
        ]},
      };
      const continuation=id==='A' && fixture.continuation;
      const text=continuation?'接口已完成，下一步联调。':id==='A'?'收到。':id==='B'?'已检查'+'甲'.repeat(1700):id==='C'?'验收通过，下一步通知团队。':
        portRecords[id]?.reply??'不可外发';
      return {sourceGeneration:'1',sourceFreshness:id==='D'?'unknown':'current',checkedAt:new Date().toISOString(),
        binding:id==='C'?'codex:codex-c:fixture':'pi:'+id+':fixture',currentModel:{provider:'fixture',id},
        history:{entries:[{kind:'user',id:'q',text:'查进度'},{kind:'assistant',id:'a',text},
          ...(continuation?[{kind:'user' as const,id:'q2',text:'继续'}]:[])],leafId:continuation?'q2':'a'}};
    },
    readRunEvidence:async(id,runId)=>{
      actions.push(runId?'audit:'+id:'work:'+id);
      if (!runId && id==='ship-0') return {supported:true,freshness:'current',state:'reply-available',
        binding:'pi:ship-0:fixture',entries:[{id:'inspection',revision:'one',text:'护栏已修复，等待复检。'}]};
      const text=runId&&answers.get(runId);
      if (text) return {supported:true,freshness:'current',state:'reply-available',runId,
        binding:'pi:'+id+':fixture',entries:[{id:'result-'+runId,revision:'one',text}]};
      return {supported:false,freshness:'unknown',state:'uncertain',runId};
    },
    create:async({sessionId:id})=>{
      actions.push('open:'+id);
      const {env}=await host.mishuRuntime(undefined,id);
      return {
        getHistory:async()=>({entries:[],leafId:null}),getState:async()=>({isStreaming:false,messageCount:1}),
        getModels:async()=>({current:{provider:'fixture',id:liveModels.get(id)??id},models:[]}),
        onEvent:(listener:(event:unknown)=>void)=>{listeners.set(id,listener);return ()=>listeners.delete(id);},
        abort:async()=>emit(id,'agent_settled',{aborted:true}),
        stop:async()=>{},
        prompt:async(text:string,_images:unknown,correlation?:{runId:string})=>{
          emit(id,'agent_start');
          if (env.PI_COFFEE_MISHU_TOKEN) {
            if (!fixture.holdAcknowledgment) emit(id,'agent_settled');
            return;
          }
          if (!correlation) return; // Ordinary user work is driven by the native events below.
          inbox.push({id,text,runId:correlation.runId});
          if (fixture.failure===id) throw Error('Capacity exceeded');
          if (fixture.immediate===id) {
            answers.set(correlation!.runId,'本次秒回，下一步汇总。');
            emit(id,'agent_settled');
          }
        },
      } as unknown as import('../src/host/agent-adapter.js').AgentSession;
    },
  };
  host=new HostServer({port:0,token:'fixture',factory,workspaces,mishuEnabled:true});
  await host.start();
  const roster=await post(host,{action:'openRoster'});
  const {secretaryId}=roster.secretaryId?roster:await select(host,selected);
  const source=await open(host,secretaryId);
  const finish=(index:number,text:string)=>{
    const {id,runId}=inbox[index];
    answers.set(runId,text);
    emit(id,'agent_settled');
  };
  return {source,host,workspaces,secretaryId,actions,inbox,finish,emit,fixture,liveModels,
    close:async()=>{source.socket.close();await host.close();}};
}

function settings(app:Awaited<ReturnType<typeof desk>>) {
  return (action:string,args={}) => wechatRequest(app.host,{action,secretaryId:app.secretaryId,...args});
}

it('starts one queued Web review only when its own secretary turn reaches the front',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['C']);
  const {source,secretaryId,emit,fixture,actions}=app;
  try {
    fixture.holdAcknowledgment=true;
    source.send({type:'prompt',requestId:'first',text:'早安'});
    await source.wait(f=>f.event?.type==='agent_start' && f.requestId==='first');
    const review={type:'prompt',mode:'follow_up',requestId:'web-review',text:'全局复盘'};
    source.send(review);
    await source.wait(f=>f.type==='ack' && f.operation==='follow_up' && f.requestId===review.requestId);
    expect(actions).not.toContain('work:C');
    fixture.holdAcknowledgment=false;
    emit(secretaryId,'agent_settled');
    await source.wait(f=>f.event?.type==='agent_start' && f.requestId===review.requestId);
    expect(source.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text))
      .toEqual([expect.stringContaining('验收通过，下一步通知团队。')]);
    expect(actions.filter(a=>a==='work:C')).toHaveLength(1);
    expect(app.inbox).toEqual([]);
    source.send(review);
    await source.wait(f=>f.type==='error' && f.requestId===review.requestId);
    expect(actions.filter(a=>a==='work:C')).toHaveLength(1);
  } finally {await app.close();await cleanRosterTemp(root);}
},35_000);

it.each(['watch','membership','binding'])('retains the original active members of a queued Web review after a %s change',async change=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['C']);
  const {source,secretaryId,emit,fixture}=app;
  try {
    fixture.holdAcknowledgment=true;
    source.send({type:'prompt',requestId:'first',text:'早安'});
    await source.wait(f=>f.event?.type==='agent_start' && f.requestId==='first');
    if (change==='watch') {
      source.send({type:'prompt',mode:'follow_up',requestId:'watch',text:'持续关注 C'});
      await source.wait(f=>f.type==='ack' && f.requestId==='watch');
    }
    source.send({type:'prompt',mode:'follow_up',requestId:'review',text:'全局复盘'});
    await source.wait(f=>f.type==='ack' && f.requestId==='review');
    if (change==='membership') {
      await select(app.host,[]);
      await select(app.host,['C']);
    } else if (change==='binding') await app.workspaces.rebindCodexThread('C','codex-c','replacement');
    fixture.holdAcknowledgment=false;
    emit(secretaryId,'agent_settled');
    await source.wait(f=>f.event?.type==='agent_start' && f.requestId==='review');
    const reports=source.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
    if (change==='watch') {
      expect((await post(app.host,{action:'openRoster'})).watchedIds).toEqual(['C']);
      expect(reports).toEqual([expect.stringMatching(/C.*持续.*验收通过，下一步通知团队/u)]);
    } else {
      expect(reports).toEqual([]);
      expect(app.actions).not.toContain('work:C');
      expect(app.actions).not.toContain('read:C');
    }
  } finally {await app.close();await cleanRosterTemp(root);}
},35000);

it.each(['completion','ordinary stop'])('reports the watched work once across a queued review inquiry (%s)',async outcome=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A']);
  const {host,source,emit,inbox}=app;
  const target=await open(host,'A');
  const reports=()=>source.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
  try {
    await source.ask('A 完成「生成 report.md」后告诉我');
    target.send({type:'prompt',requestId:'work',text:'生成 report.md'});
    await target.wait(f=>f.event?.type==='agent_start' && f.requestId==='work');
    expect(await source.ask('全局复盘')).toMatch(/持续关注.*工作中.*询问已排队/u);
    expect(inbox).toHaveLength(0);
    if (outcome==='completion') {
      emit('A','tool_execution_start',{toolCallId:'write',toolName:'write',args:{path:'report.md',content:'done'}});
      emit('A','tool_execution_end',{toolCallId:'write',toolName:'write',isError:false,result:{}});
    }
    emit('A','message_completed',{id:'job-result',text:outcome==='completion'?'已写入。':'还缺审批编号。'});
    emit('A','agent_settled');
    await expect.poll(()=>inbox.length,{timeout:5000}).toBe(1);
    expect(inbox[0].text).toMatch(/^「仅信息通知」/u);
    const reply='进度回信，下一步请核对。';
    emit('A','message_completed',{id:'review-reply',text:reply});
    app.finish(0,reply);
    await source.wait(f=>f.type==='mishu_report' && /补报.*全局复盘.*进度回信/su.test(f.entry.text));
    const done=outcome==='completion';
    await expect.poll(reports,{timeout:3000}).toContainEqual(expect.stringMatching(done
      ? /已完成「生成 report\.md」.*验收记录/u : /等待文字输入.*还缺审批编号.*继续监督/u));
    expect(reports()).toHaveLength(3);
    expect((await post(host,{action:'openRoster'})).watchedIds).toEqual(done?[]:['A']);
    expect(inbox).toHaveLength(1);
  } finally {target.socket.close();await app.close();await cleanRosterTemp(root);}
},35_000);

it.each(['granted','late grant','withdrawn','different blocker'])('uses only the original wait and permit after an intervening inquiry (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A']);
  const {host,source,emit,inbox}=app;
  const target=await open(host,'A');
  const grant='授权解决 A 的阻塞「连接超时」';
  const plan='按原清单核对接口';
  const reason=mode==='different blocker'?'缺少编号':'连接超时';
  const reports=()=>source.frames.filter(f=>f.type==='mishu_report').map(f=>f.entry.text);
  try {
    await source.ask('A 完成「'+plan+'」后告诉我');
    if (mode!=='late grant') await source.ask(grant);
    target.send({type:'prompt',requestId:'work',text:plan});
    await target.wait(f=>f.event?.type==='agent_start' && f.requestId==='work');
    expect(await source.ask('全局复盘')).toContain('询问已排队');
    emit('A','message_completed',{id:'job-result',text:'阻塞：'+reason+'。'});
    emit('A','agent_settled');
    await source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('阻塞：'+reason));
    await expect.poll(()=>inbox.map(i=>i.text)).toEqual([expect.stringMatching(/^「仅信息通知」/u)]);
    if (mode==='withdrawn') await source.ask('撤销 A 的解阻授权');
    if (mode==='late grant') await source.ask(grant);
    // The inquiry's own reply must never become a qualifying business stop.
    const reply='阻塞：连接超时。';
    emit('A','message_completed',{id:'review-reply',text:reply});
    app.finish(0,reply);
    await source.wait(f=>f.type==='mishu_report' && /补报.*全局复盘.*连接超时/su.test(f.entry.text));
    if (mode==='granted'||mode==='late grant') {
      await expect.poll(()=>inbox.map(i=>i.text),{timeout:3000}).toEqual([
        expect.stringMatching(/^「仅信息通知」/u),expect.stringMatching(/^「授权执行」.*按原清单核对接口.*仅针对「连接超时」/su)]);
      emit('A','message_completed',{id:'retry-result',text:'仍然没有响应。'});
      emit('A','agent_settled');
      await source.wait(f=>f.type==='mishu_report' && /仍然没有响应.*请您决定.*不再自动重试/u.test(f.entry.text));
      expect(inbox).toHaveLength(2);
    } else {
      await source.ask('早上好');
      expect(inbox).toHaveLength(1);
    }
    expect(reports().filter(text=>text.includes('等待文字输入'))).toHaveLength(inbox.length);
    expect(reports().join('')).not.toMatch(/未能送出|未能确认本次解阻/u);
  } finally {target.socket.close();await app.close();await cleanRosterTemp(root);}
},35_000);

it.each(['Stop','restart'])('does not launch a delayed intervention after %s or renew it on another review',async boundary=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let app=await desk(root,['A']);
  let target=await open(app.host,'A');
  const plan='按原清单核对接口';
  const grant='授权解决 A 的阻塞「连接超时」';
  const start=async (requestId:string)=>{
    target.send({type:'prompt',requestId,text:plan});
    await target.wait(f=>f.event?.type==='agent_start' && f.requestId===requestId);
  };
  const blocked=(id:string)=>{
    app.emit('A','message_completed',{id,text:'阻塞：连接超时。'});
    app.emit('A','agent_settled');
  };
  const attempts=()=>app.inbox.filter(i=>i.text.includes('「授权执行」'));
  try {
    await app.source.ask('A 完成「'+plan+'」后告诉我');
    await app.source.ask(grant);
    await start('work');
    expect(await app.source.ask('全局复盘')).toContain('询问已排队');
    expect(await app.source.ask('全局复盘')).toContain('本次未另发询问');
    blocked('initial');
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('已登记一次解阻尝试'));
    await expect.poll(()=>app.inbox.map(i=>i.text)).toEqual([expect.stringMatching(/^「仅信息通知」/u)]);
    if (boundary==='Stop') {
      target.send({type:'abort',requestId:'owner-stop'});
      await target.wait(f=>f.type==='ack' && f.operation==='abort');
      await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('未能送出本次解阻指令'));
    } else {
      target.socket.close();
      await app.close();
      app=await desk(root,['A']);
      await app.source.wait(f=>f.type==='history');
      expect(app.actions).not.toContain('open:A');
      target=await open(app.host,'A');
    }
    expect(attempts()).toHaveLength(0);
    await start('owner-resumed');
    blocked('again');
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('不再自动重试'));
    expect(attempts()).toHaveLength(0);
    await app.source.ask('撤销 A 的解阻授权');
    await app.source.ask(grant);
    await expect.poll(attempts,{timeout:3000}).toHaveLength(1);
    expect(attempts()[0].text).toContain(plan);
  } finally {target.socket.close();await app.close();await cleanRosterTemp(root);}
},35_000);

it('shows the same prior progress on WeChat and in Coffee while waiting for a newer update',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A','D']);
  const mobile=phone();
  app.fixture.continuation=true;
  try {
    await pair(settings(app));
    mobile.ask('712','全局复盘');
    await app.source.wait(f=>f.type==='mishu_report');
    const first=app.source.frames.find(f=>f.type==='mishu_report').entry.text;
    expect(first).toMatch(/此前.*接口已完成，下一步联调。.*最近要求.*继续.*等待回信/u);
    expect(first).not.toContain('不可外发');
    expect((await mobile.reply(0)).text).toBe(first);
    expect(app.actions).not.toContain('read:outside');
    expect(app.inbox.map(entry=>entry.id)).toEqual(['A']);
    app.finish(0,'联调已通过，下一步验收。');
    const late=await mobile.reply(1);
    expect(late.context).toBe('reply-712');
    expect(late.text).toContain('联调已通过，下一步验收。');
    expect(late.text).not.toContain('下一步联调');
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text===late.text);
    expect(app.inbox).toHaveLength(1);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},35_000);

it('a review keeps prior progress after an acknowledgement on both WeChat and Coffee',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A','C','D']);
  const mobile=phone();
  app.fixture.acknowledged=true;
  try {
    await pair(settings(app));
    mobile.ask('713','全局复盘');
    await app.source.wait(f=>f.type==='mishu_report');
    const first=app.source.frames.find(f=>f.type==='mishu_report').entry.text;
    const phoneReport=await mobile.reply(0);
    for (const report of [first,phoneReport.text]) {
      expect(report).toMatch(/同名.*A.*此前.*已校验17项，下一步签字。.*最近要求.*继续校验.*缺少关键进展.*等待回信/u);
      expect(report).toMatch(/C.*验收通过，下一步通知团队/u);
      expect(report).not.toMatch(/不可外发|Agent 自报：收到/u);
    }
    expect(phoneReport.text).toBe(first);
    expect(app.inbox.map(entry=>entry.id)).toEqual(['A']);
    app.finish(0,'已校验20项，下一步交付。');
    const late=await mobile.reply(1);
    expect(late.context).toBe('reply-713');
    expect(late.text).toContain('已校验20项，下一步交付。');
    expect(late.text).not.toMatch(/17项|签字|通知团队/u);
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text===late.text);
    expect(app.inbox).toHaveLength(1);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},35_000);

it.each(['pending','aborted','withdrawn'])('retains the committed Web review and only eligible late answers (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A','C']);
  const {source,secretaryId,host}=app;
  app.fixture.holdAcknowledgment=true;
  try {
    source.send({type:'prompt',requestId:'review-web',text:'帮我复盘一下全局情况'});
    await source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('等待回信') && f.entry.text.includes('验收通过'));
    await source.wait(f=>f.event?.type==='agent_start');
    expect(source.frames.some(f=>f.event?.type==='agent_settled')).toBe(false);
    expect(app.inbox.map(q=>q.id)).toEqual(['A']);
    if (mode==='aborted') {
      app.emit(secretaryId,'agent_settled',{aborted:true});
      await source.wait(f=>f.event?.type==='agent_settled');
    }
    if (mode==='withdrawn') {
      await select(host,['C']);
      await select(host,['A','C']);
    }
    app.finish(0,'原询问的迟答，下一步提交清单。');
    const reports=()=>source.frames.filter(f=>f.type==='mishu_report');
    if (mode!=='withdrawn') {
      await expect.poll(()=>reports().map(f=>f.entry.text).join('\n'),{timeout:3_000})
        .toMatch(/同名.*A.*补报.*帮我复盘一下全局情况.*原询问的迟答/su);
      expect(reports().at(-1).sessionId).toBe(secretaryId);
      expect(reports().at(-1).entry.text).not.toContain('验收通过');
    }
    if (mode!=='aborted') {
      app.emit(secretaryId,'agent_settled');
      await source.wait(f=>f.event?.type==='agent_settled');
    }
    expect(reports()).toHaveLength(mode==='withdrawn'?1:2);
    expect(app.actions.filter(a=>a==='audit:A')).toHaveLength(mode==='withdrawn'?0:1);
    expect(app.inbox).toHaveLength(1);
  } finally {await app.close();await cleanRosterTemp(root);}
},30_000);

it('recovers a Web review after restart from the original run without repeating the inquiry',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const answers=new Map<string,string>();
  let app=await desk(root,['A'],answers);
  app.fixture.holdAcknowledgment=true;
  try {
    const {source,secretaryId}=app;
    source.send({type:'prompt',requestId:'review-restart',text:'全局复盘'});
    await source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('等待回信'));
    await source.wait(f=>f.event?.type==='agent_start');
    expect(app.inbox.map(q=>q.id)).toEqual(['A']);
    const {runId}=app.inbox[0];
    await app.close();
    answers.set(runId,'断线后联调完成，下一步交接。');
    app=await desk(root,['A'],answers);
    expect(app.secretaryId).toBe(secretaryId);
    const entries=()=>app.source.frames.flatMap(f=>f.type==='history'?f.entries:f.type==='mishu_report'?[f.entry]:[]);
    await expect.poll(()=>entries().some(e=>/同名.*A.*补报.*全局复盘.*断线后联调完成/su.test(e.text)),{timeout:5_000}).toBe(true);
    expect(app.actions.filter(a=>a==='audit:A')).toHaveLength(1);
    expect(app.inbox).toEqual([]);
    await app.close();
    app=await desk(root,['A'],answers);
    await app.source.wait(f=>f.type==='history');
    expect(entries().filter(e=>e.text?.includes('断线后联调完成'))).toHaveLength(1);
    expect(app.actions).not.toContain('audit:A');
    expect(app.inbox).toEqual([]);
  } finally {await app.close();await cleanRosterTemp(root);}
},30_000);

it('keeps the committed review’s late reply in Coffee after expiry even with a stalled acknowledgment',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  const app=await desk(root,['A']);
  const mobile=phone();
  app.fixture.holdAcknowledgment=true;
  try {
    await pair(settings(app));
    mobile.ask('711','全局复盘');
    expect((await mobile.reply(0)).text).toContain('等待回信');
    now+=3_600_001;
    app.finish(0,'窗口保留的答复。');
    await expect.poll(()=>app.source.frames.some(f=>f.type==='mishu_report' &&
      f.entry.text.includes('窗口保留的答复')),{timeout:3_000}).toBe(true);
    expect(mobile.sent).toHaveLength(1);
  } finally {
    app.emit(app.secretaryId,'agent_settled');
    await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);
  }
},15_000);

it('renews from the last owner message, keeps expired supplements in Coffee and never revives an earlier window',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  const app=await desk(root,['A','C']);
  const mobile=phone();
  const call=settings(app);
  const status=async()=>(await call('wechatStatus')).json();
  try {
    await pair(call);
    mobile.ask('701','全局复盘');
    expect((await mobile.reply(0)).text).toContain('等待回信');
    now+=3_000_000;
    const renewed=mobile.ask('702','收到');
    await expect.poll(async()=>(await status()).lastUserAt,{timeout:5_000}).toBe(renewed);
    now+=600_001;
    app.finish(0,'续期后收到甲的回信。');
    const late=await mobile.reply(1);
    expect(late.context).toBe('reply-701');
    expect(late.text).toContain('续期后收到甲的回信');
    now=renewed+3_600_000;
    expect(await status()).toMatchObject({active:true,lastUserAt:renewed});
    now++;
    expect(await status()).toMatchObject({active:false,lastUserAt:renewed});
    mobile.ask('703','全局复盘');
    expect((await mobile.reply(2)).context).toBe('reply-703');
    now+=3_600_001;
    app.finish(1,'已过期。只能显示在秘书窗口。');
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('只能显示在秘书窗口'));
    mobile.ask('704','全局复盘');
    expect((await mobile.reply(3)).context).toBe('reply-704');
    expect(JSON.stringify(mobile.sent)).not.toContain('已过期');
    expect(app.inbox.map(m=>m.id)).toEqual(['A','A','A']);
    expect(await status()).toMatchObject({active:true,lastUserAt:now});
  } finally {await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},40_000);

it('filters a withdrawn task out of a queued aggregate and refuses its late reply after rejoining',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A','C']);
  const mobile=phone();
  app.fixture.continuation=true;
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  app.fixture.pause=async id=>{if (id==='C') await gate;};
  try {
    await pair(settings(app));
    mobile.ask('801','全局复盘');
    await expect.poll(()=>app.actions.includes('read:C'),{timeout:5_000}).toBe(true);
    await mobile.pause();
    release();
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('等待回信') &&
      f.entry.text.includes('接口已完成，下一步联调') && f.entry.text.includes('验收通过'));
    expect(mobile.sent).toEqual([]);
    await select(app.host,['C']);
    await select(app.host,['A','C']);
    app.finish(0,'旧关注期的回复');
    mobile.resume();
    const first=await mobile.reply(0);
    expect(first.text).toContain('验收通过');
    expect(first.text).not.toMatch(/同名|旧关注期|等待回信|接口已完成|联调|继续/u);
    await app.source.ask('早安');
    expect(app.source.frames.filter(f=>f.type==='mishu_report')).toHaveLength(1);
    expect(mobile.sent).toHaveLength(1);
  } finally {release();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},35_000);

it.each(['active','expired','rejoined'])('recovers a known unsent supplement only in its original scope (%s)',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let now=Date.now();
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
  let app=await desk(root,['A','C']);
  const mobile=phone();
  const status=async()=>(await settings(app)('wechatStatus')).json();
  try {
    await pair(settings(app));
    mobile.ask('811','全局复盘');
    await mobile.reply(0);
    await mobile.pause();
    app.finish(0,'重连前已收到回复。');
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('重连前已收到回复'));
    expect((await status()).lastReply).toBe('pending');
    if (mode==='expired') now+=3_600_001;
    if (mode==='rejoined') await select(app.host,['C']);
    await select(app.host,['A']);
    await app.close();
    mobile.resume();
    app=await desk(root,['A']);
    await app.source.wait(f=>f.type==='history' && JSON.stringify(f.entries).includes('重连前已收到回复'));
    await expect.poll(async()=>(await status()).lastReply,{timeout:6_000}).toBe(mode==='active'?'accepted':'cancelled');
    expect(app.inbox).toEqual([]);
    if (mode==='active') {
      expect(mobile.sent[1].text).toContain('重连前已收到回复');
      expect(mobile.sent[1].context).toBe('reply-811');
    } else expect(mobile.sent).toHaveLength(1);
    mobile.ask('812','全局复盘');
    expect((await mobile.reply(mode==='active'?2:1)).context).toBe('reply-812');
    expect(mobile.sent.filter(m=>m.text.includes('重连前已收到回复'))).toHaveLength(mode==='active'?1:0);
  } finally {await app.close();clock.mockRestore();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},40_000);

it('rejects an old batch code after rebinding and closes remaining admissions on unbind',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A','B']);
  const mobile=phone();
  const call=settings(app);
  const code=async (index:number)=>(await mobile.reply(index)).text.match(/批准复盘补问 [0-9a-f]{12}/u)![0];
  try {
    const prior=await pair(call);
    mobile.ask('821','全局复盘');
    const stale=await code(0);
    expect((await call('wechatUnbind',{pairId:prior})).ok).toBe(true);
    const current=await pair(call);
    mobile.ask('822',stale);
    expect((await mobile.reply(1)).text).not.toContain('已批准');
    expect(app.inbox).toEqual([]);
    mobile.ask('823','全局复盘');
    mobile.ask('824',await code(2));
    expect((await mobile.reply(3)).text).toContain('已批准');
    await expect.poll(()=>app.inbox.map(i=>i.id),{timeout:5_000}).toEqual(['A']);
    expect((await call('wechatUnbind',{pairId:current})).ok).toBe(true);
    app.finish(0,'已发出的任务回信仍归窗口。');
    await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('已发出的任务回信仍归窗口'));
    await app.source.ask('早安');
    expect(mobile.sent).toHaveLength(4);
    expect(app.inbox.map(i=>i.id)).toEqual(['A']);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},40_000);

it('never sends an uncertain supplement twice or grants a changed replay after reconnect',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let app=await desk(root,['A']);
  const mobile=phone();
  const status=async()=>(await settings(app)('wechatStatus')).json();
  try {
    await pair(settings(app));
    mobile.ask('831','全局复盘');
    await mobile.reply(0);
    mobile.loseNextReceipt();
    app.finish(0,'原问题只有这一次补报。');
    expect((await mobile.reply(1)).text).toContain('只有这一次补报');
    await expect.poll(async()=>(await status()).lastReply,{timeout:5_000}).toBe('unknown');
    await app.close();
    app=await desk(root,['A']);
    mobile.ask('831','派工给A：不应执行');
    mobile.ask('832','全局复盘');
    expect((await mobile.reply(2)).context).toBe('reply-832');
    expect((await status()).conflicts).toBe(1);
    expect(app.inbox).toHaveLength(1);
    expect(app.inbox[0].text).toMatch(/^「仅信息通知」/u);
    expect(mobile.sent.map(m=>m.context)).toEqual(['reply-831','reply-831','reply-832']);
    expect(new Set(mobile.sent.map(m=>m.id)).size).toBe(3);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},35_000);

it('gates a finite mixed survey behind its original approval and starts each authorized Pi at most once',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root);
  const {source,actions,inbox,finish,secretaryId}=app;
  try {
    await source.ask('持续关注 C');
    const first=await source.ask('全局复盘','batch-one');
    expect(first).toMatch(/C.*codex.*持续.*验收通过，下一步通知团队/u);
    expect(first).toMatch(/D.*无法核实/u);
    expect(first).not.toMatch(/不可外发|outside|等待回信|已向该 Agent/u);
    expect(first).toMatch(/A.*fixture\/A.*待批准/u);
    expect(first).toMatch(/B.*fixture\/B.*截断.*待批准/u);
    expect(first).toMatch(/最多 2.*并发 1.*共享.*费用/u);
    const approval=first.match(/批准复盘补问 [0-9a-f]{12}/u)![0];
    await source.ask('批准');
    await source.ask('不要'+approval);
    expect(inbox).toEqual([]);
    expect(actions.filter(a=>a.startsWith('open:'))).toEqual(['open:'+secretaryId]);
    await source.ask(approval);
    await expect.poll(()=>inbox.map(x=>x.id)).toEqual(['A']);
    await source.ask(approval);
    expect(inbox).toHaveLength(1);
    finish(0,'甲回信，下一步汇总。');
    await source.wait(f=>f.type==='mishu_report'&&/同名.*A.*补报.*全局复盘.*甲回信/su.test(f.entry.text));
    await expect.poll(()=>inbox.map(x=>x.id)).toEqual(['A','B']);
    finish(1,'乙回信，待用户确认。');
    await source.wait(f=>f.type==='mishu_report'&&/同名.*B.*补报.*全局复盘.*乙回信/su.test(f.entry.text));
    await source.ask(approval);
    expect(inbox).toHaveLength(2);
    for (const input of inbox) expect(input.text).toMatch(/^「仅信息通知」/u);
    expect(actions.filter(a=>a.startsWith('work:')).sort()).toEqual(['work:A','work:B','work:C']);
    expect(actions).not.toContain('read:outside');
    source.send({type:'prompt',requestId:'batch-one',text:'全局复盘'});
    await source.wait(f=>f.type==='error'&&f.requestId==='batch-one');
    expect(inbox).toHaveLength(2);
  } finally {await app.close();await cleanRosterTemp(root);}
},50000);

it('keeps the sole batch slot occupied until a removed in-flight target really stops',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root);
  try {
    const first=await app.source.ask('全局复盘');
    const approval=first.match(/批准复盘补问 [0-9a-f]{12}/u)![0];
    await app.source.ask(approval);
    await expect.poll(()=>app.inbox.map(x=>x.id)).toEqual(['A']);
    await select(app.host,['B','C','D']);
    await app.source.ask('早上好');
    expect(app.inbox.map(x=>x.id)).toEqual(['A']);
    app.finish(0,'已离开名单的回复');
    await expect.poll(()=>app.inbox.map(x=>x.id)).toEqual(['A','B']);
    app.finish(1,'剩余项目已复核，下一步发版。');
    await app.source.wait(f=>f.type==='mishu_report'&&f.entry.text.includes('剩余项目已复核'));
    expect(JSON.stringify(app.source.frames)).not.toContain('已离开名单的回复');
  } finally {await app.close();await cleanRosterTemp(root);}
},35000);

it('reads the same synthetic records for one and ten selected conversations without waking any target',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const ids=Array.from({length:10},(_,i)=>'ship-'+i);
  const app=await desk(root,ids);
  try {
    for (const count of [10,1]) {
      const selected=ids.slice(0,count);
      if (count===1) await select(app.host,selected);
      const before=app.actions.length;
      const asked=Date.now();
      const first=await app.source.ask('全局复盘');
      const actions=app.actions.slice(before);
      const work=actions.filter(a=>a.startsWith('work:'));
      expect(work.sort()).toEqual(selected.map(id=>'work:'+id));
      expect(actions.filter(a=>a.startsWith('read:') && a!=='read:'+app.secretaryId).sort()).toEqual(selected.map(id=>'read:'+id));
      const rows=first.split('\n').filter(line=>line.startsWith('【'));
      expect(rows).toHaveLength(count);
      const expected=[
        /^【北堤 · ship-0 · .*】.*护栏已修复，等待复检。$/u,
        /^【东港 · ship-1 · .*】.*收齐 7 份舱单，准备归档。$/u,
        /^【南闸 · ship-2 · .*】.*水位偏高，等潮退。$/u,
        /^【西渡 · ship-3 · .*】.*班次已确认，待售票。$/u,
        /^【白塔 · ship-4 · .*】.*灯具已换，今晚试灯。$/u,
        /^【青湾 · ship-5 · .*】.*清淤过半，明早继续。$/u,
        /^【大桥 · ship-6 · .*】.*桥面已干，准备划线。$/u,
        /^【沙洲 · ship-7 · .*】.*发现浅滩，待改航线。$/u,
        /^【船厂 · ship-8 · .*】.*焊接完成，待测压。$/u,
        /^【仓库 · ship-9 · .*】.*盘点少 2 箱，需对账。$/u,
      ];
      for (const fact of expected.slice(0,count)) expect(rows).toContainEqual(expect.stringMatching(fact));
      expect(first).not.toContain('不可外发');
      expect(app.inbox).toHaveLength(0);
      expect(app.actions.filter(a=>a.startsWith('open:'))).toEqual(['open:'+app.secretaryId]);
      console.info('synthetic review timing',{count,asked,first:Date.now(),reads:work.length,wakes:app.inbox.length});
    }
  } finally {await app.close();await cleanRosterTemp(root);}
},35000);

it('folds an already settled exact answer into the first review without sending a redundant supplement',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root,['A','C']);
  try {
    app.fixture.immediate='A';
    await app.source.ask('全局复盘','instant');
    await app.source.ask('早安');
    const reports=app.source.frames.filter(f=>f.type==='mishu_report');
    expect(reports[0].entry.text).toContain('本次秒回，下一步汇总。');
    expect(reports[0].entry.text).toContain('验收通过');
    expect(reports[0].entry.text).not.toContain('等待回信');
    expect(reports).toHaveLength(1);
    expect(app.inbox).toHaveLength(1);
    expect(app.actions.filter(a=>a==='audit:A')).toHaveLength(1);
  } finally {await app.close();await cleanRosterTemp(root);}
},25000);

it('drops withdrawn epochs before the review and supplement while unrelated items survive reconnect',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let app=await desk(root,['A','C']);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  try {
    const {source,host,actions,fixture}=app;
    fixture.pause=async id=>{if (id==='C') await gate;};
    const pending=source.ask('全局复盘','before-remove');
    await expect.poll(()=>actions.includes('work:A')&&actions.includes('read:C')).toBe(true);
    await select(host,['C','B']);
    release();
    const text=await pending;
    expect(text).toContain('验收通过');
    expect(text).not.toContain('同名');
    expect(actions).not.toContain('work:B');
    expect(app.inbox).toHaveLength(0);
    await select(host,['A','C']);
    const again=await source.ask('全局复盘','late-remove');
    expect(again).toContain('等待回信');
    expect(app.inbox.map(x=>x.id)).toEqual(['A']);
    await select(host,['C']);
    await select(host,['A','C']);
    app.finish(0,'旧代次回信不可见');
    await app.close();
    app=await desk(root);
    await app.source.wait(f=>f.type==='history');
    const entries=app.source.frames.find(f=>f.type==='history').entries.filter((e:any)=>e.id.startsWith('mishu-report:'));
    expect(entries.filter((e:any)=>e.text.includes('验收通过'))).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toContain('旧代次回信不可见');
    app.source.send({type:'prompt',requestId:'late-remove',text:'A进度'});
    await app.source.wait(f=>f.type==='error'&&f.requestId==='late-remove');
    expect(app.inbox).toHaveLength(0);
  } finally {release();await app.close();await cleanRosterTemp(root);}
},40000);

it.each(['stop','change','capacity'])('stops new review admissions on %s without retrying the approval',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app=await desk(root);
  const {source,inbox,fixture,liveModels}=app;
  try {
    const first=await source.ask('全局复盘');
    const approval=first.match(/批准复盘补问 [0-9a-f]{12}/u)![0];
    if (mode==='change') liveModels.set('A','replacement');
    if (mode==='capacity') fixture.failure='A';
    await source.ask(approval);
    if (mode==='stop') {
      await expect.poll(()=>inbox.map(x=>x.id)).toEqual(['A']);
      const stopped=await source.ask(approval.replace('批准','停止'));
      expect(stopped).toContain('已停止');
      app.finish(0,'已接收项目可存档。');
      await source.wait(f=>f.type==='mishu_report'&&f.entry.text.includes('已接收项目可存档'));
    } else {
      await source.wait(f=>f.type==='mishu_report'&&f.entry.text.includes('已停止'));
    }
    await source.ask(approval);
    expect(inbox.map(row=>row.id)).toEqual(mode==='change'?[]:['A']);
    expect(app.actions).not.toContain('open:B');
  } finally {await app.close();await cleanRosterTemp(root);}
},35000);
