import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {chromium,type Browser} from 'playwright';
import {it,expect} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER==='1')(
  'shows the limitation before a Pi Chat reply and restores the blocked objective on mobile',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence=resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-goal');
    await mkdir(evidence,{recursive:true});
    const defaultUser='synthetic';
    let finish!:()=>void;
    const gate=new Promise<void>(resolve=>{finish=resolve;});
    const app=await setupRosterPi(root,defaultUser,async request=>{
      if (JSON.stringify(request.messages).includes('完成海港接口检查')) {
        await gate;
        return '验收清单缺少测试机编号，请提供。';
      }
      return JSON.stringify(request.messages.at(-1))
        .match(/本轮明确派工的宿主回执如下。只据此答复，没有后续介入权限。\\n([^"\\]+)/u)?.[1];
    });
    const web=new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
      hostUrl:'ws://127.0.0.1:'+app.host.address().port+'/host'});
    let browser:Browser|undefined;
    try {
      browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab=await browser.newPage({viewport:{width:1360,height:920}});
      const errors:string[]=[];
      tab.on('pageerror',error=>errors.push(error.message));
      tab.setDefaultTimeout(45000);
      await tab.goto('http://127.0.0.1:'+web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const dialog=tab.getByRole('dialog',{name:'MISHU 关注的对话'});
      await dialog.getByRole('checkbox',{name:/海港/}).check();
      await dialog.getByRole('button',{name:'确定'}).click();
      await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      await tab.locator('#prompt').fill('派工给海港：核对接口文档，保留原参数，做到完成再通知我。');
      await tab.locator('#send').click();
      const replies=tab.locator('#thread .assistant');
      const notice=replies.filter({hasText:/海港.*只能.*一轮.*继续监督/u});
      const blocked=replies.filter({hasText:/缺少测试机编号.*继续监督/u});
      await notice.waitFor();
      expect(await blocked.count()).toBe(0);
      await tab.screenshot({path:join(evidence,'goal-desktop.png')});
      finish();
      await blocked.waitFor();
      await tab.locator('#stop').waitFor({state:'hidden'});
      await tab.setViewportSize({width:390,height:760});
      await tab.reload();
      await blocked.waitFor();
      expect(await notice.count()).toBe(1);
      expect(await blocked.count()).toBe(1);
      await tab.screenshot({path:join(evidence,'goal-mobile.png')});
      expect(app.requests.filter(req=>JSON.stringify(req.messages).includes('完成海港接口检查'))).toHaveLength(1);
      expect(app.starts).not.toContain(app.otherId);
      expect(errors).toEqual([]);
    } finally {
      finish();
      await browser?.close();
      await web.close();
      await app.close();
      await cleanRosterTemp(root);
    }
  },135000);
