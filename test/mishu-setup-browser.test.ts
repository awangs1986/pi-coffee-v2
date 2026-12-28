import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser} from 'playwright';
import {expect, it} from 'vitest';
import {WebServer} from '../src/web/server.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'attaches an existing Chat, queries it, then edits the same roster by menu and from a different Chat', async () => {
    const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-setup');
    await mkdir(evidence,{recursive:true});
    const defaultUser = 'synthetic';
    const fixture = await setupRosterPi(root,defaultUser);
    const web = new WebServer({
      host:'127.0.0.1', port:0, hostToken:'fixture', publicDir:resolve('public'), defaultUser,
      hostUrl:'ws://127.0.0.1:' + fixture.host.address().port + '/host',
    });
    let browser:Browser|undefined;
    const actions:object[] = [], errors:string[] = [];
    try {
      browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const page = await browser.newPage({viewport:{width:1360,height:920}});
      page.setDefaultTimeout(18000);
      page.on('pageerror',e => errors.push(e.message));
      page.on('request', req => {
        if (req.url().endsWith('/api/mishu')) {
          const {action,fromId,selectedIds} = req.postDataJSON();
          actions.push({action,fromId,selectedIds});
        }
      });
      const url = 'http://127.0.0.1:' + web.address().port;
      const row = (id:string) => page.locator('#session-list [data-session-id="' + id + '"]');
      const dialog = page.getByRole('dialog',{name:'MISHU 关注的对话'});
      const target = dialog.getByRole('checkbox',{name:/海港/});
      const eye = row(fixture.targetId).getByRole('img',{name:/MISHU 按需关注/});
      const save = async () => {
        const response = page.waitForResponse(r => r.url().endsWith('/api/mishu') &&
          r.request().postDataJSON().action === 'commitRoster');
        await dialog.getByRole('button',{name:'确定'}).click();
        const result = await response;
        expect(result.status()).toBe(200);
        const receipt = await result.json();
        expect(receipt.secretaryId).toBe(fixture.otherId);
        await dialog.waitFor({state:'hidden'});
        return receipt;
      };
      const enter = async (text:string) => {
        await page.locator('#prompt').fill(text);
        await page.locator('#send').click();
      };
      const shot = (name:string) => page.screenshot({path:join(evidence,'setup-' + name + '.png')});
      await page.goto(url + '/conversations/' + fixture.otherId);
      await page.locator('.login-coffee').waitFor({state:'hidden'});
      await page.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      await enter('/setup-mishu');
      await target.check();
      await shot('chat');
      await dialog.getByRole('button',{name:'取消'}).click();
      await enter('/setup-mishu');
      expect(await target.isChecked()).toBe(false);
      await target.check();
      expect((await save()).selectedIds).toEqual([fixture.targetId]);
      await eye.waitFor();
      await row(fixture.otherId).getByRole('img',{name:'MISHU 秘书'}).waitFor();
      expect(fixture.requests).toEqual([]);
      await enter('海港进展如何？');
      await page.locator('#thread .assistant').filter({hasText:'海港已通过 17 项检查，等待验收。'}).waitFor();
      await shot('query');
      await page.locator('#brand-menu-btn').click();
      await page.locator('#mishu-menu-btn').click();
      await target.uncheck();
      expect((await save()).selectedIds).toEqual([]);
      await eye.waitFor({state:'hidden'});
      const choice = page.getByRole('dialog',{name:'处理任务记忆'});
      await choice.waitFor({timeout:3500});
      expect(await choice.innerText()).toContain('海港');
      await shot('memory-desktop');
      await choice.getByRole('button',{name:'稍后决定'}).click();
      await row(fixture.targetId).locator('.session-main').click();
      await page.waitForURL(u => u.pathname === '/conversations/' + fixture.targetId);
      await page.setViewportSize({width:390,height:760});
      await enter('/setup-mishu');
      await dialog.getByRole('button',{name:/待处理的任务记忆/}).click();
      await choice.waitFor();
      await shot('memory-mobile');
      await choice.getByRole('button',{name:'保留记忆'}).click();
      await choice.waitFor({state:'hidden'});
      await target.check();
      await shot('mobile-reopen');
      expect((await save()).selectedIds).toEqual([fixture.targetId]);
      await enter('/setup-mishu');
      await target.uncheck();
      expect((await save()).selectedIds).toEqual([]);
      await choice.getByRole('button',{name:'删除记忆'}).click();
      await choice.waitFor({state:'hidden'});
      expect(actions.filter((a:any) => a.action === 'memoryChoice')).toHaveLength(2);
      expect((await fixture.workspaces.list()).conversations).toHaveLength(2);
      expect(errors).toEqual([]);
      await writeFile(join(evidence,'setup-result.json'),JSON.stringify({
        actions,starts:fixture.starts,reads:fixture.reads,secretaryId:fixture.otherId,widths:[1360,390],
        browser:browser.version(),syntheticProvider:true,
      },null,2));
    } catch (error) {
      await browser?.contexts()[0]?.pages()[0]?.screenshot({path:join(evidence,'setup-failure.png')}).catch(()=>{});
      console.error({actions,errors,starts:fixture.starts,reads:fixture.reads});
      throw error;
    } finally {
      await browser?.close();await web.close();await fixture.close();await cleanRosterTemp(root);
    }
  }, 100000
);
