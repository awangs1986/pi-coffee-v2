import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright';
import {expect, it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'switches brains from the same composer, and answers through the selected Pi and restricted Codex models',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
    const home = join(root, 'codex'), defaultUser = 'synthetic';
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-brain');
    await mkdir(evidence, {recursive:true});
    const app = await setupRosterPi(root, defaultUser, undefined, home);
    const web = new WebServer({
      host:'127.0.0.1', port:0, hostToken:'fixture', publicDir:resolve('public'), defaultUser,
      hostUrl:'ws://127.0.0.1:' + app.host.address().port + '/host',
    });
    const errors:string[] = [], actions:string[] = [];
    let browser:Browser|undefined, page:Page|undefined;
    try {
      browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab = page = await browser.newPage({viewport:{width:1360,height:920}});
      tab.setDefaultTimeout(20000);
      tab.on('pageerror', error => errors.push(error.message));
      tab.on('response', response => {
        if (response.url().endsWith('/api/mishu')) actions.push(response.request().postDataJSON().action + '-' + response.status());
      });
      const shot = (name:string) => tab.screenshot({path:join(evidence, 'brain-' + name + '.png')});
      await tab.goto('http://127.0.0.1:' + web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const dialog = tab.getByRole('dialog', {name:'MISHU 关注的对话'});
      await dialog.getByRole('checkbox', {name:/海港/}).check();
      const saved = tab.waitForResponse(r => r.url().endsWith('/api/mishu') && r.request().postDataJSON().action === 'commitRoster');
      await dialog.getByRole('button',{name:'确定'}).click();
      const {secretaryId} = await (await saved).json();
      const ask = async (text:string, answer:string) => {
        const replies = tab.locator('#thread .assistant').filter({hasText:answer});
        const count = await replies.count();
        await tab.locator('#prompt').fill(text);
        await tab.locator('#send').click();
        await replies.nth(count).waitFor();
        await tab.locator('#stop').waitFor({state:'hidden'});
      };
      const control = tab.locator('#agent-menu-btn');
      const model = (id:string) => tab.locator('#agent-name').filter({hasText:new RegExp('^' + id + '$')}).waitFor();
      const native = async () => (await readFile(join(home,'mishu-input.jsonl'),'utf8')
        .catch((e:any) => {if (e.code === 'ENOENT') return ''; throw e;})).split('\n').filter(Boolean).map(line=>JSON.parse(line));
      await model('fixture');
      await ask('海港进展如何？','海港已通过 17 项检查，等待验收。');
      expect(app.requests.map(r => r.model)).toEqual(['fixture']);
      await control.click();
      expect(await tab.locator('#agent-engine-row').isEnabled()).toBe(true);
      await tab.locator('#agent-engine-row').click();
      await tab.locator('#agent-engine-pane button').filter({hasText:/Codex/i}).first().click();
      await tab.locator('#agent-model-row').click();
      await tab.locator('#agent-model-pane button').filter({hasText:'gpt-fake-mini'}).click();
      await shot('desktop-selection');
      expect(await native()).toEqual([]);
      await tab.keyboard.press('Escape');
      await model('fixture');
      expect(actions.filter(action => action.startsWith('switchBrain'))).toEqual([]);
      await control.click();
      await tab.locator('#agent-engine-row').click();
      await tab.locator('#agent-engine-pane button').filter({hasText:/Codex/i}).first().click();
      await tab.locator('#agent-model-row').click();
      await tab.locator('#agent-model-pane button').filter({hasText:'gpt-fake-mini'}).click();
      await tab.locator('#agent-confirm').click();
      await model('gpt-fake-mini');
      await ask('海港进展如何？','Codex gpt-fake-mini 读到 17 项检查已通过。');
      expect(app.requests).toHaveLength(1);
      expect(tab.url()).toContain('/conversations/' + secretaryId);
      await tab.locator('#thread .assistant').filter({hasText:'海港已通过 17 项检查，等待验收。'}).waitFor();
      await shot('desktop-codex');
      await tab.setViewportSize({width:390,height:760});
      await control.click();
      await tab.locator('#agent-model-row').click();
      await tab.locator('#agent-model-pane button').filter({has:tab.getByText('gpt-fake',{exact:true})}).click();
      await tab.locator('#agent-confirm').click();
      await model('gpt-fake');
      await ask('海港进展如何？','Codex gpt-fake 读到 17 项检查已通过。');
      await shot('mobile-codex');
      await control.click();
      await tab.locator('#agent-engine-row').click();
      await tab.locator('#agent-engine-pane button').filter({hasText:/^Pi/i}).first().click();
      await tab.locator('#agent-model-row').click();
      await tab.locator('#agent-model-pane button').filter({hasText:'fixture-large'}).click();
      await tab.locator('#agent-confirm').click();
      await model('fixture-large');
      await tab.locator('#thread .assistant').filter({hasText:'Codex gpt-fake 读到 17 项检查已通过。'}).waitFor();
      await ask('海港进展如何？','海港已通过 17 项检查，等待验收。');
      expect(app.requests.map(r=>r.model)).toEqual(['fixture','fixture-large']);
      expect(JSON.stringify(app.requests.at(-1))).not.toContain('Codex gpt-fake');
      await shot('mobile-pi');
      const calls = await native();
      const turns = calls.filter(call => call.method === 'turn/start').map(call => call.params);
      expect(turns.map(turn=>turn.model)).toEqual(['gpt-fake-mini','gpt-fake']);
      expect(turns.every(turn => turn.sandboxPolicy.type === 'readOnly' && turn.sandboxPolicy.networkAccess === false)).toBe(true);
      expect(JSON.stringify(calls)).not.toMatch(/PRIVATE_WORK_PROMPT|PI_COFFEE_MISHU_TOKEN|coffee_mishu/);
      expect(app.reads.filter(id=>id===app.targetId)).toHaveLength(4);
      expect(app.reads).not.toContain(app.otherId);
      expect(app.starts).not.toContain(app.targetId);
      expect(app.starts).not.toContain(app.otherId);
      expect(errors).toEqual([]);
      await writeFile(join(evidence,'brain-result.json'),JSON.stringify({actions,browser:browser.version(),
        pi:app.requests.map(r=>r.model),codex:turns.map(t=>t.model),widths:[1360,390],syntheticAppServer:true},null,2));
    } catch (error) {
      await page?.screenshot({path:join(evidence,'brain-failure.png')}).catch(()=>{});
      console.error({actions,errors,pi:app.requests.map(r=>r.model),
        status:await page?.locator('#status').textContent({timeout:500}).catch(()=> '')});
      throw error;
    } finally {
      await browser?.close();
      await web.close();
      await app.close();
      await cleanRosterTemp(root);
    }
  }, 120000
);
