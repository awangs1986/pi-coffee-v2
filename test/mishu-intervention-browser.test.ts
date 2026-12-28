import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright';
import {expect, it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'waits for an explicit mobile grant after a desktop assignment and keeps one report per stop', async () => {
    const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-intervention');
    await mkdir(evidence,{recursive:true});
    const defaultUser = 'synthetic', plan = '核对接口文档，保留原参数';
    const received:string[] = [];
    const fixture = await setupRosterPi(root,defaultUser,request => {
      if (JSON.stringify(request.messages).includes('完成海港接口检查')) {
        const input = JSON.stringify(request.messages.filter((m:any) => m.role === 'user').at(-1));
        received.push(input);
        return input.includes('仅针对「连接超时」') ? '接口仍然连不上，等待响应超时。' : '阻塞：连接超时。';
      }
      const context = JSON.stringify(request.messages.at(-1));
      if (context.includes('已开启持续关注')) return '已开启持续关注。';
      if (context.includes('已登记一次解阻尝试')) return '已登记一次解阻尝试。';
      if (context.includes('本轮明确派工')) return '请查看派工回执。';
    });
    const web = new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
      hostUrl:'ws://127.0.0.1:' + fixture.host.address().port + '/host'});
    let browser:Browser|undefined, page:Page|undefined;
    const errors:string[] = [];
    try {
      browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab = page = await browser.newPage({viewport:{width:1360,height:920}});
      tab.on('pageerror',error => errors.push(error.message));
      tab.setDefaultTimeout(25000);
      await tab.goto('http://127.0.0.1:' + web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const dialog = tab.getByRole('dialog',{name:'MISHU 关注的对话'});
      await dialog.getByRole('checkbox',{name:/海港/}).check();
      await dialog.getByRole('button',{name:'确定'}).click();
      await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      const assistant = tab.locator('#thread .assistant');
      const say = async (text:string,reply:string) => {
        await tab.locator('#prompt').fill(text);
        await tab.locator('#send').click();
        await assistant.filter({hasText:reply}).waitFor();
        await tab.locator('#stop').waitFor({state:'hidden'});
      };
      await say('海港完成「' + plan + '」后告诉我','已开启持续关注');
      await say('派工给海港：' + plan,'请查看派工回执');
      const first = assistant.filter({hasText:/海港.*连接超时.*等待您的指令/su});
      await first.waitFor();
      expect(received).toHaveLength(1);
      await tab.screenshot({path:join(evidence,'intervention-desktop.png')});
      await tab.setViewportSize({width:390,height:760});
      await tab.reload();
      await first.waitFor();
      await say('授权解决海港的阻塞「连接超时」','已登记一次解阻尝试');
      const next = assistant.filter({hasText:/海港.*响应超时.*决定/su});
      await next.waitFor();
      await tab.reload();
      await next.waitFor();
      expect(await first.count()).toBe(1);
      expect(await next.count()).toBe(1);
      expect(received).toHaveLength(2);
      expect(received[1]).toContain('「授权执行」');
      expect(received[1]).toContain(plan);
      expect(received[1]).toContain('不得跳过验收');
      expect(fixture.starts).not.toContain(fixture.otherId);
      expect(errors).toEqual([]);
      await tab.screenshot({path:join(evidence,'intervention-mobile.png')});
      await writeFile(join(evidence,'intervention.json'),JSON.stringify({
        browser:browser.version(),widths:[1360,390],syntheticProvider:true,received,
        reports:[await first.innerText(),await next.innerText()],
      }));
    } catch(error) {
      await page?.screenshot({path:join(evidence,'intervention-failure.png')}).catch(()=>{});
      throw error;
    } finally {
      await browser?.close();
      await web.close();
      await fixture.close();
      await cleanRosterTemp(root);
    }
  },100000);
