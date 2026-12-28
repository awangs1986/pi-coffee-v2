import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {HostServer} from '../src/host/server.js';
import {Workspaces} from '../src/host/workspaces.js';

import {begin, credentials, iLink, inbound, loginUrl, page, pair, phone, post} from './fixtures/mishu-wechat.js';

it('pairs a single iLink identity only after explicit confirmation by the same authenticated owner, and revokes it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const alice = new Workspaces(join(root,'alice','projects')), bob = new Workspaces(join(root,'bob','projects'));
  const factory = {list: async () => [], delete: async () => false, create: async () => {throw Error('Unexpected native start');}};
  const host = new HostServer({token:'fixture', port:0, requireUser:true, mishuEnabled:true, factory,
    scopeForUser: name => ({workspaces:name === 'alice' ? alice : bob, factory})});
  const paths = iLink(() => Response.json({ret:0,msgs:[],get_updates_buf:'cursor'}));
  try {
    await alice.createChatConversation('a');
    await bob.createChatConversation('b');
    await host.start();
    const {call} = await begin(host,'a','alice');
    const other = await begin(host,'b','bob');
    const status = async () => (await call('wechatStatus')).json();
    expect(await status()).toMatchObject({paired:false,active:false});
    expect(paths).toEqual([]);
    const login = await (await call('wechatLogin')).json();
    expect(login).toMatchObject({loginUrl,pairId:expect.any(String)});
    const {pairId} = login;
    expect((await other.call('wechatScan',{pairId})).status).toBe(409);
    expect((await call('wechatConfirm',{pairId})).status).toBe(409);
    const scanned = await (await call('wechatScan',{pairId})).json();
    expect(scanned).toMatchObject({state:'scanned'});
    expect(JSON.stringify([login,scanned])).not.toMatch(/private-flow|synthetic-secret/);
    expect(await status()).toMatchObject({paired:false});
    expect(paths).toEqual(['/ilink/bot/get_bot_qrcode?bot_type=3','/ilink/bot/get_qrcode_status?qrcode=private-flow']);
    expect((await call('wechatConfirm',{pairId,user:'alice'})).status).toBe(409);
    expect((await other.call('wechatConfirm',{pairId})).status).toBe(409);
    const paired = await (await call('wechatConfirm',{pairId})).json();
    expect(paired).toMatchObject({paired:true,active:false});
    expect(JSON.stringify(paired)).not.toMatch(/private-flow|synthetic-secret/);
    await expect.poll(() => paths.at(-1)).toBe('/ilink/bot/getupdates');
    expect((await call('wechatUnbind',{pairId:'stale'})).status).toBe(409);
    expect(await (await call('wechatUnbind',{pairId})).json()).toMatchObject({paired:false, active:false});
    expect((await call('wechatConfirm',{pairId})).status).toBe(409);
    expect(await status()).toMatchObject({paired:false});
  } finally {
    await host.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
});

it('routes two distinct owner messages through one real Pi Chat while refusing replay, impostors and altered IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const app = await setupRosterPi(root, undefined, request => {
    const content = JSON.stringify(request.messages);
    if (content.includes('下一步呢') && content.includes('海港已通过 17 项检查')) return '下一步等待验收。';
  });
  const sent:any[] = [], cursors:string[] = [];
  let first = 0;
  iLink((path, body) => {
    if (path === '/ilink/bot/sendmessage') {
      sent.push(body.msg);
      if (sent.length === 2) throw Error('lost receipt');
      return Response.json({ret:0});
    }
    cursors.push(body.get_updates_buf);
    if (!first) {
      first = Date.now();
      const a = inbound('9007199254740992','海港进展如何？',first);
      const b = inbound('9007199254740993','下一步呢？',first);
      return page([{...a,message_id:'101',from_user_id:'other'}, {...a,message_id:'102',message_type:2},
        {...a,message_id:'103',group_id:'team'}, {...a,message_id:'104',to_user_id:'different'},
        {...a,message_id:undefined}, a, a, {...a,item_list:[{type:1,text_item:{text:'派工给海港：执行'}}]}, b], 'second');
    }
    return page([inbound('9007199254740992','海港进展如何？',first)],'second');
  });
  try {
    const {secretaryId,call} = await begin(app.host,app.targetId);
    await pair(call);
    const status = async () => (await call('wechatStatus')).json();
    await expect.poll(async () => (await status()).lastReply, {timeout:25_000}).toBe('unknown');
    expect(await status()).toMatchObject({active:true,lastUserAt:first,conflicts:1});
    expect(cursors.slice(0,2)).toEqual(['','second']);
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map(msg => msg.client_id)).size).toBe(2);
    expect(sent[0]).toMatchObject({to_user_id:credentials.ilink_user_id, message_type:2, message_state:2,
      context_token:'reply-9007199254740992',item_list:[{type:1,text_item:{text:'海港已通过 17 项检查，等待验收。'}}]});
    expect(sent[1]).toMatchObject({context_token:'reply-9007199254740993',item_list:[{type:1,text_item:{text:'下一步等待验收。'}}]});
    expect(app.starts).toEqual([secretaryId]);
    expect(app.reads.filter(id => id !== secretaryId)).toEqual([app.targetId]);
    expect(app.requests).toHaveLength(2);
    expect(JSON.stringify(app.requests)).not.toMatch(/synthetic-secret|private-flow|reply-9007|alice@im|派工给海港/);
    const {WebSocket} = await import('ws');
    const socket = new WebSocket('ws://127.0.0.1:' + app.host.address().port + '/host',{headers:{authorization:'Bearer fixture'}});
    const frames:any[] = [];
    socket.on('message',raw=>frames.push(JSON.parse(String(raw))));
    socket.on('open',()=>socket.send(JSON.stringify({v:1,type:'open',sessionId:secretaryId,nativeProtocol:1})));
    try {
      await expect.poll(()=>JSON.stringify(frames.find(f=>f.type==='history') ?? {}),{timeout:10_000}).toContain('下一步等待验收。');
      expect(JSON.stringify(frames)).toContain('海港进展如何？');
      expect(JSON.stringify(frames)).not.toMatch(/synthetic-secret|reply-9007/);
    } finally {socket.close();}
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},70_000);

it('accepts an older task only from the paired owner, revokes stale candidates and never replays a lost reply', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const {namedTask,rosterAnswer} = await import('./fixtures/mishu-roster-add.js');
  const app = await setupRosterPi(root,undefined,rosterAnswer);
  const incoming:unknown[] = [], sent:any[] = [];
  let cursor = 0;
  iLink((path,body) => {
    if (path.endsWith('/sendmessage')) {
      sent.push(body.msg);
      if (sent.length === 4) throw Error('lost reply receipt');
      return Response.json({ret:0});
    }
    if (incoming.length) cursor++;
    return page(incoming.splice(0),'roster-'+cursor);
  });
  try {
    const {secretaryId,call} = await begin(app.host,app.otherId);
    const second = await namedTask(root,app.workspaces,'海港');
    for (let i=0;i<10;i++) await app.workspaces.createChatConversation();
    const roster = async () => (await post(app.host,{action:'openRoster'})).json();
    expect((await roster()).candidates.map((r:any)=>r.id)).not.toContain(second);
    const wait = (n:number) => expect.poll(()=>sent.length,{timeout:25000}).toBe(n);
    const first = await pair(call);
    incoming.push(inbound('701','加入海港',Date.now()));
    await wait(1);
    expect(sent[0].item_list[0].text_item.text).toContain(second);
    expect((await roster()).selectedIds).toEqual([app.otherId]);
    await call('wechatUnbind',{pairId:first});
    await pair(call);
    const choice = '确认加入 ' + second;
    incoming.push(inbound('702',choice,Date.now()));
    await wait(2);
    expect(sent[1].item_list[0].text_item.text).toContain('失效');
    expect((await roster()).selectedIds).toEqual([app.otherId]);
    incoming.push(inbound('703','加入海港',Date.now()));
    await wait(3);
    const message = inbound('704',choice,Date.now());
    incoming.push({...message,message_id:'705',from_user_id:'wrong'},message,message,
      {...message,item_list:[{type:1,text_item:{text:'加入任务 ID：' + app.targetId}}]});
    await wait(4);
    await expect.poll(async ()=>(await (await call('wechatStatus')).json()).lastReply,{timeout:6000}).toBe('unknown');
    expect(sent[3].item_list[0].text_item.text).toContain('已加入');
    expect(await roster()).toMatchObject({revision:2,selectedIds:[app.otherId,second],watchedIds:[]});
    expect((await (await call('wechatStatus')).json()).conflicts).toBe(1);
    expect(app.starts).toEqual([secretaryId]);
    expect(app.reads.filter(id=>id!==secretaryId)).toEqual([]);
    expect(app.requests).toHaveLength(4);
    expect(JSON.stringify(app.requests)).not.toMatch(/此处是私有历史|synthetic-secret|private-flow|reply-70|alice@im/);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},90000);

it.each(['on restart','while idle'])('forgets expired reply routes %s without forgetting WeChat receipts or accepting replay', async scenario => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const projects = join(root,'projects');
  const ledger = join(projects,'.coffee','mishu','r1','roster.sqlite');
  let now = Date.now();
  const clock = vi.spyOn(Date,'now').mockImplementation(()=>now);
  const message = inbound('8101','outside 进展？',now);
  const waiting = [message];
  let deliveries = 0, polls = 0, correctRoute = false;
  iLink((path,body)=>{
    if (path.endsWith('/sendmessage')) {
      deliveries++;
      correctRoute = body.msg.context_token === message.context_token;
      return Response.json({ret:0});
    }
    polls++;
    return page(waiting.splice(0),'saved');
  });
  const launch = async ()=>{
    const workspaces = new Workspaces(projects);
    const host = new HostServer({token:'fixture',port:0,workspaces,mishuEnabled:true,
      factory:{list:async()=>[],create:async()=>{throw Error('Unselected task');}}});
    await host.start();
    return {workspaces,host};
  };
  try {
    const first = await launch();
    let secretaryId:string;
    try {
      for (const id of ['A','outside']) await first.workspaces.createChatConversation(id);
      const enabled = await begin(first.host,'A');
      secretaryId = enabled.secretaryId;
      await pair(enabled.call);
      const status = async ()=>(await enabled.call('wechatStatus')).json();
      await expect.poll(async ()=>(await status()).lastReply,{timeout:6000}).toBe('accepted');
      now += 3_600_000;
      expect(await status()).toMatchObject({active:true,lastUserAt:now-3_600_000});
    } finally {await first.host.close();}
    // This isolated, closed artifact must retain live routing and lose the
    // expired marker. Only assert a boolean, never print the raw artifact.
    const retained = async ()=>(await readFile(ledger)).includes(message.context_token);
    expect(await retained()).toBe(true);
    if (scenario === 'while idle') {
      const idle = await launch(), before = polls;
      try {
        const state = await post(idle.host,{action:'wechatStatus',secretaryId});
        expect(await state.json()).toMatchObject({active:true});
        now++;
        // No browser requests, new messages, cursor changes or sends.
        await expect.poll(()=>polls-before,{timeout:6000}).toBeGreaterThan(1);
      } finally {await idle.host.close();}
      expect(await retained()).toBe(false);
    } else now++;
    waiting.push(message,{...message,context_token:'changed-fixture-route'});
    const second = await launch();
    try {
      const status = async ()=>(await post(second.host,{action:'wechatStatus',secretaryId})).json();
      await expect.poll(async ()=>(await status()).conflicts,{timeout:6000}).toBe(1);
      expect(await status()).toMatchObject({paired:true,active:false,lastReply:'accepted',lastUserAt:now-3_600_001});
      expect(deliveries).toBe(1);
      expect(correctRoute).toBe(true);
    } finally {await second.host.close();}
    expect(await retained()).toBe(false);
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},20_000);

// Only native events and wall time are synthetic. The same Host, discovery,
// account lock, ledger and HTTPS parser are used on both sides of a restart.
it('recovers its cursor without a browser and drops late replies across expiry, reactivation and unbinding', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {savedMishuScopes} = await import('../src/host/mishu-recovery.js');
  const starts:string[] = [], sent:string[] = [], cursors:string[] = [];
  let host:HostServer, answer:((text:string)=>void)|undefined;
  let now = Date.now();
  const clock = vi.spyOn(Date,'now').mockImplementation(()=>now);
  const launch = async () => {
    const workspaces = new Workspaces(join(root,'projects'));
    if (!await workspaces.lookup('A')) await workspaces.createChatConversation('A');
    host = new HostServer({token:'fixture',port:0,workspaces,mishuEnabled:true,
      savedMishuScopes:() => savedMishuScopes(root,workspaces.root,'roster'),
      factory:{list:async()=>[],delete:async()=>false,create:async ({sessionId:id})=>{
        starts.push(id);
        await host.mishuRuntime(undefined,id);
        let emit:(event:unknown)=>void;
        return {
          getHistory:async()=>({entries:[],leafId:null}),getState:async()=>({isStreaming:false,messageCount:1}),
          onEvent:(listener:(event:unknown)=>void)=>{emit=listener;return ()=>{};},stop:async()=>{},
          prompt:async()=>{emit({type:'agent_start'});answer=text=>{
            answer=undefined;
            emit({type:'message_completed',id:'assistant-' + now,text});
            emit({type:'agent_settled'});
          };},
        } as unknown as import('../src/host/agent-adapter.js').AgentSession;
      }}});
    await host.start();
  };
  const waiting:unknown[] = [];
  let cursor = '', offline = false, pause = false, pausedPolls = 0;
  iLink((path,body) => {
    if (path.endsWith('sendmessage')) {sent.push(body.msg.item_list[0].text_item.text);return Response.json({ret:0});}
    cursors.push(body.get_updates_buf);
    if (offline) {offline = false;throw Error('simulated disconnect');}
    if (pause) {
      if (++pausedPolls === 1) return Response.json({ret:-14});
      throw Error('simulated pause before sending');
    }
    if (waiting.length) cursor = 'offset-' + now;
    return page(waiting.splice(0),cursor);
  });
  try {
    await launch();
    const {secretaryId,call} = await begin(host!, 'A');
    const pairId = await pair(call);
    const status = async () => (await post(host,{action:'wechatStatus',secretaryId})).json();
    const progress = inbound('201','A 进展？',now);
    waiting.push(progress);
    const until = (condition:()=>unknown) => expect.poll(condition,{timeout:6_000});
    await until(()=>!!answer).toBe(true);
    const start = now;
    now += 3_000_000;
    answer!('首份答复');
    await until(()=>sent.length).toBe(1);
    expect(await status()).toMatchObject({active:true,lastUserAt:start,lastReply:'accepted'});
    waiting.push(inbound('202','收到',now));
    await until(()=>!!answer).toBe(true);
    const renewed = now, saved = cursor;
    now += 3_600_000;
    expect(await status()).toMatchObject({active:true,lastUserAt:renewed});
    now++;
    answer!('已过期的答复');
    await until(async ()=>(await status()).lastReply).toBe('cancelled');
    expect(await status()).toMatchObject({active:false,lastUserAt:renewed});
    await host!.close();
    cursors.length = 0;
    offline = true;
    waiting.push(progress);
    await launch();
    await until(()=>cursors.length >= 2).toBe(true);
    expect(cursors.slice(0,2)).toEqual([saved,saved]);
    expect(await status()).toMatchObject({paired:true,active:false,lastUserAt:renewed});
    expect(starts).toEqual([secretaryId]);
    // This direct text does not activate reports. Suspend transport while
    // the answer is pending, then reopen exactly at its own one-hour limit.
    waiting.push(inbound('204','收到',now));
    await until(()=>!!answer).toBe(true);
    pause = true;
    await until(()=>pausedPolls>1).toBe(true);
    answer!('单独的直聊答复');
    await until(async ()=>(await status()).lastReply).toBe('pending');
    await host!.close();
    now += 3_600_000;
    pause = false;
    await launch();
    await until(async ()=>(await status()).lastReply).toBe('accepted');
    expect(await status()).toMatchObject({active:false,lastUserAt:renewed});
    expect(sent).toEqual(['首份答复','单独的直聊答复']);
    waiting.push(inbound('203','A 现在进展如何？',now));
    await until(()=>!!answer).toBe(true);
    expect(await status()).toMatchObject({active:true,lastUserAt:now});
    expect((await post(host!,{action:'wechatUnbind',secretaryId,pairId})).status).toBe(200);
    answer!('不可送出的答复');
    expect(await status()).toMatchObject({paired:false,active:false});
    expect(sent).toEqual(['首份答复','单独的直聊答复']);
  } finally {
    await host!?.close();
    clock.mockRestore();
    vi.unstubAllGlobals();
    await cleanRosterTemp(root);
  }
},35_000);

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'pairs and unpairs from the actual desktop and mobile MISHU menu without changing the roster', async () => {
    const {chromium} = await import('playwright');
    const {mkdir,writeFile} = await import('node:fs/promises');
    const {resolve} = await import('node:path');
    const {WebServer} = await import('../src/web/server.js');
    const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-wechat');
    await mkdir(evidence,{recursive:true});
    const workspaces = new Workspaces(join(root,'projects'));
    const factory = {list:async()=>[], delete:async()=>false, create:async()=>{throw Error('No native start for pairing');}};
    const host = new HostServer({port:0,token:'fixture',factory,mishuEnabled:true,scopeForUser:()=>({workspaces,factory})});
    await workspaces.createChatConversation('A');
    await host.start();
    const user = 'synthetic';
    const {call} = await begin(host,'A',user);
    const web = new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser:user,
      hostUrl:'ws://127.0.0.1:' + host.address().port + '/host'});
    let browser:import('playwright').Browser|undefined;
    const paths = iLink(()=>page([],'empty'));
    try {
      await web.start();
      browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      const tab = await browser.newPage({viewport:{width:1360,height:920}});
      const errors:string[] = [];
      tab.on('pageerror',error=>errors.push(error.message));
      tab.setDefaultTimeout(12_000);
      await tab.goto('http://127.0.0.1:' + web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const panel = tab.getByRole('dialog',{name:'MISHU 关注的对话'});
      await panel.getByRole('checkbox',{name:/未命名对话/}).waitFor();
      const button = (name:string)=>panel.getByRole('button',{name,exact:true});
      expect(await button('微信直聊').count()).toBe(1);
      await button('微信直聊').click();
      await button('连接微信').click();
      const link = panel.getByRole('link',{name:'打开微信授权页'});
      expect(await link.getAttribute('href')).toBe(loginUrl);
      expect(await link.getAttribute('rel')).toContain('noreferrer');
      await button('检查授权').click();
      await panel.getByText(/alice@im.wechat/).waitFor();
      await tab.screenshot({path:join(evidence,'wechat-desktop-confirm.png')});
      await button('取消配对').click();
      await button('连接微信').waitFor();
      expect(paths.some(path=>path.endsWith('getupdates'))).toBe(false);
      await tab.setViewportSize({width:390,height:760});
      await button('连接微信').click();
      await button('检查授权').click();
      await button('确认是我的微信').click();
      await panel.getByText(/已配对/).waitFor();
      const box = await panel.boundingBox();
      expect(box && box.x >= 0 && box.y >= 0 && box.x+box.width <= 390 && box.y+box.height <= 760).toBe(true);
      await tab.screenshot({path:join(evidence,'wechat-mobile-paired.png')});
      expect(await (await call('wechatStatus')).json()).toMatchObject({paired:true,active:false});
      await button('解除配对').click();
      await button('确认解除').click();
      await button('连接微信').waitFor();
      expect(await (await call('wechatStatus')).json()).toMatchObject({paired:false,active:false});
      expect(await (await post(host,{action:'openRoster'},user)).json()).toMatchObject({selectedIds:['A'],revision:1});
      expect(errors).toEqual([]);
      await writeFile(join(evidence,'wechat-result.json'),JSON.stringify({browser:browser.version(),widths:[1360,390],
        syntheticIlink:true,pairingConfirmed:true,unbound:true,errors},null,2));
    } finally {
      await browser?.close();
      await web.close();
      await host.close();
      vi.unstubAllGlobals();
      await cleanRosterTemp(root);
    }
  },60_000);

it('retains the cursor through a transient login error and pauses only after independent confirmation of invalid credentials', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const workspaces = new Workspaces(join(root,'projects'));
  const host = new HostServer({token:'fixture',port:0,workspaces,mishuEnabled:true,
    factory:{list:async()=>[],create:async()=>{throw Error('No channel message was authenticated');}}});
  const cursors:string[] = [];
  iLink((_,body)=>{
    cursors.push(body.get_updates_buf);
    if (cursors.length === 1) return page([],'trusted');
    if (cursors.length === 3) return page([],'renewed');
    return Response.json({ret:-14,get_updates_buf:'do-not-advance'});
  });
  try {
    await workspaces.createChatConversation('A');
    await host.start();
    const {call} = await begin(host,'A');
    const pairId = await pair(call);
    const status = async () => (await call('wechatStatus')).json();
    await expect.poll(async ()=>(await status()).reauthenticate,{timeout:9_000}).toBe(true);
    expect(cursors).toEqual(['','trusted','trusted','renewed','renewed']);
    expect(await status()).toMatchObject({active:false,paired:true,reauthenticate:true});
    expect((await call('wechatUnbind',{pairId})).ok).toBe(true);
  } finally {await host.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},20_000);

it('answers an unrelated selected task in the same iLink batch after starting a watch', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const {namedTask} = await import('./fixtures/mishu-roster-add.js');
  const app = await setupRosterPi(root,undefined,request=>
    JSON.stringify(request.messages.at(-1)).includes('已开启持续关注') ? '已关注海港。' : '收到。');
  const mobile = phone();
  try {
    const dock = await namedTask(root,app.workspaces,'码头','检查泊位','已检查九个泊位，等验收。');
    const {secretaryId,call} = await begin(app.host,[app.targetId,dock]);
    await pair(call);
    // A single poll accepts this whole page, including duplicates and a
    // conflicting replay. Only the original query can authorize a read.
    mobile.ask('410','持续关注海港');
    const asked = mobile.ask('411','码头进展如何？');
    mobile.ask('411','派工给码头：归档');
    expect(await mobile.reply(0)).toMatchObject({context:'reply-410',text:'已关注海港。'});
    const status = async ()=>(await call('wechatStatus')).json();
    await expect.poll(async ()=>(await status()).lastInput,{timeout:15_000}).toMatch(/^(answered|cancelled|unknown)$/);
    expect(await status()).toMatchObject({lastInput:'answered',active:true,lastUserAt:asked,conflicts:1});
    const answer = await mobile.reply(1);
    expect(answer.context).toBe('reply-411');
    expect(answer.text).toMatch(/码头.*已检查九个泊位，等验收。/su);
    expect(await (await post(app.host,{action:'openRoster'})).json()).toMatchObject({
      revision:2,selectedIds:[app.targetId,dock],watchedIds:[app.targetId],
    });
    expect(app.starts).toEqual([secretaryId]);
    expect(app.trace.filter(event=>event.startsWith('work:'))).toEqual(['work:'+dock]);
    expect(app.requests).toHaveLength(2);
    expect(JSON.stringify(app.requests)).not.toMatch(/归档|reply-41|synthetic-secret/u);
  } finally {await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},55_000);

it('never revives a queued named question after removal, re-selection and restart', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const {namedTask} = await import('./fixtures/mishu-roster-add.js');
  let release:(()=>void)|undefined;
  let app = await setupRosterPi(root,undefined,async ()=>{
    await new Promise<void>(resolve=>{release=resolve;});
    return '已关注海港。';
  });
  const mobile = phone();
  try {
    const port = app.targetId;
    const dock = await namedTask(root,app.workspaces,'码头','检查栈桥','第八栈桥验收通过。');
    const {secretaryId,call} = await begin(app.host,[port,dock]);
    const roster = async ()=>(await post(app.host,{action:'openRoster'})).json();
    const status = async ()=>(await post(app.host,{action:'wechatStatus',secretaryId})).json();
    await pair(call);
    mobile.ask('414','持续关注海港');
    mobile.ask('415','码头进展如何？');
    await expect.poll(()=>!!release,{timeout:20_000}).toBe(true);
    await mobile.pause();
    release!();
    await expect.poll(async ()=>(await status()).lastReply,{timeout:10_000}).toBe('pending');
    expect((await status()).lastInput).toBe('pending');
    for (const selectedIds of [[port],[port,dock]]) {
      const {revision,rosterToken}=await roster();
      expect((await post(app.host,{action:'commitRoster',operationId:'replace-'+revision,
        expectedRevision:revision,rosterToken,selectedIds})).status).toBe(200);
    }
    expect(app.trace).not.toContain('work:'+dock);
    await app.close();
    mobile.resume();
    app = await setupRosterPi(root);
    expect(await roster()).toMatchObject({secretaryId,selectedIds:[port,dock],watchedIds:[port]});
    await expect.poll(async ()=>(await status()).lastInput,{timeout:10_000}).toBe('cancelled');
    expect(mobile.sent).toHaveLength(0);
    expect(app.trace).not.toContain('work:'+dock);
    expect(app.requests).toHaveLength(0);
    mobile.ask('415','码头进展如何？');
    mobile.ask('416','码头进展如何？');
    const fresh = await mobile.reply(0);
    expect(fresh.context).toBe('reply-416');
    expect(fresh.text).toContain('第八栈桥验收通过。');
    expect(app.trace.filter(e=>e==='work:'+dock)).toHaveLength(1);
    expect(app.requests).toHaveLength(1);
  } finally {release?.();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},75_000);

it.each(['current','started','rejoined','rebound','expired','switched'])(
  'delivers a queued direct answer after a different watch expires only in its original scope (%s)', async mode => {
    const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
    let release:(()=>void)|undefined;
    const app = await setupRosterPi(root,undefined,async request=>{
      if (JSON.stringify(request.messages.at(-1)).includes('已开启持续关注')) return '已设置限时监督。';
      await new Promise<void>(resolve=>{release=resolve;});
    },mode==='switched'?join(root,'codex'):undefined);
    const mobile = phone();
    let now=Date.now();
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
    try {
      const {secretaryId,call} = await begin(app.host,[app.targetId,app.otherId]);
      const roster = async ()=>(await post(app.host,{action:'openRoster'})).json();
      const status = async ()=>(await call('wechatStatus')).json();
      await pair(call);
      mobile.ask('412','持续关注 '+app.otherId+' 1秒');
      expect((await mobile.reply(0)).text).toBe('已设置限时监督。');
      expect(await roster()).toMatchObject({revision:2,watchedIds:[app.otherId]});
      const asked = mobile.ask('413','海港进展如何？');
      await expect.poll(()=>!!release,{timeout:15_000}).toBe(true);
      await mobile.pause();
      const settle = async () => {
        release!();
        await expect.poll(async ()=>(await status()).lastReply,{timeout:10_000}).toBe('pending');
      };
      if (mode!=='started') await settle();
      now+=1_001;
      await expect.poll(async ()=>(await roster()).revision,{timeout:6_000}).toBe(3);
      expect((await roster()).watchedIds).toEqual([]);
      if (mode==='started') {
        expect((await status()).lastInput).toBe('started');
        expect(JSON.stringify(app.requests.at(-1).messages)).toContain('已通过 17 项检查');
        await settle();
      }
      if (mode==='rejoined') {
        for (const selectedIds of [[app.otherId],[app.targetId,app.otherId]]) {
          const {revision,rosterToken} = await roster();
          expect((await post(app.host,{action:'commitRoster',operationId:'edit-'+revision,
            expectedRevision:revision,rosterToken,selectedIds})).status).toBe(200);
        }
      } else if (mode==='rebound') {
        await app.workspaces.commitContextReset(app.targetId,{id:'clear',expectedNativeId:app.targetId},crypto.randomUUID());
      } else if (mode==='expired') now=asked+3_600_001;
      else if (mode==='switched') {
        const {revision,brainToken}=await roster();
        expect((await post(app.host,{action:'switchBrain',secretaryId,brainToken,operationId:'switch',
          expectedRevision:revision,engine:'codex',provider:'codex',model:'gpt-fake-mini'})).status).toBe(200);
      }
      mobile.resume();
      const deliver = mode==='current' || mode==='started';
      await expect.poll(async ()=>(await status()).lastReply,{timeout:15_000}).toBe(deliver?'accepted':'cancelled');
      expect(await status()).toMatchObject({lastUserAt:asked,active:mode!=='expired'});
      expect(mobile.sent).toHaveLength(deliver?2:1);
      if (deliver) expect(mobile.sent[1]).toMatchObject({
        context:'reply-413',text:'海港已通过 17 项检查，等待验收。',
      });
      expect(app.trace.filter(event=>event.startsWith('work:'))).toEqual(['work:'+app.targetId]);
      expect(app.requests).toHaveLength(2);
    } finally {release?.();clock.mockRestore();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
  },65_000);

it('keeps the response to a verified watch edit while a later roster withdrawal cancels the pending answer', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {setupRosterPi} = await import('./fixtures/mishu-pi.js');
  const sent:string[] = [], waiting:unknown[] = [];
  let release:(()=>void)|undefined;
  const app = await setupRosterPi(root,undefined, async request => {
    if (JSON.stringify(request.messages.at(-1)).includes('已开启持续关注')) return '已按你的要求关注海港。';
    await new Promise<void>(resolve=>{release=resolve;});
    return '已撤权，不应发到手机。';
  });
  iLink((path,body)=>{
    if (path.endsWith('sendmessage')) {sent.push(body.msg.item_list[0].text_item.text);return Response.json({ret:0});}
    return page(waiting.splice(0),'cursor');
  });
  try {
    const {call} = await begin(app.host,app.targetId);
    await pair(call);
    waiting.push(inbound('407','持续关注海港',Date.now()));
    const roster = async () => (await post(app.host,{action:'openRoster'})).json();
    await expect.poll(async () => (await roster()).watchedIds,{timeout:15_000}).toEqual([app.targetId]);
    await expect.poll(()=>sent,{timeout:6_000}).toEqual(['已按你的要求关注海港。']);
    waiting.push(inbound('408','海港进展如何？',Date.now()));
    await expect.poll(()=>!!release,{timeout:12_000}).toBe(true);
    const snapshot = await roster();
    expect((await post(app.host,{action:'commitRoster',operationId:'remove',expectedRevision:snapshot.revision,
      rosterToken:snapshot.rosterToken,selectedIds:[]})).status).toBe(200);
    release!();
    expect((await roster()).selectedIds).toEqual([]);
    expect(sent).toEqual(['已按你的要求关注海港。']);
    expect(app.starts).not.toContain(app.targetId);
  } finally {release?.();await app.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},50_000);

it('withdraws unstarted phone work on unbind without answering the native approval or touching the target run', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const {WebSocket} = await import('ws');
  const workspaces = new Workspaces(join(root,'projects'));
  await workspaces.createChatConversation('A');
  const native:string[] = [], queue:any[] = [], waiting:unknown[] = [];
  const host = new HostServer({port:0,token:'fixture',workspaces,mishuEnabled:true,
    factory:{list:async()=>[],delete:async()=>false,supportsDispatchCorrelation:async()=>true,
      create:async ({sessionId:id})=>{
        const {env} = await host.mishuRuntime(undefined,id);
        let emit:(event:unknown)=>void;
        return {
          getHistory:async()=>({entries:[],leafId:null}),getState:async()=>({isStreaming:false,messageCount:1}),
          onEvent:(listener:(event:unknown)=>void)=>{emit=listener;return ()=>{};},stop:async()=>{},
          respondUi:async()=>{native.push('unexpected approval');},
          prompt:async(text:string)=>{
            emit({type:'agent_start'});
            if (id === 'A') {
              native.push(text);
              emit({type:'native_request',method:'confirm',id:'approval',title:'允许更新接口说明吗？'});
              return;
            }
            const action=text.startsWith('派工给')?'assignment':'progress';
            const r = await fetch(env.PI_COFFEE_MISHU_URL,{method:'POST',headers:{
              authorization:'Bearer ' + env.PI_COFFEE_MISHU_TOKEN,'content-type':'application/json'},
            body:JSON.stringify({schemaVersion:1,action,question:text})});
            emit({type:'message_completed',id:'reply',text:(await r.json()).state??'没有阻塞信息。'});
            emit({type:'agent_settled'});
          },
        } as unknown as import('../src/host/agent-adapter.js').AgentSession;
      }}});
  const sent:string[] = [];
  iLink((path,body)=>{
    if (path.endsWith('sendmessage')) {sent.push(body.msg.item_list[0].text_item.text);return Response.json({ret:0});}
    return page(waiting.splice(0),'one');
  });
  let socket:import('ws').WebSocket|undefined;
  try {
    await host.start();
    const {call} = await begin(host,'A');
    const pairId = await pair(call);
    socket = new WebSocket('ws://127.0.0.1:' + host.address().port + '/host',{headers:{authorization:'Bearer fixture'}});
    const send = (frame:object)=>socket!.send(JSON.stringify({v:1,...frame}));
    socket.on('message',raw=>{
      const frame = JSON.parse(String(raw));
      if (frame.type === 'opened') send({type:'prompt',requestId:'hold',text:'原任务'});
      if (frame.type === 'queue_state') queue.push(frame.items);
    });
    socket.on('open',()=>send({type:'open',sessionId:'A',nativeProtocol:1}));
    await expect.poll(()=>native,{timeout:5_000}).toEqual(['原任务']);
    waiting.push(inbound('510','A 为什么停了',Date.now()));
    await expect.poll(()=>sent[0],{timeout:6_000}).toMatch(/A.*允许更新接口说明吗.*原对话.*答复/su);
    expect(sent[0]).not.toMatch(/授权解阻|尝试解决/u);
    expect(await (await call('wechatStatus')).json()).toMatchObject({active:true});
    expect(native).toEqual(['原任务']);
    expect(queue.at(-1)??[]).toEqual([]);
    waiting.push(inbound('511','派工给A：核对清单',Date.now()));
    await expect.poll(()=>sent[1],{timeout:6_000}).toMatch(/已排队.*尚未接收/u);
    await expect.poll(()=>queue.at(-1)?.length).toBe(1);
    expect((await call('wechatUnbind',{pairId})).status).toBe(200);
    await expect.poll(()=>queue.at(-1),{timeout:2_000}).toEqual([]);
    expect(native).toEqual(['原任务']);
  } finally {socket?.close();await host.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},25_000);

it('limits a failed native start to one attempt per input and never advances an uncommitted cursor', async () => {
  const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
  const workspaces = new Workspaces(join(root,'projects'));
  let starts = 0;
  const host = new HostServer({port:0,token:'fixture',workspaces,mishuEnabled:true,
    factory:{list:async()=>[],create:async()=>{starts++;throw Error('Capacity unavailable');}}});
  const cursors:string[] = [];
  iLink((_,body)=>{
    cursors.push(body.get_updates_buf);
    if (cursors.length === 1) return Response.json({ret:0,msgs:'malformed',get_updates_buf:'uncommitted'});
    if (cursors.length === 2) return page([inbound('801','A 进展？',Date.now())],'committed');
    return page([],'committed');
  });
  try {
    await workspaces.createChatConversation('A');
    await host.start();
    const {call} = await begin(host,'A');
    await pair(call);
    await expect.poll(()=>cursors.length >= 8,{timeout:9_000}).toBe(true);
    expect(cursors.slice(0,3)).toEqual(['','','committed']);
    expect(starts).toBe(1);
  } finally {await host.close();vi.unstubAllGlobals();await cleanRosterTemp(root);}
},15_000);
