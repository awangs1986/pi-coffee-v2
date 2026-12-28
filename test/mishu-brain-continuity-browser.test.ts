import {cleanRosterTemp} from './fixtures/mishu-windows.js';
import {channel} from 'node:diagnostics_channel';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {chromium,type Browser,type Page} from 'playwright';
import {expect,it} from 'vitest';
import {WebServer} from '../src/web/server.js';
import {setupRosterPi} from './fixtures/mishu-pi.js';

it.runIf(process.env.PI_COFFEE_MISHU_BROWSER==='1')(
  'switches from the desktop and mobile composer during the original plan and its only intervention',async()=>{
    const root=await mkdtemp(join(tmpdir(),'coffee-roster-')), home=join(root,'codex');
    const evidence=resolve(process.env.EVIDENCE_DIR || '.coffee-verification/mishu-continuity');
    await mkdir(evidence,{recursive:true});
    const defaultUser='synthetic', plan='核对接口文档，保留原参数';
    const first=Promise.withResolvers<void>(), retry=Promise.withResolvers<void>();
    const received:string[]=[], lookups:unknown[]=[], errors:string[]=[];
    const app=await setupRosterPi(root,defaultUser,async request=>{
      if (JSON.stringify(request.messages).includes('完成海港接口检查')) {
        const input=JSON.stringify(request.messages.filter((m:any)=>m.role==='user').at(-1));
        received.push(input);
        if (input.includes('仅针对「连接超时」')) {
          await retry.promise;
          return '仍然连不上，等待响应超时。';
        }
        await first.promise;
        return '阻塞：连接超时。';
      }
      const context=JSON.stringify(request.messages.at(-1));
      if (context.includes('已保存任务记忆')) return '已保存验收码。';
      if (context.includes('已开启持续关注')) return '已开启持续关注。';
      if (context.includes('已记录本项解阻授权')) return '已记录一次解阻授权。';
      if (context.includes('原对话这一轮已结束')) return '回执已核对，本轮结束。';
      if (context.includes('本轮明确派工')) return '已登记派工。';
    },home);
    const web=new WebServer({host:'127.0.0.1',port:0,hostToken:'fixture',publicDir:resolve('public'),defaultUser,
      hostUrl:'ws://127.0.0.1:'+app.host.address().port+'/host'});
    const monitor=channel('pi-coffee.mishu.task-memory.lookup');
    const track=(event:unknown)=>lookups.push(event);
    monitor.subscribe(track);
    let browser:Browser|undefined, page:Page|undefined;
    try {
      browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
      await web.start();
      const tab=page=await browser.newPage({viewport:{width:1360,height:920}});
      tab.setDefaultTimeout(30000);
      tab.on('pageerror',error=>errors.push(error.message));
      await tab.goto('http://127.0.0.1:'+web.address().port);
      await tab.locator('.login-coffee').waitFor({state:'hidden'});
      await tab.locator('#brand-menu-btn').click();
      await tab.locator('#mishu-menu-btn').click();
      const dialog=tab.getByRole('dialog',{name:'MISHU 关注的对话'});
      await dialog.getByRole('checkbox',{name:/海港/}).check();
      const response=(action:string)=>tab.waitForResponse(r=>r.url().endsWith('/api/mishu') && r.request().postDataJSON().action===action);
      const saved=response('commitRoster');
      await dialog.getByRole('button',{name:'确定'}).click();
      const {secretaryId,selectedIds}=await (await saved).json();
      expect(selectedIds).toEqual([app.targetId]);
      const replies=tab.locator('#thread .assistant');
      const say=async(text:string,answer:string)=>{
        await tab.locator('#prompt').fill(text);
        await tab.locator('#send').click();
        await replies.filter({hasText:answer}).waitFor();
        await tab.locator('#stop').waitFor({state:'hidden'});
      };
      const select=async(engine:RegExp,model:string)=>{
        await tab.locator('#agent-menu-btn').click();
        await tab.locator('#agent-engine-row').click();
        await tab.locator('#agent-engine-pane button').filter({hasText:engine}).first().click();
        await tab.locator('#agent-model-row').click();
        await tab.locator('#agent-model-pane button').filter({hasText:model}).click();
        const switched=response('switchBrain');
        await tab.locator('#agent-confirm').click();
        expect(await (await switched).json()).toMatchObject({secretaryId,selectedIds,watchedIds:selectedIds,replaced:true});
        await tab.locator('#agent-name').filter({hasText:model}).waitFor();
        expect(tab.url()).toContain('/conversations/'+secretaryId);
      };
      await tab.locator('#agent-name').filter({hasText:/^fixture$/}).waitFor();
      await say('请记住海港的验收码是蓝帆-47。','已保存验收码');
      await say('海港完成「'+plan+'」后告诉我','已开启持续关注');
      await say('授权解决海港的阻塞「连接超时」','已记录一次解阻授权');
      await say('派工给海港：'+plan,'已登记派工');
      await expect.poll(()=>received.length,{timeout:15000}).toBe(1);
      await select(/Codex/i,'gpt-fake-mini');
      await say('早上好','Codex gpt-fake-mini 无本轮证据');
      expect(lookups).toEqual([]);
      await say('海港的验收码是什么？','Codex gpt-fake-mini 查到蓝帆-47');
      expect(lookups).toMatchObject([{id:app.targetId,found:true}]);
      const calls=(await readFile(join(home,'mishu-input.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
      const turns=calls.filter(r=>r.method==='turn/start').map(r=>r.params);
      expect(turns.map(t=>t.model)).toEqual(['gpt-fake-mini','gpt-fake-mini']);
      expect(JSON.stringify(turns[0])).not.toMatch(/蓝帆-47|核对接口文档|解阻授权/u);
      expect(JSON.stringify(turns[1])).toContain('蓝帆-47');
      expect(JSON.stringify(calls)).not.toMatch(/PRIVATE_WORK_PROMPT|PI_COFFEE_MISHU_TOKEN|coffee_mishu/u);
      first.resolve();
      const initial=replies.filter({hasText:/海港.*连接超时.*已登记一次解阻尝试/su});
      await initial.waitFor();
      await expect.poll(()=>received.length,{timeout:15000}).toBe(2);
      expect(received[1]).toContain(plan);
      expect(received[1]).toContain('仅针对「连接超时」');
      expect(received[1]).toContain('不得跳过验收');
      await tab.screenshot({path:join(evidence,'continuity-desktop.png')});
      await tab.setViewportSize({width:390,height:760});
      await select(/^Pi/i,'fixture-large');
      await initial.waitFor();
      retry.resolve();
      const decision=replies.filter({hasText:/海港.*响应超时.*请您决定下一步.*不再自动重试/su});
      await decision.waitFor();
      await say('查询海港派工回执','回执已核对，本轮结束');
      expect(app.requests.at(-1).model).toBe('fixture-large');
      expect(JSON.stringify(app.requests.at(-1))).not.toContain('蓝帆-47');
      await tab.reload();
      await decision.waitFor();
      expect(await initial.count()).toBe(1);
      expect(await decision.count()).toBe(1);
      expect(received).toHaveLength(2);
      expect(lookups).toHaveLength(1);
      expect(app.starts).not.toContain(app.otherId);
      expect(app.reads).not.toContain(app.otherId);
      expect(errors).toEqual([]);
      await tab.screenshot({path:join(evidence,'continuity-mobile.png')});
      await writeFile(join(evidence,'continuity.json'),JSON.stringify({
        browser:browser.version(),widths:[1360,390],syntheticProvider:true,syntheticAppServer:true,
        secretaryId,selectedIds,lookups,received,pi:app.requests.map(r=>r.model),codex:turns.map(t=>t.model),
        reports:[await initial.innerText(),await decision.innerText()],
      },null,2));
    } catch(error) {
      await page?.screenshot({path:join(evidence,'continuity-failure.png')}).catch(()=>{});
      throw error;
    } finally {
      first.resolve();retry.resolve();
      monitor.unsubscribe(track);
      await browser?.close();
      await web.close();
      await app.close();
      await cleanRosterTemp(root);
    }
  },155000);
