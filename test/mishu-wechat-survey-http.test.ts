import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {begin, pair, phone, post} from './fixtures/mishu-wechat.js';
import {openWindow, setupMixedReview} from './fixtures/mishu-survey.js';

it('routes a late answer to the named progress inquiry without punctuation on a newly paired phone',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await setupMixedReview(root);
  const mobile = phone();
  let window:Awaited<ReturnType<typeof openWindow>>|undefined;
  try {
    const {secretaryId,call} = await begin(app.host,app.targetId);
    window = await openWindow(app.host,secretaryId);
    await pair(call);
    const asked = mobile.ask('304','海港进展如何了');
    expect((await mobile.reply(0)).text).toContain('等待回信');
    app.finish();
    await window.wait(f=>f.type==='mishu_report' && f.entry.text.includes('已核对六项'));
    expect(await (await call('wechatStatus')).json()).toMatchObject({active:true,lastUserAt:asked});
    const late = await mobile.reply(1);
    expect(late.context).toBe('reply-304');
    expect(late.text).toMatch(/海港进展如何了.*已核对六项/su);
    expect(mobile.sent).toHaveLength(2);
  } finally {app.finish();window?.socket.close();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},70_000);

it('answers a phone review before the missing Pi reply, then supplements that question once in both places',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await setupMixedReview(root);
  const {host,targetId,otherId,outside,trace} = app;
  const mobile = phone();
  let window:Awaited<ReturnType<typeof openWindow>>|undefined;
  try {
    const {secretaryId,call} = await begin(host,[targetId,otherId]);
    window = await openWindow(host,secretaryId);
    await pair(call);
    mobile.ask('301','持续关注东岸');
    await mobile.reply(0);
    const before = trace.length;
    const asked = mobile.ask('302','帮我复盘一下全局情况');
    const first = await mobile.reply(1);
    expect(first.context).toBe('reply-302');
    expect(first.text).toContain('已验收四项，下一步封存。');
    expect(first.text).toMatch(/海港.*按需.*等待回信/u);
    expect(first.text).toMatch(/东岸.*持续/u);
    expect(first.text).not.toContain(outside.id);
    expect(first.text).not.toContain('已核对六项');
    const events = trace.slice(before);
    const start = events.indexOf('start:'+targetId);
    expect(start).toBeGreaterThan(0);
    expect(events.slice(0,start).filter(e=>e.startsWith('work:')).sort()).toEqual(['work:'+targetId,'work:'+otherId].sort());
    expect(app.starts).toEqual([secretaryId,targetId]);
    expect(await (await post(host,{action:'openRoster'})).json()).toMatchObject({watchedIds:[otherId],selectedIds:[targetId,otherId]});
    expect(JSON.stringify(app.requests)).not.toMatch(/synthetic-secret|reply-302|alice@im|private-flow/u);
    await window.wait(f=>f.type==='mishu_report' && f.entry.text===first.text);
    const renewed = mobile.ask('303','收到');
    expect((await mobile.reply(2)).context).toBe('reply-303');
    app.finish();
    await window.wait(f=>f.type==='mishu_report' && f.entry.text.includes('已核对六项'));
    await expect.poll(()=>mobile.sent[3]?.context,{timeout:4500}).toBe('reply-302');
    const late = mobile.sent[3];
    expect(late.text).toContain('帮我复盘一下全局情况');
    expect(late.text).toContain('已核对六项，下一步检查泊位。');
    expect(late.text).toContain(targetId);
    expect(late.text).not.toContain(otherId);
    expect(window.frames.filter(f=>f.type==='mishu_report' && f.entry.text===late.text)).toHaveLength(1);
    expect(window.frames.filter(f=>f.type==='mishu_report')).toHaveLength(2);
    expect(await (await call('wechatStatus')).json()).toMatchObject({active:true,lastUserAt:renewed});
    expect(new Set(mobile.sent.map(s=>s.id)).size).toBe(4);
    expect(app.requests.filter(r=>JSON.stringify(r.messages.at(-1)).includes('仅信息通知'))).toHaveLength(1);
    console.info('synthetic iLink survey',{asked,first:first.at,late:late.at,events});
  } finally {app.finish();window?.socket.close();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},80_000);

it('asks only the named task once and keeps another task’s stops in the secretary window',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await setupMixedReview(root);
  const {host,targetId,otherId,outside,trace} = app;
  const mobile = phone();
  const sessions:Awaited<ReturnType<typeof openWindow>>[] = [];
  const open = async (id:string) => {
    const session = await openWindow(host,id);
    sessions.push(session);
    return session;
  };
  try {
    const {secretaryId,call} = await begin(host,[targetId,otherId]);
    const window = await open(secretaryId);
    await window.ask('持续关注东岸');
    const roster = async () => (await post(host,{action:'openRoster'})).json();
    const initial = await roster();
    expect(initial).toMatchObject({selectedIds:[targetId,otherId],watchedIds:[otherId]});
    await pair(call);
    const other = await open(otherId);
    await other.ask('检查东岸前一项');
    await window.wait(f=>f.type==='mishu_report' && f.entry.text.includes('东岸等待验收'));
    expect(mobile.sent).toEqual([]);
    const before = trace.length;
    const asked = mobile.ask('401','海港做到哪一步了');
    const first = await mobile.reply(0);
    expect(first.text).toMatch(/海港.*缺少关键进展.*等待回信/su);
    expect(first.text).not.toContain('东岸');
    expect(first.context).toBe('reply-401');
    expect(trace.slice(before).filter(e=>e.startsWith('work:'))).toEqual(['work:'+targetId]);
    expect(await (await call('wechatStatus')).json()).toMatchObject({active:true,lastUserAt:asked});
    await other.ask('检查东岸新一项');
    await window.wait(f=>f.type==='mishu_report' && f.entry.text.includes('东岸还缺泊位图'));
    expect(await roster()).toMatchObject({revision:initial.revision,selectedIds:[targetId,otherId],watchedIds:[otherId]});
    app.finish();
    const late = await mobile.reply(1);
    expect(late.context).toBe('reply-401');
    expect(late.text).toMatch(/海港.*补报.*海港做到哪一步了.*已核对六项/su);
    await window.wait(f=>f.type==='mishu_report' && f.entry.text===late.text);
    const target = await open(targetId);
    await target.ask('检查海港新一项');
    mobile.ask('402',outside.id+' 进度');
    expect((await mobile.reply(2)).context).toBe('reply-402');
    expect(trace).not.toContain('work:'+outside.id);
    expect(app.starts).not.toContain(outside.id);
    expect(JSON.stringify(mobile.sent)).not.toMatch(/东岸|泊位图|海港还缺签字/u);
    expect(window.frames.filter(f=>f.type==='mishu_report')).toHaveLength(3);
    const inquiries = app.requests.filter(r=>JSON.stringify(r.messages.at(-1)).includes('仅信息通知'));
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0].tools??[]).toEqual([]);
    expect(JSON.stringify(inquiries)).not.toMatch(/东岸|授权执行|reply-401/u);
  } finally {
    app.finish();
    sessions.forEach(session=>session.socket.close());
    await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);
  }
},105_000);

it('waits for precise phone approval of a multi-agent review and stops further contacts on request',async()=>{
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const app = await setupMixedReview(root,undefined,true);
  const {host,targetId,otherId,starts} = app;
  const mobile = phone();
  try {
    const {secretaryId,call} = await begin(host,[targetId,otherId]);
    await pair(call);
    mobile.ask('501','全局复盘');
    const first = await mobile.reply(0);
    expect(first.text.match(/fixture\/fixture/gu)).toHaveLength(2);
    expect(first.text).toMatch(/最多 2.*并发 1.*共享.*费用/u);
    const approval = first.text.match(/批准复盘补问 [0-9a-f]{12}/u)![0];
    mobile.ask('502','批准');
    await mobile.reply(1);
    expect(starts).toEqual([secretaryId]);
    mobile.ask('503',approval);
    const accepted = await mobile.reply(2);
    expect(accepted.text).toContain('已批准');
    expect(accepted.context).toBe('reply-503');
    // A launched Pi process can still be opening its conversation. Stop
    // only after the provider has actually received the first inquiry.
    const inquiries = ()=>app.requests.filter(r=>JSON.stringify(r.messages.at(-1)).includes('仅信息通知'));
    await expect.poll(()=>inquiries().length,{timeout:16_000}).toBe(1);
    expect(starts).toEqual([secretaryId,targetId]);
    mobile.ask('504',approval.replace('批准','停止'));
    expect((await mobile.reply(3)).text).toContain('已停止');
    app.finish();
    const late = await mobile.reply(4);
    expect(late.context).toBe('reply-501');
    expect(late.text).toContain('已核对六项');
    mobile.ask('505',approval);
    expect((await mobile.reply(5)).text).not.toContain('已批准');
    expect(starts).toEqual([secretaryId,targetId]);
    expect(inquiries()).toHaveLength(1);
  } finally {app.finish();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},95_000);

it('keeps a verified late Pi answer across a brain switch without transferring the old credential or phone context',async()=>{
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const home=join(root,'codex');
  const app=await setupMixedReview(root,undefined,false,home);
  const {host,targetId,otherId}=app;
  const mobile=phone();
  try {
    const {secretaryId,call}=await begin(host,[targetId,otherId]);
    await pair(call);
    mobile.ask('901','海港进展如何？');
    expect((await mobile.reply(0)).text).toContain('等待回信');
    const {env}=await host.mishuRuntime(undefined,secretaryId);
    const {brainToken,revision}=await (await post(host,{action:'openRoster'})).json();
    const changed=await post(host,{action:'switchBrain',secretaryId,brainToken,operationId:'switch',
      expectedRevision:revision,engine:'codex',provider:'codex',model:'gpt-fake-mini'});
    expect(changed.status).toBe(200);
    const old=await fetch(env.PI_COFFEE_MISHU_URL,{method:'POST',
      headers:{authorization:'Bearer '+env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
      body:JSON.stringify({action:'status',schemaVersion:1})});
    expect(old.status).toBe(401);
    app.finish();
    const late=await mobile.reply(1);
    expect(late.context).toBe('reply-901');
    expect(late.text).toContain('已核对六项');
    mobile.ask('902','东岸进展如何？');
    const current = await mobile.reply(2);
    expect(current.context).toBe('reply-902');
    const calls=await readFile(join(home,'mishu-input.jsonl'),'utf8');
    expect(calls).toContain('已验收四项');
    expect(calls).not.toMatch(/synthetic-secret|PI_COFFEE_MISHU_TOKEN|reply-90|海港进展如何|已核对六项/u);
    // The replacement engine can overlook its context. A verified reading
    // must still reach this request, without another inquiry or A's answer.
    expect(current.text).toContain('已验收四项，下一步封存。');
    expect(current.text).not.toMatch(/无本轮证据|已核对六项/u);
    expect(app.starts).not.toContain(otherId);
    const reopened = await openWindow(host,secretaryId);
    try {
      await reopened.wait(f=>f.type==='history');
      const entries = reopened.frames.find(f=>f.type==='history').entries;
      const answers = entries.filter((e:any)=>e.kind==='assistant');
      expect(answers.filter((e:any)=>e.text.includes(late.text))).toHaveLength(1);
      expect(answers.filter((e:any)=>e.text.includes(current.text))).toHaveLength(1);
      expect(answers.at(-1).text).toContain(current.text);
      expect(answers.at(-1).text).not.toContain('无本轮证据');
    } finally {reopened.socket.close();}
  } finally {app.finish();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},95_000);
