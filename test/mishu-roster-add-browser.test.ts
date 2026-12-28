import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {chromium,type Browser,type Page} from 'playwright';
import {expect,it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';
import {namedTask,rosterAnswer} from './fixtures/mishu-roster-add.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'keeps both old candidates unmarked on desktop and shows only the confirmed grey eye on mobile',
  async () => {
    const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-roster-add');
    await mkdir(evidence,{recursive:true});
    const defaultUser = 'synthetic';
    const app = await setupRosterPi(root,defaultUser,rosterAnswer);
    const web = new WebServer({
      host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
      hostUrl:'ws://127.0.0.1:' + app.host.address().port + '/host',
    });
    let browser:Browser|undefined,page:Page|undefined;
    const errors:string[] = [];
    try {
      const selected = await namedTask(root,app.workspaces,'海港二期');
      for (let i=0;i<10;i++) await app.workspaces.createChatConversation();
      browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab = page = await browser.newPage({viewport:{width:1360,height:920}});
      tab.setDefaultTimeout(20000);
      tab.on('pageerror',error=>errors.push(error.message));
      await tab.goto('http://127.0.0.1:' + web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      const menu = async () => {
        await tab.locator('#brand-menu-btn').click();
        await tab.locator('#mishu-menu-btn').click();
        const dialog = tab.getByRole('dialog',{name:'MISHU 关注的对话'});
        await dialog.getByRole('checkbox').first().waitFor();
        return dialog;
      };
      const initial = await menu();
      expect(await initial.getByRole('checkbox',{name:/海港/}).count()).toBe(0);
      await initial.getByRole('checkbox').first().check();
      const saved = tab.waitForResponse(r=>r.url().endsWith('/api/mishu') && r.request().postDataJSON().action==='commitRoster');
      await initial.getByRole('button',{name:'确定'}).click();
      const {secretaryId} = await (await saved).json();
      await tab.waitForURL(url=>url.pathname==='/conversations/'+secretaryId);
      await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      const ask = async (text:string,reply:string) => {
        await tab.locator('#prompt').fill(text);
        await tab.locator('#send').click();
        await tab.locator('#thread .assistant').filter({hasText:reply}).waitFor();
        await tab.locator('#stop').waitFor({state:'hidden'});
      };
      await ask('请把海港加入关注名单','确认加入');
      const row = (id:string) => tab.locator('#session-list [data-session-id="'+id+'"]');
      const eye = (id:string) => row(id).getByRole('img',{name:'MISHU 按需关注'});
      for (const id of [selected,app.targetId]) {
        await row(id).waitFor();
        await tab.locator('#thread .assistant').filter({hasText:id}).waitFor();
        expect(await eye(id).count()).toBe(0);
      }
      await tab.screenshot({path:join(evidence,'add-desktop-candidates.png')});
      await tab.setViewportSize({width:390,height:760});
      await ask('确认加入 '+selected,'已加入关注名单');
      await tab.locator('#open-side').click();
      await eye(selected).waitFor();
      expect(await eye(selected).locator('path').getAttribute('fill')).toBe('#85888d');
      expect(await eye(app.targetId).count()).toBe(0);
      // The sessions frame can replace an entire row as the run settles.
      // Locate and scroll the current icon in a single browser operation.
      await expect.poll(() => eye(selected).evaluateAll(icons => {
        if (icons.length !== 1) return false;
        icons[0].scrollIntoView({block:'center'});
        const rect = icons[0].getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
      }),{timeout:5000}).toBe(true);
      await tab.screenshot({path:join(evidence,'add-mobile-selected.png')});
      const reopened = await menu();
      expect(await reopened.getByRole('checkbox',{name:/海港二期/}).isChecked()).toBe(true);
      expect(app.starts).toEqual([secretaryId]);
      expect(app.reads.filter(id=>id===selected || id===app.targetId)).toEqual([]);
      expect(errors).toEqual([]);
      await writeFile(join(evidence,'add-result.json'),JSON.stringify({browser:browser.version(),widths:[1360,390],
        secretaryId,selected,unselected:app.targetId,starts:app.starts,reads:app.reads,syntheticProvider:true},null,2));
    } catch (error) {
      await page?.screenshot({path:join(evidence,'add-failure.png')}).catch(()=>{});
      throw error;
    } finally {
      await browser?.close();
      await web.close();
      await app.close();
      await cleanRosterTemp(root);
    }
  },100000
);
