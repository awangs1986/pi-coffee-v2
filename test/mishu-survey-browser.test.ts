import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright';
import {expect, it, vi} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupMixedReview} from './fixtures/mishu-survey.js';
import {pair, phone, post} from './fixtures/mishu-wechat.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER==='1').each(['web','wechat'])(
  'shows a %s review before its delayed answer on desktop and after mobile reconnect',async channel=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence=resolve(process.env.EVIDENCE_DIR||'.coffee-verification/mishu-survey');
    await mkdir(evidence,{recursive:true});
    const defaultUser='synthetic';
    const fixture=await setupMixedReview(root,defaultUser);
    const prefix=channel==='wechat'?'wechat-':'';
    const mobile=channel==='wechat'?phone():undefined;
    const web=new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
      hostUrl:'ws://127.0.0.1:'+fixture.host.address().port+'/host'});
    let browser:Browser|undefined,page:Page|undefined;
    const errors:string[]=[];
    try {
      browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab=page=await browser.newPage({viewport:{width:1360,height:920}});
      tab.setDefaultTimeout(25000);
      tab.on('pageerror',error=>errors.push(error.message));
      await tab.goto('http://127.0.0.1:'+web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const dialog=tab.getByRole('dialog',{name:'MISHU 关注的对话'});
      await dialog.getByRole('checkbox',{name:/海港/}).check();
      await dialog.getByRole('checkbox',{name:/东岸/}).check();
      const model=tab.locator('#agent-name').filter({hasText:/^fixture$/});
      const selected=tab.locator('#session-list .session-item.active');
      // Hold only the Web case's outgoing save while observing the draft.
      // The real HTTP request and response still go through the Host.
      let draftAtSave:{modelVisible:boolean;dialogVisible:boolean;selectedRows:number}|undefined;
      if (!mobile) await tab.route('**/api/mishu',async route=>{
        try {
          if (route.request().postDataJSON().action==='commitRoster') {
            draftAtSave={modelVisible:await model.isVisible(),dialogVisible:await dialog.isVisible(),selectedRows:await selected.count()};
            console.info('MISHU before roster commit',draftAtSave);
          }
        } finally {await route.continue();}
      },{times:1});
      const receipt=tab.waitForResponse(r=>r.url().endsWith('/api/mishu') &&
        r.request().postDataJSON().action==='commitRoster');
      await dialog.getByRole('button',{name:'确定'}).click();
      const saved=await receipt;
      expect(saved.status()).toBe(200);
      const {secretaryId,selectedIds}=await saved.json();
      expect(secretaryId).toBeTruthy();
      expect([...selectedIds].sort()).toEqual([fixture.targetId,fixture.otherId].sort());
      await dialog.waitFor({state:'hidden'});
      await tab.waitForURL(url=>url.pathname==='/conversations/'+secretaryId);
      await tab.locator('#session-list .session-item.active[data-session-id="'+secretaryId+'"]').waitFor();
      const assistant=tab.locator('#thread .assistant');
      const ask=async(text:string)=>{
        await model.waitFor();
        await tab.locator('#status').filter({hasText:/^已连接$/}).waitFor();
        await tab.locator('#hint').waitFor({state:'hidden'});
        const prompt=tab.locator('#prompt:enabled');
        await prompt.waitFor();
        expect(await prompt.isEditable()).toBe(true);
        expect(await selected.getAttribute('data-session-id')).toBe(secretaryId);
        await prompt.fill(text);
        expect(await prompt.inputValue()).toBe(text);
        await tab.locator('#send:enabled').waitFor();
        expect(await prompt.inputValue()).toBe(text);
        await tab.locator('#send').click();
      };
      await ask('持续关注东岸');
      await assistant.filter({hasText:'已开启持续关注'}).waitFor();
      await tab.locator('#stop').waitFor({state:'hidden'});
      if (mobile) {
        await pair((action,args)=>post(fixture.host,{action,secretaryId,...args},defaultUser));
      }
      const asked=Date.now();
      if (mobile) mobile.ask('601','全局复盘');
      else await ask('全局复盘');
      const first=assistant.filter({hasText:'已验收四项，下一步封存。'});
      await first.waitFor();
      const firstAt=Date.now();
      expect(await first.innerText()).toMatch(/海港.*按需.*等待回信/su);
      expect(await first.innerText()).toMatch(/东岸.*持续关注/su);
      if (mobile) expect((await mobile.reply(0)).text).toContain('已验收四项，下一步封存。');
      await assistant.filter({hasText:'请查阅上面的复盘结果'}).waitFor();
      await tab.screenshot({path:join(evidence,prefix+'desktop-survey.png')});
      const reply=assistant.filter({hasText:'已核对六项，下一步检查泊位。'});
      expect(await reply.count()).toBe(0);
      await tab.setViewportSize({width:390,height:760});
      await tab.reload();
      await first.waitFor();
      fixture.finish();
      await reply.waitFor();
      const received=Date.now();
      expect(await reply.innerText()).toContain('全局复盘');
      if (mobile) {
        expect((await mobile.reply(1)).text).toContain('已核对六项，下一步检查泊位。');
        expect(mobile.sent.map(s=>s.context)).toEqual(['reply-601','reply-601']);
      }
      await tab.reload();
      await reply.waitFor();
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      expect(await first.count()).toBe(1);
      expect(await reply.count()).toBe(1);
      await tab.screenshot({path:join(evidence,prefix+'mobile-survey.png')});
      expect(errors).toEqual([]);
      expect(fixture.starts.filter(id=>id===fixture.targetId)).toHaveLength(1);
      expect(fixture.starts).not.toContain(fixture.outside.id);
      expect(fixture.starts).not.toContain(fixture.otherId);
      expect(fixture.requests).toHaveLength(3);
      await writeFile(join(evidence,prefix+'survey.json'),JSON.stringify({browser:browser.version(),widths:[1360,390],
        asked,firstAt,received,syntheticProvider:true,starts:fixture.starts,trace:fixture.trace,channel,
        secretaryId,draftAtSave,syntheticIlinkTimes:mobile?.sent.map(s=>s.at)}));
    } catch(error) {
      await page?.screenshot({path:join(evidence,prefix+'survey-failure.png')}).catch(()=>{});
      throw error;
    } finally {
      fixture.finish();
      await browser?.close();
      await web.close();
      await fixture.close();
      if (mobile) vi.unstubAllGlobals();
      await cleanRosterTemp(root);
    }
  },90000);
