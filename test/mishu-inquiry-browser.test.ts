import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright';
import {expect, it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER==='1')(
  'shows a pending answer on desktop and its attributed supplement after mobile reload',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence=resolve(process.env.EVIDENCE_DIR||'.coffee-verification/mishu-inquiry');
    await mkdir(evidence,{recursive:true});
    let finish!:()=>void;
    const gate=new Promise<void>(resolve=>{finish=resolve;});
    const defaultUser='synthetic';
    const fixture=await setupRosterPi(root,defaultUser,async req=>{
      const latest=JSON.stringify(req.messages.at(-1));
      if (latest.includes('仅信息通知')) {
        await gate;
        return '已复核七项，等待码头确认。';
      }
      if (latest.includes('等待回信')) return '海港记录不足，已询问，等待回信。';
    },undefined,'收到。');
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
      await dialog.getByRole('button',{name:'确定'}).click();
      await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      await tab.locator('#prompt').fill('海港进展如何？');
      await tab.locator('#send').click();
      const assistant=tab.locator('#thread .assistant');
      await assistant.filter({hasText:'海港记录不足，已询问，等待回信。'}).waitFor();
      await tab.locator('#stop').waitFor({state:'hidden'});
      await tab.screenshot({path:join(evidence,'desktop-inquiry.png')});
      const reply=assistant.filter({hasText:'已复核七项'});
      expect(await reply.count()).toBe(0);
      finish();
      await reply.waitFor();
      await tab.setViewportSize({width:390,height:760});
      await tab.reload();
      await reply.waitFor();
      expect(await reply.count()).toBe(1);
      expect(await reply.innerText()).toContain('海港进展如何？');
      await tab.screenshot({path:join(evidence,'mobile-inquiry.png')});
      expect(errors).toEqual([]);
      expect(fixture.starts.filter(id=>id===fixture.targetId)).toHaveLength(1);
      expect(fixture.requests).toHaveLength(2);
      await writeFile(join(evidence,'inquiry.json'),JSON.stringify({browser:browser.version(),widths:[1360,390],
        syntheticProvider:true,starts:fixture.starts,trace:fixture.trace}));
    } catch(error) {
      await page?.screenshot({path:join(evidence,'inquiry-failure.png')}).catch(()=>{});
      throw error;
    } finally {
      finish();
      await browser?.close();
      await web.close();
      await fixture.close();
      await cleanRosterTemp(root);
    }
  },90000);
