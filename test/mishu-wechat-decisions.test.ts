import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {once} from 'node:events';
import {channel} from 'node:diagnostics_channel';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket} from 'ws';
import {expect,it,vi} from 'vitest';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {begin,pair,phone,post} from './fixtures/mishu-wechat.js';
import {namedTask} from './fixtures/mishu-roster-add.js';
import {openWindow} from './fixtures/mishu-survey.js';

// Direct answers to user questions are separate from automatic stops.
const automaticStop=(f:any)=>f.type==='mishu_report' && f.entry.text.includes('停下') &&
  !f.entry.text.startsWith('本轮微信答复以核对结果为准。');

async function reopenedAnswers(host:Parameters<typeof openWindow>[0],secretaryId:string,user?:string) {
  const chat=await openWindow(host,secretaryId,user);
  try {
    await chat.wait(f=>f.type==='history');
    const entries=chat.frames.find(f=>f.type==='history').entries;
    return entries.filter((e:any)=>e.kind==='assistant').map((e:any)=>e.text) as string[];
  } finally {chat.socket.close();}
}

it('uses the complete title for a paired question after switching to the restricted brain',async ()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const home=join(root,'codex'),user='synthetic';
  const app=await setupRosterPi(root,user,undefined,home);
  const mobile=phone();
  let socket:WebSocket|undefined;
  try {
    const prefix='海图'.repeat(100), title=prefix+'北岸';
    const id=await namedTask(root,app.workspaces,title);
    const other=await namedTask(root,app.workspaces,prefix+'南岸');
    const {secretaryId,call}=await begin(app.host,id,user);
    socket=(await openWindow(app.host,secretaryId,user)).socket;
    const menu=await (await post(app.host,{action:'openRoster'},user)).json();
    expect((await post(app.host,{action:'switchBrain',secretaryId,brainToken:menu.brainToken,
      expectedRevision:menu.revision,operationId:'switch',engine:'codex',provider:'codex',model:'gpt-fake'},user)).status).toBe(200);
    await pair(call);
    mobile.ask('2991',prefix+'进展如何？');
    expect((await mobile.reply(0)).text).not.toContain(id);
    mobile.ask('2992',prefix+'南岸进展如何？');
    expect((await mobile.reply(1)).text).not.toContain(other);
    expect(app.reads.filter(t=>t!==secretaryId)).toEqual([]);
    mobile.ask('2993',title+'进展如何了？');
    const answer=(await mobile.reply(2)).text;
    expect(answer).toContain(id);
    expect(app.reads.filter(t=>t!==secretaryId)).toEqual([id]);
    const native=(await readFile(join(home,'mishu-input.jsonl'),'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const prompts=native.filter(row=>row.method==='turn/start').map(row=>row.params.collaborationMode.settings.developer_instructions);
    expect(prompts.at(-1)).toContain('此处是私有历史');
    expect(JSON.stringify(prompts)).not.toMatch(/北岸|南岸|synthetic-secret/);
    expect(JSON.stringify(prompts)).not.toContain(other);
  } finally {
    socket?.close(); await app.close(); vi.unstubAllGlobals(); await cleanRosterTemp(root);
  }
},90000);

it('answers a direct phone question about a verified stop without waking the target or repeating its report',async ()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const received:string[]=[];
  const user='synthetic';
  const respond=(request:any)=>{
    if (!JSON.stringify(request.messages.find((m:any)=>m.role==='user')).includes('完成海港接口检查'))
      return '模型未提供阻塞详情。';
    received.push(JSON.stringify(request.messages.findLast((m:any)=>m.role==='user')));
    return received.at(-1)!.includes('仅针对「连接超时」') ? '接口仍然连不上，等待响应超时。' : '阻塞：连接超时。';
  };
  let app=await setupRosterPi(root,user,respond);
  const mobile=phone();
  let socket:WebSocket|undefined;
  try {
    const {secretaryId,call}=await begin(app.host,app.targetId,user);
    await pair(call);
    const frames:any[]=[];
    socket=new WebSocket('ws://127.0.0.1:'+app.host.address().port+'/host',{headers:{
      authorization:'Bearer fixture','x-pi-coffee-user':user}});
    socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
    await once(socket,'open');
    const send=(frame:object)=>socket!.send(JSON.stringify({v:1,...frame}));
    send({type:'open',sessionId:secretaryId,nativeProtocol:1});
    await expect.poll(()=>frames.some(f=>f.type==='opened'),{timeout:20_000}).toBe(true);
    const plan='核对接口，保留原参数';
    send({type:'prompt',requestId:'task',text:'派工给海港：'+plan+'，做到完成再通知我。'});
    const stops=()=>frames.filter(automaticStop).map(f=>f.entry.text);
    await expect.poll(stops,{timeout:35_000}).toEqual([expect.stringMatching(/海港.*连接超时.*等待您的指令/u)]);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain(plan);
    expect(mobile.sent).toEqual([]);
    const status=async ()=>(await call('wechatStatus')).json();
    expect(await status()).toMatchObject({active:false});
    const at=mobile.ask('2901','海港为什么停了？');
    const answer=await mobile.reply(0);
    expect(answer.context).toBe('reply-2901');
    expect(answer.text).toMatch(/海港.*停.*连接超时.*是否.*按原计划.*一次/su);
    expect(answer.text).toContain(plan);
    expect(answer.text.length).toBeLessThanOrEqual(160);
    expect(await status()).toMatchObject({active:true,lastUserAt:at});
    expect(received).toHaveLength(1);
    expect(stops()).toHaveLength(1);
    expect(app.starts).toEqual([secretaryId,app.targetId]);
    const permit='授权解决海港的阻塞「连接超时」';
    mobile.ask('2902',permit+'吗？');
    await mobile.reply(1);
    mobile.ask('2903','好的');
    await mobile.reply(2);
    expect(received).toHaveLength(1);
    const approved=mobile.ask('2904',permit);
    const receipt=await mobile.reply(3);
    expect(receipt.context).toBe('reply-2904');
    expect(await status()).toMatchObject({active:true,lastUserAt:approved});
    await expect.poll(stops,{timeout:18_000}).toEqual([expect.any(String),
      expect.stringMatching(/海港.*响应超时.*决定.*不再自动重试/u)]);
    expect(received).toHaveLength(2);
    expect(received[1]).toContain(plan);
    expect(received[1]).toContain('「授权执行」');
    expect(received[1]).toContain('不得跳过验收');
    mobile.ask('2905','海港卡在哪里？');
    const again=await mobile.reply(4);
    expect(again.context).toBe('reply-2905');
    expect(again.text).toMatch(/海港.*响应超时.*连接超时.*决定.*不再自动重试/su);
    expect(again.text).toContain(plan);
    expect(receipt.text).toMatch(/已登记一次解阻尝试.*待核实/u);
    expect(mobile.sent).toHaveLength(5);
    expect(received).toHaveLength(2);
    expect(stops()).toHaveLength(2);
    expect(JSON.stringify(app.requests)).not.toMatch(/synthetic-secret|private-flow|reply-29|alice@im/u);
    const history=await reopenedAnswers(app.host,secretaryId,user);
    expect(history.at(-1)).toContain(again.text);
    expect(history.filter(text=>text.startsWith('本轮微信答复以核对结果为准。'))).toHaveLength(3);
    for (const checked of [answer.text,receipt.text,again.text])
      expect(history.filter(text=>text.includes(checked))).toHaveLength(1);
    if (process.env.PI_COFFEE_MISHU_BROWSER==='1') {
      const {checkDecisionView}=await import('./fixtures/mishu-decision-view.js');
      await checkDecisionView(app.host,user,secretaryId,stops(),[answer.text,receipt.text,again.text]);
    }
    // Reopening the isolated Host also adds a namesake. Read the original
    // target by its full ID, without another grant or another target turn.
    const original=app.targetId;
    socket.close();
    await app.close();
    app=await setupRosterPi(root,user,respond,join(root,'codex'));
    const roster=await (await post(app.host,{action:'openRoster'},user)).json();
    expect(roster).toMatchObject({secretaryId,selectedIds:[original],watchedIds:[original]});
    mobile.ask('2906',original+' 为什么停了？');
    const restored=await mobile.reply(5);
    expect(restored.context).toBe('reply-2906');
    expect(restored.text).toContain(original);
    expect(restored.text).toContain(plan);
    expect(restored.text).toMatch(/响应超时.*连接超时.*决定.*不再自动重试/su);
    expect(restored.text).not.toMatch(/是否允许|授权解阻/u);
    const change = await post(app.host,{action:'switchBrain',secretaryId,brainToken:roster.brainToken,
      expectedRevision:roster.revision,operationId:'switch-after-stop',engine:'codex',provider:'codex',model:'gpt-fake-mini'},user);
    expect(change.status).toBe(200);
    mobile.ask('2907',original+' 为什么停了？');
    expect((await mobile.reply(6)).text).toBe(restored.text);
    const edit = async (selectedIds:string[])=>{
      const {revision,rosterToken}=await (await post(app.host,{action:'openRoster'},user)).json();
      const result=await post(app.host,{action:'commitRoster',rosterToken,selectedIds,
        expectedRevision:revision,operationId:'after-stop-'+revision},user);
      expect(await result.json()).toMatchObject({selectedIds,watchedIds:[]});
    };
    await edit([]);
    const reads=app.reads.filter(id=>id===original).length;
    mobile.ask('2908',original+' 为什么停了？');
    expect((await mobile.reply(7)).text).toMatch(/未核实.*完整 ID/u);
    mobile.ask('2909','派工给 '+original+'：撤权后请勿投递。');
    expect((await mobile.reply(8)).text).toMatch(/未核实派工/u);
    expect(app.reads.filter(id=>id===original)).toHaveLength(reads);
    await edit([original]);
    mobile.ask('2910',original+' 进展如何？');
    const rejoined=await mobile.reply(9);
    expect(rejoined.text).toContain('响应超时');
    expect(rejoined.text).not.toMatch(/一次解阻|授权解阻|核对接口，保留原参数/u);
    expect(app.starts).toEqual([secretaryId]);
    expect(app.reads).not.toContain(app.targetId);
    expect(received).toHaveLength(2);
  } finally {
    socket?.close();
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},130_000);

it.each(['web','phone'])('keeps withheld assignments out of the original Pi conversation via %s',async channel=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const received:string[]=[];
  const app=await setupRosterPi(root,undefined,request=>{
    if (!JSON.stringify(request.messages.find((m:any)=>m.role==='user')).includes('完成海港接口检查'))
      return JSON.stringify(request.messages.at(-1).content);
    received.push(JSON.stringify(request.messages.findLast((m:any)=>m.role==='user')));
    return '已复核。';
  });
  let chat:Awaited<ReturnType<typeof openWindow>>|undefined;
  try {
    const {secretaryId,call}=await begin(app.host,app.targetId);
    const mobile=channel==='phone' ? phone() : undefined;
    if (mobile) await pair(call);
    else chat=await openWindow(app.host,secretaryId);
    const ask=async (text:string) => {
      if (mobile) {
        const index=mobile.sent.length;
        const id=String(29110+index);
        mobile.ask(id,text);
        const answer=await mobile.reply(index);
        expect(answer.context).toBe('reply-'+id);
        return answer.text;
      }
      const offset=chat!.frames.length;
      await chat!.ask(text);
      return JSON.stringify(chat!.frames.slice(offset).filter(f=>f.event?.type==='message_end' && f.event.message?.role==='assistant'));
    };
    const replies=[
      await ask('交给海港：只要汇报当前进展，不要执行。'),
      await ask('授权海港执行：核对编号，先别做，等我确认。'),
      await ask('派工给海港：复核清单；仅信息通知。'),
    ];
    const work='复核文档：保留 host:8080，不要执行部署脚本。';
    await ask('派工给海港：'+work);
    await expect.poll(()=>received.some(text=>text.includes(work)),{timeout:20_000}).toBe(true);
    expect(received).toEqual([expect.stringContaining(work)]);
    expect(received[0]).toContain('「授权执行」');
    expect(received[0]).not.toMatch(/不要执行。|核对编号|仅信息通知/u);
    for (const answer of replies) expect(answer).toMatch(/完整.*ID/u);
    expect(app.starts).toEqual([secretaryId,app.targetId]);
  } finally {
    chat?.socket.close();
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},120_000);

it('delivers only an explicitly assigned phone instruction to the selected ID even if a reply receipt is lost',async ()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const received:string[]=[];
  const app=await setupRosterPi(root,undefined,request=>{
    if (!JSON.stringify(request.messages.find((m:any)=>m.role==='user')).includes('完成海港接口检查'))
      return '模型声称所有任务都已完成。';
    received.push(JSON.stringify(request.messages.findLast((m:any)=>m.role==='user')));
    return '已核对接口，仍需验收。';
  });
  const mobile=phone();
  try {
    const outside=await namedTask(root,app.workspaces,'海港');
    const {secretaryId,call}=await begin(app.host,app.targetId);
    await pair(call);
    const ask=async (id:string,text:string)=>{
      const index=mobile.sent.length;
      mobile.ask(id,text);
      const answer=await mobile.reply(index);
      expect(answer.context).toBe('reply-'+id);
      return answer.text;
    };
    const prefix='派工给 '+app.targetId+'：';
    await ask('2911',prefix+'这个接口还能改吗？');
    await ask('2912',prefix+'仅信息通知，接口已更新');
    const ambiguous=await ask('2913','派工给海港：核实接口');
    await ask('2914','派工给 '+outside+'：改写原任务');
    await ask('2915','授权解决海港的阻塞「连接超时」');
    expect(received).toEqual([]);
    expect(app.starts).toEqual([secretaryId]);
    expect(ambiguous).toMatch(/完整.*ID/u);
    expect(ambiguous).not.toContain(outside);
    const work='核对接口，保留原参数，不得部署。';
    mobile.loseNextReceipt();
    const result=await ask('2916',prefix+work);
    const status=async ()=>(await call('wechatStatus')).json();
    await expect.poll(async ()=>(await status()).lastReply).toBe('unknown');
    await expect.poll(()=>received,{timeout:16_000}).toHaveLength(1);
    expect(received[0]).toContain('「授权执行」');
    expect(received[0]).toContain(work);
    expect(received[0]).not.toMatch(/这个接口还能改吗|仅信息通知|改写原任务/u);
    expect(result).not.toMatch(/模型声称|任务.*已完成/u);
    mobile.ask('2916',prefix+'篡改后重发');
    const receipt=await ask('2917','查询 '+app.targetId+' 派工回执');
    expect(receipt).toContain('已核对原生接收凭证');
    const history=await reopenedAnswers(app.host,secretaryId);
    expect(history.at(-1)).toContain(receipt);
    expect(history.at(-1)).not.toContain('模型声称所有任务都已完成');
    expect(await status()).toMatchObject({conflicts:1});
    const roster=await (await post(app.host,{action:'openRoster'})).json();
    expect((await post(app.host,{action:'commitRoster',rosterToken:roster.rosterToken,
      expectedRevision:roster.revision,operationId:'remove',selectedIds:[]})).status).toBe(200);
    await ask('2918',prefix+'撤权后继续');
    expect(received).toHaveLength(1);
    expect(app.starts).toEqual([secretaryId,app.targetId]);
    expect(app.reads).not.toContain(outside);
    expect(JSON.stringify(app.requests)).not.toMatch(/此处是私有历史|篡改后重发|synthetic-secret|reply-29/u);
    expect(mobile.sent).toHaveLength(8);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},140_000);

it('binds a short reply to one original wait, pairing, active hour and selected task among namesakes',async ()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const received:string[]=[];
  const app=await setupRosterPi(root,undefined,request=>{
    if (!JSON.stringify(request.messages.find((m:any)=>m.role==='user')).includes('完成海港接口检查'))
      return '普通答复。';
    received.push(JSON.stringify(request.messages.findLast((m:any)=>m.role==='user')));
    return '阻塞：连接超时。';
  });
  const mobile=phone();
  let socket:WebSocket|undefined;
  const now=Date.now;
  let elapsed=0;
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+elapsed);
  try {
    const other=await namedTask(root,app.workspaces,'海港');
    const {secretaryId,call}=await begin(app.host,app.targetId);
    const pairId=await pair(call);
    socket=new WebSocket('ws://127.0.0.1:'+app.host.address().port+'/host',{headers:{authorization:'Bearer fixture'}});
    const frames:any[]=[];
    socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
    await once(socket,'open');
    socket.send(JSON.stringify({v:1,type:'open',sessionId:secretaryId,nativeProtocol:1}));
    await expect.poll(()=>frames.some(f=>f.type==='opened'),{timeout:20_000}).toBe(true);
    const stops=()=>frames.filter(automaticStop);
    let n=2920;
    const ask=async (text:string)=>{
      const index=mobile.sent.length,id=String(++n);
      mobile.ask(id,text);
      const reply=await mobile.reply(index);
      expect(reply.context).toBe('reply-'+id);
      return reply.text;
    };
    const status=async ()=>(await call('wechatStatus')).json();
    const plan='核对接口，保留原参数',dispatch='派工给 '+app.targetId+'：'+plan;
    await ask(dispatch+'，做到完成再通知我。');
    await expect.poll(stops,{timeout:20_000}).toHaveLength(1);
    expect(await status()).toMatchObject({active:false});
    expect(received).toHaveLength(1);
    const decision=async ()=>{
      const brief=await ask(app.targetId+' 为什么停了？');
      expect(brief).toContain('连接超时');
      expect(brief).not.toContain(other);
      expect(brief).toContain(app.targetId);
      const reference=brief.match(/授权解阻 [a-f0-9]{12}/u)?.[0];
      expect(reference).toBeDefined();
      return reference!;
    };
    const expired=await decision();
    elapsed+=3_600_001;
    expect(await status()).toMatchObject({active:false});
    expect(await ask(expired)).toMatch(/失效.*未/u);
    const oldPair=await decision();
    expect(oldPair).not.toBe(expired);
    expect((await call('wechatUnbind',{pairId})).ok).toBe(true);
    await pair(call);
    const oldWait=await decision();
    expect(await ask(oldPair)).toMatch(/失效.*未/u);
    expect(received).toHaveLength(1);
    await ask(dispatch);
    await expect.poll(stops,{timeout:15_000}).toHaveLength(2);
    const current=await decision();
    expect(current).not.toBe(oldWait);
    expect(await ask(oldWait)).toMatch(/失效.*未/u);
    await ask(current+'吗？');
    await ask('授权解决海港的阻塞「连接超时」');
    expect(received).toHaveLength(2);
    expect(await ask(current)).toContain('已登记一次解阻尝试');
    await expect.poll(stops,{timeout:18_000}).toHaveLength(3);
    expect(received[2]).toContain('仅针对「连接超时」');
    expect(received[2]).toContain(plan);
    expect(await ask(current)).toMatch(/失效.*未/u);
    expect(received).toHaveLength(3);
    expect(stops().at(-1)?.entry.text).toContain('不再自动重试');
    expect(app.starts).toEqual([secretaryId,app.targetId]);
    expect(app.reads).not.toContain(other);
  } finally {
    clock.mockRestore();
    socket?.close();
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},180_000);

it('cancels an unsent on-demand blocker brief on removal and cannot reuse it after reconnect or rejoining',async ()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  let hold=false, release:(()=>void)|undefined;
  const received:string[]=[];
  const app=await setupRosterPi(root,undefined,async request=>{
    if (JSON.stringify(request.messages.find((m:any)=>m.role==='user')).includes('完成海港接口检查')) {
      received.push(JSON.stringify(request.messages.findLast((m:any)=>m.role==='user')));
      return '阻塞：缺少验收编号。';
    }
    if (hold) {
      hold=false;
      await new Promise<void>(resolve=>{release=resolve;});
    }
    return '模型猜测任务已解决。';
  });
  const mobile=phone();
  try {
    const {call}=await begin(app.host,app.targetId);
    await pair(call);
    const status=async ()=>(await call('wechatStatus')).json();
    const roster=async ()=>(await post(app.host,{action:'openRoster'})).json();
    const edit=async (operationId:string,selectedIds:string[])=>{
      const current=await roster();
      const response=await post(app.host,{action:'commitRoster',rosterToken:current.rosterToken,
        expectedRevision:current.revision,operationId,selectedIds});
      expect(response.status).toBe(200);
    };
    mobile.ask('2961','派工给海港：核对验收清单');
    await mobile.reply(0);
    await expect.poll(()=>received,{timeout:15_000}).toHaveLength(1);
    mobile.ask('2962','海港为什么停了？');
    const brief=await mobile.reply(1);
    expect(brief.text).toMatch(/海港.*缺少验收编号.*决定/su);
    expect(brief.text).not.toMatch(/授权解阻|尝试解决|猜测/u);
    expect((await roster()).watchedIds).toEqual([]);
    hold=true;
    mobile.ask('2963','海港卡在哪里？');
    await expect.poll(()=>!!release,{timeout:15_000}).toBe(true);
    await mobile.pause();
    release!();
    await expect.poll(async ()=>(await status()).lastReply,{timeout:10_000}).toBe('pending');
    await edit('drop-pending-brief',[]);
    mobile.resume();
    await expect.poll(async ()=>(await status()).lastReply,{timeout:15_000}).toBe('cancelled');
    expect(mobile.sent).toHaveLength(2);
    const display=channel('pi-coffee.mishu.display-history.lookup');
    let audits=0;
    const count=(event:unknown)=>{if ((event as {id:string}).id===app.targetId) audits++;};
    const reads=app.reads.filter(id=>id===app.targetId).length;
    const trace=app.trace.length;
    display.subscribe(count);
    try {
      // A live Chat is indexed even with no phone input. Attribute every
      // native read, with zero allowance for a secretary history/work read.
      await expect.poll(()=>audits,{timeout:8_000}).toBeGreaterThan(0);
      expect(app.reads.filter(id=>id===app.targetId)).toHaveLength(reads+audits);
      mobile.ask('2964','海港为什么停了？');
      const unavailable=await mobile.reply(2);
      expect(unavailable.text).toMatch(/核对.*完整.*ID/u);
      expect(unavailable.text).not.toMatch(/猜测|缺少验收编号/u);
      expect(app.reads.filter(id=>id===app.targetId)).toHaveLength(reads+audits);
      // A plain progress question must not let the model invent a result
      // about the revoked task in either the native transcript or iLink.
      const before=app.requests.length;
      mobile.ask('2966',app.targetId+' 进展如何？');
      const refused=await mobile.reply(3);
      expect(refused.context).toBe('reply-2966');
      expect(refused.text).toMatch(/核对.*完整.*ID/u);
      expect(refused.text).not.toMatch(/猜测|已解决|缺少验收编号/u);
      expect(refused.text).not.toContain(app.targetId);
      expect(app.requests).toHaveLength(before);
      expect(app.reads.filter(id=>id===app.targetId)).toHaveLength(reads+audits);
      expect(app.trace.slice(trace)).not.toContain('work:'+app.targetId);
    } finally {display.unsubscribe(count);}
    await edit('rejoin',[app.targetId]);
    mobile.ask('2965','海港为什么停了？');
    const fresh=await mobile.reply(4);
    expect(fresh.context).toBe('reply-2965');
    expect(fresh.text).toContain('缺少验收编号');
    expect(mobile.sent.some(row=>row.context==='reply-2963')).toBe(false);
    expect(received).toHaveLength(1);
    expect((await roster()).watchedIds).toEqual([]);
  } finally {
    release?.();
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},120_000);
