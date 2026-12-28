import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright';
import {expect, it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {greetByExpression, setupRosterPi} from './fixtures/mishu-pi.js';

// Set PI_COFFEE_MISHU=on and PI_COFFEE_MISHU_BROWSER=1 with the optional
// package installed. CHROMIUM_PATH may point at the runner's Edge executable.
it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'selects a conversation on mobile and verifies its progress through Chromium, Web, Host and Pi RPC',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-roster');
    await mkdir(evidence, {recursive:true});
    const defaultUser = 'synthetic';
    let greeting = false;
    const fixture = await setupRosterPi(root, defaultUser, request => greeting ? greetByExpression(request) : undefined);
    const web = new WebServer({
      host:'127.0.0.1', port:0, hostToken:'fixture', publicDir:resolve('public'), defaultUser,
      hostUrl:'ws://127.0.0.1:' + fixture.host.address().port + '/host'
    });
    const errors:string[] = [], actions:string[] = [];
    let browser:Browser|undefined, page:Page|undefined;
    try {
      browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      page = await browser.newPage({viewport:{width:1360,height:920}});
      const tab = page;
      tab.setDefaultTimeout(20000);
      tab.on('pageerror', error => errors.push(error.message));
      tab.on('request', request => {
        if (request.url().endsWith('/api/mishu')) actions.push(request.postDataJSON().action);
      });
      const shot = (name:string) => tab.screenshot({path:join(evidence, name + '.png')});
      const dialog = tab.getByRole('dialog', {name:'MISHU 关注的对话'});
      const target = dialog.getByRole('checkbox', {name:/海港/});
      async function open() {
        if (tab.viewportSize()!.width < 820) await tab.locator('#open-side').click();
        await tab.locator('#brand-menu-btn').click();
        await tab.locator('#mishu-menu-btn').click();
        await target.waitFor();
        const box = await dialog.boundingBox(), viewport = tab.viewportSize()!;
        expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width &&
          box.y + box.height <= viewport.height).toBe(true);
      }
      const [directory] = await Promise.all([
        tab.waitForResponse(r => r.url().endsWith('/api/engines/directory')),
        tab.goto('http://127.0.0.1:' + web.address().port),
      ]);
      expect(directory.status()).toBe(200);
      const {mishuEnabled, mishuRosterVersion} = await directory.json();
      expect({mishuEnabled, mishuRosterVersion}).toEqual({mishuEnabled:true, mishuRosterVersion:1});
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await open();
      await target.check();
      await shot('desktop-selection');
      await tab.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
      expect(actions).toEqual(['openRoster']);

      await tab.setViewportSize({width:390,height:760});
      await open();
      expect(await target.isChecked()).toBe(false);
      const unnamed = dialog.getByRole('checkbox',{name:/未命名对话/});
      const showId = dialog.getByRole('button',{name:new RegExp(fixture.otherId.slice(0,8))});
      await showId.click();
      await dialog.getByText(fixture.otherId,{exact:true}).waitFor();
      await showId.click();
      expect(await unnamed.isChecked()).toBe(false);
      await target.check();
      await shot('mobile-selection');
      expect(fixture.starts).toEqual([]);
      expect(fixture.requests).toEqual([]);
      const saved = tab.waitForResponse(r => r.url().endsWith('/api/mishu') &&
        r.request().postDataJSON().action === 'commitRoster');
      await dialog.getByRole('button',{name:'确定'}).click();
      const receipt = await (await saved).json();
      expect(receipt.selectedIds).toEqual([fixture.targetId]);
      await tab.waitForURL(url => url.pathname === '/conversations/' + receipt.secretaryId);
      await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      await tab.locator('#agent-menu-btn').click();
      await tab.locator('#agent-model-row').click();
      await tab.locator('#agent-model-pane button').filter({hasText:'fixture-large'}).click();
      await shot('mobile-model');
      await tab.locator('#agent-confirm').click();
      await tab.locator('#agent-name').filter({hasText:'fixture-large'}).waitFor();
      const from = fixture.requests.length;
      await tab.locator('#prompt').fill('海港进展如何？');
      await tab.locator('#send').click();
      await tab.locator('#thread .assistant').filter({hasText:'海港已通过 17 项检查，等待验收。'}).waitFor();
      const models = fixture.requests.slice(from).map(request => request.model);
      expect(models.length).toBeGreaterThan(0);
      expect([...new Set(models)]).toEqual(['fixture-large']);
      expect(fixture.reads.filter(id => id === fixture.targetId)).toHaveLength(1);
      expect(fixture.reads).not.toContain(fixture.otherId);
      expect(fixture.starts).not.toContain(fixture.targetId);
      expect(fixture.starts).not.toContain(fixture.otherId);
      await shot('mobile-answer');
      await tab.setViewportSize({width:1360,height:920});
      const pinned = tab.locator('#session-list [data-session-id]').first();
      expect(await pinned.getAttribute('data-session-id')).toBe(receipt.secretaryId);
      await pinned.getByRole('img',{name:'MISHU 秘书'}).waitFor();
      await shot('desktop-answer');
      await open();
      expect(await target.isChecked()).toBe(true);
      await dialog.getByRole('button',{name:'取消'}).click();
      expect(actions).toEqual(['openRoster','openRoster','commitRoster','openRoster']);
      greeting = true;
      async function converse(input: string, expected: string) {
        await tab.locator('#stop').waitFor({state:'hidden'});
        const replies = tab.locator('#thread .assistant').filter({hasText:expected});
        const count = await replies.count();
        await tab.locator('#prompt').fill(input);
        await tab.locator('#send').click();
        await replies.nth(count).waitFor();
        await tab.locator('#stop').waitFor({state:'hidden'});
      }
      await converse('早上好', '老板，早上好呀！');
      await tab.setViewportSize({width:390,height:760});
      await converse('以后叫我小林，语气正式一点。', '小林，祝您早安。');
      await converse('早上好', '小林，祝您早安。');
      await shot('mobile-expression');
      await tab.setViewportSize({width:1360,height:920});
      await converse('改叫我林老师。', '林老师，祝您早安。');
      await converse('早上好', '林老师，祝您早安。');
      await shot('desktop-expression');
      expect(fixture.reads.filter(id => id === fixture.targetId)).toHaveLength(1);
      expect(fixture.reads).not.toContain(fixture.otherId);
      expect(fixture.starts).not.toContain(fixture.targetId);
      expect(fixture.starts).not.toContain(fixture.otherId);
      const row = tab.locator('#session-list [data-session-id="' + fixture.targetId + '"]');
      const grey = row.getByRole('img',{name:'MISHU 按需关注'}), black = row.getByRole('img',{name:'MISHU 持续关注'});
      expect(await grey.locator('path').getAttribute('fill')).toBe('#85888d');
      await converse('持续关注海港', '林老师，祝您早安。');
      expect(await black.locator('path').getAttribute('fill')).toBe('#000000');
      await shot('desktop-watching');
      const work = await browser.newPage({viewport:{width:1360,height:920}});
      greeting = false;
      await work.goto('http://127.0.0.1:' + web.address().port + '/conversations/' + fixture.targetId);
      const beforeWork = fixture.requests.length;
      await work.locator('#prompt').fill('下一步要做什么？');
      await work.locator('#send').click();
      const report = tab.locator('#thread .assistant').filter({hasText:/海港.*等待文字输入/u});
      await report.waitFor();
      const received = fixture.requests.slice(beforeWork);
      expect(received).toHaveLength(1);
      expect(JSON.stringify(received[0].messages)).toContain('完成海港接口检查');
      expect(JSON.stringify(received[0].messages.at(-1))).toContain('下一步要做什么？');
      await work.reload();
      await work.locator('#thread .user').filter({hasText:'下一步要做什么？'}).waitFor();
      await work.locator('#session-list .active[data-session-id="' + fixture.targetId + '"]').waitFor();
      const first = work.locator('#session-list [data-session-id]').first();
      await first.getByRole('img',{name:'MISHU 秘书'}).waitFor();
      expect(await first.getAttribute('data-session-id')).toBe(receipt.secretaryId);
      expect(await work.locator('#session-list [data-sidebar-pinned] [data-session-id]').first()
        .getAttribute('data-session-id')).toBe(receipt.secretaryId);
      await work.locator('.login-coffee').waitFor({state:'hidden'});
      await work.screenshot({path:join(evidence,'desktop-pinned-after-target-message.png')});
      await work.close();
      await tab.setViewportSize({width:390,height:760});
      await tab.reload();
      await report.waitFor();
      expect(await report.count()).toBe(1);
      await shot('mobile-stop-reason');
      greeting = true;
      await converse('停止监督海港', '林老师，祝您早安。');
      await tab.locator('#open-side').click();
      await grey.waitFor();
      await shot('mobile-watch-ended');
      await tab.setViewportSize({width:1360,height:920});
      await converse('持续关注海港 5秒', '林老师，祝您早安。');
      await black.waitFor();
      await shot('desktop-watch-deadline');
      const requestsAtStart = fixture.requests.length;
      await tab.setViewportSize({width:390,height:760});
      if (!await row.isVisible()) await tab.locator('#open-side').click();
      await grey.waitFor();
      expect(fixture.requests).toHaveLength(requestsAtStart);
      await shot('mobile-watch-expired');
      expect(errors).toEqual([]);
      await writeFile(join(evidence,'result.json'), JSON.stringify({
        actions, models, browser:browser.version(), targetId:fixture.targetId, secretaryId:receipt.secretaryId,
        widths:[1360,390], syntheticProvider:true, starts:fixture.starts, reads:fixture.reads
      }, null, 2));
    } catch (error) {
      await page?.screenshot({path:join(evidence,'failure.png')}).catch(() => {});
      console.error({actions, errors, starts:fixture.starts, reads:fixture.reads,
        models:fixture.requests.map(request => request.model),
        status:await page?.locator('#status').textContent({timeout:500}).catch(() => '')});
      throw error;
    } finally {
      await browser?.close();
      await web.close();
      await fixture.close();
      await cleanRosterTemp(root);
    }
  }, 100000
);
