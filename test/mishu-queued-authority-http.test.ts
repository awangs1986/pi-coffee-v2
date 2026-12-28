import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {expect,it,vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';
import {begin,pair,phone,post} from './fixtures/mishu-wechat.js';
import {openWindow} from './fixtures/mishu-survey.js';

// Only the native adapter and the paired phone are synthetic. Keep the
// actual Web queue, private runtime, roster writer and iLink inbox.
async function desk(channel:string, selected=['A','B']) {
  const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const workspaces=new Workspaces(join(root,'projects'));
  const titles=new Map([['A','海港'],['B','码头'],['C','车站']]);
  for (const id of titles.keys()) await workspaces.createChatConversation(id);
  const listeners=new Map<string,(event:unknown)=>void>();
  const emit=(id:string,type:string,fields={})=>listeners.get(id)!({type,...fields});
  const projections:any[]=[],received:{id:string;text:string}[]=[];
  const reads:string[]=[];
  let host:HostServer;
  const factory:import('../src/host/agent-adapter.js').AgentSessionFactory={
    list:async()=>[...titles].map(([id,name])=>({id,name,messageCount:1,preview:'',
      createdAt:'2026-12-24',updatedAt:'2026-12-24'})),
    delete:async()=>false,supportsDispatchCorrelation:async()=>true,
    readHistory:async id=>{
      if (titles.has(id)) reads.push(id);
      return {binding:'pi:'+id+':fixture',sourceGeneration:'1',sourceFreshness:'current',
        checkedAt:new Date().toISOString(),history:{leafId:'result',entries:[
          {kind:'user',id:'task',text:'检查泊位'},
          {kind:'assistant',id:'result',text:id+' 已核对清单，下一步交接。'},
        ]}};
    },
    readRunEvidence:async()=>({supported:false,freshness:'unknown',state:'uncertain'}),
    create:async({sessionId:id})=>{
      const {env}=await host.mishuRuntime(undefined,id);
      return {
        onEvent:(listener:(event:unknown)=>void)=>{listeners.set(id,listener);return ()=>listeners.delete(id);},
        getHistory:async()=>({entries:[],leafId:null}),getState:async()=>({isStreaming:false,messageCount:0}),
        stop:async()=>{},
        prompt:async(text:string)=>{
          emit(id,'agent_start');
          if (text==='hold') return;
          if (titles.has(id)) {
            received.push({id,text});
            emit(id,'message_completed',{id:crypto.randomUUID(),text:'阻塞：超时。'});
          } else {
            const res=await fetch(env.PI_COFFEE_MISHU_URL,{method:'POST',headers:{
              authorization:'Bearer '+env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
              body:JSON.stringify({schemaVersion:1,action:'status'})});
            const status=await res.json();
            projections.push({text,...status});
            emit(id,'message_completed',{id:crypto.randomUUID(),text:status.memory?.value??'本轮结束。'});
          }
          emit(id,'agent_settled');
        },
      } as unknown as import('../src/host/agent-adapter.js').AgentSession;
    },
  };
  host=new HostServer({port:0,token:'fixture',factory,workspaces,mishuEnabled:true});
  const mobile=channel==='phone'?phone():undefined;
  try {
    await host.start();
    const {secretaryId,call}=await begin(host,selected);
    const source=await openWindow(host,secretaryId);
    if (mobile) await pair(call);
    const roster=async()=>(await post(host,{action:'openRoster'})).json();
    const swap=()=>{titles.set('A','码头');titles.set('B','海港');};
    async function holdQueue(texts:string[]) {
      const start=source.frames.length;
      const hold=crypto.randomUUID(), replies=mobile?.sent.length??0;
      source.send({type:'prompt',requestId:hold,text:'hold'});
      await source.wait(f=>f.event?.type==='agent_start' && f.requestId===hold,start);
      if (mobile) {
        texts.forEach((text,i)=>mobile.ask(String(900+replies+i),text));
        await expect.poll(async()=>(await (await call('wechatStatus')).json()).lastInput,{timeout:6000}).toBe('pending');
      } else {
        for (const text of texts) {
          const requestId=crypto.randomUUID();
          source.send({type:'prompt',requestId,mode:'follow_up',text});
          await source.wait(f=>f.type==='ack' && f.requestId===requestId,start);
        }
      }
      return {replies,start};
    }
    async function queue(texts:string[],beforeRelease=()=>{}) {
      const {replies,start}=await holdQueue(texts);
      beforeRelease();
      emit(secretaryId,'agent_settled');
      if (mobile) {
        const last=async()=>(await (await call('wechatStatus')).json()).lastInput;
        await expect.poll(last,{timeout:12000}).toMatch(/^(answered|cancelled)$/);
        if (await last()==='answered') await mobile.reply(replies+texts.length-1);
      } else await source.wait(f=>f.type==='queue_state' && !f.items.length,start);
      return JSON.stringify(mobile?.sent.slice(replies)??source.frames.slice(start));
    }
    async function reopenLegacyInbox() {
      source.socket.close();
      await host.close();
      // Simulate an older, closed fixture without the new column. Preserve
      // every receipt and the pending row under the same authenticated pair.
      const db=new DatabaseSync(join(root,'projects','.coffee','mishu','r1','roster.sqlite'));
      try {db.exec('ALTER TABLE wechat_inbox RENAME COLUMN actionScope TO archivedAction');}
      finally {db.close();}
      host=new HostServer({port:0,token:'fixture',factory,
        workspaces:new Workspaces(join(root,'projects')),mishuEnabled:true});
      await host.start();
      await roster();
    }
    return {get host(){return host;},source,secretaryId,projections,received,reads,queue,holdQueue,reopenLegacyInbox,roster,swap,mobile,close:async()=>{
      source.socket.close();await host.close();vi.unstubAllGlobals();await cleanRosterTemp(root);
    }};
  } catch(error) {await host.close();vi.unstubAllGlobals();await cleanRosterTemp(root);throw error;}
}

it('refuses a legacy pending phone edit after restart and only admits a fresh message ID',async()=>{
  const app=await desk('phone');
  try {
    const {revision}=await app.roster();
    await app.holdQueue(['持续关注 A']);
    await app.reopenLegacyInbox();
    const mobile=app.mobile!;
    expect(await mobile.reply(0)).toMatchObject({context:'reply-900',text:expect.stringContaining('完整 ID')});
    expect(await app.roster()).toMatchObject({revision,watchedIds:[]});
    expect(app.projections).toHaveLength(0);
    mobile.ask('900','持续关注 A');
    mobile.ask('901','持续关注 B');
    expect((await mobile.reply(1)).context).toBe('reply-901');
    expect(await app.roster()).toMatchObject({revision:revision+1,watchedIds:['B']});
    expect(app.projections.map(row=>row.text)).toEqual(['持续关注 B']);
    expect(app.received).toEqual([]);
  } finally {await app.close();}
},35000);

it.each(['web','phone'])('keeps queued %s memory reads and writes on the original task after title exchange',async channel=>{
  const app=await desk(channel);
  try {
    await app.source.ask('记住 B 的验收码是蓝帆。');
    expect(app.projections.at(-1).memory).toMatchObject({id:'B',saved:true});
    const notices=await app.queue(['海港的验收码是什么？','记住海港的验收码是红帆。','记住 A 的修订号是七。'],app.swap);
    expect(JSON.stringify(app.projections.slice(1))).not.toContain('蓝帆');
    await app.source.ask('B 的验收码是什么？');
    expect(app.projections.at(-1).memory).toMatchObject({id:'B',value:'蓝帆'});
    await app.source.ask('A 的修订号是什么？');
    expect(app.projections.at(-1).memory).toMatchObject({id:'A',value:'七'});
    expect(notices).toContain('完整 ID');
    expect(app.received).toEqual([]);
  } finally {await app.close();}
},35000);

for (const channel of ['web','phone']) {
  it('keeps a queued '+channel+' stop after an on-demand stop without changing the first revision',async()=>{
    const app=await desk(channel);
    try {
      await app.source.ask('持续关注 A');
      const {revision,watchedIds}=await app.roster();
      expect(watchedIds).toEqual(['A']);
      await app.queue(['停止监督 B','停止监督 A']);
      expect(await app.roster()).toMatchObject({revision:revision+1,selectedIds:['A','B'],watchedIds:[]});
      expect(app.projections.slice(-2).map(row=>[row.text,row.revision,row.watch])).toEqual([
        ['停止监督 B',revision,'stop'],['停止监督 A',revision+1,'stop'],
      ]);
      if (app.mobile) expect(app.mobile.sent.map(row=>row.context)).toEqual(['reply-900','reply-901']);
      expect(app.received).toEqual([]);
    } finally {await app.close();}
  },35000);

  it.each(['持续关注 A','A 完成「复核航图」后告诉我'])('honors a queued '+channel+' stop after repeating an active watch without a new revision (%s)',async command=>{
    const app=await desk(channel);
    try {
      await app.source.ask(command);
      const {revision,watchedIds}=await app.roster();
      expect(watchedIds).toEqual(['A']);
      await app.queue([command,'停止监督 A']);
      expect(await app.roster()).toMatchObject({revision:revision+1,watchedIds:[]});
      expect(app.projections.slice(-2).map(row=>[row.revision,row.watch])).toEqual([
        [revision,'watch'],[revision+1,'stop'],
      ]);
      if (app.mobile) expect(app.mobile.sent.map(row=>row.context)).toEqual(['reply-900','reply-901']);
      expect(app.received).toEqual([]);
    } finally {await app.close();}
  },35000);

  it('never renews a queued '+channel+' write after watch changes return the roster to its original appearance',async()=>{
    const app=await desk(channel);
    try {
      await app.source.ask('记住 B 的验收码是蓝帆。');
      const {revision}=await app.roster();
      await app.queue(['持续关注 A','停止监督 A','持续关注 B','记住 B 的验收码是红帆。']);
      expect(await app.roster()).toMatchObject({revision:revision+2,watchedIds:[]});
      await app.source.ask('B 的验收码是什么？');
      expect(app.projections.at(-1).memory).toMatchObject({id:'B',value:'蓝帆'});
      expect(app.received).toEqual([]);
    } finally {await app.close();}
  },35000);

  it.each(['start','start then stop'])('keeps a queued '+channel+' global review after a watch change (%s)',async mode=>{
    const app=await desk(channel);
    try {
      const commands=mode==='start'?['持续关注 A','全局复盘']:['持续关注 A','停止监督 A','全局复盘'];
      const result=await app.queue(commands);
      expect((await app.roster()).watchedIds).toEqual(mode==='start'?['A']:[]);
      expect(app.reads.sort()).toEqual(['A','B']);
      expect(result).toContain('A 已核对清单');
      expect(result).toContain('B 已核对清单');
      expect(result).not.toContain('C 已核对清单');
      expect(app.received).toEqual([]);
      if (app.mobile) expect(app.mobile.sent.at(-1)?.context).toBe('reply-'+(899+commands.length));
    } finally {await app.close();}
  },35000);

  it.each(['stop','revoke'])('honors a queued '+channel+' withdrawal after the preceding grant (%s)',async mode=>{
    const app=await desk(channel);
    try {
      if (mode==='revoke') await app.source.ask('A 完成「复核航图」后告诉我');
      const {revision}=await app.roster();
      await app.queue(mode==='stop'?['持续关注 A','停止监督 A']:['授权解决 A 的阻塞「超时」','撤销 A 的解阻授权']);
      expect(await app.roster()).toMatchObject({revision:revision+2,watchedIds:mode==='stop'?[]:['A']});
      if (app.mobile) expect(app.mobile.sent).toHaveLength(2);
      if (mode==='revoke') {
        expect(app.projections.slice(-2).map(item=>item.intervention)).toEqual(['armed','revoked']);
        const target=await openWindow(app.host,'A');
        try {
          await target.ask('复核航图');
          await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('超时'));
        } finally {target.socket.close();}
        expect(app.received).toEqual([{id:'A',text:'复核航图'}]);
      }
    } finally {await app.close();}
  },35000);

  it.each([
    ['membership','请把海港加入关注名单'],
    ['watch','持续关注海港'],
    ['intervention','授权解决海港的阻塞「超时」'],
  ])('never transfers queued '+channel+' %s authority to the new holder of a title',async (action,text)=>{
    const app=await desk(channel,action==='membership'?['C']:['A','B']);
    try {
      if (action==='intervention') {
        await app.source.ask('A 完成「复核航图」后告诉我');
        await app.source.ask('B 完成「核对清单」后告诉我');
      }
      const {revision,selectedIds,watchedIds}=await app.roster();
      const notice=await app.queue([text],app.swap);
      expect(await app.roster()).toMatchObject({revision,selectedIds,watchedIds});
      expect(notice).toContain('完整 ID');
      await app.queue([action==='membership'?'加入任务 ID：A':text.replace('海港',' A ')]);
      expect((await app.roster()).revision).toBe(revision+1);
      if (action==='membership') expect((await app.roster()).selectedIds).toEqual(['C','A']);
      if (action==='watch') expect((await app.roster()).watchedIds).toEqual(['A']);
      if (action==='intervention') {
        expect(app.projections.at(-1).intervention).toBe('armed');
        const target=await openWindow(app.host,'B');
        try {
          await target.ask('核对清单');
          await app.source.wait(f=>f.type==='mishu_report' && f.entry.text.includes('超时'));
        } finally {target.socket.close();}
        expect(app.received).toEqual([{id:'B',text:'核对清单'}]);
      }
    } finally {await app.close();}
  },35000);
}
