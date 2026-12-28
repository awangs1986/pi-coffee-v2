import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {mkdtemp, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {chromium, type Browser, type Page} from 'playwright';
import {expect, it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';

async function confirmSecretary(tab:Page, targetId:string) {
  const dialog=tab.getByRole('dialog',{name:'MISHU 关注的对话'});
  await dialog.getByRole('checkbox',{name:/海港/}).check();
  // The new-chat draft can already show the fixture model while the
  // selector is saving. Wait for the confirmed window's own identity.
  const receipt=tab.waitForResponse(r=>r.url().endsWith('/api/mishu') &&
    r.request().postDataJSON().action==='commitRoster');
  await dialog.getByRole('button',{name:'确定'}).click();
  const saved=await receipt;
  expect(saved.status()).toBe(200);
  const {secretaryId,selectedIds}=await saved.json();
  expect(selectedIds).toEqual([targetId]);
  expect(secretaryId).toBeTruthy();
  await dialog.waitFor({state:'hidden'});
  return secretaryId as string;
}

async function sendMessage(tab:Page, secretaryId:string, text:string, queued=false) {
  await tab.waitForURL(url=>url.pathname==='/conversations/'+secretaryId);
  await tab.locator('#session-list .session-item.active[data-session-id="'+secretaryId+'"]').waitFor({state:'attached'});
  await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
  if (!queued) {
    await tab.locator('#status').filter({hasText:/^已连接$/}).waitFor({state:'attached'});
    await tab.locator('#hint').waitFor({state:'hidden'});
  }
  const prompt=tab.locator('#prompt:enabled');
  await prompt.waitFor();
  expect(await prompt.isEditable()).toBe(true);
  await prompt.fill(text);
  expect(await prompt.inputValue()).toBe(text);
  await tab.locator('#send:enabled').waitFor();
  expect(await prompt.inputValue()).toBe(text);
  await tab.locator('#send').click();
  if (queued) await tab.locator('#queue .queue-text').filter({hasText:text}).waitFor();
}

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'drains queued Web questions, work and a timed watch from the ordinary desktop and mobile composer',
  async () => {
    const root = await mkdtemp(join(tmpdir(),'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-assignment');
    await mkdir(evidence,{recursive:true});
    const defaultUser='synthetic', timeZone='Pacific/Auckland';
    const release=Promise.withResolvers<void>();
    let first=true;
    const fixture=await setupRosterPi(root,defaultUser,async () => {
      if (first) {first=false;await release.promise;return '早安。';}
    });
    const web=new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
      hostUrl:'ws://127.0.0.1:'+fixture.host.address().port+'/host'});
    let browser:Browser|undefined;
    try {
      browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab=await browser.newPage({viewport:{width:1360,height:920},timezoneId:timeZone});
      tab.setDefaultTimeout(20000);
      await tab.goto('http://127.0.0.1:'+web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const secretaryId=await confirmSecretary(tab,fixture.targetId);
      await sendMessage(tab,secretaryId,'早安');
      await expect.poll(()=>fixture.requests.length,{timeout:15000}).toBe(1);
      await sendMessage(tab,secretaryId,'海港进展如何？',true);
      await tab.screenshot({path:join(evidence,'followup-desktop.png')});
      await tab.setViewportSize({width:390,height:760});
      await sendMessage(tab,secretaryId,'派工给海港：核对接口文档，保留原参数。',true);
      await sendMessage(tab,secretaryId,'持续关注海港一个月',true);
      expect(fixture.reads).not.toContain(fixture.targetId);
      expect(fixture.starts).not.toContain(fixture.targetId);
      release.resolve();
      await tab.locator('#thread .assistant').filter({hasText:'海港已通过 17 项检查，等待验收。'}).first().waitFor();
      await tab.locator('#queue').waitFor({state:'hidden'});
      await tab.locator('#stop').waitFor({state:'hidden'});
      const instructions=()=>fixture.requests.map(req=>JSON.stringify(req.messages.findLast((m:any)=>m.role==='user')))
        .filter(text=>text?.includes('「授权执行」'));
      await expect.poll(instructions,{timeout:15000}).toEqual([expect.stringContaining('核对接口文档，保留原参数。')]);
      const result=await fetch('http://127.0.0.1:'+fixture.host.address().port+'/api/mishu',{
        method:'POST',headers:{authorization:'Bearer fixture','x-pi-coffee-user':defaultUser,'content-type':'application/json'},
        body:JSON.stringify({action:'openRoster'}),
      });
      expect((await result.json()).candidates.find((c:any)=>c.id===fixture.targetId))
        .toMatchObject({state:3,timeZone,watchUntil:expect.any(Number)});
      expect(fixture.starts).not.toContain(fixture.otherId);
      await tab.screenshot({path:join(evidence,'followup-mobile.png')});
    } finally {
      release.resolve();await browser?.close();await web.close();await fixture.close();await cleanRosterTemp(root);
    }
  },100000,
);

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER === '1')(
  'delivers one desktop instruction to the original Pi conversation, then checks the receipt on mobile',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'coffee-roster-'));
    const evidence = resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-assignment');
    await mkdir(evidence, {recursive:true});
    const defaultUser = 'synthetic';
    const fixture = await setupRosterPi(root, defaultUser, request =>
      JSON.stringify(request.messages.at(-1)).match(/本轮明确派工的宿主回执如下。只据此答复，没有后续介入权限。\\n([^"\\]+)/u)?.[1]);
    const web = new WebServer({
      host:'127.0.0.1', port:0, hostToken:'fixture', publicDir:resolve('public'), defaultUser,
      hostUrl:'ws://127.0.0.1:' + fixture.host.address().port + '/host',
    });
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab = await browser.newPage({viewport:{width:1360,height:920}});
      tab.setDefaultTimeout(25000);
      await tab.goto('http://127.0.0.1:' + web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const secretaryId=await confirmSecretary(tab,fixture.targetId);
      await sendMessage(tab,secretaryId,'派工给海港：复核接口约束');
      await tab.locator('#thread .assistant').last().waitFor();
      const targetRequests = () => fixture.requests.filter(req => JSON.stringify(req.messages).includes('完成海港接口检查'));
      await expect.poll(() => targetRequests().length, {timeout:20000}).toBe(1);
      expect(JSON.stringify(targetRequests()[0].messages)).toContain('复核接口约束');
      await tab.screenshot({path:join(evidence, 'assignment-desktop.png')});
      await tab.setViewportSize({width:390,height:760});
      await tab.reload();
      await sendMessage(tab,secretaryId,'查询海港派工回执');
      await expect.poll(() => JSON.stringify(fixture.requests.at(-1)?.messages), {timeout:20000}).toContain('已核对原生接收凭证');
      await tab.locator('#thread .assistant').nth(1).filter({hasText:'已核对原生接收凭证'}).waitFor();
      await tab.screenshot({path:join(evidence, 'assignment-mobile.png')});
      expect(targetRequests()).toHaveLength(1);
      expect(fixture.starts).not.toContain(fixture.otherId);
    } finally {
      await browser?.close();
      await web.close();
      await fixture.close();
      await cleanRosterTemp(root);
    }
  }, 100000,
);
